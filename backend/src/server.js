import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import { config, loadContractsConfigAsync } from "./config.js";
import "./db.js";
import { ensureDemoSeeded } from "./demo.js";
import { getSupabaseDiagnostics, hasSupabaseConfig } from "./supabase.js";
import { createIndexer } from "./indexer.js";
import { createAccountRouter } from "./routes/account.js";
import { createAuthRouter, createRateLimiter } from "./routes/auth.js";
import {
  createAdminRouter,
  createDeployRouter,
  createOrganiserApplyRouter,
} from "./routes/admin.js";
import { createEventsRouter } from "./routes/events.js";
import { createListingsRouter } from "./routes/listings.js";
import { createScanRouter } from "./routes/scan.js";
import { createTicketsRouter } from "./routes/tickets.js";

export function createApp() {
  const app = express();
  const indexer = createIndexer();
  ensureDemoSeeded();

  app.use(express.json({ limit: "6mb" }));

  // Restrict cross-origin access to configured app origin or local dev hosts
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    let appOrigin = "";
    if (process.env.APP_URL) {
      try {
        appOrigin = new URL(process.env.APP_URL).origin;
      } catch {
        appOrigin = "";
      }
    }
    let allowed = false;
    if (origin) {
      try {
        const parsed = new URL(origin);
        allowed =
          parsed.origin === appOrigin ||
          parsed.host === host ||
          parsed.hostname === "localhost" ||
          parsed.hostname === "127.0.0.1";
      } catch {
        allowed = false;
      }
    }
    if (allowed && origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Requested-With"
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    return next();
  });

  app.get("/runtime-config.js", (_req, res) => {
    const rawApiUrl = String(
      process.env.BACKEND_API_URL || process.env.SUPABASE_FUNCTIONS_URL || ""
    ).trim();
    let apiUrl = "";
    if (rawApiUrl) {
      try {
        const parsed = new URL(rawApiUrl);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          apiUrl = parsed.href.replace(/\/+$/, "");
        }
      } catch {
        apiUrl = "";
      }
    }
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.status(200).send(`window.__TICKETCHAIN_CONFIG__ = ${JSON.stringify({ apiUrl })};`);
  });

  app.get("/favicon.ico", (_req, res) => {
    res.setHeader("Content-Type", "image/svg+xml");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.status(200).send(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#6366f1"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="system-ui,sans-serif" font-weight="800" font-size="28">TC</text></svg>'
    );
  });

  app.get("/api/health", (_req, res) => {
    const supa = getSupabaseDiagnostics();
    res.status(200).json({
      status: "ok",
      service: "ticketchain-backend",
      database: hasSupabaseConfig() ? "supabase" : "sqlite",
      supabase: {
        hasUrl: supa.hasUrl,
        validUrl: supa.validUrl,
        hasKey: supa.hasKey,
      },
      chainId: config.chainId,
      scannerRelayerConfigured: Boolean(config.scannerPrivateKey),
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/api/config", async (_req, res) => {
    try {
      const contracts = await loadContractsConfigAsync(config.chainId);
      const deployedChainId = Number(contracts.addresses?.chainId || 0);
      const targetChainId = Number(config.chainId);
      const chainMismatch = deployedChainId > 0 && deployedChainId !== targetChainId;

      res.json({
        chainId: targetChainId,
        addresses: chainMismatch ? null : contracts.addresses,
        deployedChainId: deployedChainId || null,
        abis: contracts.abis,
      });
    } catch (err) {
      res.status(500).json({ error: err?.message || "Failed to load config" });
    }
  });

  const apiWriteLimiter = createRateLimiter({ windowMs: 60_000, max: 60 });

  app.use("/api/auth", apiWriteLimiter, createAuthRouter());
  app.use("/api/account", createAccountRouter());
  app.use("/api/events", createEventsRouter());
  app.use("/api/tickets", createTicketsRouter());
  app.use("/api/listings", createListingsRouter());
  app.use("/api/scan", createScanRouter());
  app.use("/api/organisers", createOrganiserApplyRouter());
  app.use("/api/admin", createAdminRouter());
  app.use("/api/deploy", apiWriteLimiter, createDeployRouter());

  try {
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    app.use("/uploads", express.static(config.uploadsDir));
  } catch {
    // ignore uploads mount failure on restricted read-only containers
  }

  if (fs.existsSync(config.frontendDir)) {
    app.use(
      express.static(config.frontendDir, {
        etag: false,
        lastModified: false,
        setHeaders: (res) => {
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        },
      })
    );
  }

  app.use((err, _req, res, next) => {
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "Upload exceeds maximum request size (2 MB image max)." });
    }
    if (err instanceof SyntaxError && "body" in err) {
      return res.status(400).json({ error: "Invalid JSON request body." });
    }
    if (res.headersSent) {
      return next(err);
    }
    console.error("Unhandled Express error:", err);
    return res.status(err?.status || 500).json({ error: err?.message || "Internal server error" });
  });

  return { app, indexer };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isMain) {
  process.on("unhandledRejection", (err) => {
    console.error("Unhandled promise rejection:", err);
  });

  const { app, indexer } = createApp();
  indexer.start(1500);

  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(`TicketChain backend listening on http://0.0.0.0:${config.port}`);
  });

  const shutdown = () => {
    indexer.stop();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
