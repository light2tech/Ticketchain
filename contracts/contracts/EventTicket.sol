// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title EventTicket
 * @notice ERC-721 event ticket contract with per-event pricing, supply, wallet limits,
 *         single-use gate check-in, and marketplace-only transfer enforcement.
 */
contract EventTicket is ERC721, AccessControl, Pausable, ReentrancyGuard {
    /// @notice Role allowed to create events.
    bytes32 public constant ORGANISER_ROLE = keccak256("ORGANISER_ROLE");

    /// @notice Role allowed to mark tickets as used at event check-in.
    bytes32 public constant SCANNER_ROLE = keccak256("SCANNER_ROLE");

    /// @notice Basis points denominator (100% = 10000 bps).
    uint16 public constant BPS_DENOMINATOR = 10000;

    /// @notice Maximum allowed organiser resale royalty (50% = 5000 bps).
    uint16 public constant MAX_ROYALTY_BPS = 5000;

    /// @notice Per-event configuration and sales state.
    struct EventInfo {
        address organiser;
        string name;
        string metadataURI;
        uint64 eventDate;
        uint64 resaleDeadline;
        uint256 facePrice;
        uint32 supply;
        uint32 sold;
        uint16 maxResaleBps;
        uint16 royaltyBps;
        uint8 maxPerWallet;
        bool active;
    }

    /// @notice Event data keyed by event ID (1-indexed).
    mapping(uint256 => EventInfo) public events;

    /// @notice Maps each ticket token ID to its event ID.
    mapping(uint256 => uint256) public ticketEvent;

    /// @notice Tracks whether a ticket token ID has been scanned/used.
    mapping(uint256 => bool) public used;

    /// @notice Tracks primary tickets purchased per wallet for each event.
    mapping(uint256 => mapping(address => uint8)) public boughtBy;

    /// @notice Address of the only marketplace contract allowed to transfer tickets.
    address public marketplace;

    /// @notice Next event ID to assign.
    uint256 public nextEventId = 1;

    /// @notice Next token ID to mint.
    uint256 public nextTokenId = 1;

    /// @notice Emitted when a new event is created.
    event EventCreated(
        uint256 indexed eventId,
        address indexed organiser,
        string name,
        string metadataURI,
        uint64 eventDate,
        uint64 resaleDeadline,
        uint256 facePrice,
        uint32 supply,
        uint16 maxResaleBps,
        uint16 royaltyBps,
        uint8 maxPerWallet
    );

    /// @notice Emitted for each primary ticket minted.
    event TicketMinted(
        uint256 indexed tokenId,
        uint256 indexed eventId,
        address indexed buyer,
        uint256 price
    );

    /// @notice Emitted when a ticket is marked as used.
    event TicketUsed(
        uint256 indexed tokenId,
        uint256 indexed eventId,
        address indexed scanner
    );

    /// @notice Emitted when the authorised marketplace address is updated.
    event MarketplaceUpdated(
        address indexed oldMarketplace,
        address indexed newMarketplace
    );

    error ZeroAddress();
    error InvalidName();
    error InvalidDates();
    error InvalidSupply();
    error InvalidMaxResaleBps();
    error InvalidRoyaltyBps();
    error InvalidMaxPerWallet();
    error EventNotFound(uint256 eventId);
    error EventNotActive(uint256 eventId);
    error InvalidQuantity();
    error InsufficientSupply(uint32 remaining, uint32 requested);
    error WalletLimitExceeded(uint8 currentBought, uint8 limit);
    error IncorrectPayment(uint256 expected, uint256 actual);
    error PayoutFailed();
    error TicketNotFound(uint256 tokenId);
    error TicketAlreadyUsed(uint256 tokenId);
    error TransferRestricted();

    /**
     * @notice Initializes the TicketChain ERC-721 contract and assigns the default admin.
     * @param admin Address granted DEFAULT_ADMIN_ROLE.
     */
    constructor(address admin) ERC721("TicketChain Ticket", "TIX") {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /**
     * @notice Creates a new ticketed event with on-chain resale rules.
     * @param name Human-readable event name.
     * @param metadataURI URI pointing to event metadata JSON.
     * @param eventDate Event start timestamp (unix seconds).
     * @param resaleDeadline Cutoff timestamp for resale listings and purchases.
     * @param facePrice Primary sale price per ticket in wei.
     * @param supply Total primary ticket supply.
     * @param maxResaleBps Maximum resale price cap in basis points of facePrice (>= 10000).
     * @param royaltyBps Organiser royalty on secondary sales in basis points (<= 5000).
     * @param maxPerWallet Maximum primary tickets a single wallet may purchase (> 0).
     * @return eventId Newly assigned event ID.
     */
    function createEvent(
        string calldata name,
        string calldata metadataURI,
        uint64 eventDate,
        uint64 resaleDeadline,
        uint256 facePrice,
        uint32 supply,
        uint16 maxResaleBps,
        uint16 royaltyBps,
        uint8 maxPerWallet
    ) external onlyRole(ORGANISER_ROLE) whenNotPaused returns (uint256 eventId) {
        if (bytes(name).length == 0) revert InvalidName();
        if (
            eventDate <= block.timestamp ||
            resaleDeadline == 0 ||
            resaleDeadline > eventDate
        ) revert InvalidDates();
        if (supply == 0) revert InvalidSupply();
        if (maxResaleBps < BPS_DENOMINATOR) revert InvalidMaxResaleBps();
        if (royaltyBps > MAX_ROYALTY_BPS) revert InvalidRoyaltyBps();
        if (maxPerWallet == 0) revert InvalidMaxPerWallet();

        eventId = nextEventId++;
        events[eventId] = EventInfo({
            organiser: msg.sender,
            name: name,
            metadataURI: metadataURI,
            eventDate: eventDate,
            resaleDeadline: resaleDeadline,
            facePrice: facePrice,
            supply: supply,
            sold: 0,
            maxResaleBps: maxResaleBps,
            royaltyBps: royaltyBps,
            maxPerWallet: maxPerWallet,
            active: true
        });

        emit EventCreated(
            eventId,
            msg.sender,
            name,
            metadataURI,
            eventDate,
            resaleDeadline,
            facePrice,
            supply,
            maxResaleBps,
            royaltyBps,
            maxPerWallet
        );
    }

    /**
     * @notice Purchases primary tickets for an active event and mints ERC-721 tokens.
     * @param eventId Target event ID.
     * @param quantity Number of tickets to purchase.
     */
    function buyTicket(
        uint256 eventId,
        uint32 quantity
    ) external payable whenNotPaused nonReentrant {
        EventInfo storage info = events[eventId];
        if (info.organiser == address(0)) revert EventNotFound(eventId);
        if (!info.active) revert EventNotActive(eventId);
        if (quantity == 0) revert InvalidQuantity();

        uint32 remaining = info.supply - info.sold;
        if (quantity > remaining) revert InsufficientSupply(remaining, quantity);

        uint8 currentBought = boughtBy[eventId][msg.sender];
        if (uint256(currentBought) + uint256(quantity) > uint256(info.maxPerWallet)) {
            revert WalletLimitExceeded(currentBought, info.maxPerWallet);
        }

        uint256 totalCost = info.facePrice * uint256(quantity);
        if (msg.value != totalCost) revert IncorrectPayment(totalCost, msg.value);

        info.sold += quantity;
        boughtBy[eventId][msg.sender] = uint8(uint256(currentBought) + uint256(quantity));

        for (uint32 i = 0; i < quantity; i++) {
            uint256 tokenId = nextTokenId++;
            ticketEvent[tokenId] = eventId;
            _safeMint(msg.sender, tokenId);
            emit TicketMinted(tokenId, eventId, msg.sender, info.facePrice);
        }

        if (totalCost > 0) {
            (bool ok, ) = payable(info.organiser).call{value: totalCost}("");
            if (!ok) revert PayoutFailed();
        }
    }

    /**
     * @notice Marks a valid ticket as used during gate check-in.
     * @param tokenId Ticket token ID to mark as used.
     */
    function markUsed(uint256 tokenId) external onlyRole(SCANNER_ROLE) {
        if (_ownerOf(tokenId) == address(0)) revert TicketNotFound(tokenId);
        if (used[tokenId]) revert TicketAlreadyUsed(tokenId);

        used[tokenId] = true;
        emit TicketUsed(tokenId, ticketEvent[tokenId], msg.sender);
    }

    /**
     * @notice Sets the authorised TicketMarketplace contract address.
     * @param _marketplace Address of the deployed TicketMarketplace contract.
     */
    function setMarketplace(
        address _marketplace
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_marketplace == address(0)) revert ZeroAddress();
        emit MarketplaceUpdated(marketplace, _marketplace);
        marketplace = _marketplace;
    }

    /**
     * @notice Pauses event creation and primary ticket purchases.
     */
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /**
     * @notice Unpauses event creation and primary ticket purchases.
     */
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /**
     * @notice Convenience wrapper to grant ORGANISER_ROLE to an address.
     * @param account Address to grant organiser permissions.
     */
    function grantOrganiser(
        address account
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (account == address(0)) revert ZeroAddress();
        _grantRole(ORGANISER_ROLE, account);
    }

    /**
     * @notice Returns whether a ticket exists and has not yet been used.
     * @param tokenId Ticket token ID to check.
     * @return True if the ticket exists and is unused.
     */
    function isValid(uint256 tokenId) external view returns (bool) {
        return _ownerOf(tokenId) != address(0) && !used[tokenId];
    }

    /**
     * @notice Returns the full EventInfo struct for a given event ID.
     * @param eventId Target event ID.
     * @return EventInfo struct stored for the event.
     */
    function getEvent(
        uint256 eventId
    ) external view returns (EventInfo memory) {
        return events[eventId];
    }

    /**
     * @notice Returns the metadata URI of the event associated with a ticket.
     * @param tokenId Ticket token ID.
     * @return Event metadata URI string.
     */
    function tokenURI(
        uint256 tokenId
    ) public view override returns (string memory) {
        _requireOwned(tokenId);
        return events[ticketEvent[tokenId]].metadataURI;
    }

    /**
     * @notice Restricts all non-mint transfers so tickets can only move via the marketplace
     *         and can never be transferred after being marked used.
     */
    function _update(
        address to,
        uint256 tokenId,
        address auth
    ) internal override returns (address) {
        address from = _ownerOf(tokenId);
        if (from != address(0)) {
            if (used[tokenId]) revert TicketAlreadyUsed(tokenId);
            if (msg.sender != marketplace) revert TransferRestricted();
        }
        return super._update(to, tokenId, auth);
    }

    /**
     * @notice Reports supported interfaces for ERC721 and AccessControl.
     */
    function supportsInterface(
        bytes4 interfaceId
    ) public view override(ERC721, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }
}
