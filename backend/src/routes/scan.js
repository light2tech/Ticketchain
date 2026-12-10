import express from "express";
import { ethers } from "ethers";
import {
  config,
  getChainProvider,
  loadContractsConfigAsync,
} from "../config.js";
import { db } from "../db.js";
import { ensureDemoSeeded } from "../demo.js";
import { hasSupabaseConfig, supabaseRest } from "../supabase.js";
import { createRateLimiter } from "./auth.js";

const QR_MAX_AGE_SECONDS = 45;

async function findEventDetails(eventId) {
  let row = db
    .prepare("SELECT name, event_date, venue FROM events WHERE event_id = ?")
    .get(eventId);
  if (!row && hasSupabaseConfig()) {
    try {
      const rows = await supabaseRest("events", {
        query: `event_id=eq.${encodeURIComponent(eventId)}&select=name,event_date,venue&limit=1`,
      });
      row = rows?.[0] || null;
    } catch {
      // ignore Supabase lookup failure
    }
  }
  return row || null;
}

async function findTicketInDatabase(tokenId) {
  await ensureDemoSeeded();
  let row = db
    .prepare("SELECT token_id, event_id, owner, used FROM tickets WHERE token_id = ?")
    .get(tokenId);
  if (!row && hasSupabaseConfig()) {
    try {
      const rows = await supabaseRest("tickets", {
        query: `token_id=eq.${encodeURIComponent(tokenId)}&select=token_id,event_id,owner,used&limit=1`,
      });
      row = rows?.[0] || null;
    } catch {
      // ignore Supabase lookup failure
    }
  }
  return row || null;
}

async function verifyFromDatabase(tokenId, eventId, signer, fallbackReason) {
  const dbTicket = await findTicketInDatabase(tokenId);
  if (!dbTicket) {
    return {
      status: "INVALID",
      reason: fallbackReason,
      tokenId,
      eventId,
      signer,
    };
  }

  if (Number(dbTicket.event_id) !== eventId) {
    return {
      status: "INVALID",
      reason: "Ticket event ID mismatch",
      tokenId,
      eventId,
      signer,
    };
  }

  if (String(dbTicket.owner || "").toLowerCase() !== signer) {
    return {
      status: "INVALID",
      reason: "Signer does not own this ticket",
      tokenId,
      eventId,
      signer,
    };
  }

  const eventRow = await findEventDetails(eventId);

  if (Boolean(dbTicket.used)) {
    return {
      status: "USED",
      reason: "Ticket has already been scanned and used",
      tokenId,
      eventId,
      owner: signer,
      signer,
      source: "database",
      event: eventRow,
    };
  }

  return {
    status: "VALID",
    reason: "Valid unused ticket",
    tokenId,
    eventId,
    owner: signer,
    signer,
    source: "database",
    event: eventRow,
  };
}

async function verifyQrPayload(payload) {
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

  const { addresses, abis } = await loadContractsConfigAsync(config.chainId);
  const hasDeployedContract = Boolean(
    addresses?.EventTicket &&
      abis?.EventTicket &&
      Number(addresses.chainId) === Number(config.chainId)
  );

  if (!hasDeployedContract) {
    return verifyFromDatabase(
      tokenId,
      eventId,
      signer,
      `Contracts are not deployed on chain ${config.chainId} yet (and ticket #${tokenId} was not found in database)`
    );
  }

  try {
    const provider = await getChainProvider(Number(addresses.chainId || config.chainId));
    const ticketContract = new ethers.Contract(
      addresses.EventTicket,
      abis.EventTicket,
      provider
    );

    const [owner, onChainEventId, isUsed] = await Promise.all([
      ticketContract.ownerOf(tokenId),
      ticketContract.ticketEvent(tokenId),
      ticketContract.used(tokenId),
    ]);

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

    const eventRow = await findEventDetails(eventId);

    if (isUsed) {
      return {
        status: "USED",
        reason: "Ticket has already been scanned and used",
        tokenId,
        eventId,
        owner: owner.toLowerCase(),
        signer,
        source: "onchain",
        event: eventRow,
      };
    }

    return {
      status: "VALID",
      reason: "Valid unused ticket",
      tokenId,
      eventId,
      owner: owner.toLowerCase(),
      signer,
      source: "onchain",
      event: eventRow,
    };
  } catch {
    return verifyFromDatabase(
      tokenId,
      eventId,
      signer,
      "Ticket does not exist on-chain"
    );
  }
}

async function recordScanLog(logStmt, entry) {
  logStmt.run(
    entry.tokenId || 0,
    entry.eventId || null,
    entry.signer || "",
    entry.status,
    entry.reason || "",
    entry.txHash || ""
  );
  if (hasSupabaseConfig()) {
    await supabaseRest("scan_log", {
      method: "POST",
      body: {
        token_id: entry.tokenId || 0,
        event_id: entry.eventId || null,
        signer: entry.signer || "",
        status: entry.status,
        reason: entry.reason || "",
        tx_hash: entry.txHash || "",
      },
    }).catch(() => {});
  }
}

