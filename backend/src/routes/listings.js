import express from "express";
import { loadContractsConfig } from "../config.js";
import { db } from "../db.js";
import { ensureDemoSeeded } from "../demo.js";

export function createListingsRouter() {
  const router = express.Router();

  router.get("/", async (req, res) => {
    try {
      await ensureDemoSeeded();
      const eventIdParam = req.query.eventId;
      const { addresses } = loadContractsConfig();
      const platformFeeBps = BigInt(addresses?.platformFeeBps ?? 250);

      let rows;
      if (eventIdParam !== undefined && eventIdParam !== "") {
        const eventId = Number(eventIdParam);
        if (!Number.isInteger(eventId) || eventId <= 0) {
          return res.status(400).json({ error: "Invalid eventId filter" });
        }
        rows = db
          .prepare(`
            SELECT
              l.token_id,
              l.event_id,
              l.seller,
              l.price,
              l.listed_tx,
              e.name AS event_name,
              e.event_date,
              e.resale_deadline,
              e.face_price,
              e.max_resale_bps,
              e.royalty_bps,
              e.organiser,
              e.image_url,
              e.venue,
              t.used
            FROM listings l
            JOIN events e ON e.event_id = l.event_id
            JOIN tickets t ON t.token_id = l.token_id
            WHERE l.active = 1 AND t.used = 0 AND l.event_id = ?
            ORDER BY CAST(l.price AS INTEGER) ASC, l.token_id ASC
          `)
          .all(eventId);
      } else {
        rows = db
          .prepare(`
            SELECT
              l.token_id,
              l.event_id,
              l.seller,
              l.price,
              l.listed_tx,
              e.name AS event_name,
              e.event_date,
              e.resale_deadline,
              e.face_price,
              e.max_resale_bps,
              e.royalty_bps,
              e.organiser,
              e.image_url,
              e.venue,
              t.used
            FROM listings l
            JOIN events e ON e.event_id = l.event_id
            JOIN tickets t ON t.token_id = l.token_id
            WHERE l.active = 1 AND t.used = 0
            ORDER BY l.updated_at DESC, l.token_id ASC
          `)
          .all();
      }

      const listings = rows.map((row) => {
        const price = BigInt(row.price);
        const royalty = (price * BigInt(row.royalty_bps)) / 10000n;
        const fee = (price * platformFeeBps) / 10000n;
        const sellerAmount = price - royalty - fee;

        return {
          tokenId: row.token_id,
          eventId: row.event_id,
          seller: row.seller,
          price: row.price,
          sellerAmount: sellerAmount.toString(),
          royalty: royalty.toString(),
          fee: fee.toString(),
          platformFeeBps: Number(platformFeeBps),
          royaltyBps: row.royalty_bps,
          facePrice: row.face_price,
          maxResaleBps: row.max_resale_bps,
          eventName: row.event_name,
          eventDate: row.event_date,
          resaleDeadline: row.resale_deadline,
          organiser: row.organiser,
          imageUrl: row.image_url || "",
          venue: row.venue || "",
        };
      });

      return res.json({ listings });
    } catch (err) {
      console.error("Failed to load listings:", err);
      return res.status(500).json({ error: err?.message || "Failed to load listings" });
    }
  });

  return router;
}
