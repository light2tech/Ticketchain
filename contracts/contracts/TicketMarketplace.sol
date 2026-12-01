// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {EventTicket} from "./EventTicket.sol";

/**
 * @title TicketMarketplace
 * @notice Marketplace enforcing per-event resale price caps, resale deadlines,
 *         organiser royalties, platform fees, and single-use ticket checks.
 */
contract TicketMarketplace is ReentrancyGuard, Pausable, Ownable {
    /// @notice Basis points denominator (100% = 10000 bps).
    uint16 public constant BPS_DENOMINATOR = 10000;

    /// @notice Hard cap on platform fee (5% = 500 bps).
    uint16 public constant MAX_PLATFORM_FEE_BPS = 500;

    /// @notice Active resale listing details for a ticket token ID.
    struct Listing {
        address seller;
        uint256 price;
        bool active;
    }

    /// @notice Associated EventTicket ERC-721 contract.
    EventTicket public immutable ticket;

    /// @notice Resale listings keyed by ticket token ID.
    mapping(uint256 => Listing) public listings;

    /// @notice Platform fee in basis points (max 500).
    uint16 public platformFeeBps;

    /// @notice Address receiving platform resale fees.
    address public feeRecipient;

    /// @notice Emitted when a ticket is listed for resale.
    event Listed(
        uint256 indexed tokenId,
        uint256 indexed eventId,
        address indexed seller,
        uint256 price
    );

    /// @notice Emitted when a listing is cancelled by its seller.
    event Cancelled(uint256 indexed tokenId, address indexed seller);

    /// @notice Emitted when a resale purchase completes.
    event Sold(
        uint256 indexed tokenId,
        uint256 indexed eventId,
        address indexed seller,
        address buyer,
        uint256 price,
        uint256 sellerAmount,
        uint256 royalty,
        uint256 fee
    );

    /// @notice Emitted when the platform fee is updated.
    event PlatformFeeUpdated(uint16 oldFeeBps, uint16 newFeeBps);

    /// @notice Emitted when the platform fee recipient is updated.
    event FeeRecipientUpdated(
        address indexed oldRecipient,
        address indexed newRecipient
    );

    error ZeroAddress();
    error FeeTooHigh(uint16 bps);
    error NotTicketOwner();
    error TicketAlreadyUsed();
    error ResaleDeadlinePassed();
    error PriceExceedsCap(uint256 price, uint256 maxPrice);
    error MarketplaceNotApproved();
    error AlreadyListed();
    error ListingNotActive();
    error NotSeller();
    error BuyerIsSeller();
    error IncorrectPayment(uint256 expected, uint256 actual);
    error PayoutFailed();

    /**
     * @notice Initializes the marketplace with the ticket contract, fee config, and owner.
     * @param _ticket Deployed EventTicket contract address.
     * @param _feeRecipient Recipient address for platform fees.
     * @param _platformFeeBps Initial platform fee in basis points (<= 500).
     * @param _owner Owner address for administrative controls.
     */
    constructor(
        address _ticket,
        address _feeRecipient,
        uint16 _platformFeeBps,
        address _owner
    ) Ownable(_owner) {
        if (_ticket == address(0) || _feeRecipient == address(0)) {
            revert ZeroAddress();
        }
        if (_platformFeeBps > MAX_PLATFORM_FEE_BPS) {
            revert FeeTooHigh(_platformFeeBps);
        }

        ticket = EventTicket(_ticket);
        feeRecipient = _feeRecipient;
        platformFeeBps = _platformFeeBps;
    }

    /**
     * @notice Lists an unused ticket for resale within the event's price cap and deadline.
     * @param tokenId Ticket token ID to list.
     * @param price Asking price in wei.
     */
    function listTicket(uint256 tokenId, uint256 price) external whenNotPaused {
        if (ticket.ownerOf(tokenId) != msg.sender) revert NotTicketOwner();
        if (ticket.used(tokenId)) revert TicketAlreadyUsed();
        if (listings[tokenId].active) revert AlreadyListed();

        uint256 eventId = ticket.ticketEvent(tokenId);
        EventTicket.EventInfo memory ev = ticket.getEvent(eventId);

        if (block.timestamp > ev.resaleDeadline) revert ResaleDeadlinePassed();

        uint256 maxPrice = (ev.facePrice * uint256(ev.maxResaleBps)) /
            BPS_DENOMINATOR;
        if (price > maxPrice) revert PriceExceedsCap(price, maxPrice);

        if (
            ticket.getApproved(tokenId) != address(this) &&
            !ticket.isApprovedForAll(msg.sender, address(this))
        ) {
            revert MarketplaceNotApproved();
        }

        listings[tokenId] = Listing({
            seller: msg.sender,
            price: price,
            active: true
        });

        emit Listed(tokenId, eventId, msg.sender, price);
    }

    /**
     * @notice Cancels an active resale listing. Only callable by the listing seller.
     * @param tokenId Ticket token ID whose listing is being cancelled.
     */
    function cancelListing(uint256 tokenId) external {
        Listing storage listing = listings[tokenId];
        if (!listing.active) revert ListingNotActive();
        if (listing.seller != msg.sender) revert NotSeller();

        listing.active = false;
        emit Cancelled(tokenId, msg.sender);
    }

    /**
     * @notice Purchases a listed resale ticket and splits payment between seller,
     *         event organiser (royalty), and platform fee recipient.
     * @param tokenId Ticket token ID to purchase.
     */
    function buyResale(
        uint256 tokenId
    ) external payable whenNotPaused nonReentrant {
        Listing storage listing = listings[tokenId];
        if (!listing.active) revert ListingNotActive();

        address seller = listing.seller;
        uint256 price = listing.price;

        if (msg.sender == seller) revert BuyerIsSeller();
        if (msg.value != price) revert IncorrectPayment(price, msg.value);
        if (ticket.used(tokenId)) revert TicketAlreadyUsed();

        uint256 eventId = ticket.ticketEvent(tokenId);
        EventTicket.EventInfo memory ev = ticket.getEvent(eventId);

        if (block.timestamp > ev.resaleDeadline) revert ResaleDeadlinePassed();

        // Mark listing inactive BEFORE any external calls (checks-effects-interactions)
        listing.active = false;

        uint256 royalty = (price * uint256(ev.royaltyBps)) / BPS_DENOMINATOR;
        uint256 fee = (price * uint256(platformFeeBps)) / BPS_DENOMINATOR;
        uint256 sellerAmount = price - royalty - fee;

        ticket.transferFrom(seller, msg.sender, tokenId);

        if (sellerAmount > 0) {
            (bool okSeller, ) = payable(seller).call{value: sellerAmount}("");
            if (!okSeller) revert PayoutFailed();
        }
        if (royalty > 0) {
            (bool okOrganiser, ) = payable(ev.organiser).call{value: royalty}("");
            if (!okOrganiser) revert PayoutFailed();
        }
        if (fee > 0) {
            (bool okFee, ) = payable(feeRecipient).call{value: fee}("");
            if (!okFee) revert PayoutFailed();
        }

        emit Sold(
            tokenId,
            eventId,
            seller,
            msg.sender,
            price,
            sellerAmount,
            royalty,
            fee
        );
    }

    /**
     * @notice Updates the platform fee in basis points (capped at 500 bps = 5%).
     * @param bps New platform fee in basis points.
     */
    function setPlatformFee(uint16 bps) external onlyOwner {
        if (bps > MAX_PLATFORM_FEE_BPS) revert FeeTooHigh(bps);
        emit PlatformFeeUpdated(platformFeeBps, bps);
        platformFeeBps = bps;
    }

    /**
     * @notice Updates the platform fee recipient address.
     * @param _feeRecipient New fee recipient address.
     */
    function setFeeRecipient(address _feeRecipient) external onlyOwner {
        if (_feeRecipient == address(0)) revert ZeroAddress();
        emit FeeRecipientUpdated(feeRecipient, _feeRecipient);
        feeRecipient = _feeRecipient;
    }

    /**
     * @notice Pauses listing creation and resale purchases.
     */
    function pause() external onlyOwner {
        _pause();
    }

    /**
     * @notice Unpauses listing creation and resale purchases.
     */
    function unpause() external onlyOwner {
        _unpause();
    }
}
