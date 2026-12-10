import crypto from "node:crypto";
import express from "express";
import { ethers } from "ethers";
import { config, loadContractsConfig } from "../config.js";
import { db } from "../db.js";
import { ensureDemoSeeded } from "../demo.js";
import { createRateLimiter, requireAuth } from "./auth.js";

const CAPTCHA_SECRET =
  process.env.CAPTCHA_SECRET || crypto.randomBytes(32).toString("hex");
const CAPTCHA_TTL_MS = 5 * 60 * 1000;
const RESERVATION_TTL_MS = 120 * 1000;

function signCaptchaChallenge(challengeId, expectedAnswer, expiresAt) {
  return crypto
    .createHmac("sha256", CAPTCHA_SECRET)
    .update(`${challengeId}:${expectedAnswer}:${expiresAt}`)
    .digest("hex");
}

function verifyBuiltInCaptcha(captchaPayload) {
  const challengeId = String(captchaPayload?.challengeId || "").trim();
  const answer = String(captchaPayload?.answer || "").trim();
  const expiresAt = Number(captchaPayload?.expiresAt || 0);
  const signature = String(captchaPayload?.signature || "").trim();

  if (!challengeId || !answer || !expiresAt || !signature) {
    return { ok: false, error: "Complete the CAPTCHA check before purchasing." };
  }
  if (expiresAt < Date.now()) {
    return { ok: false, error: "CAPTCHA expired. Refresh and try again." };
  }

  const expectedSig = signCaptchaChallenge(challengeId, answer, expiresAt);
  const sigBuf = Buffer.from(signature, "utf8");
  const expBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, error: "Incorrect CAPTCHA answer." };
  }

  const alreadyUsed = db
    .prepare("SELECT challenge_id FROM used_captchas WHERE challenge_id = ?")
    .get(challengeId);
  if (alreadyUsed) {
    return { ok: false, error: "CAPTCHA challenge already used. Refresh it." };
  }

  db.prepare(
    "INSERT INTO used_captchas (challenge_id, expires_at) VALUES (?, ?)"
  ).run(challengeId, expiresAt);
  db.prepare("DELETE FROM used_captchas WHERE expires_at < ?").run(Date.now());
  return { ok: true };
}

