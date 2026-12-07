-- TicketChain PostgreSQL Schema for Supabase
-- Run this in the Supabase SQL Editor (Project -> SQL Editor -> New Query)

CREATE TABLE IF NOT EXISTS indexer_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contract_configs (
  chain_id BIGINT PRIMARY KEY,
  network TEXT NOT NULL,
  addresses JSONB NOT NULL,
  abis JSONB NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS events (
  event_id BIGINT PRIMARY KEY,
  organiser TEXT NOT NULL,
  name TEXT NOT NULL,
  metadata_uri TEXT NOT NULL,
  event_date BIGINT NOT NULL,
  resale_deadline BIGINT NOT NULL,
  face_price TEXT NOT NULL,
  supply INTEGER NOT NULL,
  sold INTEGER NOT NULL DEFAULT 0,
  max_resale_bps INTEGER NOT NULL,
  royalty_bps INTEGER NOT NULL,
  max_per_wallet INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  image_url TEXT DEFAULT '',
  description TEXT DEFAULT '',
  venue TEXT DEFAULT '',
  created_tx TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tickets (
  token_id BIGINT PRIMARY KEY,
  event_id BIGINT NOT NULL,
  owner TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  mint_price TEXT NOT NULL DEFAULT '0',
  minted_tx TEXT DEFAULT '',
  used_tx TEXT DEFAULT '',
  used_at TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS listings (
  token_id BIGINT PRIMARY KEY,
  event_id BIGINT NOT NULL,
  seller TEXT NOT NULL,
  price TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  listed_tx TEXT DEFAULT '',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transactions (
  id BIGSERIAL PRIMARY KEY,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  event_name TEXT NOT NULL,
  event_id BIGINT,
  token_id BIGINT,
  from_addr TEXT DEFAULT '',
  to_addr TEXT DEFAULT '',
  amount_wei TEXT DEFAULT '0',
  royalty_wei TEXT DEFAULT '0',
  fee_wei TEXT DEFAULT '0',
  block_number BIGINT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(tx_hash, log_index)
);

CREATE TABLE IF NOT EXISTS scan_log (
  id BIGSERIAL PRIMARY KEY,
  token_id BIGINT NOT NULL,
  event_id BIGINT,
  signer TEXT DEFAULT '',
  status TEXT NOT NULL,
  reason TEXT DEFAULT '',
  tx_hash TEXT DEFAULT '',
  scanned_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  address TEXT PRIMARY KEY,
  nonce TEXT DEFAULT '',
  session_token TEXT DEFAULT '',
  session_expires_at BIGINT DEFAULT 0,
  contact_type TEXT DEFAULT '',
  contact_value TEXT DEFAULT '',
  verified INTEGER NOT NULL DEFAULT 0,
  verification_code TEXT DEFAULT '',
  verification_expires_at BIGINT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_purchases (
  id BIGSERIAL PRIMARY KEY,
  user_key TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  event_id BIGINT NOT NULL,
  quantity INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  token_id BIGINT UNIQUE,
  expires_at BIGINT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS used_captchas (
  challenge_id TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS organiser_applications (
  id BIGSERIAL PRIMARY KEY,
  wallet_address TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  organisation TEXT NOT NULL,
  event_description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewed_by TEXT DEFAULT '',
  tx_hash TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  reviewed_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS admin_actions (
  id BIGSERIAL PRIMARY KEY,
  admin_address TEXT NOT NULL,
  action TEXT NOT NULL,
  parameters TEXT DEFAULT '{}',
  tx_hash TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  wallet_address TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS account_sessions (
  token TEXT PRIMARY KEY,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS account_tracked_events (
  id BIGSERIAL PRIMARY KEY,
  account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  event_id BIGINT NOT NULL,
  note TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(account_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_tickets_owner ON tickets(owner);
CREATE INDEX IF NOT EXISTS idx_tickets_event ON tickets(event_id);
CREATE INDEX IF NOT EXISTS idx_listings_event_active ON listings(event_id, active);
CREATE INDEX IF NOT EXISTS idx_user_purchases_key_event ON user_purchases(user_key, event_id);
CREATE INDEX IF NOT EXISTS idx_org_apps_status ON organiser_applications(status);
CREATE INDEX IF NOT EXISTS idx_account_sessions_account ON account_sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_account_tracked_account ON account_tracked_events(account_id);

-- Lock down direct anon access with Row Level Security; backend & Edge Functions use service_role
ALTER TABLE indexer_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE contract_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE scan_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE used_captchas ENABLE ROW LEVEL SECURITY;
ALTER TABLE organiser_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_tracked_events ENABLE ROW LEVEL SECURITY;

-- Grant full backend/Edge Function access to service_role (anon remains locked down by RLS)
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
NOTIFY pgrst, 'reload schema';

-- Public storage bucket for event banners & ERC-721 metadata JSON
INSERT INTO storage.buckets (id, name, public)
VALUES ('ticketchain-uploads', 'ticketchain-uploads', true)
ON CONFLICT (id) DO NOTHING;
