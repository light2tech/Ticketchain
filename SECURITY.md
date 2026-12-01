# TicketChain Security Policy & Audit Report

## 1. Threat Model & Key Custody

TicketChain separates privileges across four distinct roles so no single compromised backend or wallet key can steal user funds or bypass resale caps:

| Role / Key | Where Held | Capabilities | Production Recommendation |
|---|---|---|---|
| **Platform Admin (`DEFAULT_ADMIN_ROLE` / `Ownable.owner`)** | Admin browser wallet (`window.ethereum`), **never** stored in `.env` or backend | Grant/revoke `ORGANISER_ROLE` & `SCANNER_ROLE`, `pause()`/`unpause()`, `setMarketplace()`, `setPlatformFee()` (hard-capped at 500 bps), `setFeeRecipient()` | Use a multi-signature wallet (e.g., **Safe** 2-of-3 or 3-of-5) on mainnet/L2 production; never a single hot EOA |
| **Deployer (`PRIVATE_KEY`)** | Local `.env` only during deployment | Deploys `EventTicket` and `TicketMarketplace`, hands off `DEFAULT_ADMIN_ROLE` and `Ownable` ownership if transferring to Safe | Keep offline / hardware wallet after initial deploy; transfer admin ownership to Safe multisig |
| **Event Organiser (`ORGANISER_ROLE`)** | Organiser's own wallet | Calls `createEvent()` and receives primary ticket revenue & resale royalties | Individual vetted venue/promoter wallets approved through `/admin.html` |
| **Gate Scanner Relayer (`SCANNER_PRIVATE_KEY`)** | Backend `.env` only | Calls `markUsed(tokenId)` on-chain after verifying a fresh (<45s) owner-signed QR payload | Dedicated low-balance hot wallet funded only with small gas amounts; holds **zero** admin or fund-withdrawal privileges |

---

## 2. Smart Contract Security Review (Phase 9)

### Static Analysis Tooling Note
- Automated Slither analysis command for local/CI environments:
  ```bash
  cd contracts && slither . --filter-paths "node_modules|mocks"
  ```
- **Environment note:** `slither` / `pip3` is not pre-installed in the runtime container, so a full manual line-by-line audit of `EventTicket.sol` (341 lines) and `TicketMarketplace.sol` (250 lines) was performed alongside the Hardhat test and coverage suite (31 tests, 100% statement/function/line coverage).

### Findings & Verification Checklist

1. **Access Control (`EventTicket.sol` & `TicketMarketplace.sol`)**
   - **Verified Safe:** `EventTicket` uses OpenZeppelin v5 `AccessControl` with explicit role checks (`DEFAULT_ADMIN_ROLE`, `ORGANISER_ROLE`, `SCANNER_ROLE`). Constructor rejects `address(0)`.
   - **Verified Safe:** `_update(to, tokenId, auth)` overrides ERC-721 transfers so non-mint transfers revert with `TransferRestricted()` unless `msg.sender == marketplace`, and transfers of `used[tokenId] == true` revert with `TicketAlreadyUsed(tokenId)`. Approvals alone cannot move tokens out-of-band.
   - **Verified Safe:** `TicketMarketplace` uses OpenZeppelin v5 `Ownable`. `setPlatformFee(bps)` enforces a compile-time constant `MAX_PLATFORM_FEE_BPS = 500` (5%), blocking higher fees even from the owner. `cancelListing(tokenId)` checks `listing.active && listing.seller == msg.sender`.

2. **External Calls & Reentrancy**
   - **Verified Safe:** Both `EventTicket.buyTicket` and `TicketMarketplace.buyResale` inherit `ReentrancyGuard` and apply `nonReentrant`.
   - **Verified Safe (Checks-Effects-Interactions):**
     - `buyTicket` increments `info.sold` and `boughtBy[eventId][msg.sender]` **before** `_safeMint` (which calls `onERC721Received`) and **before** paying `info.organiser`.
     - `buyResale` marks `listing.active = false` **before** calling `ticket.transferFrom(...)` and **before** transferring ETH to `seller`, `ev.organiser`, and `feeRecipient`. All `.call{value: ...}("")` results are checked and revert with `PayoutFailed()` on failure (verified by `ReentrantSeller` and `RejectingReceiver` tests).
   - **Informational (`buyTicket` / `buyResale` push payouts):** Low-level ETH transfers push payouts inline rather than via pull-withdrawals. If a seller or organiser is a malicious contract that reverts on ETH receipt, the purchase transaction reverts atomically so buyer ETH is never trapped.

