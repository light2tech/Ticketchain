import fs from "node:fs";
import path from "node:path";
import express from "express";
import { ethers } from "ethers";
import {
  clearSupabaseContractsCache,
  config,
  getChainProvider,
  loadContractsConfigAsync,
} from "../config.js";
import { db } from "../db.js";
import { hasSupabaseConfig, supabaseRest } from "../supabase.js";
import { createRateLimiter, requireAuth } from "./auth.js";

async function checkOnChainAdmin(address) {
  const { addresses, abis } = await loadContractsConfigAsync(config.chainId);
  if (
    !addresses?.EventTicket ||
    !abis.EventTicket ||
    Number(addresses.chainId) !== Number(config.chainId)
  ) {
    return {
      ok: false,
      status: 503,
      error: `Smart contracts are not deployed on chain ${config.chainId} yet.`,
    };
  }
  const provider = await getChainProvider(Number(addresses.chainId || config.chainId));
  const ticketContract = new ethers.Contract(
    addresses.EventTicket,
    abis.EventTicket,
    provider
  );
  const DEFAULT_ADMIN_ROLE = await ticketContract.DEFAULT_ADMIN_ROLE();
  const isAdmin = await ticketContract.hasRole(DEFAULT_ADMIN_ROLE, address);
  if (!isAdmin) {
    return {
      ok: false,
      status: 403,
      error: "Access denied: DEFAULT_ADMIN_ROLE required",
    };
  }
  return { ok: true };
}

async function requireAdmin(req, res, next) {
  try {
    const check = await checkOnChainAdmin(req.userAddress);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }
    return next();
  } catch (err) {
    return res
      .status(503)
      .json({ error: `Unable to verify on-chain admin role: ${err.message}` });
  }
}

export function createOrganiserApplyRouter() {
  const router = express.Router();
  const applyLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

  router.post("/apply", applyLimiter, (req, res) => {
    const rawWallet = String(req.body?.walletAddress || "").trim();
    const name = String(req.body?.name || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const organisation = String(req.body?.organisation || "").trim();
    const eventDescription = String(req.body?.eventDescription || "").trim();

    if (!ethers.isAddress(rawWallet)) {
      return res.status(400).json({ error: "Valid walletAddress is required" });
    }
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !organisation || !eventDescription) {
      return res.status(400).json({
        error: "Name, valid email, organisation, and event description are required",
      });
    }

    const walletAddress = rawWallet.toLowerCase();
    const existingPending = db
      .prepare(
        "SELECT id FROM organiser_applications WHERE wallet_address = ? AND status = 'pending'"
      )
      .get(walletAddress);
    if (existingPending) {
      return res.status(409).json({
        error: "An application for this wallet is already pending review.",
      });
    }

    const info = db
      .prepare(
        `INSERT INTO organiser_applications (
          wallet_address, name, email, organisation, event_description, status
        ) VALUES (?, ?, ?, ?, ?, 'pending')`
      )
      .run(walletAddress, name, email, organisation, eventDescription);

    return res.status(201).json({
      id: Number(info.lastInsertRowid),
      walletAddress,
      status: "pending",
    });
  });

  return router;
}

