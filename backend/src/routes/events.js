import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { ethers } from "ethers";
import { config, loadContractsConfig } from "../config.js";
import { db } from "../db.js";
import { ensureDemoSeeded } from "../demo.js";
import { requireAuth } from "./auth.js";

const ALLOWED_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
};

function enrichEventRow(row) {
  const sold = Number(row.sold || 0);
  const supply = Number(row.supply || 0);
  const stats = db
    .prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN event_name = 'TicketMinted' THEN 1 ELSE 0 END), 0) AS minted_count,
        COALESCE(SUM(CASE WHEN event_name = 'Sold' THEN 1 ELSE 0 END), 0) AS resale_count
      FROM transactions
      WHERE event_id = ?
    `)
    .get(row.event_id);

  const txRows = db
    .prepare(
      "SELECT event_name, amount_wei, royalty_wei FROM transactions WHERE event_id = ? AND event_name IN ('TicketMinted', 'Sold')"
    )
    .all(row.event_id);

  let primaryRevenueWei = 0n;
  let royaltyEarnedWei = 0n;
  for (const tx of txRows) {
    if (tx.event_name === "TicketMinted") {
      primaryRevenueWei += BigInt(tx.amount_wei || "0");
    } else if (tx.event_name === "Sold") {
      royaltyEarnedWei += BigInt(tx.royalty_wei || "0");
    }
  }

  const activeListings = db
    .prepare(
      "SELECT COUNT(*) AS count FROM listings WHERE event_id = ? AND active = 1"
    )
    .get(row.event_id);

  const maxResalePrice =
    (BigInt(row.face_price) * BigInt(row.max_resale_bps)) / 10000n;

  return {
    eventId: row.event_id,
    organiser: row.organiser,
    name: row.name,
    metadataURI: row.metadata_uri,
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
    description: row.description || "",
    venue: row.venue || "",
    activeListings: activeListings?.count || 0,
    resaleCount: stats?.resale_count || 0,
    primaryRevenueWei: primaryRevenueWei.toString(),
    royaltyEarnedWei: royaltyEarnedWei.toString(),
  };
}

export function createEventsRouter() {
  const router = express.Router();

  router.get("/", async (req, res) => {
    try {
      await ensureDemoSeeded();
      const organiser = String(req.query.organiser || "").trim().toLowerCase();
      const rows = organiser
        ? db
            .prepare(
              "SELECT * FROM events WHERE organiser = ? ORDER BY event_date ASC, event_id DESC"
            )
            .all(organiser)
        : db
            .prepare(
              "SELECT * FROM events ORDER BY event_date ASC, event_id DESC"
            )
            .all();

      return res.json({ events: rows.map(enrichEventRow) });
    } catch (err) {
      console.error("Failed to list events:", err);
      return res.status(500).json({ error: err?.message || "Failed to load events" });
    }
  });

  router.get("/:id", async (req, res) => {
    try {
      await ensureDemoSeeded();
      const eventId = Number(req.params.id);
      if (!Number.isInteger(eventId) || eventId <= 0) {
        return res.status(400).json({ error: "Invalid event ID" });
      }

      const row = db
        .prepare("SELECT * FROM events WHERE event_id = ?")
        .get(eventId);
      if (!row) {
        return res.status(404).json({ error: "Event not found" });
      }

      return res.json({ event: enrichEventRow(row) });
    } catch (err) {
      console.error("Failed to load event detail:", err);
      return res.status(500).json({ error: err?.message || "Failed to load event" });
    }
  });

  router.post("/metadata", requireAuth, async (req, res) => {
    try {
      const { addresses, abis } = loadContractsConfig();
      if (
        !addresses?.EventTicket ||
        !abis.EventTicket ||
        Number(addresses.chainId) !== Number(config.chainId)
      ) {
        return res.status(503).json({
          error: `Smart contracts are not deployed on chain ${config.chainId} yet.`,
        });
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
      const ORGANISER_ROLE = await ticketContract.ORGANISER_ROLE();
      const isOrganiser = await ticketContract.hasRole(
        ORGANISER_ROLE,
        req.userAddress
      );
      if (!isOrganiser) {
        return res
          .status(403)
          .json({ error: "Wallet does not hold ORGANISER_ROLE" });
      }

      const name = String(req.body?.name || "").trim();
      const description = String(req.body?.description || "").trim();
      const venue = String(req.body?.venue || "").trim();
      let imageUrl = String(req.body?.imageUrl || "").trim();
      const imageBase64 = String(req.body?.imageBase64 || "").trim();
      const imageMimeType = String(req.body?.imageMimeType || "").trim();

      if (!name) {
        return res.status(400).json({ error: "Event name is required" });
      }
      if (
        imageUrl &&
        !imageUrl.startsWith("/uploads/") &&
        !/^https?:\/\//i.test(imageUrl)
      ) {
        return res
          .status(400)
          .json({ error: "imageUrl must be an http(s) or /uploads/ path" });
      }

      fs.mkdirSync(config.uploadsDir, { recursive: true });

      if (imageBase64) {
        const ext = ALLOWED_MIME[imageMimeType];
        if (!ext) {
          return res
            .status(400)
            .json({ error: "Unsupported image format (use PNG, JPG, or WEBP)" });
        }
        const cleaned = imageBase64.replace(/^data:[^;]+;base64,/, "");
        const buffer = Buffer.from(cleaned, "base64");
        if (buffer.length > 2 * 1024 * 1024) {
          return res
            .status(400)
            .json({ error: "Image exceeds 2 MB size limit" });
        }
        const imageName = `img-${crypto.randomUUID()}.${ext}`;
        fs.writeFileSync(path.join(config.uploadsDir, imageName), buffer);
        imageUrl = `/uploads/${imageName}`;
      }

      const metaName = `meta-${crypto.randomUUID()}.json`;
      const metadataPayload = {
        name,
        description,
        venue,
        image: imageUrl,
        createdBy: req.userAddress,
        createdAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(config.uploadsDir, metaName),
        JSON.stringify(metadataPayload, null, 2)
      );

      return res.status(201).json({
        metadataURI: `/uploads/${metaName}`,
        imageUrl,
      });
    } catch (err) {
      console.error("Metadata upload error:", err);
      return res.status(500).json({ error: "Failed to save event metadata" });
    }
  });

  return router;
}