3. **Integer Arithmetic & Rounding**
   - **Verified Safe:** Solidity `0.8.28` checked arithmetic prevents overflow/underflow.
   - `maxPrice = (ev.facePrice * uint256(ev.maxResaleBps)) / 10000` rounds down, ensuring listings can never exceed the configured cap.
   - `buyTicket` checks `uint256(boughtBy[eventId][msg.sender]) + uint256(quantity) <= uint256(info.maxPerWallet)` before casting back to `uint8`.
   - `buyResale` computes `royalty` (max 50%) and `fee` (max 5%), assigning `sellerAmount = price - royalty - fee`. Any 1–2 wei integer division dust remains with the seller, preserving the exact invariant `sellerAmount + royalty + fee == price` across all 25 randomized fuzz-style prices.

4. **Pause Behaviour**
   - **Verified Safe:**
     - `EventTicket.pause()` blocks `createEvent` and `buyTicket` (`whenNotPaused`). `markUsed` intentionally remains callable during a primary-sale pause so gate staff can still check in legitimate ticket holders for active events; a compromised scanner key is isolated immediately via `revokeRole(SCANNER_ROLE, scannerAddr)`.
     - `TicketMarketplace.pause()` blocks `listTicket` and `buyResale` (`whenNotPaused`). `cancelListing` intentionally remains callable while paused so sellers are never locked out of cancelling open listings.

5. **Backend & Portal Safeguards**
   - Admin routes (`/api/admin/*`) enforce both a valid signed bearer session (`requireAuth`) and a live on-chain `DEFAULT_ADMIN_ROLE` check (`hasRole`) on every request, returning `HTTP 403` for non-admin wallets.
   - SQL queries use prepared statements/bound parameters; resale cap flagging computes `(BigInt(face_price) * BigInt(max_resale_bps)) / 10000n` in JS to avoid 64-bit SQLite integer overflow.
   - CORS headers restrict cross-origin calls to configured app origin / local development hosts rather than wildcard `*`.
   - Event metadata uploads validate `imageUrl` schemes (`/uploads/...` or `http(s)://`) and MIME allowlists (`png`, `jpg`, `webp`, max 2 MB).

**Open High or Medium Findings:** `0`

---

## 3. Emergency Incident Procedure

### Scenario A: Suspected Contract Exploit or Pricing/Indexing Anomaly
1. **Pause Marketplace Immediately:**
   - Open `/admin.html` with the Admin multisig/wallet (or call `TicketMarketplace.pause()` directly on block explorer).
   - Confirm by typing `PAUSE` in the confirmation dialog. This immediately halts `listTicket` and `buyResale` while allowing sellers to cancel open listings.
2. **Pause Primary Ticket Sales:**
   - On `/admin.html`, click **Pause EventTicket** and type `PAUSE` (or call `EventTicket.pause()`).
   - This immediately halts `createEvent` and `buyTicket`.
3. **Preserve Forensics:**
   - Check `/admin.html` -> **Flagged Activity** and **Admin Audit Log**, and inspect `backend/ticketchain.db` (`transactions`, `scan_log`, `admin_actions`).
4. **Recover & Resume:**
   - Once mitigated (e.g., compromised organiser/scanner role revoked, fee recipient updated, or upgraded contract deployed and linked via `setMarketplace()`), unpause via `/admin.html` by typing `UNPAUSE`.

### Scenario B: Compromised Scanner Relayer Key (`SCANNER_PRIVATE_KEY`)
1. Open `/admin.html` -> **Scanner Management**.
2. Enter the compromised scanner address and click **Revoke SCANNER_ROLE** (confirm in wallet). That wallet is immediately blocked from calling `markUsed`.
3. Generate a fresh scanner wallet, update `SCANNER_PRIVATE_KEY` in `.env`, restart the backend, and grant `SCANNER_ROLE` to the new address via `/admin.html`.

### Scenario C: Compromised Organiser Wallet (`ORGANISER_ROLE`)
1. Admin calls `revokeRole(ORGANISER_ROLE, compromisedAddress)` on `EventTicket` to block new event creation.
2. Review existing active events created by that address and pause `EventTicket` / `TicketMarketplace` if fraudulent events were created.
