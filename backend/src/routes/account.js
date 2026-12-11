import crypto from "node:crypto";
import express from "express";
import { ethers } from "ethers";
import { db } from "../db.js";
import { DEMO_ACCOUNT, ensureDemoSeeded, seedDemoData } from "../demo.js";
import {
  getSupabaseDiagnostics,
  hasSupabaseConfig,
  supabaseRest,
} from "../supabase.js";
import { createRateLimiter } from "./auth.js";

const SESSION_COOKIE = "tc_account_session";
const ACCOUNT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, expectedHex] = storedHash.split(":");
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function parseCookies(cookieHeader = "") {
  const out = {};
  for (const part of String(cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function isHttpsRequest(req) {
  return Boolean(
    req.secure ||
      String(req.headers["x-forwarded-proto"] || "")
        .split(",")[0]
        .trim() === "https"
  );
}

function setSessionCookie(req, res, token) {
  const maxAgeSec = Math.floor(ACCOUNT_SESSION_TTL_MS / 1000);
  const cookieAttrs = isHttpsRequest(req)
    ? "Path=/; HttpOnly; Secure; SameSite=None; Partitioned"
    : "Path=/; HttpOnly; SameSite=Lax";
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${cookieAttrs}; Max-Age=${maxAgeSec}`
  );
}

function clearSessionCookie(req, res) {
  const cookieAttrs = isHttpsRequest(req)
    ? "Path=/; HttpOnly; Secure; SameSite=None; Partitioned"
    : "Path=/; HttpOnly; SameSite=Lax";
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=; ${cookieAttrs}; Max-Age=0`
  );
}

function extractSessionToken(req) {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return { token: bearer, viaCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) {
    return { token: cookies[SESSION_COOKIE], viaCookie: true };
  }
  return { token: "", viaCookie: false };
}

function verifyMutationOrigin(req) {
  const customHeader = String(req.headers["x-requested-with"] || "").trim();
  if (customHeader === "XMLHttpRequest") {
    return true;
  }
  const origin = req.headers.origin;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  if (origin && host) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return false;
}

function formatAccountRow(row) {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    walletAddress: row.wallet_address || "",
    isDemo: String(row.email || "").toLowerCase() === DEMO_ACCOUNT.email,
    createdAt: row.created_at,
  };
}

const isServerlessRuntime = Boolean(
  process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME
);

function getDemoTokenSecret() {
  return (
    process.env.SESSION_SECRET ||
    process.env.CAPTCHA_SECRET ||
    "ticketchain-stateless-demo-key"
  );
}

function createStatelessDemoToken(expiresAt) {
  const payload = Buffer.from(
    JSON.stringify({ email: DEMO_ACCOUNT.email, exp: expiresAt })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getDemoTokenSecret())
    .update(payload)
    .digest("base64url");
  return `demo.${payload}.${sig}`;
}

function verifyStatelessDemoToken(token) {
  if (!String(token || "").startsWith("demo.")) return null;
  const parts = String(token).split(".");
  if (parts.length !== 3) return null;
  const [, payload, sig] = parts;
  const expected = crypto
    .createHmac("sha256", getDemoTokenSecret())
    .update(payload)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (
      parsed?.email !== DEMO_ACCOUNT.email ||
      !parsed?.exp ||
      Number(parsed.exp) < Date.now()
    ) {
      return null;
    }
    return { email: parsed.email, expiresAt: Number(parsed.exp) };
  } catch {
    return null;
  }
}

function assertAccountPersistenceReady({ allowDemoFallback = false } = {}) {
  if (allowDemoFallback) return;
  if (isServerlessRuntime && !hasSupabaseConfig()) {
    const diag = getSupabaseDiagnostics();
    const seenList = diag.detectedKeys.length
      ? ` Detected env keys: ${diag.detectedKeys.join(", ")}.`
      : " Detected SUPABASE env keys in this Vercel runtime: none.";
    let msg;
    if (!diag.hasUrl && !diag.hasKey) {
      msg =
        `Supabase environment variables are not present in this live Vercel deployment yet.${seenList} Verify you added SUPABASE_URL and SUPABASE_SECRET_KEY to THIS exact Vercel project (Production & Preview) and clicked Redeploy.`;
    } else if (!diag.hasUrl) {
      msg =
        `SUPABASE_URL is missing in this live deployment.${seenList} Add SUPABASE_URL in Vercel Environment Variables and Redeploy.`;
    } else if (!diag.validUrl) {
      msg =
        `SUPABASE_URL in this live deployment is not a valid https:// URL.${seenList} Fix it in Vercel Environment Variables and Redeploy.`;
    } else {
      msg =
        `SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) is missing in this live deployment.${seenList} Note: SUPABASE_PUBLISHABLE_KEY alone cannot replace SUPABASE_SECRET_KEY. Add SUPABASE_SECRET_KEY in Vercel Environment Variables and Redeploy.`;
    }
    const err = new Error(msg);
    err.status = 503;
    throw err;
  }
}