export function createAdminRouter() {
  const router = express.Router();
  router.use(requireAuth, requireAdmin);

  const insertAuditStmt = db.prepare(`
    INSERT INTO admin_actions (admin_address, action, parameters, tx_hash)
    VALUES (?, ?, ?, ?)
  `);

  router.get("/applications", (_req, res) => {
    const applications = db
      .prepare(
        "SELECT * FROM organiser_applications ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC"
      )
      .all();
    return res.json({ applications });
  });

  router.post("/applications/:id/decision", (req, res) => {
    const appId = Number(req.params.id);
    const decision = String(req.body?.decision || "").trim().toLowerCase();
    const txHash = String(req.body?.txHash || "").trim();

    if (!Number.isInteger(appId) || appId <= 0) {
      return res.status(400).json({ error: "Invalid application ID" });
    }
    if (decision !== "approved" && decision !== "rejected") {
      return res
        .status(400)
        .json({ error: "Decision must be 'approved' or 'rejected'" });
    }
    if (decision === "approved" && !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return res.status(400).json({
        error: "Valid on-chain grantOrganiser txHash is required when approving",
      });
    }

    const appRow = db
      .prepare("SELECT * FROM organiser_applications WHERE id = ?")
      .get(appId);
    if (!appRow) {
      return res.status(404).json({ error: "Application not found" });
    }
    if (appRow.status !== "pending") {
      return res.status(409).json({ error: "Application has already been reviewed" });
    }

    db.transaction(() => {
      db.prepare(
        `UPDATE organiser_applications
         SET status = ?, reviewed_by = ?, tx_hash = ?, reviewed_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(decision, req.userAddress, txHash, appId);

      insertAuditStmt.run(
        req.userAddress,
        decision === "approved" ? "APPROVE_ORGANISER" : "REJECT_ORGANISER",
        JSON.stringify({
          applicationId: appId,
          applicantWallet: appRow.wallet_address,
          organisation: appRow.organisation,
        }),
        txHash
      );
    })();

    return res.json({ id: appId, status: decision, txHash });
  });

  router.get("/overview", (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase();

    const counts = {
      events: db.prepare("SELECT COUNT(*) AS c FROM events").get().c,
      tickets: db.prepare("SELECT COUNT(*) AS c FROM tickets").get().c,
      activeListings: db
        .prepare("SELECT COUNT(*) AS c FROM listings WHERE active = 1")
        .get().c,
      transactions: db.prepare("SELECT COUNT(*) AS c FROM transactions").get().c,
      scans: db.prepare("SELECT COUNT(*) AS c FROM scan_log").get().c,
      pendingApplications: db
        .prepare(
          "SELECT COUNT(*) AS c FROM organiser_applications WHERE status = 'pending'"
        )
        .get().c,
    };

    const isTokenQuery = /^[0-9]+$/.test(q);
    const likePattern = `%${q}%`;

    const events = q
      ? db
          .prepare(
            "SELECT * FROM events WHERE LOWER(organiser) LIKE ? OR LOWER(name) LIKE ? ORDER BY event_id DESC LIMIT 50"
          )
          .all(likePattern, likePattern)
      : db.prepare("SELECT * FROM events ORDER BY event_id DESC LIMIT 50").all();

    const tickets = q
      ? db
          .prepare(
            `SELECT * FROM tickets
             WHERE LOWER(owner) LIKE ? ${isTokenQuery ? "OR token_id = ?" : ""}
             ORDER BY token_id DESC LIMIT 50`
          )
          .all(...(isTokenQuery ? [likePattern, Number(q)] : [likePattern]))
      : db.prepare("SELECT * FROM tickets ORDER BY token_id DESC LIMIT 50").all();

    const listings = q
      ? db
          .prepare(
            `SELECT * FROM listings
             WHERE LOWER(seller) LIKE ? ${isTokenQuery ? "OR token_id = ?" : ""}
             ORDER BY updated_at DESC LIMIT 50`
          )
          .all(...(isTokenQuery ? [likePattern, Number(q)] : [likePattern]))
      : db
          .prepare("SELECT * FROM listings ORDER BY updated_at DESC LIMIT 50")
          .all();

    const transactions = q
      ? db
          .prepare(
            `SELECT * FROM transactions
             WHERE LOWER(from_addr) LIKE ? OR LOWER(to_addr) LIKE ? ${isTokenQuery ? "OR token_id = ?" : ""}
             ORDER BY id DESC LIMIT 50`
          )
          .all(
            ...(isTokenQuery
              ? [likePattern, likePattern, Number(q)]
              : [likePattern, likePattern])
          )
      : db
          .prepare("SELECT * FROM transactions ORDER BY id DESC LIMIT 50")
          .all();

    const scanLog = q
      ? db
          .prepare(
            `SELECT * FROM scan_log
             WHERE LOWER(signer) LIKE ? ${isTokenQuery ? "OR token_id = ?" : ""}
             ORDER BY id DESC LIMIT 50`
          )
          .all(...(isTokenQuery ? [likePattern, Number(q)] : [likePattern]))
      : db.prepare("SELECT * FROM scan_log ORDER BY id DESC LIMIT 50").all();

    // Flagged activity heuristics
    const nearLimitWallets = db
      .prepare(`
        SELECT t.owner AS wallet, COUNT(DISTINCT t.event_id) AS events_near_cap
        FROM tickets t
        JOIN events e ON e.event_id = t.event_id
        GROUP BY t.owner, t.event_id
        HAVING COUNT(*) >= CASE WHEN e.max_per_wallet > 1 THEN e.max_per_wallet - 1 ELSE 1 END
      `)
      .all();

    const walletEventMap = new Map();
    for (const row of nearLimitWallets) {
      walletEventMap.set(
        row.wallet,
        (walletEventMap.get(row.wallet) || 0) + 1
      );
    }
    const flaggedBulkBuyers = [...walletEventMap.entries()]
      .filter(([, count]) => count >= 2)
      .map(([wallet, eventCount]) => ({
        type: "NEAR_LIMIT_MULTI_EVENT",
        wallet,
        detail: `Bought near maxPerWallet across ${eventCount} events`,
      }));

    const flaggedFailedScans = db
      .prepare(`
        SELECT signer AS wallet, COUNT(*) AS failures
        FROM scan_log
        WHERE status IN ('INVALID', 'USED') AND signer != ''
        GROUP BY signer
        HAVING failures >= 3
      `)
      .all()
      .map((r) => ({
        type: "REPEATED_FAILED_SCANS",
        wallet: r.wallet,
        detail: `${r.failures} failed/used scan attempts`,
      }));

    const listingEventRows = db
      .prepare(`
        SELECT l.seller AS wallet, l.price AS price, e.face_price AS face_price, e.max_resale_bps AS max_resale_bps
        FROM listings l
        JOIN events e ON e.event_id = l.event_id
      `)
      .all();
    const capListingCounts = new Map();
    for (const r of listingEventRows) {
      try {
        const capWei =
          (BigInt(r.face_price) * BigInt(r.max_resale_bps)) / 10000n;
        if (capWei > 0n && BigInt(r.price) === capWei) {
          capListingCounts.set(
            r.wallet,
            (capListingCounts.get(r.wallet) || 0) + 1
          );
        }
      } catch {
        // Ignore malformed price rows
      }
    }
    const flaggedCapListings = [...capListingCounts.entries()]
      .filter(([, count]) => count >= 2)
      .map(([wallet, capCount]) => ({
        type: "REPEATED_CAP_LISTINGS",
        wallet,
        detail: `${capCount} listings priced at exact resale cap`,
      }));

    return res.json({
      counts,
      monitoring: {
        events,
        tickets,
        listings,
        transactions,
        scanLog,
      },
      flaggedActivity: [
        ...flaggedBulkBuyers,
        ...flaggedFailedScans,
        ...flaggedCapListings,
      ],
    });
  });

  router.get("/audit-log", (_req, res) => {
    const actions = db
      .prepare("SELECT * FROM admin_actions ORDER BY id DESC LIMIT 200")
      .all();
    return res.json({ actions });
  });

  router.post("/audit-log", (req, res) => {
    const action = String(req.body?.action || "").trim();
    const txHash = String(req.body?.txHash || "").trim();
    const parameters = req.body?.parameters ?? {};

    if (!action || action.length > 100) {
      return res.status(400).json({ error: "Valid action name is required" });
    }
    if (txHash && !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return res.status(400).json({ error: "Invalid txHash format" });
    }

    const info = insertAuditStmt.run(
      req.userAddress,
      action,
      JSON.stringify(parameters),
      txHash
    );

    return res.status(201).json({
      id: Number(info.lastInsertRowid),
      adminAddress: req.userAddress,
      action,
      txHash,
    });
  });

  return router;
}

function readCompiledArtifact(contractName) {
  const artifactPath = path.join(
    config.rootDir,
    "contracts",
    "artifacts",
    "contracts",
    `${contractName}.sol`,
    `${contractName}.json`
  );
  if (!fs.existsSync(artifactPath)) {
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  if (!parsed?.abi || !parsed?.bytecode) {
    return null;
  }
  return { abi: parsed.abi, bytecode: parsed.bytecode };
}

export function createDeployRouter() {
  const router = express.Router();

  router.get("/artifacts", async (_req, res) => {
    const { addresses } = await loadContractsConfigAsync(config.chainId);
    if (
      addresses?.EventTicket &&
      addresses?.TicketMarketplace &&
      Number(addresses.chainId) === Number(config.chainId)
    ) {
      return res.json({
        alreadyDeployed: true,
        chainId: Number(config.chainId),
        addresses,
      });
    }

    const eventTicket = readCompiledArtifact("EventTicket");
    const marketplace = readCompiledArtifact("TicketMarketplace");
    if (!eventTicket || !marketplace) {
      return res.status(503).json({
        error: "Compiled contract artifacts are missing. Run `npm run build` first.",
      });
    }

    let scannerAddress = "";
    if (config.scannerPrivateKey) {
      try {
        scannerAddress = new ethers.Wallet(config.scannerPrivateKey).address;
      } catch {
        scannerAddress = "";
      }
    }

    return res.json({
      alreadyDeployed: false,
      chainId: Number(config.chainId),
      scannerAddress,
      platformFeeBps: Number(process.env.PLATFORM_FEE_BPS || 250),
      EventTicket: eventTicket,
      TicketMarketplace: marketplace,
    });
  });

  router.post("/register", requireAuth, async (req, res) => {
    try {
      const { addresses: currentAddresses } = await loadContractsConfigAsync(config.chainId);
      if (
        currentAddresses?.EventTicket &&
        currentAddresses?.TicketMarketplace &&
        Number(currentAddresses.chainId) === Number(config.chainId)
      ) {
        return res.status(409).json({
          error: `Smart contracts are already deployed on chain ${config.chainId}.`,
        });
      }

      const rawTicket = String(req.body?.eventTicketAddress || "").trim();
      const rawMarket = String(req.body?.marketplaceAddress || "").trim();
      const rawScanner = String(req.body?.scannerAddress || "").trim();
      const requestedDeployBlock = Number(req.body?.deployBlock || 0);

      if (!ethers.isAddress(rawTicket) || !ethers.isAddress(rawMarket)) {
        return res.status(400).json({
          error: "Valid eventTicketAddress and marketplaceAddress are required.",
        });
      }

      const eventTicket = readCompiledArtifact("EventTicket");
      const marketplace = readCompiledArtifact("TicketMarketplace");
      if (!eventTicket || !marketplace) {
        return res.status(503).json({
          error: "Compiled contract artifacts are missing.",
        });
      }

      const eventTicketAddress = ethers.getAddress(rawTicket);
      const marketplaceAddress = ethers.getAddress(rawMarket);
      const chainId = Number(config.chainId);
      const provider = await getChainProvider(chainId);

      const [ticketCode, marketCode, latestBlock] = await Promise.all([
        provider.getCode(eventTicketAddress),
        provider.getCode(marketplaceAddress),
        provider.getBlockNumber(),
      ]);

      if (!ticketCode || ticketCode === "0x") {
        return res.status(400).json({
          error: `No contract bytecode found at EventTicket address ${eventTicketAddress} on chain ${chainId}.`,
        });
      }
      if (!marketCode || marketCode === "0x") {
        return res.status(400).json({
          error: `No contract bytecode found at TicketMarketplace address ${marketplaceAddress} on chain ${chainId}.`,
        });
      }

      const ticketContract = new ethers.Contract(
        eventTicketAddress,
        eventTicket.abi,
        provider
      );
      const marketContract = new ethers.Contract(
        marketplaceAddress,
        marketplace.abi,
        provider
      );

      const [
        linkedMarket,
        linkedTicket,
        defaultAdminRole,
        feeRecipient,
        platformFeeBps,
      ] = await Promise.all([
        ticketContract.marketplace(),
        marketContract.ticket(),
        ticketContract.DEFAULT_ADMIN_ROLE(),
        marketContract.feeRecipient(),
        marketContract.platformFeeBps(),
      ]);

      if (ethers.getAddress(linkedMarket) !== marketplaceAddress) {
        return res.status(400).json({
          error: "EventTicket.marketplace() does not match TicketMarketplace address.",
        });
      }
      if (ethers.getAddress(linkedTicket) !== eventTicketAddress) {
        return res.status(400).json({
          error: "TicketMarketplace.ticket() does not match EventTicket address.",
        });
      }

      const isAdmin = await ticketContract.hasRole(
        defaultAdminRole,
        req.userAddress
      );
      if (!isAdmin) {
        return res.status(403).json({
          error: "Only a wallet holding DEFAULT_ADMIN_ROLE on the deployed EventTicket contract can register this deployment.",
        });
      }

      let scanner = ethers.isAddress(rawScanner)
        ? ethers.getAddress(rawScanner)
        : ethers.getAddress(req.userAddress);
      if (config.scannerPrivateKey) {
        try {
          scanner = new ethers.Wallet(config.scannerPrivateKey).address;
        } catch {
          // keep fallback scanner
        }
      }

      const deployBlock =
        Number.isInteger(requestedDeployBlock) &&
        requestedDeployBlock > 0 &&
        requestedDeployBlock <= latestBlock
          ? requestedDeployBlock
          : latestBlock;

      const networkNames = {
        31337: "localhost",
        11155111: "sepolia",
        80002: "amoy",
      };

      const addresses = {
        chainId,
        network: networkNames[chainId] || `chain-${chainId}`,
        deployBlock,
        EventTicket: eventTicketAddress,
        TicketMarketplace: marketplaceAddress,
        deployer: ethers.getAddress(req.userAddress),
        scanner,
        feeRecipient: ethers.getAddress(feeRecipient),
        platformFeeBps: Number(platformFeeBps),
        updatedAt: new Date().toISOString(),
      };

      const targetSharedDir = config.runtimeSharedDir || config.sharedDir;
      const abisDir = path.join(targetSharedDir, "abis");
      fs.mkdirSync(abisDir, { recursive: true });
      fs.writeFileSync(
        path.join(abisDir, "EventTicket.json"),
        JSON.stringify(eventTicket.abi, null, 2)
      );
      fs.writeFileSync(
        path.join(abisDir, "TicketMarketplace.json"),
        JSON.stringify(marketplace.abi, null, 2)
      );
      fs.writeFileSync(
        path.join(targetSharedDir, "addresses.json"),
        JSON.stringify(addresses, null, 2)
      );

      if (hasSupabaseConfig()) {
        await supabaseRest("contract_configs", {
          method: "POST",
          query: "on_conflict=chain_id",
          prefer: "resolution=merge-duplicates",
          body: {
            chain_id: chainId,
            network: addresses.network,
            addresses,
            abis: {
              EventTicket: eventTicket.abi,
              TicketMarketplace: marketplace.abi,
            },
            updated_at: new Date().toISOString(),
          },
        }).catch(() => {});
        clearSupabaseContractsCache(chainId);
      }

      db.prepare(
        "DELETE FROM indexer_state WHERE key IN ('last_block', 'last_chain_id', 'last_contract')"
      ).run();

      return res.status(201).json({ addresses });
    } catch (err) {
      return res.status(500).json({
        error: err?.shortMessage || err?.message || "Failed to register deployment.",
      });
    }
  });

  return router;
}
