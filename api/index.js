let cached = null;
let lastSyncAt = 0;

export default async function handler(req, res) {
  try {
    if (!cached) {
      const { createApp } = await import("../backend/src/server.js");
      cached = createApp();
    }

    const url = String(req.url || "");
    if (
      url.startsWith("/api/events") ||
      url.startsWith("/api/tickets") ||
      url.startsWith("/api/listings") ||
      url.startsWith("/api/admin") ||
      url.startsWith("/api/account/dashboard")
    ) {
      const now = Date.now();
      if (now - lastSyncAt > 3000) {
        lastSyncAt = now;
        await cached.indexer.syncOnce().catch(() => {});
      }
    }

    return cached.app(req, res);
  } catch (err) {
    console.error("Serverless handler error:", err);
    return res.status(500).json({
      error: err?.message || "Internal server initialization error",
    });
  }
}
