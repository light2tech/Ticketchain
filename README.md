# TicketChain

Blockchain event ticket and resale platform built with Solidity (OpenZeppelin v5 + Hardhat), Node.js + Express + SQLite, and plain HTML/CSS/vanilla JS.

## Repository Layout

- `contracts/` — Solidity smart contracts (`EventTicket.sol`, `TicketMarketplace.sol`), Hardhat config, deployment scripts, and Mocha/Chai tests.
- `backend/` — Express API server, built-in `node:sqlite` + Supabase database layer, chain indexer (`ethers` v6), anti-bot checks, account auth/tracker, admin routes, and gate scanner relayer.
- `frontend/` — Plain HTML, CSS, and vanilla JS (ES modules) frontend (`index.html`, `event.html`, `my-tickets.html`, `market.html`, `organiser.html`, `scan.html`, `admin.html`, `account.html`).
- `supabase/` — PostgreSQL schema with Row Level Security (`supabase/schema.sql`) and Supabase Edge Function API (`supabase/functions/api/index.ts`).
- `shared/` — Generated contract ABIs (`shared/abis/`) and deployed addresses (`shared/addresses.json`).
- `SECURITY.md` — Threat model, role/key custody model, security audit summary, and emergency pause runbook.

## Environment Variables

Copy `.env.example` to `.env` in the repository root and configure:

- `RPC_URL` — JSON-RPC endpoint (`http://127.0.0.1:8545` for local Hardhat, or your Sepolia / Polygon Amoy RPC URL)
- `CHAIN_ID` — Target EVM chain ID (`31337` local Hardhat, `11155111` Sepolia, `80002` Polygon Amoy)
- `PRIVATE_KEY` — Deployer wallet private key (used by deployment scripts only; never stored in frontend)
- `SCANNER_PRIVATE_KEY` — Dedicated relayer wallet private key holding `SCANNER_ROLE` for `/api/scan/mark-used`
- `SEPOLIA_RPC_URL` — Sepolia RPC endpoint (for Sepolia deployment)
- `AMOY_RPC_URL` — Polygon Amoy RPC endpoint (for L2 testnet deployment)
- `ETHERSCAN_API_KEY` — Etherscan API key for contract verification
- `POLYGONSCAN_API_KEY` — Polygonscan API key for Polygon Amoy contract verification
- `CAPTCHA_SECRET` / `CAPTCHA_SITE_KEY` / `CAPTCHA_VERIFY_URL` — Optional Turnstile/hCaptcha/reCAPTCHA config (defaults to built-in HMAC one-time challenge when omitted)
- `PORT` — Backend HTTP port (default `3000`)
- `APP_URL` — Public frontend origin for CORS (e.g. `https://your-app.vercel.app`)
- `SUPABASE_URL` / `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`) — Enables Supabase persistence for account sessions, tracked events, and hosted APIs
- `SUPABASE_FUNCTIONS_URL` (or `BACKEND_API_URL`) — Optional external Supabase Edge Function URL (e.g. `https://<project-ref>.supabase.co/functions/v1/api`) served via `/runtime-config.js`

## Setup & Commands

### Smart Contracts

```bash
cd contracts
npm install
npx hardhat compile
npx hardhat test
npx hardhat coverage
```

Run a local Hardhat node and deploy contracts:

```bash
cd contracts
npx hardhat node
# In another terminal:
npx hardhat run scripts/deploy.js --network localhost
```

Deploy to Sepolia or Polygon Amoy L2 testnet (requires `.env` RPC URL + funded `PRIVATE_KEY`):

```bash
cd contracts
npx hardhat run scripts/deploy.js --network amoy
# Or for Sepolia:
npx hardhat run scripts/deploy.js --network sepolia
```

### Backend & Frontend Server

From the repository root:

```bash
npm install
npm start
```

Or from `backend/`:

```bash
cd backend
npm install
node src/server.js
```

Health check:

```bash
curl http://localhost:3000/api/health
```

## Key Flows

1. **Organiser Onboarding & Event Creation (`/organiser.html` & `/admin.html`)**: Prospective organisers submit an application on `/organiser.html`. An admin holding `DEFAULT_ADMIN_ROLE` logs into `/admin.html` and approves on-chain via `grantOrganiser()`, allowing the organiser to upload metadata and call `createEvent()`.
2. **Anti-Bot Primary Purchase (`/event.html`)**: Fans connect a wallet, complete email or phone verification (one verified contact per account across wallets), solve the CAPTCHA, and call `buyTicket()` within the on-chain and cross-wallet `maxPerWallet` quota.
3. **Rule-Enforced Resale (`/my-tickets.html` & `/market.html`)**: Ticket holders can list unused tickets up to `facePrice * maxResaleBps / 10000` before `resaleDeadline`. Resale purchases atomically pay seller, organiser royalty, and platform fee (hard-capped at 500 bps).
4. **Rotating QR Gate Check-In (`/scan.html`)**: `/my-tickets.html` refreshes a signed QR payload every 30 seconds; `/scan.html` verifies signature ownership and freshness (<45s) and marks valid tickets used on-chain via the scanner relayer.
5. **Account Login, Registration & Event Tracker (`/account.html`)**: Users register or sign in with email and password, link an EVM wallet address, bookmark/track events from `/event.html` or `/account.html`, and review created event earnings, owned tickets, resale listings, applications, and activity history across logins.

## Supabase Backend Hosting

1. Create a Supabase project and run `supabase/schema.sql` in the **SQL Editor** to create all tables, indexes, Row Level Security locks, and the `ticketchain-uploads` Storage bucket.
2. To deploy the standalone Supabase Edge Function API:
   ```bash
   supabase functions deploy api --no-verify-jwt
   supabase secrets set SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_ROLE_KEY=<service-role-key> RPC_URL=<rpc-url> CHAIN_ID=11155111 APP_URL=https://<your-vercel-app>
   ```
3. Set `SUPABASE_FUNCTIONS_URL=https://<ref>.supabase.co/functions/v1/api` (or set `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` directly in your Vercel/Node backend env vars).
