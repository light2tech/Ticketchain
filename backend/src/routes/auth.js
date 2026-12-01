import crypto from "node:crypto";
import express from "express";
import { ethers } from "ethers";
import { db } from "../db.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const VERIFICATION_TTL_MS = 10 * 60 * 1000;

export function buildSignMessage(address, nonce) {
  return `Sign in to TicketChain\nAddress: ${address}\nNonce: ${nonce}`;
}

export function createRateLimiter({ windowMs = 60_000, max = 30 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    const record = hits.get(key);
    if (!record || now > record.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (record.count >= max) {
      return res
        .status(429)
        .json({ error: "Too many requests. Please wait and try again." });
    }
    record.count += 1;
    return next();
  };
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) {
    return res.status(401).json({ error: "Authentication required" });
  }

  const user = db
    .prepare(
      "SELECT address, session_expires_at, verified, contact_type, contact_value FROM users WHERE session_token = ?"
    )
    .get(token);

  if (!user || Number(user.session_expires_at) < Date.now()) {
    return res.status(401).json({ error: "Invalid or expired session" });
  }

  req.userAddress = user.address;
  req.userRecord = user;
  return next();
}

function maskContact(type, value) {
  if (!value) return "";
  if (type === "email") {
    const [local, domain] = value.split("@");
    if (!domain) return value;
    return `${local.slice(0, 2)}***@${domain}`;
  }
  return `${value.slice(0, 3)}****${value.slice(-2)}`;
}

function normalizeContact(contactType, rawValue) {
  const value = String(rawValue || "").trim();
  if (contactType === "email") {
    const lower = value.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lower)) {
      return null;
    }
    return lower;
  }
  if (contactType === "phone") {
    const digits = value.replace(/[\s\-()]/g, "");
    if (!/^\+?[0-9]{8,15}$/.test(digits)) {
      return null;
    }
    return digits.startsWith("+") ? digits : `+${digits}`;
  }
  return null;
}

export function createAuthRouter() {
  const router = express.Router();
  const codeLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

  router.get("/nonce", (req, res) => {
    const rawAddress = String(req.query.address || "").trim();
    if (!ethers.isAddress(rawAddress)) {
      return res.status(400).json({ error: "Valid wallet address required" });
    }

    const address = rawAddress.toLowerCase();
    const nonce = crypto.randomBytes(16).toString("hex");

    db.prepare(`
      INSERT INTO users (address, nonce, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(address) DO UPDATE SET
        nonce = excluded.nonce,
        updated_at = CURRENT_TIMESTAMP
    `).run(address, nonce);

    return res.json({
      address,
      nonce,
      message: buildSignMessage(ethers.getAddress(rawAddress), nonce),
    });
  });

  router.post("/verify", (req, res) => {
    const rawAddress = String(req.body?.address || "").trim();
    const signature = String(req.body?.signature || "").trim();

    if (!ethers.isAddress(rawAddress) || !signature) {
      return res
        .status(400)
        .json({ error: "Address and signature are required" });
    }

    const address = rawAddress.toLowerCase();
    const user = db
      .prepare("SELECT nonce FROM users WHERE address = ?")
      .get(address);

    if (!user || !user.nonce) {
      return res.status(400).json({ error: "No pending login nonce found" });
    }

    const expectedMessage = buildSignMessage(
      ethers.getAddress(rawAddress),
      user.nonce
    );

    let recovered;
    try {
      recovered = ethers.verifyMessage(expectedMessage, signature).toLowerCase();
    } catch {
      return res.status(401).json({ error: "Invalid signature" });
    }

    if (recovered !== address) {
      return res.status(401).json({ error: "Signature does not match address" });
    }

    const sessionToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + SESSION_TTL_MS;

    db.prepare(`
      UPDATE users
      SET nonce = '', session_token = ?, session_expires_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE address = ?
    `).run(sessionToken, expiresAt, address);

    return res.json({
      token: sessionToken,
      address,
      expiresAt,
    });
  });

  router.get("/me", requireAuth, (req, res) => {
    const u = req.userRecord;
    return res.json({
      address: u.address,
      verified: Boolean(u.verified),
      contactType: u.contact_type || "",
      contactMasked: maskContact(u.contact_type, u.contact_value),
    });
  });

  router.post("/request-code", requireAuth, codeLimiter, (req, res) => {
    const contactType = String(req.body?.contactType || "").trim();
    const normalized = normalizeContact(contactType, req.body?.contactValue);

    if (!normalized) {
      return res.status(400).json({
        error:
          contactType === "phone"
            ? "Enter a valid phone number (8-15 digits)"
            : "Enter a valid email address",
      });
    }

    const existingOther = db
      .prepare(
        "SELECT address FROM users WHERE contact_value = ? AND verified = 1 AND address != ?"
      )
      .get(normalized, req.userAddress);

    if (existingOther) {
      return res.status(409).json({
        error:
          "This email or phone number is already verified on another wallet.",
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = Date.now() + VERIFICATION_TTL_MS;

    db.prepare(`
      UPDATE users
      SET contact_type = ?, contact_value = ?, verified = 0,
          verification_code = ?, verification_expires_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE address = ?
    `).run(contactType, normalized, code, expiresAt, req.userAddress);

    console.log(
      `[TicketChain Verification] ${contactType}=${normalized} wallet=${req.userAddress} code=${code}`
    );

    const payload = {
      sent: true,
      contactType,
      contactMasked: maskContact(contactType, normalized),
      expiresAt,
    };
    if (process.env.NODE_ENV !== "production") {
      payload.devCode = code;
    }
    return res.json(payload);
  });

  router.post("/confirm-code", requireAuth, codeLimiter, (req, res) => {
    const code = String(req.body?.code || "").trim();
    if (!/^[0-9]{6}$/.test(code)) {
      return res.status(400).json({ error: "Enter the 6-digit verification code" });
    }

    const user = db
      .prepare(
        "SELECT contact_type, contact_value, verification_code, verification_expires_at FROM users WHERE address = ?"
      )
      .get(req.userAddress);

    if (!user?.verification_code || !user?.contact_value) {
      return res.status(400).json({ error: "Request a verification code first" });
    }
    if (Number(user.verification_expires_at) < Date.now()) {
      return res.status(400).json({ error: "Verification code expired" });
    }
    if (user.verification_code !== code) {
      return res.status(400).json({ error: "Incorrect verification code" });
    }

    const conflict = db
      .prepare(
        "SELECT address FROM users WHERE contact_value = ? AND verified = 1 AND address != ?"
      )
      .get(user.contact_value, req.userAddress);
    if (conflict) {
      return res.status(409).json({
        error: "This contact is already verified on another wallet.",
      });
    }

    db.prepare(`
      UPDATE users
      SET verified = 1, verification_code = '', verification_expires_at = 0, updated_at = CURRENT_TIMESTAMP
      WHERE address = ?
    `).run(req.userAddress);

    return res.json({
      verified: true,
      contactType: user.contact_type,
      contactMasked: maskContact(user.contact_type, user.contact_value),
    });
  });

  return router;
}
