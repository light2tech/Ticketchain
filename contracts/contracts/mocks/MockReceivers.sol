// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {EventTicket} from "../EventTicket.sol";
import {TicketMarketplace} from "../TicketMarketplace.sol";

/**
 * @notice Test-only contract acting as an organiser that rejects ETH payments.
 */
contract RejectingOrganiser {
    function createEventOn(
        EventTicket ticket,
        uint64 eventDate,
        uint64 resaleDeadline,
        uint256 facePrice,
        uint32 supply
    ) external returns (uint256) {
        return
            ticket.createEvent(
                "Reject Event",
                "https://example.com/meta.json",
                eventDate,
                resaleDeadline,
                facePrice,
                supply,
                11000,
                1000,
                4
            );
    }

    receive() external payable {
        revert("no eth");
    }
}

/**
 * @notice Test-only malicious seller contract attempting reentrancy on buyResale.
 */
contract ReentrantSeller is IERC721Receiver {
    TicketMarketplace public marketplace;
    EventTicket public ticket;
    uint256 public attackTokenId;
    bool public attackAttempted;
    bool public reentrancyBlocked;

    constructor(TicketMarketplace _marketplace, EventTicket _ticket) {
        marketplace = _marketplace;
        ticket = _ticket;
    }

    function buyAndList(uint256 eventId, uint256 listPrice) external payable {
        ticket.buyTicket{value: msg.value}(eventId, 1);
        uint256 tokenId = ticket.nextTokenId() - 1;
        attackTokenId = tokenId;
        ticket.approve(address(marketplace), tokenId);
        marketplace.listTicket(tokenId, listPrice);
    }

    function onERC721Received(
        address,
        address,
        uint256,
        bytes calldata
    ) external pure override returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    receive() external payable {
        if (!attackAttempted) {
            attackAttempted = true;
            try marketplace.buyResale{value: msg.value}(attackTokenId) {
                reentrancyBlocked = false;
            } catch {
                reentrancyBlocked = true;
            }
        }
    }
}
