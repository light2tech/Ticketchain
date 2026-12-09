import crypto from "node:crypto";
import { db } from "./db.js";
import { hasSupabaseConfig, supabaseRest } from "./supabase.js";

export const DEMO_ACCOUNT = {
  email: "demo@ticketchain.io",
  password: "TicketDemo2026!",
  fullName: "Alex Rivera",
  walletAddress: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
};

const OTHER_ORGANISER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const SECONDARY_FAN = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const GATE_SCANNER = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function buildDemoFixtures() {
  const nowSec = Math.floor(Date.now() / 1000);
  const day = 86400;

  const events = [
    {
      event_id: 1001,
      organiser: DEMO_ACCOUNT.walletAddress,
      name: "Solstice Electronic Summit",
      metadata_uri: "ipfs://ticketchain-demo/solstice-1001.json",
      event_date: nowSec + 21 * day,
      resale_deadline: nowSec + 19 * day,
      face_price: "80000000000000000", // 0.08 ETH
      supply: 40,
      sold: 5,
      max_resale_bps: 11500, // 115% -> 0.092 ETH
      royalty_bps: 800, // 8%
      max_per_wallet: 4,
      active: 1,
      image_url: "/assets/images/hero_concert_stage.jpg",
      description:
        "Flagship multi-stage electronic showcase with anti-scalping 115% resale price caps and 8% organiser royalties enforced on-chain.",
      venue: "Roundhouse Pavilion, London",
      created_tx:
        "0xde01000000000000000000000000000000000000000000000000000000001001",
    },
    {
      event_id: 1002,
      organiser: DEMO_ACCOUNT.walletAddress,
      name: "ETH Builders & Sound Showcase",
      metadata_uri: "ipfs://ticketchain-demo/builders-1002.json",
      event_date: nowSec + 35 * day,
      resale_deadline: nowSec + 33 * day,
      face_price: "50000000000000000", // 0.05 ETH
      supply: 30,
      sold: 3,
      max_resale_bps: 11000, // 110% -> 0.055 ETH
      royalty_bps: 1000, // 10%
      max_per_wallet: 3,
      active: 1,
      image_url: "/assets/images/ticket_checkin_gate.jpg",
      description:
        "Full-day developer summit and evening live audio set featuring single-use rotating QR gate entry.",
      venue: "Kraftwerk Hall, Berlin",
      created_tx:
        "0xde01000000000000000000000000000000000000000000000000000000001002",
    },
    {
      event_id: 1003,
      organiser: OTHER_ORGANISER,
      name: "Aurora Symphony Live",
      metadata_uri: "ipfs://ticketchain-demo/aurora-1003.json",
      event_date: nowSec + 48 * day,
      resale_deadline: nowSec + 45 * day,
      face_price: "120000000000000000", // 0.12 ETH
      supply: 60,
      sold: 4,
      max_resale_bps: 12000, // 120% -> 0.144 ETH
      royalty_bps: 500, // 5%
      max_per_wallet: 2,
      active: 1,
      image_url: "/assets/images/hero_concert_stage.jpg",
      description:
        "Acoustic chamber orchestra and spatial light installation with verified primary drops and capped peer-to-peer resale.",
      venue: "Elbphilharmonie Studio, Hamburg",
      created_tx:
        "0xde01000000000000000000000000000000000000000000000000000000001003",
    },
    {
      event_id: 1004,
      organiser: SECONDARY_FAN,
      name: "Midnight Warehouse Sessions",
      metadata_uri: "ipfs://ticketchain-demo/warehouse-1004.json",
      event_date: nowSec + 62 * day,
      resale_deadline: nowSec + 60 * day,
      face_price: "40000000000000000", // 0.04 ETH
      supply: 50,
      sold: 4,
      max_resale_bps: 10000, // Strict 100% face-value cap -> 0.04 ETH
      royalty_bps: 500, // 5%
      max_per_wallet: 4,
      active: 1,
      image_url: "/assets/images/ticket_checkin_gate.jpg",
      description:
        "Zero-markup community showcase where smart contracts lock resale at 100% of face value.",
      venue: "Printworks Vault, Manchester",
      created_tx:
        "0xde01000000000000000000000000000000000000000000000000000000001004",
    },
  ];

  const tickets = [
    {
      token_id: 1001,
      event_id: 1003,
      owner: DEMO_ACCOUNT.walletAddress,
      used: 0,
      mint_price: "120000000000000000",
      minted_tx:
        "0xde02000000000000000000000000000000000000000000000000000000001001",
      used_tx: "",
      used_at: "",
    },
    {
      token_id: 1002,
      event_id: 1004,
      owner: DEMO_ACCOUNT.walletAddress,
      used: 0,
      mint_price: "40000000000000000",
      minted_tx:
        "0xde02000000000000000000000000000000000000000000000000000000001002",
      used_tx: "",
      used_at: "",
    },
    {
      token_id: 1003,
      event_id: 1001,
      owner: DEMO_ACCOUNT.walletAddress,
      used: 1,
      mint_price: "80000000000000000",
      minted_tx:
        "0xde02000000000000000000000000000000000000000000000000000000001003",
      used_tx:
        "0xde05000000000000000000000000000000000000000000000000000000001003",
      used_at: new Date().toISOString(),
    },
    {
      token_id: 1004,
      event_id: 1001,
      owner: OTHER_ORGANISER,
      used: 0,
      mint_price: "80000000000000000",
      minted_tx:
        "0xde02000000000000000000000000000000000000000000000000000000001004",
      used_tx: "",
      used_at: "",
    },
    {
      token_id: 1005,
      event_id: 1003,
      owner: SECONDARY_FAN,
      used: 0,
      mint_price: "120000000000000000",
      minted_tx:
        "0xde02000000000000000000000000000000000000000000000000000000001005",
      used_tx: "",
      used_at: "",
    },
    {
      token_id: 1006,
      event_id: 1002,
      owner: OTHER_ORGANISER,
      used: 0,
      mint_price: "50000000000000000",
      minted_tx:
        "0xde02000000000000000000000000000000000000000000000000000000001006",
      used_tx: "",
      used_at: "",
    },
  ];

  const listings = [
    {
      token_id: 1002,
      event_id: 1004,
      seller: DEMO_ACCOUNT.walletAddress,
      price: "40000000000000000", // 0.04 ETH (exact 100% cap)
      active: 1,
      listed_tx:
        "0xde03000000000000000000000000000000000000000000000000000000001002",
    },
    {
      token_id: 1004,
      event_id: 1001,
      seller: OTHER_ORGANISER,
      price: "90000000000000000", // 0.09 ETH (below 0.092 ETH cap)
      active: 1,
      listed_tx:
        "0xde03000000000000000000000000000000000000000000000000000000001004",
    },
    {
      token_id: 1005,
      event_id: 1003,
      seller: SECONDARY_FAN,
      price: "138000000000000000", // 0.138 ETH (below 0.144 ETH cap)
      active: 1,
      listed_tx:
        "0xde03000000000000000000000000000000000000000000000000000000001005",
    },
  ];

  const transactions = [
    {
      tx_hash:
        "0xde01000000000000000000000000000000000000000000000000000000001001",
      log_index: 0,
      event_name: "EventCreated",
      event_id: 1001,
      token_id: null,
      from_addr: DEMO_ACCOUNT.walletAddress,
      to_addr: "",
      amount_wei: "0",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10001,
    },
    {
      tx_hash:
        "0xde01000000000000000000000000000000000000000000000000000000001002",
      log_index: 0,
      event_name: "EventCreated",
      event_id: 1002,
      token_id: null,
      from_addr: DEMO_ACCOUNT.walletAddress,
      to_addr: "",
      amount_wei: "0",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10002,
    },
    {
      tx_hash:
        "0xde02000000000000000000000000000000000000000000000000000000001003",
      log_index: 0,
      event_name: "TicketMinted",
      event_id: 1001,
      token_id: 1003,
      from_addr: "0x0000000000000000000000000000000000000000",
      to_addr: DEMO_ACCOUNT.walletAddress,
      amount_wei: "80000000000000000",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10005,
    },
    {
      tx_hash:
        "0xde02000000000000000000000000000000000000000000000000000000001004",
      log_index: 0,
      event_name: "TicketMinted",
      event_id: 1001,
      token_id: 1004,
      from_addr: "0x0000000000000000000000000000000000000000",
      to_addr: OTHER_ORGANISER,
      amount_wei: "80000000000000000",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10006,
    },
    {
      tx_hash:
        "0xde02000000000000000000000000000000000000000000000000000000001008",
      log_index: 0,
      event_name: "TicketMinted",
      event_id: 1001,
      token_id: 1008,
      from_addr: "0x0000000000000000000000000000000000000000",
      to_addr: SECONDARY_FAN,
      amount_wei: "240000000000000000", // 3 passes primary drop (0.24 ETH)
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10007,
    },
    {
      tx_hash:
        "0xde02000000000000000000000000000000000000000000000000000000001006",
      log_index: 0,
      event_name: "TicketMinted",
      event_id: 1002,
      token_id: 1006,
      from_addr: "0x0000000000000000000000000000000000000000",
      to_addr: OTHER_ORGANISER,
      amount_wei: "150000000000000000", // 3 passes primary drop (0.15 ETH)
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10008,
    },
    {
      tx_hash:
        "0xde02000000000000000000000000000000000000000000000000000000001001",
      log_index: 0,
      event_name: "TicketMinted",
      event_id: 1003,
      token_id: 1001,
      from_addr: "0x0000000000000000000000000000000000000000",
      to_addr: DEMO_ACCOUNT.walletAddress,
      amount_wei: "120000000000000000",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10009,
    },
    {
      tx_hash:
        "0xde02000000000000000000000000000000000000000000000000000000001002",
      log_index: 0,
      event_name: "TicketMinted",
      event_id: 1004,
      token_id: 1002,
      from_addr: "0x0000000000000000000000000000000000000000",
      to_addr: DEMO_ACCOUNT.walletAddress,
      amount_wei: "40000000000000000",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10010,
    },
    {
      tx_hash:
        "0xde03000000000000000000000000000000000000000000000000000000001002",
      log_index: 0,
      event_name: "Listed",
      event_id: 1004,
      token_id: 1002,
      from_addr: DEMO_ACCOUNT.walletAddress,
      to_addr: "",
      amount_wei: "40000000000000000",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10011,
    },
    {
      tx_hash:
        "0xde04000000000000000000000000000000000000000000000000000000001001",
      log_index: 0,
      event_name: "Sold",
      event_id: 1001,
      token_id: 1008,
      from_addr: SECONDARY_FAN,
      to_addr: OTHER_ORGANISER,
      amount_wei: "90000000000000000",
      royalty_wei: "7200000000000000", // 8% royalty = 0.0072 ETH
      fee_wei: "2250000000000000", // 2.5% platform fee
      block_number: 10012,
    },
    {
      tx_hash:
        "0xde04000000000000000000000000000000000000000000000000000000001002",
      log_index: 0,
      event_name: "Sold",
      event_id: 1002,
      token_id: 1006,
      from_addr: SECONDARY_FAN,
      to_addr: OTHER_ORGANISER,
      amount_wei: "55000000000000000",
      royalty_wei: "5500000000000000", // 10% royalty = 0.0055 ETH
      fee_wei: "1375000000000000", // 2.5% platform fee
      block_number: 10013,
    },
    {
      tx_hash:
        "0xde05000000000000000000000000000000000000000000000000000000001003",
      log_index: 0,
      event_name: "TicketUsed",
      event_id: 1001,
      token_id: 1003,
      from_addr: GATE_SCANNER,
      to_addr: "",
      amount_wei: "0",
      royalty_wei: "0",
      fee_wei: "0",
      block_number: 10014,
    },
  ];

  const applications = [
    {
      wallet_address: DEMO_ACCOUNT.walletAddress,
      name: DEMO_ACCOUNT.fullName,
      email: DEMO_ACCOUNT.email,
      organisation: "Solstice Live Collective",
      event_description:
        "Electronic music showcases with strict 115% resale price ceilings and automated gate QR check-in.",
      status: "approved",
      reviewed_by: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
      tx_hash:
        "0xde06000000000000000000000000000000000000000000000000000000001001",
      reviewed_at: new Date().toISOString(),
    },
    {
      wallet_address: DEMO_ACCOUNT.walletAddress,
      name: DEMO_ACCOUNT.fullName,
      email: DEMO_ACCOUNT.email,
      organisation: "Rivera Campus Arts",
      event_description:
        "Student film & acoustic concert series capped at face value for fair access.",
      status: "pending",
      reviewed_by: "",
      tx_hash: "",
      reviewed_at: "",
    },
  ];

  const trackedNotes = [
    {
      event_id: 1003,
      note: "Front-row acoustic pass — resale strictly capped at 120%",
    },
    {
      event_id: 1004,
      note: "Zero-markup demo event (100% face-value cap enforced)",
    },
  ];

  return { events, tickets, listings, transactions, applications, trackedNotes };
}