async function verifyExternalCaptcha(token, remoteIp) {
  const url = process.env.CAPTCHA_VERIFY_URL || "";
  if (!url) {
    return { ok: false, error: "External CAPTCHA_VERIFY_URL is not configured." };
  }
  const body = new URLSearchParams({
    secret: process.env.CAPTCHA_SECRET || "",
    response: String(token || ""),
    remoteip: String(remoteIp || ""),
  });
  const res = await fetch(url, {
    method: "POST",
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!data.success) {
    return { ok: false, error: "External CAPTCHA verification failed." };
  }
  return { ok: true };
}

export function createTicketsRouter() {
  const router = express.Router();
  const purchaseLimiter = createRateLimiter({ windowMs: 60_000, max: 15 });

  router.get("/", async (req, res) => {
    try {
      await ensureDemoSeeded();
      const rawOwner = String(req.query.owner || "").trim();
      if (!ethers.isAddress(rawOwner)) {
        return res.status(400).json({ error: "Valid owner address is required" });
      }

      const owner = rawOwner.toLowerCase();
      const rows = db
        .prepare(`
          SELECT
            t.token_id,
            t.event_id,
            t.owner,
            t.used,
            t.mint_price,
            t.minted_tx,
            t.used_tx,
            e.name AS event_name,
            e.event_date,
            e.resale_deadline,
            e.face_price,
            e.max_resale_bps,
            e.royalty_bps,
            e.image_url,
            e.venue,
            l.active AS listing_active,
            l.price AS listing_price
          FROM tickets t
          JOIN events e ON e.event_id = t.event_id
          LEFT JOIN listings l ON l.token_id = t.token_id
          WHERE t.owner = ?
          ORDER BY t.token_id DESC
        `)
        .all(owner);

      const tickets = rows.map((row) => {
        const maxResalePrice =
          (BigInt(row.face_price) * BigInt(row.max_resale_bps)) / 10000n;
        let status = "valid";
        if (row.used) {
          status = "used";
        } else if (row.listing_active) {
          status = "listed";
        }

        return {
          tokenId: row.token_id,
          eventId: row.event_id,
          owner: row.owner,
          used: Boolean(row.used),
          listed: Boolean(row.listing_active),
          listingPrice: row.listing_active ? row.listing_price : null,
          status,
          mintPrice: row.mint_price,
          eventName: row.event_name,
          eventDate: row.event_date,
          resaleDeadline: row.resale_deadline,
          facePrice: row.face_price,
          maxResaleBps: row.max_resale_bps,
          maxResalePrice: maxResalePrice.toString(),
          royaltyBps: row.royalty_bps,
          imageUrl: row.image_url || "",
          venue: row.venue || "",
        };
      });

      return res.json({ tickets });
    } catch (err) {
      console.error("Failed to list tickets:", err);
      return res.status(500).json({ error: err?.message || "Failed to load tickets" });
    }
  });

  router.get("/captcha", purchaseLimiter, (_req, res) => {
    if (process.env.CAPTCHA_SECRET && process.env.CAPTCHA_VERIFY_URL) {
      return res.json({
        mode: "external",
        siteKey: process.env.CAPTCHA_SITE_KEY || "",
      });
    }

    const a = crypto.randomInt(2, 12);
    const b = crypto.randomInt(2, 12);
    const challengeId = crypto.randomUUID();
    const expiresAt = Date.now() + CAPTCHA_TTL_MS;
    const signature = signCaptchaChallenge(challengeId, String(a + b), expiresAt);

    return res.json({
      mode: "challenge",
      challengeId,
      prompt: `Human check: What is ${a} + ${b}?`,
      expiresAt,
      signature,
    });
  });

  router.post("/purchase-check", requireAuth, purchaseLimiter, async (req, res) => {
    try {
      const user = req.userRecord;
      if (!user?.verified || !user?.contact_value) {
        return res.status(403).json({
          error: "Email or phone verification is required before purchasing.",
        });
      }

      const eventId = Number(req.body?.eventId);
      const quantity = Number(req.body?.quantity);
      if (
        !Number.isInteger(eventId) ||
        eventId <= 0 ||
        !Number.isInteger(quantity) ||
        quantity <= 0
      ) {
        return res.status(400).json({ error: "Valid eventId and quantity required" });
      }

      const eventRow = db
        .prepare("SELECT * FROM events WHERE event_id = ?")
        .get(eventId);
      if (!eventRow) {
        return res.status(404).json({ error: "Event not found" });
      }
      if (!eventRow.active) {
        return res.status(400).json({ error: "Event is not active" });
      }

      if (process.env.CAPTCHA_SECRET && process.env.CAPTCHA_VERIFY_URL) {
        const ext = await verifyExternalCaptcha(req.body?.captchaToken, req.ip);
        if (!ext.ok) return res.status(400).json({ error: ext.error });
      } else {
        const check = verifyBuiltInCaptcha(req.body?.captcha);
        if (!check.ok) return res.status(400).json({ error: check.error });
      }

      const now = Date.now();
      const userKey = user.contact_value;

      const reserveTx = db.transaction(() => {
        db.prepare(
          "DELETE FROM user_purchases WHERE status = 'pending' AND expires_at < ?"
        ).run(now);

        const sumRow = db
          .prepare(
            `SELECT COALESCE(SUM(quantity), 0) AS total
             FROM user_purchases
             WHERE user_key = ? AND event_id = ?`
          )
          .get(userKey, eventId);

        const alreadyCounted = Number(sumRow?.total || 0);
        const maxPerWallet = Number(eventRow.max_per_wallet);
        if (alreadyCounted + quantity > maxPerWallet) {
          return {
            allowed: false,
            code: 403,
            error: `Per-user limit exceeded (${alreadyCounted}/${maxPerWallet} used across your verified account).`,
          };
        }

        const remaining = Number(eventRow.supply) - Number(eventRow.sold);
        if (quantity > remaining) {
          return {
            allowed: false,
            code: 400,
            error: `Only ${remaining} ticket(s) remaining.`,
          };
        }

        const info = db
          .prepare(
            `INSERT INTO user_purchases (user_key, wallet_address, event_id, quantity, status, expires_at)
             VALUES (?, ?, ?, ?, 'pending', ?)`
          )
          .run(userKey, req.userAddress, eventId, quantity, now + RESERVATION_TTL_MS);

        return {
          allowed: true,
          reservationId: Number(info.lastInsertRowid),
          usedCount: alreadyCounted,
          maxPerWallet,
        };
      });

      const reservation = reserveTx();
      if (!reservation.allowed) {
        return res.status(reservation.code).json({ error: reservation.error });
      }

      // Also verify on-chain wallet boughtBy if RPC is reachable
      try {
        const { addresses, abis } = loadContractsConfig();
        if (addresses?.EventTicket && abis.EventTicket) {
          const net = ethers.Network.from(Number(addresses.chainId || config.chainId));
          const provider = new ethers.JsonRpcProvider(config.rpcUrl, net, {
            staticNetwork: net,
          });
          const ticketContract = new ethers.Contract(
            addresses.EventTicket,
            abis.EventTicket,
            provider
          );
          const onChainBought = Number(
            await ticketContract.boughtBy(eventId, req.userAddress)
          );
          if (onChainBought + quantity > reservation.maxPerWallet) {
            db.prepare("DELETE FROM user_purchases WHERE id = ?").run(
              reservation.reservationId
            );
            return res.status(403).json({
              error: "On-chain per-wallet ticket limit exceeded.",
            });
          }
        }
      } catch {
        // RPC offline in unit/API tests; SQLite reservation still protects per-user limit
      }

      return res.json({
        allowed: true,
        reservationId: reservation.reservationId,
        remainingQuota:
          reservation.maxPerWallet - reservation.usedCount - quantity,
      });
    } catch (err) {
      console.error("Purchase check error:", err);
      return res.status(500).json({ error: err?.message || "Purchase verification failed" });
    }
  });

  router.post("/purchase-release", requireAuth, (req, res) => {
    const reservationId = Number(req.body?.reservationId);
    if (!Number.isInteger(reservationId) || reservationId <= 0) {
      return res.status(400).json({ error: "Invalid reservationId" });
    }
    db.prepare(
      "DELETE FROM user_purchases WHERE id = ? AND wallet_address = ? AND status = 'pending'"
    ).run(reservationId, req.userAddress);
    return res.json({ released: true });
  });

  return router;
}
