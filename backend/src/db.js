import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

function ensureDirSafe(dirPath, fallbackPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    return dirPath;
  } catch {
    if (fallbackPath) {
      fs.mkdirSync(fallbackPath, { recursive: true });
      return fallbackPath;
    }
    throw new Error(`Unable to initialize writable directory: ${dirPath}`);
  }
}

ensureDirSafe(path.dirname(config.dbPath), "/tmp");
ensureDirSafe(config.uploadsDir, "/tmp/ticketchain-uploads");

export function openDatabase(dbPath = config.dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    if (dbPath !== "/tmp/ticketchain.db") {
      console.warn(`Falling back to /tmp/ticketchain.db (${err?.message || err})`);
      db = new DatabaseSync("/tmp/ticketchain.db");
    } else {
      throw err;
    }
  }
  db.pragma = (pragmaSql) => {
    db.exec(`PRAGMA ${pragmaSql};`);
  };
  db.transaction = (fn) => {
    return (...args) => {
      db.exec("BEGIN IMMEDIATE;");
      try {
        const result = fn(...args);
        db.exec("COMMIT;");
        return result;
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    };
  };

  db.pragma("busy_timeout = 5000");
  try {
    db.pragma("journal_mode = WAL");
  } catch {
    // fallback if filesystem disallows WAL sidecar files
  }
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS indexer_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      event_id INTEGER PRIMARY KEY,
      organiser TEXT NOT NULL,
      name TEXT NOT NULL,
      metadata_uri TEXT NOT NULL,
      event_date INTEGER NOT NULL,
      resale_deadline INTEGER NOT NULL,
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
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS tickets (
      token_id INTEGER PRIMARY KEY,
      event_id INTEGER NOT NULL,
      owner TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      mint_price TEXT NOT NULL DEFAULT '0',
      minted_tx TEXT DEFAULT '',
      used_tx TEXT DEFAULT '',
      used_at TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS listings (
      token_id INTEGER PRIMARY KEY,
      event_id INTEGER NOT NULL,
      seller TEXT NOT NULL,
      price TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      listed_tx TEXT DEFAULT '',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tx_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      event_name TEXT NOT NULL,
      event_id INTEGER,
      token_id INTEGER,
      from_addr TEXT DEFAULT '',
      to_addr TEXT DEFAULT '',
      amount_wei TEXT DEFAULT '0',
      royalty_wei TEXT DEFAULT '0',
      fee_wei TEXT DEFAULT '0',
      block_number INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(tx_hash, log_index)
    );

    CREATE TABLE IF NOT EXISTS scan_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_id INTEGER NOT NULL,
      event_id INTEGER,
      signer TEXT DEFAULT '',
      status TEXT NOT NULL,
      reason TEXT DEFAULT '',
      tx_hash TEXT DEFAULT '',
      scanned_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS users (
      address TEXT PRIMARY KEY,
      nonce TEXT DEFAULT '',
      session_token TEXT DEFAULT '',
      session_expires_at INTEGER DEFAULT 0,
      contact_type TEXT DEFAULT '',
      contact_value TEXT DEFAULT '',
      verified INTEGER NOT NULL DEFAULT 0,
      verification_code TEXT DEFAULT '',
      verification_expires_at INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS user_purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_key TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      event_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      token_id INTEGER,
      expires_at INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(token_id)
    );

    CREATE TABLE IF NOT EXISTS used_captchas (
      challenge_id TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS organiser_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet_address TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      organisation TEXT NOT NULL,
      event_description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by TEXT DEFAULT '',
      tx_hash TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS admin_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_address TEXT NOT NULL,
      action TEXT NOT NULL,
      parameters TEXT DEFAULT '{}',
      tx_hash TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      wallet_address TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS account_sessions (
      token TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS account_tracked_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL,
      event_id INTEGER NOT NULL,
      note TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(account_id, event_id),
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tickets_owner ON tickets(owner);
    CREATE INDEX IF NOT EXISTS idx_tickets_event ON tickets(event_id);
    CREATE INDEX IF NOT EXISTS idx_listings_event_active ON listings(event_id, active);
    CREATE INDEX IF NOT EXISTS idx_user_purchases_key_event ON user_purchases(user_key, event_id);
    CREATE INDEX IF NOT EXISTS idx_org_apps_status ON organiser_applications(status);
    CREATE INDEX IF NOT EXISTS idx_account_sessions_account ON account_sessions(account_id);
    CREATE INDEX IF NOT EXISTS idx_account_tracked_account ON account_tracked_events(account_id);
  `);

  // Safe migrations for existing databases created prior to Phase 7
  const userCols = db
    .prepare("PRAGMA table_info(users)")
    .all()
    .map((c) => c.name);
  const migrations = [
    ["contact_type", "TEXT DEFAULT ''"],
    ["contact_value", "TEXT DEFAULT ''"],
    ["verified", "INTEGER NOT NULL DEFAULT 0"],
    ["verification_code", "TEXT DEFAULT ''"],
    ["verification_expires_at", "INTEGER DEFAULT 0"],
  ];
  for (const [col, def] of migrations) {
    if (!userCols.includes(col)) {
      db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
    }
  }

  return db;
}

export const db = openDatabase();