function seedSqlite(fixtures, { forceReset = false } = {}) {
  const passwordHash = hashPassword(DEMO_ACCOUNT.password);

  db.transaction(() => {
    const existingAcc = db
      .prepare("SELECT id FROM accounts WHERE email = ?")
      .get(DEMO_ACCOUNT.email);

    let accountId;
    if (!existingAcc) {
      const info = db
        .prepare(
          `INSERT INTO accounts (email, full_name, password_hash, wallet_address)
           VALUES (?, ?, ?, ?)`
        )
        .run(
          DEMO_ACCOUNT.email,
          DEMO_ACCOUNT.fullName,
          passwordHash,
          DEMO_ACCOUNT.walletAddress
        );
      accountId = Number(info.lastInsertRowid);
    } else {
      accountId = Number(existingAcc.id);
      if (forceReset) {
        db.prepare(
          `UPDATE accounts
           SET full_name = ?, password_hash = ?, wallet_address = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(
          DEMO_ACCOUNT.fullName,
          passwordHash,
          DEMO_ACCOUNT.walletAddress,
          accountId
        );
      }
    }

    const upsertEventSql = forceReset
      ? `INSERT INTO events (
           event_id, organiser, name, metadata_uri, event_date, resale_deadline,
           face_price, supply, sold, max_resale_bps, royalty_bps, max_per_wallet,
           active, image_url, description, venue, created_tx
         ) VALUES (
           @event_id, @organiser, @name, @metadata_uri, @event_date, @resale_deadline,
           @face_price, @supply, @sold, @max_resale_bps, @royalty_bps, @max_per_wallet,
           @active, @image_url, @description, @venue, @created_tx
         ) ON CONFLICT(event_id) DO UPDATE SET
           organiser = excluded.organiser, name = excluded.name, event_date = excluded.event_date,
           resale_deadline = excluded.resale_deadline, face_price = excluded.face_price,
           supply = excluded.supply, sold = excluded.sold, max_resale_bps = excluded.max_resale_bps,
           royalty_bps = excluded.royalty_bps, max_per_wallet = excluded.max_per_wallet,
           image_url = excluded.image_url, description = excluded.description, venue = excluded.venue`
      : `INSERT OR IGNORE INTO events (
           event_id, organiser, name, metadata_uri, event_date, resale_deadline,
           face_price, supply, sold, max_resale_bps, royalty_bps, max_per_wallet,
           active, image_url, description, venue, created_tx
         ) VALUES (
           @event_id, @organiser, @name, @metadata_uri, @event_date, @resale_deadline,
           @face_price, @supply, @sold, @max_resale_bps, @royalty_bps, @max_per_wallet,
           @active, @image_url, @description, @venue, @created_tx
         )`;
    const eventStmt = db.prepare(upsertEventSql);
    for (const ev of fixtures.events) eventStmt.run(ev);

    const ticketStmt = db.prepare(
      forceReset
        ? `INSERT INTO tickets (token_id, event_id, owner, used, mint_price, minted_tx, used_tx, used_at)
           VALUES (@token_id, @event_id, @owner, @used, @mint_price, @minted_tx, @used_tx, @used_at)
           ON CONFLICT(token_id) DO UPDATE SET
             event_id = excluded.event_id, owner = excluded.owner, used = excluded.used,
             mint_price = excluded.mint_price, used_tx = excluded.used_tx, used_at = excluded.used_at`
        : `INSERT OR IGNORE INTO tickets (token_id, event_id, owner, used, mint_price, minted_tx, used_tx, used_at)
           VALUES (@token_id, @event_id, @owner, @used, @mint_price, @minted_tx, @used_tx, @used_at)`
    );
    for (const tk of fixtures.tickets) ticketStmt.run(tk);

    const listingStmt = db.prepare(
      forceReset
        ? `INSERT INTO listings (token_id, event_id, seller, price, active, listed_tx)
           VALUES (@token_id, @event_id, @seller, @price, @active, @listed_tx)
           ON CONFLICT(token_id) DO UPDATE SET
             event_id = excluded.event_id, seller = excluded.seller, price = excluded.price, active = excluded.active`
        : `INSERT OR IGNORE INTO listings (token_id, event_id, seller, price, active, listed_tx)
           VALUES (@token_id, @event_id, @seller, @price, @active, @listed_tx)`
    );
    for (const l of fixtures.listings) listingStmt.run(l);

    const txStmt = db.prepare(`
      INSERT OR IGNORE INTO transactions (
        tx_hash, log_index, event_name, event_id, token_id,
        from_addr, to_addr, amount_wei, royalty_wei, fee_wei, block_number
      ) VALUES (
        @tx_hash, @log_index, @event_name, @event_id, @token_id,
        @from_addr, @to_addr, @amount_wei, @royalty_wei, @fee_wei, @block_number
      )
    `);
    for (const tx of fixtures.transactions) txStmt.run(tx);

    if (forceReset) {
      db.prepare("DELETE FROM organiser_applications WHERE email = ?").run(
        DEMO_ACCOUNT.email
      );
      db.prepare("DELETE FROM account_tracked_events WHERE account_id = ?").run(
        accountId
      );
    }

    const appCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM organiser_applications WHERE email = ?")
      .get(DEMO_ACCOUNT.email)?.cnt;
    if (!appCount) {
      const appStmt = db.prepare(`
        INSERT INTO organiser_applications (
          wallet_address, name, email, organisation, event_description,
          status, reviewed_by, tx_hash, reviewed_at
        ) VALUES (
          @wallet_address, @name, @email, @organisation, @event_description,
          @status, @reviewed_by, @tx_hash, @reviewed_at
        )
      `);
      for (const app of fixtures.applications) appStmt.run(app);
    }

    const trackedCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM account_tracked_events WHERE account_id = ?")
      .get(accountId)?.cnt;
    if (!trackedCount || forceReset) {
      const trackStmt = db.prepare(`
        INSERT INTO account_tracked_events (account_id, event_id, note)
        VALUES (?, ?, ?)
        ON CONFLICT(account_id, event_id) DO UPDATE SET note = excluded.note
      `);
      for (const item of fixtures.trackedNotes) {
        trackStmt.run(accountId, item.event_id, item.note);
      }
    }
  })();
}

async function seedSupabase(fixtures, { forceReset = false } = {}) {
  if (!hasSupabaseConfig()) return null;

  const existingAccounts = await supabaseRest("accounts", {
    query: `email=eq.${encodeURIComponent(DEMO_ACCOUNT.email)}&select=id,email,full_name,wallet_address,created_at&limit=1`,
  });

  let account = existingAccounts?.[0] || null;
  if (!account) {
    const created = await supabaseRest("accounts", {
      method: "POST",
      prefer: "return=representation",
      body: {
        email: DEMO_ACCOUNT.email,
        full_name: DEMO_ACCOUNT.fullName,
        password_hash: hashPassword(DEMO_ACCOUNT.password),
        wallet_address: DEMO_ACCOUNT.walletAddress,
      },
    });
    account = created?.[0];
  } else if (forceReset) {
    const updated = await supabaseRest("accounts", {
      method: "PATCH",
      query: `id=eq.${encodeURIComponent(account.id)}`,
      prefer: "return=representation",
      body: {
        full_name: DEMO_ACCOUNT.fullName,
        password_hash: hashPassword(DEMO_ACCOUNT.password),
        wallet_address: DEMO_ACCOUNT.walletAddress,
        updated_at: new Date().toISOString(),
      },
    });
    account = updated?.[0] || account;
  }

  const conflictPrefer = forceReset
    ? "resolution=merge-duplicates"
    : "resolution=ignore-duplicates";

  await supabaseRest("events", {
    method: "POST",
    query: "on_conflict=event_id",
    prefer: conflictPrefer,
    body: fixtures.events,
  });

  await supabaseRest("tickets", {
    method: "POST",
    query: "on_conflict=token_id",
    prefer: conflictPrefer,
    body: fixtures.tickets,
  });

  await supabaseRest("listings", {
    method: "POST",
    query: "on_conflict=token_id",
    prefer: conflictPrefer,
    body: fixtures.listings,
  });

  await supabaseRest("transactions", {
    method: "POST",
    query: "on_conflict=tx_hash,log_index",
    prefer: "resolution=ignore-duplicates",
    body: fixtures.transactions,
  });

  if (forceReset) {
    await supabaseRest("organiser_applications", {
      method: "DELETE",
      query: `email=eq.${encodeURIComponent(DEMO_ACCOUNT.email)}`,
    }).catch(() => {});
  }

  const existingApps = await supabaseRest("organiser_applications", {
    query: `email=eq.${encodeURIComponent(DEMO_ACCOUNT.email)}&select=id&limit=1`,
  });
  if (!existingApps?.length) {
    await supabaseRest("organiser_applications", {
      method: "POST",
      body: fixtures.applications,
    });
  }

  if (account?.id) {
    if (forceReset) {
      await supabaseRest("account_tracked_events", {
        method: "DELETE",
        query: `account_id=eq.${encodeURIComponent(account.id)}`,
      }).catch(() => {});
    }

    const existingTracked = await supabaseRest("account_tracked_events", {
      query: `account_id=eq.${encodeURIComponent(account.id)}&select=id&limit=1`,
    });
    if (!existingTracked?.length || forceReset) {
      await supabaseRest("account_tracked_events", {
        method: "POST",
        query: "on_conflict=account_id,event_id",
        prefer: "resolution=merge-duplicates",
        body: fixtures.trackedNotes.map((item) => ({
          account_id: account.id,
          event_id: item.event_id,
          note: item.note,
        })),
      });
    }
  }

  return account;
}

let bootSeedPromise = null;

export async function seedDemoData({ forceReset = false } = {}) {
  const fixtures = buildDemoFixtures();
  seedSqlite(fixtures, { forceReset });
  let supabaseAccount = null;
  if (hasSupabaseConfig()) {
    supabaseAccount = await seedSupabase(fixtures, { forceReset });
  }
  return {
    account: supabaseAccount || {
      email: DEMO_ACCOUNT.email,
      full_name: DEMO_ACCOUNT.fullName,
      wallet_address: DEMO_ACCOUNT.walletAddress,
    },
  };
}

export function ensureDemoSeeded() {
  if (!bootSeedPromise) {
    bootSeedPromise = seedDemoData({ forceReset: false }).catch((err) => {
      bootSeedPromise = null;
      console.warn("Demo seed warning:", err?.message || err);
    });
  }
  return bootSeedPromise;
}