const accountStore = {
  async findByEmail(email, opts = {}) {
    assertAccountPersistenceReady(opts);
    if (hasSupabaseConfig()) {
      const rows = await supabaseRest("accounts", {
        query: `email=eq.${encodeURIComponent(email)}&select=id,email,full_name,password_hash,wallet_address,created_at&limit=1`,
      });
      return rows?.[0] || null;
    }
    return db
      .prepare(
        "SELECT id, email, full_name, password_hash, wallet_address, created_at FROM accounts WHERE email = ?"
      )
      .get(email);
  },

  async createAccountAndSession({ email, fullName, passwordHash, walletAddress, token, expiresAt }) {
    if (hasSupabaseConfig()) {
      const created = await supabaseRest("accounts", {
        method: "POST",
        prefer: "return=representation",
        body: {
          email,
          full_name: fullName,
          password_hash: passwordHash,
          wallet_address: walletAddress,
        },
      });
      const account = created?.[0];
      await supabaseRest("account_sessions", {
        method: "POST",
        body: {
          token,
          account_id: account.id,
          expires_at: expiresAt,
        },
      });
      return account;
    }

    let createdAccount;
    db.transaction(() => {
      const info = db
        .prepare(`
          INSERT INTO accounts (email, full_name, password_hash, wallet_address)
          VALUES (?, ?, ?, ?)
        `)
        .run(email, fullName, passwordHash, walletAddress);
      const accountId = Number(info.lastInsertRowid);

      db.prepare(`
        INSERT INTO account_sessions (token, account_id, expires_at)
        VALUES (?, ?, ?)
      `).run(token, accountId, expiresAt);

      createdAccount = db
        .prepare("SELECT id, email, full_name, wallet_address, created_at FROM accounts WHERE id = ?")
        .get(accountId);
    })();
    return createdAccount;
  },

  async createSession({ accountId, token, expiresAt }) {
    if (hasSupabaseConfig()) {
      await supabaseRest("account_sessions", {
        method: "DELETE",
        query: `account_id=eq.${encodeURIComponent(accountId)}&expires_at=lt.${Date.now()}`,
      }).catch(() => {});
      await supabaseRest("account_sessions", {
        method: "POST",
        body: {
          token,
          account_id: accountId,
          expires_at: expiresAt,
        },
      });
      return;
    }

    db.transaction(() => {
      db.prepare("DELETE FROM account_sessions WHERE account_id = ? AND expires_at < ?").run(
        accountId,
        Date.now()
      );
      db.prepare(`
        INSERT INTO account_sessions (token, account_id, expires_at)
        VALUES (?, ?, ?)
      `).run(token, accountId, expiresAt);
    })();
  },

  async findSessionWithAccount(token) {
    if (hasSupabaseConfig()) {
      const sessions = await supabaseRest("account_sessions", {
        query: `token=eq.${encodeURIComponent(token)}&select=token,account_id,expires_at&limit=1`,
      });
      const session = sessions?.[0];
      if (!session) return null;
      const accounts = await supabaseRest("accounts", {
        query: `id=eq.${encodeURIComponent(session.account_id)}&select=id,email,full_name,wallet_address,created_at&limit=1`,
      });
      const account = accounts?.[0];
      if (!account) return null;
      return {
        token: session.token,
        expires_at: session.expires_at,
        ...account,
      };
    }

    const row = db
      .prepare(`
        SELECT
          s.token,
          s.expires_at,
          a.id,
          a.email,
          a.full_name,
          a.wallet_address,
          a.created_at
        FROM account_sessions s
        JOIN accounts a ON a.id = s.account_id
        WHERE s.token = ?
      `)
      .get(token);
    if (row) return row;

    const statelessDemo = verifyStatelessDemoToken(token);
    if (statelessDemo) {
      await ensureDemoSeeded();
      const demoAcc = db
        .prepare(
          "SELECT id, email, full_name, wallet_address, created_at FROM accounts WHERE email = ?"
        )
        .get(DEMO_ACCOUNT.email);
      if (demoAcc) {
        return {
          token,
          expires_at: statelessDemo.expiresAt,
          ...demoAcc,
        };
      }
    }
    return null;
  },

  async deleteSession(token) {
    if (hasSupabaseConfig()) {
      await supabaseRest("account_sessions", {
        method: "DELETE",
        query: `token=eq.${encodeURIComponent(token)}`,
      }).catch(() => {});
      return;
    }
    db.prepare("DELETE FROM account_sessions WHERE token = ?").run(token);
  },

  async updateWallet(accountId, walletAddress) {
    if (hasSupabaseConfig()) {
      const updated = await supabaseRest("accounts", {
        method: "PATCH",
        query: `id=eq.${encodeURIComponent(accountId)}`,
        prefer: "return=representation",
        body: {
          wallet_address: walletAddress,
          updated_at: new Date().toISOString(),
        },
      });
      return updated?.[0];
    }

    db.prepare(`
      UPDATE accounts
      SET wallet_address = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(walletAddress, accountId);

    return db
      .prepare("SELECT id, email, full_name, wallet_address, created_at FROM accounts WHERE id = ?")
      .get(accountId);
  },

  async listTrackedEventRefs(accountId) {
    if (hasSupabaseConfig()) {
      return (
        (await supabaseRest("account_tracked_events", {
          query: `account_id=eq.${encodeURIComponent(accountId)}&select=event_id,note,created_at&order=id.desc`,
        })) || []
      );
    }
    return db
      .prepare(
        "SELECT event_id, note, created_at FROM account_tracked_events WHERE account_id = ? ORDER BY id DESC"
      )
      .all(accountId);
  },

  async upsertTrackedEvent(accountId, eventId, note) {
    if (hasSupabaseConfig()) {
      await supabaseRest("account_tracked_events", {
        method: "POST",
        query: "on_conflict=account_id,event_id",
        prefer: "resolution=merge-duplicates",
        body: {
          account_id: accountId,
          event_id: eventId,
          note,
        },
      });
      return;
    }
    db.prepare(`
      INSERT INTO account_tracked_events (account_id, event_id, note)
      VALUES (?, ?, ?)
      ON CONFLICT(account_id, event_id) DO UPDATE SET
        note = excluded.note
    `).run(accountId, eventId, note);
  },

  async deleteTrackedEvent(accountId, eventId) {
    if (hasSupabaseConfig()) {
      await supabaseRest("account_tracked_events", {
        method: "DELETE",
        query: `account_id=eq.${encodeURIComponent(accountId)}&event_id=eq.${encodeURIComponent(eventId)}`,
      });
      return;
    }
    db.prepare(
      "DELETE FROM account_tracked_events WHERE account_id = ? AND event_id = ?"
    ).run(accountId, eventId);
  },
};

export async function requireAccountAuth(req, res, next) {
  try {
    const { token, viaCookie } = extractSessionToken(req);
    if (!token) {
      return res.status(401).json({ error: "Account login required" });
    }
    if (
      viaCookie &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(req.method.toUpperCase()) &&
      !verifyMutationOrigin(req)
    ) {
      return res.status(403).json({ error: "Invalid request origin" });
    }

    const row = await accountStore.findSessionWithAccount(token);
    if (!row || Number(row.expires_at) < Date.now()) {
      if (row?.token) {
        await accountStore.deleteSession(row.token);
      }
      return res.status(401).json({ error: "Account session expired. Please log in again." });
    }

    req.account = {
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      walletAddress: row.wallet_address || "",
      isDemo: String(row.email || "").toLowerCase() === DEMO_ACCOUNT.email,
      createdAt: row.created_at,
    };
    req.accountToken = row.token;
    return next();
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Authentication check failed" });
  }
}

function buildEnrichedEvent(row, txList, activeListingCounts) {
  const sold = Number(row.sold || 0);
  const supply = Number(row.supply || 0);

  let primaryRevenueWei = 0n;
  let royaltyEarnedWei = 0n;
  let resaleCount = 0;
  for (const tx of txList) {
    if (tx.event_name === "TicketMinted") {
      primaryRevenueWei += BigInt(tx.amount_wei || "0");
    } else if (tx.event_name === "Sold") {
      royaltyEarnedWei += BigInt(tx.royalty_wei || "0");
      resaleCount += 1;
    }
  }

  const maxResalePrice =
    (BigInt(row.face_price) * BigInt(row.max_resale_bps)) / 10000n;

  return {
    eventId: row.event_id,
    organiser: row.organiser,
    name: row.name,
    venue: row.venue || "",
    eventDate: row.event_date,
    resaleDeadline: row.resale_deadline,
    facePrice: row.face_price,
    maxResalePrice: maxResalePrice.toString(),
    supply,
    sold,
    remaining: Math.max(0, supply - sold),
    maxResaleBps: row.max_resale_bps,
    royaltyBps: row.royalty_bps,
    maxPerWallet: row.max_per_wallet,
    active: Boolean(row.active),
    imageUrl: row.image_url || "",
    activeListings: activeListingCounts.get(Number(row.event_id)) || 0,
    resaleCount,
    primaryRevenueWei: primaryRevenueWei.toString(),
    royaltyEarnedWei: royaltyEarnedWei.toString(),
  };
}

async function enrichEventsBatch(rows) {
  if (!rows.length) return [];
  const eventIds = [...new Set(rows.map((r) => Number(r.event_id)).filter((id) => id > 0))];
  const txByEvent = new Map();
  const activeListingCounts = new Map();

  if (eventIds.length > 0) {
    let txRows = [];
    let listingRows = [];
    if (hasSupabaseConfig()) {
      const idList = eventIds.join(",");
      txRows =
        (await supabaseRest("transactions", {
          query: `event_id=in.(${idList})&event_name=in.(TicketMinted,Sold)&select=event_id,event_name,amount_wei,royalty_wei`,
        })) || [];
      listingRows =
        (await supabaseRest("listings", {
          query: `event_id=in.(${idList})&active=eq.1&select=event_id`,
        })) || [];
    } else {
      const placeholders = eventIds.map(() => "?").join(", ");
      txRows = db
        .prepare(
          `SELECT event_id, event_name, amount_wei, royalty_wei FROM transactions WHERE event_id IN (${placeholders}) AND event_name IN ('TicketMinted', 'Sold')`
        )
        .all(...eventIds);
      listingRows = db
        .prepare(
          `SELECT event_id FROM listings WHERE event_id IN (${placeholders}) AND active = 1`
        )
        .all(...eventIds);
    }

    for (const tx of txRows) {
      const id = Number(tx.event_id);
      if (!txByEvent.has(id)) txByEvent.set(id, []);
      txByEvent.get(id).push(tx);
    }
    for (const row of listingRows) {
      const id = Number(row.event_id);
      activeListingCounts.set(id, (activeListingCounts.get(id) || 0) + 1);
    }
  }

  return rows.map((row) =>
    buildEnrichedEvent(row, txByEvent.get(Number(row.event_id)) || [], activeListingCounts)
  );
}

async function loadDashboardData(account) {
  const wallet = account.walletAddress ? account.walletAddress.toLowerCase() : "";
  const trackedRefs = await accountStore.listTrackedEventRefs(account.id);
  const trackedIds = [...new Set(trackedRefs.map((r) => Number(r.event_id)).filter((id) => id > 0))];

  if (hasSupabaseConfig()) {
    const createdRows = wallet
      ? (await supabaseRest("events", {
          query: `organiser=eq.${encodeURIComponent(wallet)}&order=event_date.asc,event_id.desc`,
        })) || []
      : [];

    const trackedEventRows = trackedIds.length
      ? (await supabaseRest("events", {
          query: `event_id=in.(${trackedIds.join(",")})`,
        })) || []
      : [];

    const enrichedAll = await enrichEventsBatch([...createdRows, ...trackedEventRows]);
    const enrichedMap = new Map(enrichedAll.map((ev) => [Number(ev.eventId), ev]));

    const createdEvents = createdRows
      .map((r) => enrichedMap.get(Number(r.event_id)))
      .filter(Boolean);
    const trackedEvents = trackedRefs
      .map((ref) => {
        const ev = enrichedMap.get(Number(ref.event_id));
        if (!ev) return null;
        return {
          ...ev,
          note: ref.note || "",
          trackedAt: ref.created_at,
        };
      })
      .filter(Boolean);

    const ticketRows = wallet
      ? (await supabaseRest("tickets", {
          query: `owner=eq.${encodeURIComponent(wallet)}&select=token_id,event_id,used,mint_price&order=token_id.desc`,
        })) || []
      : [];

    const sellerListingRows = wallet
      ? (await supabaseRest("listings", {
          query: `seller=eq.${encodeURIComponent(wallet)}&active=eq.1&select=token_id,event_id,price,updated_at&order=updated_at.desc`,
        })) || []
      : [];

    const ticketIds = ticketRows.map((t) => Number(t.token_id)).filter((id) => id > 0);
    const ticketListings = ticketIds.length
      ? (await supabaseRest("listings", {
          query: `token_id=in.(${ticketIds.join(",")})&select=token_id,active,price`,
        })) || []
      : [];
    const listingByToken = new Map(ticketListings.map((l) => [Number(l.token_id), l]));

    const lookupEventIds = [
      ...new Set([
        ...ticketRows.map((t) => Number(t.event_id)),
        ...sellerListingRows.map((l) => Number(l.event_id)),
      ].filter((id) => id > 0)),
    ];
    const lookupEvents = lookupEventIds.length
      ? (await supabaseRest("events", {
          query: `event_id=in.(${lookupEventIds.join(",")})&select=event_id,name,event_date,venue`,
        })) || []
      : [];
    const eventMetaMap = new Map(lookupEvents.map((e) => [Number(e.event_id), e]));

    const ownedTickets = ticketRows.map((r) => {
      const ev = eventMetaMap.get(Number(r.event_id)) || {};
      const listing = listingByToken.get(Number(r.token_id));
      const listingActive = Boolean(listing?.active);
      return {
        tokenId: r.token_id,
        eventId: r.event_id,
        eventName: ev.name || `Event #${r.event_id}`,
        eventDate: ev.event_date || 0,
        venue: ev.venue || "",
        mintPrice: r.mint_price,
        status: r.used ? "used" : listingActive ? "listed" : "valid",
        listingPrice: listingActive ? listing.price : null,
      };
    });

    const activeListings = sellerListingRows.map((r) => {
      const ev = eventMetaMap.get(Number(r.event_id)) || {};
      return {
        tokenId: r.token_id,
        eventId: r.event_id,
        eventName: ev.name || `Event #${r.event_id}`,
        eventDate: ev.event_date || 0,
        price: r.price,
        updatedAt: r.updated_at,
      };
    });

    const relevantEventIds = [
      ...new Set([
        ...createdEvents.map((e) => Number(e.eventId)),
        ...trackedEvents.map((e) => Number(e.eventId)),
      ].filter((id) => id > 0)),
    ];

    let recentTransactions = [];
    if (wallet || relevantEventIds.length > 0) {
      const orParts = [];
      if (wallet) {
        orParts.push(`from_addr.eq.${wallet}`, `to_addr.eq.${wallet}`);
      }
      if (relevantEventIds.length > 0) {
        orParts.push(`event_id.in.(${relevantEventIds.join(",")})`);
      }
      recentTransactions =
        (await supabaseRest("transactions", {
          query: `or=(${orParts.join(",")})&select=tx_hash,event_name,event_id,token_id,from_addr,to_addr,amount_wei,royalty_wei,fee_wei,block_number,created_at&order=id.desc&limit=50`,
        })) || [];
    }

    const emailNormalized = account.email.trim().toLowerCase();
    const appRows =
      (await supabaseRest("organiser_applications", {
        query: wallet
          ? `or=(email.ilike.${encodeURIComponent(emailNormalized)},wallet_address.eq.${encodeURIComponent(wallet)})&select=id,wallet_address,organisation,event_description,status,tx_hash,created_at,reviewed_at&order=id.desc`
          : `email=ilike.${encodeURIComponent(emailNormalized)}&select=id,wallet_address,organisation,event_description,status,tx_hash,created_at,reviewed_at&order=id.desc`,
      })) || [];

    const availableRows =
      (await supabaseRest("events", {
        query:
          "select=event_id,name,venue,event_date,face_price,supply,sold&order=event_date.asc,event_id.desc&limit=100",
      })) || [];
    const availableEvents = availableRows.map((r) => ({
      eventId: r.event_id,
      name: r.name,
      venue: r.venue || "",
      eventDate: r.event_date,
      facePrice: r.face_price,
      supply: r.supply,
      sold: r.sold,
    }));

    return {
      createdEvents,
      trackedEvents,
      ownedTickets,
      activeListings,
      recentTransactions,
      applications: appRows,
      availableEvents,
    };
  }

  const createdRows = wallet
    ? db
        .prepare(
          "SELECT * FROM events WHERE organiser = ? ORDER BY event_date ASC, event_id DESC"
        )
        .all(wallet)
    : [];

  let trackedRows = [];
  if (trackedIds.length > 0) {
    const placeholders = trackedIds.map(() => "?").join(", ");
    trackedRows = db
      .prepare(`SELECT * FROM events WHERE event_id IN (${placeholders})`)
      .all(...trackedIds);
  }

  const enrichedAll = await enrichEventsBatch([...createdRows, ...trackedRows]);
  const enrichedMap = new Map(enrichedAll.map((ev) => [Number(ev.eventId), ev]));

  const createdEvents = createdRows
    .map((r) => enrichedMap.get(Number(r.event_id)))
    .filter(Boolean);
  const trackedEvents = trackedRefs
    .map((ref) => {
      const ev = enrichedMap.get(Number(ref.event_id));
      if (!ev) return null;
      return {
        ...ev,
        note: ref.note || "",
        trackedAt: ref.created_at,
      };
    })
    .filter(Boolean);

  const ownedTickets = wallet
    ? db
        .prepare(`
          SELECT
            t.token_id,
            t.event_id,
            t.used,
            t.mint_price,
            e.name AS event_name,
            e.event_date,
            e.venue,
            l.active AS listing_active,
            l.price AS listing_price
          FROM tickets t
          JOIN events e ON e.event_id = t.event_id
          LEFT JOIN listings l ON l.token_id = t.token_id
          WHERE t.owner = ?
          ORDER BY t.token_id DESC
        `)
        .all(wallet)
        .map((r) => ({
          tokenId: r.token_id,
          eventId: r.event_id,
          eventName: r.event_name,
          eventDate: r.event_date,
          venue: r.venue || "",
          mintPrice: r.mint_price,
          status: r.used ? "used" : r.listing_active ? "listed" : "valid",
          listingPrice: r.listing_active ? r.listing_price : null,
        }))
    : [];

  const activeListings = wallet
    ? db
        .prepare(`
          SELECT
            l.token_id,
            l.event_id,
            l.price,
            l.updated_at,
            e.name AS event_name,
            e.event_date
          FROM listings l
          JOIN events e ON e.event_id = l.event_id
          WHERE l.seller = ? AND l.active = 1
          ORDER BY l.updated_at DESC
        `)
        .all(wallet)
        .map((r) => ({
          tokenId: r.token_id,
          eventId: r.event_id,
          eventName: r.event_name,
          eventDate: r.event_date,
          price: r.price,
          updatedAt: r.updated_at,
        }))
    : [];

  const relevantEventIds = [
    ...new Set([
      ...createdEvents.map((e) => Number(e.eventId)),
      ...trackedEvents.map((e) => Number(e.eventId)),
    ].filter((id) => id > 0)),
  ];

  let recentTransactions = [];
  if (wallet || relevantEventIds.length > 0) {
    const clauses = [];
    const params = [];
    if (wallet) {
      clauses.push("from_addr = ? OR to_addr = ?");
      params.push(wallet, wallet);
    }
    if (relevantEventIds.length > 0) {
      const placeholders = relevantEventIds.map(() => "?").join(", ");
      clauses.push(`event_id IN (${placeholders})`);
      params.push(...relevantEventIds);
    }
    recentTransactions = db
      .prepare(
        `SELECT tx_hash, event_name, event_id, token_id, from_addr, to_addr, amount_wei, royalty_wei, fee_wei, block_number, created_at
         FROM transactions
         WHERE ${clauses.join(" OR ")}
         ORDER BY id DESC
         LIMIT 50`
      )
      .all(...params);
  }

  const applications = db
    .prepare(
      wallet
        ? "SELECT id, wallet_address, organisation, event_description, status, tx_hash, created_at, reviewed_at FROM organiser_applications WHERE LOWER(email) = ? OR wallet_address = ? ORDER BY id DESC"
        : "SELECT id, wallet_address, organisation, event_description, status, tx_hash, created_at, reviewed_at FROM organiser_applications WHERE LOWER(email) = ? ORDER BY id DESC"
    )
    .all(...(wallet ? [account.email.toLowerCase(), wallet] : [account.email.toLowerCase()]));

  const availableEvents = db
    .prepare(
      "SELECT event_id AS eventId, name, venue, event_date AS eventDate, face_price AS facePrice, supply, sold FROM events ORDER BY event_date ASC, event_id DESC LIMIT 100"
    )
    .all();

  return {
    createdEvents,
    trackedEvents,
    ownedTickets,
    activeListings,
    recentTransactions,
    applications,
    availableEvents,
  };
}

