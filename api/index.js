import { createApp } from "../backend/src/server.js";

const { app, indexer } = createApp();
let lastSyncAt = 0;

export default async function handler(req, res) {
  const url = String(req.url || "");
  if (
    url.startsWith("/api/events") ||
    url.startsWith("/api/tickets") ||
    url.startsWith("/api/listings") ||
    url.startsWith("/api/admin")
  ) {
    const now = Date.now();
    if (now - lastSyncAt > 3000) {
      lastSyncAt = now;
      await indexer.syncOnce().catch(() => {});
    }
  }
  return app(req, res);
}
