import express from "express";
import { ethers } from "ethers";
import { config, loadContractsConfig } from "../config.js";
import { db } from "../db.js";
import { createRateLimiter } from "./auth.js";

const QR_MAX_AGE_SECONDS = 45;

async function verifyQrPayloadOnChain(payload) {
  const tokenId = Number(payload?.tokenId);
  const eventId = Number(payload?.eventId);
  const timestamp = Number(payload?.timestamp);
  const signature = String(payload?.signature || "").trim();

  if (
    !Number.isInteger(tokenId) ||
    tokenId <= 0 ||
    !Number.isInteger(eventId) ||
    eventId <= 0 ||
    !Number.isInteger(timestamp) ||
    !signature
  ) {
    return {
      status: "INVALID",
      reason: "Malformed QR payload",
      tokenId: Number.isInteger(tokenId) ? tokenId : 0,
      eventId: Number.isInteger(eventId) ? eventId : 0,
      signer: "",
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - timestamp > QR_MAX_AGE_SECONDS || timestamp > nowSec + 15) {
    return {
      status: "INVALID",
      reason: "QR code expired (older than 45 seconds). Ask fan to refresh.",
      tokenId,
      eventId,
      signer: "",
    };
  }

  const message = `TicketChain|${tokenId}|${eventId}|${timestamp}`;
  let signer;
  try {
    signer = ethers.verifyMessage(message, signature).toLowerCase();
  } catch {
    return {
      status: "INVALID",
      reason: "Invalid QR cryptographic signature",
      tokenId,
      eventId,
      signer: "",
    };
  }

  const { addresses, abis } = loadContractsConfig();
  if (
    !addresses?.EventTicket ||
    !abis.EventTicket ||
    Number(addresses.chainId) !== Number(config.chainId)
  ) {
    return {
      status: "INVALID",
      reason: `Contracts are not deployed on chain ${config.chainId} yet`,
      tokenId,
      eventId,
      signer,
    };
  }

  const net = ethers.Network.from(Number(addresses.chainId || config.chainId));
  const provider = new ethers.JsonRpcProvider(config.rpcUrl, net, {
    staticNetwork: net,
  });
  const ticketContract = new ethers.Contract(
    addresses.EventTicket,
    abis.EventTicket,
    provider
  );

  let owner;
  let onChainEventId;
  let isUsed;
  try {
    [owner, onChainEventId, isUsed] = await Promise.all([
      ticketContract.ownerOf(tokenId),
      ticketContract.ticketEvent(tokenId),
      ticketContract.used(tokenId),
    ]);
  } catch {
    return {
      status: "INVALID",
      reason: "Ticket does not exist on-chain",
      tokenId,
      eventId,
      signer,
    };
  }

  if (Number(onChainEventId) !== eventId) {
    return {
      status: "INVALID",
      reason: "Ticket event ID mismatch",
      tokenId,
      eventId,
      signer,
    };
  }

  if (owner.toLowerCase() !== signer) {
    return {
      status: "INVALID",
      reason: "Signer does not own this ticket",
      tokenId,
      eventId,
      signer,
    };
  }

  const eventRow = db
    .prepare("SELECT name, event_date, venue FROM events WHERE event_id = ?")
    .get(eventId);

  if (isUsed) {
    return {
      status: "USED",
      reason: "Ticket has already been scanned and used",
      tokenId,
      eventId,
      owner: owner.toLowerCase(),
      signer,
      event: eventRow || null,
    };
  }

  return {
    status: "VALID",
    reason: "Valid unused ticket",
    tokenId,
    eventId,
    owner: owner.toLowerCase(),
    signer,
    event: eventRow || null,
  };
}

export function createScanRouter() {
  const router = express.Router();
  const scanLimiter = createRateLimiter({ windowMs: 60_000, max: 60 });

  const logScanStmt = db.prepare(`
    INSERT INTO scan_log (token_id, event_id, signer, status, reason, tx_hash)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  router.post("/verify", scanLimiter, async (req, res) => {
    try {
      const result = await verifyQrPayloadOnChain(req.body);
      logScanStmt.run(
        result.tokenId || 0,
        result.eventId || null,
        result.signer || "",
        result.status,
        result.reason,
        ""
      );
      return res.json(result);
    } catch (err) {
      console.error("Scan verify error:", err);
      return res.status(500).json({ error: "Verification failed" });
    }
  });

  router.post("/mark-used", scanLimiter, async (req, res) => {
    try {
      const verification = await verifyQrPayloadOnChain(req.body);
      if (verification.status !== "VALID") {
        logScanStmt.run(
          verification.tokenId || 0,
          verification.eventId || null,
          verification.signer || "",
          verification.status,
          verification.reason,
          ""
        );
        const code = verification.status === "USED" ? 409 : 400;
        return res.status(code).json(verification);
      }

      if (!config.scannerPrivateKey) {
        return res
          .status(503)
          .json({ error: "Scanner relayer key is not configured" });
      }

      const { addresses, abis } = loadContractsConfig();
      const net = ethers.Network.from(Number(addresses.chainId || config.chainId));
      const provider = new ethers.JsonRpcProvider(config.rpcUrl, net, {
        staticNetwork: net,
      });
      const relayer = new ethers.Wallet(config.scannerPrivateKey, provider);
      const ticketContract = new ethers.Contract(
        addresses.EventTicket,
        abis.EventTicket,
        relayer
      );

      const SCANNER_ROLE = await ticketContract.SCANNER_ROLE();
      const hasRole = await ticketContract.hasRole(
        SCANNER_ROLE,
        relayer.address
      );
      if (!hasRole) {
        return res
          .status(403)
          .json({ error: "Configured relayer does not hold SCANNER_ROLE" });
      }

      const tx = await ticketContract.markUsed(verification.tokenId);
      const receipt = await tx.wait();

      db.prepare(
        "UPDATE tickets SET used = 1, used_tx = ?, used_at = CURRENT_TIMESTAMP WHERE token_id = ?"
      ).run(receipt.hash, verification.tokenId);
      db.prepare("UPDATE listings SET active = 0 WHERE token_id = ?").run(
        verification.tokenId
      );
      logScanStmt.run(
        verification.tokenId,
        verification.eventId,
        verification.signer,
        "MARKED_USED",
        "Checked in at gate",
        receipt.hash
      );

      return res.json({
        status: "MARKED_USED",
        tokenId: verification.tokenId,
        eventId: verification.eventId,
        txHash: receipt.hash,
      });
    } catch (err) {
      console.error("Mark-used error:", err);
      return res
        .status(500)
        .json({ error: err.shortMessage || err.message || "Relayer error" });
    }
  });

  return router;
}