async function findEventSummary(eventId) {
  if (hasSupabaseConfig()) {
    const rows = await supabaseRest("events", {
      query: `event_id=eq.${encodeURIComponent(eventId)}&select=event_id,name&limit=1`,
    });
    return rows?.[0] || null;
  }
  return db
    .prepare("SELECT event_id, name FROM events WHERE event_id = ?")
    .get(eventId);
}

export function createAccountRouter() {
  const router = express.Router();
  const authLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });

  router.post("/register", authLimiter, async (req, res) => {
    try {
      const fullName = String(req.body?.fullName || "").trim();
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      const rawWallet = String(req.body?.walletAddress || "").trim();

      if (fullName.length < 2 || fullName.length > 100) {
        return res.status(400).json({ error: "Full name must be between 2 and 100 characters" });
      }
      if (!/^[^\s@,()]+@[^\s@,()]+\.[^\s@,()]+$/.test(email) || email.length > 160) {
        return res.status(400).json({ error: "Enter a valid email address" });
      }
      if (password.length < 8 || password.length > 128) {
        return res.status(400).json({ error: "Password must be 8 to 128 characters" });
      }

      let walletAddress = "";
      if (rawWallet) {
        if (!ethers.isAddress(rawWallet)) {
          return res.status(400).json({ error: "Invalid EVM wallet address format" });
        }
        walletAddress = rawWallet.toLowerCase();
      }

      const existing = await accountStore.findByEmail(email);
      if (existing) {
        return res.status(409).json({
          error: "An account with this email already exists. Please log in instead.",
        });
      }

      const passwordHash = hashPassword(password);
      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = Date.now() + ACCOUNT_SESSION_TTL_MS;

      const createdAccount = await accountStore.createAccountAndSession({
        email,
        fullName,
        passwordHash,
        walletAddress,
        token,
        expiresAt,
      });

      setSessionCookie(req, res, token);
      return res.status(201).json({
        account: formatAccountRow(createdAccount),
        token,
        expiresAt,
      });
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || "Registration failed" });
    }
  });

  router.post("/login", authLimiter, async (req, res) => {
    try {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");

      if (!email || !password) {
        return res.status(400).json({ error: "Email and password are required" });
      }

      const isDemoEmail = email === DEMO_ACCOUNT.email;
      if (isDemoEmail) {
        await ensureDemoSeeded();
      }
      const account = await accountStore.findByEmail(email, {
        allowDemoFallback: isDemoEmail,
      });
      if (!account || !verifyPassword(password, account.password_hash)) {
        return res.status(401).json({ error: "Invalid email or password" });
      }

      const expiresAt = Date.now() + ACCOUNT_SESSION_TTL_MS;
      const token =
        !hasSupabaseConfig() && isDemoEmail
          ? createStatelessDemoToken(expiresAt)
          : crypto.randomBytes(32).toString("hex");
      await accountStore.createSession({
        accountId: account.id,
        token,
        expiresAt,
      });

      setSessionCookie(req, res, token);
      return res.json({
        account: formatAccountRow(account),
        token,
        expiresAt,
      });
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || "Login failed" });
    }
  });

  router.post("/demo", authLimiter, async (req, res) => {
    try {
      await ensureDemoSeeded();
      let account = await accountStore.findByEmail(DEMO_ACCOUNT.email, {
        allowDemoFallback: true,
      });
      if (!account) {
        await seedDemoData({ forceReset: false });
        account = await accountStore.findByEmail(DEMO_ACCOUNT.email, {
          allowDemoFallback: true,
        });
      }
      if (!account) {
        return res.status(503).json({ error: "Demo account is not available." });
      }

      const expiresAt = Date.now() + ACCOUNT_SESSION_TTL_MS;
      const token = !hasSupabaseConfig()
        ? createStatelessDemoToken(expiresAt)
        : crypto.randomBytes(32).toString("hex");
      await accountStore.createSession({
        accountId: account.id,
        token,
        expiresAt,
      });

      setSessionCookie(req, res, token);
      return res.json({
        account: formatAccountRow(account),
        token,
        expiresAt,
      });
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || "Demo sign-in failed" });
    }
  });

  router.post("/demo/reset", requireAccountAuth, async (req, res) => {
    try {
      if (!req.account?.isDemo) {
        return res.status(403).json({ error: "Demo reset is only available inside the Demo Account." });
      }
      await seedDemoData({ forceReset: true });
      return res.json({ ok: true });
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || "Failed to reset demo data" });
    }
  });

  router.post("/logout", async (req, res) => {
    const { token, viaCookie } = extractSessionToken(req);
    if (viaCookie && !verifyMutationOrigin(req)) {
      return res.status(403).json({ error: "Invalid request origin" });
    }
    if (token) {
      await accountStore.deleteSession(token);
    }
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  });

  router.get("/session", async (req, res) => {
    const database = hasSupabaseConfig() ? "supabase" : "sqlite";
    try {
      const { token } = extractSessionToken(req);
      if (!token) {
        return res.json({ authenticated: false, account: null, database });
      }
      const row = await accountStore.findSessionWithAccount(token);
      if (!row || Number(row.expires_at) < Date.now()) {
        if (row?.token) {
          await accountStore.deleteSession(row.token);
        }
        return res.json({ authenticated: false, account: null, database });
      }
      const account = formatAccountRow(row);
      const trackedRefs = await accountStore.listTrackedEventRefs(account.id);
      return res.json({
        authenticated: true,
        account,
        trackedEventIds: trackedRefs.map((r) => Number(r.event_id)),
        database,
      });
    } catch {
      return res.json({ authenticated: false, account: null, database });
    }
  });

  router.get("/me", requireAccountAuth, async (req, res) => {
    try {
      const trackedRefs = await accountStore.listTrackedEventRefs(req.account.id);
      return res.json({
        account: req.account,
        trackedEventIds: trackedRefs.map((r) => Number(r.event_id)),
      });
    } catch (err) {
      return res.status(500).json({ error: err?.message || "Failed to load account" });
    }
  });

  router.post("/wallet", requireAccountAuth, async (req, res) => {
    try {
      const rawWallet = String(req.body?.walletAddress || "").trim();
      let walletAddress = "";
      if (rawWallet) {
        if (!ethers.isAddress(rawWallet)) {
          return res.status(400).json({ error: "Valid EVM wallet address is required" });
        }
        walletAddress = rawWallet.toLowerCase();
      }

      const updated = await accountStore.updateWallet(req.account.id, walletAddress);
      return res.json({ account: formatAccountRow(updated) });
    } catch (err) {
      return res.status(500).json({ error: err?.message || "Failed to update wallet" });
    }
  });

  router.get("/dashboard", requireAccountAuth, async (req, res) => {
    try {
      const account = req.account;
      const data = await loadDashboardData(account);

      let totalPrimaryRevenueWei = 0n;
      let totalRoyaltyEarnedWei = 0n;
      for (const ev of data.createdEvents) {
        totalPrimaryRevenueWei += BigInt(ev.primaryRevenueWei || "0");
        totalRoyaltyEarnedWei += BigInt(ev.royaltyEarnedWei || "0");
      }

      return res.json({
        account,
        summary: {
          createdEventsCount: data.createdEvents.length,
          totalPrimaryRevenueWei: totalPrimaryRevenueWei.toString(),
          totalRoyaltyEarnedWei: totalRoyaltyEarnedWei.toString(),
          ownedTicketsCount: data.ownedTickets.length,
          activeListingsCount: data.activeListings.length,
          trackedEventsCount: data.trackedEvents.length,
        },
        ...data,
      });
    } catch (err) {
      return res.status(500).json({ error: err?.message || "Failed to load account dashboard" });
    }
  });

  router.post("/tracked-events", requireAccountAuth, async (req, res) => {
    try {
      const eventId = Number(req.body?.eventId);
      const note = String(req.body?.note || "").trim().slice(0, 300);

      if (!Number.isInteger(eventId) || eventId <= 0) {
        return res.status(400).json({ error: "Valid eventId is required" });
      }

      const ev = await findEventSummary(eventId);
      if (!ev) {
        return res.status(404).json({ error: "Event not found" });
      }

      await accountStore.upsertTrackedEvent(req.account.id, eventId, note);

      return res.status(201).json({
        tracked: true,
        eventId,
        eventName: ev.name,
        note,
      });
    } catch (err) {
      return res.status(500).json({ error: err?.message || "Failed to track event" });
    }
  });

  router.delete("/tracked-events/:eventId", requireAccountAuth, async (req, res) => {
    try {
      const eventId = Number(req.params.eventId);
      if (!Number.isInteger(eventId) || eventId <= 0) {
        return res.status(400).json({ error: "Invalid eventId" });
      }

      await accountStore.deleteTrackedEvent(req.account.id, eventId);

      return res.json({ tracked: false, eventId });
    } catch (err) {
      return res.status(500).json({ error: err?.message || "Failed to untrack event" });
    }
  });

  return router;
}