async function markTicketUsedInStores(tokenId, txHash) {
  const nowIso = new Date().toISOString();
  db.prepare(
    "UPDATE tickets SET used = 1, used_tx = ?, used_at = ? WHERE token_id = ?"
  ).run(txHash || "", nowIso, tokenId);
  db.prepare("UPDATE listings SET active = 0 WHERE token_id = ?").run(tokenId);

  if (hasSupabaseConfig()) {
    await Promise.all([
      supabaseRest("tickets", {
        method: "PATCH",
        query: `token_id=eq.${encodeURIComponent(tokenId)}`,
        body: { used: 1, used_tx: txHash || "", used_at: nowIso },
      }).catch(() => {}),
      supabaseRest("listings", {
        method: "PATCH",
        query: `token_id=eq.${encodeURIComponent(tokenId)}`,
        body: { active: 0, updated_at: nowIso },
      }).catch(() => {}),
    ]);
  }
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
      const result = await verifyQrPayload(req.body);
      await recordScanLog(logScanStmt, {
        tokenId: result.tokenId,
        eventId: result.eventId,
        signer: result.signer,
        status: result.status,
        reason: result.reason,
        txHash: "",
      });
      return res.json(result);
    } catch (err) {
      console.error("Scan verify error:", err);
      return res.status(500).json({ error: "Verification failed" });
    }
  });

  router.post("/mark-used", scanLimiter, async (req, res) => {
    try {
      const verification = await verifyQrPayload(req.body);
      if (verification.status !== "VALID") {
        await recordScanLog(logScanStmt, {
          tokenId: verification.tokenId,
          eventId: verification.eventId,
          signer: verification.signer,
          status: verification.status,
          reason: verification.reason,
          txHash: "",
        });
        const code = verification.status === "USED" ? 409 : 400;
        return res.status(code).json(verification);
      }

      if (verification.source === "database") {
        await markTicketUsedInStores(verification.tokenId, "demo-checkin");
        await recordScanLog(logScanStmt, {
          tokenId: verification.tokenId,
          eventId: verification.eventId,
          signer: verification.signer,
          status: "MARKED_USED",
          reason: "Checked in at gate (demo/database pass)",
          txHash: "",
        });
        return res.json({
          status: "MARKED_USED",
          tokenId: verification.tokenId,
          eventId: verification.eventId,
          txHash: "",
          mode: "database",
        });
      }

      if (!config.scannerPrivateKey) {
        return res.status(503).json({
          error:
            "Scanner relayer key is not configured on backend. Connect a staff wallet with SCANNER_ROLE to confirm on-chain.",
          canUseStaffWallet: true,
          tokenId: verification.tokenId,
          eventId: verification.eventId,
        });
      }

      const { addresses, abis } = await loadContractsConfigAsync(config.chainId);
      const provider = await getChainProvider(Number(addresses.chainId || config.chainId));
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
        return res.status(403).json({
          error: `Configured relayer (${relayer.address}) does not hold SCANNER_ROLE on EventTicket. Grant SCANNER_ROLE in Admin or check in using a staff wallet.`,
          canUseStaffWallet: true,
          tokenId: verification.tokenId,
          eventId: verification.eventId,
        });
      }

      let receipt;
      try {
        const tx = await ticketContract.markUsed(verification.tokenId);
        receipt = await tx.wait();
      } catch (txErr) {
        return res.status(500).json({
          error:
            txErr?.shortMessage ||
            txErr?.message ||
            "Relayer transaction failed.",
          canUseStaffWallet: true,
          tokenId: verification.tokenId,
          eventId: verification.eventId,
        });
      }

      await markTicketUsedInStores(verification.tokenId, receipt.hash);
      await recordScanLog(logScanStmt, {
        tokenId: verification.tokenId,
        eventId: verification.eventId,
        signer: verification.signer,
        status: "MARKED_USED",
        reason: "Checked in at gate",
        txHash: receipt.hash,
      });

      return res.json({
        status: "MARKED_USED",
        tokenId: verification.tokenId,
        eventId: verification.eventId,
        txHash: receipt.hash,
        mode: "onchain",
      });
    } catch (err) {
      console.error("Mark-used error:", err);
      return res
        .status(500)
        .json({ error: err.shortMessage || err.message || "Relayer error" });
    }
  });

  router.post("/confirm-tx", scanLimiter, async (req, res) => {
    try {
      const tokenId = Number(req.body?.tokenId);
      const eventId = Number(req.body?.eventId);
      const txHash = String(req.body?.txHash || "").trim();
      const signer = String(req.body?.signer || "").trim().toLowerCase();

      if (!Number.isInteger(tokenId) || tokenId <= 0 || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        return res.status(400).json({ error: "Valid tokenId and txHash are required" });
      }

      const { addresses, abis } = await loadContractsConfigAsync(config.chainId);
      if (
        !addresses?.EventTicket ||
        !abis?.EventTicket ||
        Number(addresses.chainId) !== Number(config.chainId)
      ) {
        return res.status(503).json({ error: "Contracts are not deployed on target chain" });
      }

      const provider = await getChainProvider(Number(addresses.chainId || config.chainId));
      const ticketContract = new ethers.Contract(
        addresses.EventTicket,
        abis.EventTicket,
        provider
      );
      const isUsed = await ticketContract.used(tokenId);
      if (!isUsed) {
        return res.status(409).json({ error: "Ticket is not yet marked used on-chain" });
      }

      await markTicketUsedInStores(tokenId, txHash);
      await recordScanLog(logScanStmt, {
        tokenId,
        eventId: Number.isInteger(eventId) && eventId > 0 ? eventId : null,
        signer,
        status: "MARKED_USED",
        reason: "Checked in at gate (staff wallet)",
        txHash,
      });

      return res.json({
        status: "MARKED_USED",
        tokenId,
        eventId,
        txHash,
        mode: "onchain",
      });
    } catch (err) {
      console.error("Confirm-tx error:", err);
      return res.status(500).json({ error: err?.message || "Failed to confirm check-in" });
    }
  });

  return router;
}
