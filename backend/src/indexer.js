import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { config, loadContractsConfig } from "./config.js";
import { db } from "./db.js";

async function resolveEventMetadata(metadataUri) {
  if (!metadataUri) return { imageUrl: "", description: "", venue: "" };
  try {
    if (metadataUri.startsWith("/uploads/")) {
      const localPath = path.join(
        config.uploadsDir,
        path.basename(metadataUri)
      );
      if (fs.existsSync(localPath)) {
        const json = JSON.parse(fs.readFileSync(localPath, "utf8"));
        return {
          imageUrl: json.image || json.imageUrl || "",
          description: json.description || "",
          venue: json.venue || "",
        };
      }
    } else if (
      metadataUri.startsWith("http://") ||
      metadataUri.startsWith("https://")
    ) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(metadataUri, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const json = await res.json();
        return {
          imageUrl: json.image || json.imageUrl || "",
          description: json.description || "",
          venue: json.venue || "",
        };
      }
    }
  } catch {
    // Metadata fetch failures should never block chain indexing
  }
  return { imageUrl: "", description: "", venue: "" };
}

export function createIndexer({ database = db, rpcUrl = config.rpcUrl } = {}) {
  let timer = null;
  let syncing = false;
  let provider = null;
  let loggedOffline = false;

  const getStateStmt = database.prepare(
    "SELECT value FROM indexer_state WHERE key = ?"
  );
  const setStateStmt = database.prepare(
    "INSERT INTO indexer_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );

  const upsertEventStmt = database.prepare(`
    INSERT INTO events (
      event_id, organiser, name, metadata_uri, event_date, resale_deadline,
      face_price, supply, sold, max_resale_bps, royalty_bps, max_per_wallet,
      active, image_url, description, venue, created_tx
    ) VALUES (
      @event_id, @organiser, @name, @metadata_uri, @event_date, @resale_deadline,
      @face_price, @supply, 0, @max_resale_bps, @royalty_bps, @max_per_wallet,
      1, @image_url, @description, @venue, @created_tx
    )
    ON CONFLICT(event_id) DO UPDATE SET
      name = excluded.name,
      metadata_uri = excluded.metadata_uri,
      image_url = CASE WHEN excluded.image_url != '' THEN excluded.image_url ELSE events.image_url END,
      description = CASE WHEN excluded.description != '' THEN excluded.description ELSE events.description END,
      venue = CASE WHEN excluded.venue != '' THEN excluded.venue ELSE events.venue END
  `);

  const insertTicketStmt = database.prepare(`
    INSERT INTO tickets (token_id, event_id, owner, used, mint_price, minted_tx)
    VALUES (@token_id, @event_id, @owner, 0, @mint_price, @minted_tx)
    ON CONFLICT(token_id) DO NOTHING
  `);

  const incrementSoldStmt = database.prepare(
    "UPDATE events SET sold = sold + 1 WHERE event_id = ?"
  );

  const upsertListingStmt = database.prepare(`
    INSERT INTO listings (token_id, event_id, seller, price, active, listed_tx, updated_at)
    VALUES (@token_id, @event_id, @seller, @price, 1, @listed_tx, CURRENT_TIMESTAMP)
    ON CONFLICT(token_id) DO UPDATE SET
      seller = excluded.seller,
      price = excluded.price,
      active = 1,
      listed_tx = excluded.listed_tx,
      updated_at = CURRENT_TIMESTAMP
  `);

  const deactivateListingStmt = database.prepare(`
    UPDATE listings SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE token_id = ?
  `);

  const updateTicketOwnerStmt = database.prepare(
    "UPDATE tickets SET owner = ? WHERE token_id = ?"
  );

  const markTicketUsedStmt = database.prepare(
    "UPDATE tickets SET used = 1, used_tx = ?, used_at = CURRENT_TIMESTAMP WHERE token_id = ?"
  );

  const insertTxStmt = database.prepare(`
    INSERT OR IGNORE INTO transactions (
      tx_hash, log_index, event_name, event_id, token_id,
      from_addr, to_addr, amount_wei, royalty_wei, fee_wei, block_number
    ) VALUES (
      @tx_hash, @log_index, @event_name, @event_id, @token_id,
      @from_addr, @to_addr, @amount_wei, @royalty_wei, @fee_wei, @block_number
    )
  `);

  const getUserContactStmt = database.prepare(
    "SELECT contact_value, verified FROM users WHERE address = ?"
  );

  const clearPendingPurchaseStmt = database.prepare(
    "DELETE FROM user_purchases WHERE wallet_address = ? AND event_id = ? AND status = 'pending'"
  );

  const insertConfirmedPurchaseStmt = database.prepare(`
    INSERT OR IGNORE INTO user_purchases (
      user_key, wallet_address, event_id, quantity, status, token_id, expires_at
    ) VALUES (?, ?, ?, 1, 'confirmed', ?, 0)
  `);

  const MAX_LOG_BLOCK_RANGE = 10;

  async function queryEventRange(contract, eventName, fromBlock, toBlock) {
    const logs = [];
    for (let start = fromBlock; start <= toBlock; start += MAX_LOG_BLOCK_RANGE) {
      const end = Math.min(toBlock, start + MAX_LOG_BLOCK_RANGE - 1);
      const batch = await contract.queryFilter(eventName, start, end);
      logs.push(...batch);
    }
    return logs;
  }

  async function syncOnce() {
    if (syncing) return { skipped: true };
    const { addresses, abis } = loadContractsConfig();
    if (
      !addresses?.EventTicket ||
      !addresses?.TicketMarketplace ||
      !abis.EventTicket ||
      !abis.TicketMarketplace
    ) {
      return { skipped: true, reason: "contracts_not_deployed" };
    }

    const deployedChainId = Number(addresses.chainId || 0);
    if (deployedChainId && deployedChainId !== Number(config.chainId)) {
      if (!loggedOffline) {
        loggedOffline = true;
        console.warn(
          `Indexer paused: shared/addresses.json is on chain ${deployedChainId}, but backend CHAIN_ID is ${config.chainId}. Deploy contracts to chain ${config.chainId} to index.`
        );
      }
      return { skipped: true, reason: "chain_mismatch" };
    }

    syncing = true;
    try {
      if (!provider) {
        const net = ethers.Network.from(
          Number(addresses.chainId || config.chainId || 31337)
        );
        provider = new ethers.JsonRpcProvider(rpcUrl, net, {
          staticNetwork: net,
        });
      }

      const currentBlock = await provider.getBlockNumber();
      loggedOffline = false;
      const stored = getStateStmt.get("last_block");
      const storedChain = getStateStmt.get("last_chain_id")?.value;
      const storedContract = getStateStmt.get("last_contract")?.value;
      const currentChainKey = String(deployedChainId || config.chainId);
      const currentContractKey = addresses.EventTicket.toLowerCase();

      let fromBlock;
      if (
        stored &&
        storedChain === currentChainKey &&
        storedContract === currentContractKey
      ) {
        const parsed = Number(stored.value);
        // Handle local Hardhat node reset where chain block height drops below stored block
        fromBlock = parsed > currentBlock ? 0 : parsed + 1;
      } else {
        fromBlock = Math.max(0, Number(addresses.deployBlock || 0));
      }

      if (fromBlock > currentBlock) {
        return { processed: 0, lastBlock: currentBlock };
      }

      // Process up to 100 blocks per tick (chunked into 10-block getLogs calls) to stay within free-tier RPC limits
      const targetBlock = Math.min(currentBlock, fromBlock + 99);

      const ticketContract = new ethers.Contract(
        addresses.EventTicket,
        abis.EventTicket,
        provider
      );
      const marketContract = new ethers.Contract(
        addresses.TicketMarketplace,
        abis.TicketMarketplace,
        provider
      );

      const [
        createdLogs,
        mintedLogs,
        usedLogs,
        listedLogs,
        cancelledLogs,
        soldLogs,
      ] = await Promise.all([
        queryEventRange(ticketContract, "EventCreated", fromBlock, targetBlock),
        queryEventRange(ticketContract, "TicketMinted", fromBlock, targetBlock),
        queryEventRange(ticketContract, "TicketUsed", fromBlock, targetBlock),
        queryEventRange(marketContract, "Listed", fromBlock, targetBlock),
        queryEventRange(marketContract, "Cancelled", fromBlock, targetBlock),
        queryEventRange(marketContract, "Sold", fromBlock, targetBlock),
      ]);

      const allLogs = [
        ...createdLogs.map((l) => ({ type: "EventCreated", log: l })),
        ...mintedLogs.map((l) => ({ type: "TicketMinted", log: l })),
        ...usedLogs.map((l) => ({ type: "TicketUsed", log: l })),
        ...listedLogs.map((l) => ({ type: "Listed", log: l })),
        ...cancelledLogs.map((l) => ({ type: "Cancelled", log: l })),
        ...soldLogs.map((l) => ({ type: "Sold", log: l })),
      ].sort((a, b) => {
        if (a.log.blockNumber !== b.log.blockNumber) {
          return a.log.blockNumber - b.log.blockNumber;
        }
        return a.log.index - b.log.index;
      });

      // Pre-resolve metadata outside SQLite transaction
      const metadataCache = new Map();
      for (const item of allLogs) {
        if (item.type === "EventCreated") {
          const uri = item.log.args.metadataURI;
          metadataCache.set(uri, await resolveEventMetadata(uri));
        }
      }

      const applyBatch = database.transaction(() => {
        for (const item of allLogs) {
          const { type, log } = item;
          const args = log.args;

          if (type === "EventCreated") {
            const meta = metadataCache.get(args.metadataURI) || {
              imageUrl: "",
              description: "",
              venue: "",
            };
            upsertEventStmt.run({
              event_id: Number(args.eventId),
              organiser: args.organiser.toLowerCase(),
              name: args.name,
              metadata_uri: args.metadataURI,
              event_date: Number(args.eventDate),
              resale_deadline: Number(args.resaleDeadline),
              face_price: args.facePrice.toString(),
              supply: Number(args.supply),
              max_resale_bps: Number(args.maxResaleBps),
              royalty_bps: Number(args.royaltyBps),
              max_per_wallet: Number(args.maxPerWallet),
              image_url: meta.imageUrl,
              description: meta.description,
              venue: meta.venue,
              created_tx: log.transactionHash,
            });
            insertTxStmt.run({
              tx_hash: log.transactionHash,
              log_index: log.index,
              event_name: "EventCreated",
              event_id: Number(args.eventId),
              token_id: null,
              from_addr: args.organiser.toLowerCase(),
              to_addr: "",
              amount_wei: "0",
              royalty_wei: "0",
              fee_wei: "0",
              block_number: log.blockNumber,
            });
          } else if (type === "TicketMinted") {
            const txRes = insertTxStmt.run({
              tx_hash: log.transactionHash,
              log_index: log.index,
              event_name: "TicketMinted",
              event_id: Number(args.eventId),
              token_id: Number(args.tokenId),
              from_addr: ethers.ZeroAddress,
              to_addr: args.buyer.toLowerCase(),
              amount_wei: args.price.toString(),
              royalty_wei: "0",
              fee_wei: "0",
              block_number: log.blockNumber,
            });
            if (txRes.changes > 0) {
              const ticketRes = insertTicketStmt.run({
                token_id: Number(args.tokenId),
                event_id: Number(args.eventId),
                owner: args.buyer.toLowerCase(),
                mint_price: args.price.toString(),
                minted_tx: log.transactionHash,
              });
              if (ticketRes.changes > 0) {
                incrementSoldStmt.run(Number(args.eventId));
                const buyerAddr = args.buyer.toLowerCase();
                const userRow = getUserContactStmt.get(buyerAddr);
                const userKey =
                  userRow?.verified && userRow?.contact_value
                    ? userRow.contact_value
                    : buyerAddr;
                clearPendingPurchaseStmt.run(buyerAddr, Number(args.eventId));
                insertConfirmedPurchaseStmt.run(
                  userKey,
                  buyerAddr,
                  Number(args.eventId),
                  Number(args.tokenId)
                );
              }
            }
          } else if (type === "Listed") {
            upsertListingStmt.run({
              token_id: Number(args.tokenId),
              event_id: Number(args.eventId),
              seller: args.seller.toLowerCase(),
              price: args.price.toString(),
              listed_tx: log.transactionHash,
            });
            insertTxStmt.run({
              tx_hash: log.transactionHash,
              log_index: log.index,
              event_name: "Listed",
              event_id: Number(args.eventId),
              token_id: Number(args.tokenId),
              from_addr: args.seller.toLowerCase(),
              to_addr: "",
              amount_wei: args.price.toString(),
              royalty_wei: "0",
              fee_wei: "0",
              block_number: log.blockNumber,
            });
          } else if (type === "Cancelled") {
            deactivateListingStmt.run(Number(args.tokenId));
            insertTxStmt.run({
              tx_hash: log.transactionHash,
              log_index: log.index,
              event_name: "Cancelled",
              event_id: null,
              token_id: Number(args.tokenId),
              from_addr: args.seller.toLowerCase(),
              to_addr: "",
              amount_wei: "0",
              royalty_wei: "0",
              fee_wei: "0",
              block_number: log.blockNumber,
            });
          } else if (type === "Sold") {
            deactivateListingStmt.run(Number(args.tokenId));
            updateTicketOwnerStmt.run(
              args.buyer.toLowerCase(),
              Number(args.tokenId)
            );
            insertTxStmt.run({
              tx_hash: log.transactionHash,
              log_index: log.index,
              event_name: "Sold",
              event_id: Number(args.eventId),
              token_id: Number(args.tokenId),
              from_addr: args.seller.toLowerCase(),
              to_addr: args.buyer.toLowerCase(),
              amount_wei: args.price.toString(),
              royalty_wei: args.royalty.toString(),
              fee_wei: args.fee.toString(),
              block_number: log.blockNumber,
            });
          } else if (type === "TicketUsed") {
            markTicketUsedStmt.run(log.transactionHash, Number(args.tokenId));
            deactivateListingStmt.run(Number(args.tokenId));
            insertTxStmt.run({
              tx_hash: log.transactionHash,
              log_index: log.index,
              event_name: "TicketUsed",
              event_id: Number(args.eventId),
              token_id: Number(args.tokenId),
              from_addr: args.scanner.toLowerCase(),
              to_addr: "",
              amount_wei: "0",
              royalty_wei: "0",
              fee_wei: "0",
              block_number: log.blockNumber,
            });
          }
        }

        setStateStmt.run("last_block", String(targetBlock));
        setStateStmt.run("last_chain_id", currentChainKey);
        setStateStmt.run("last_contract", currentContractKey);
      });

      applyBatch();
      return { processed: allLogs.length, lastBlock: targetBlock };
    } finally {
      syncing = false;
    }
  }

  function start(intervalMs = 1500) {
    if (timer) return;
    const handleSyncError = (err) => {
      if (!loggedOffline) {
        loggedOffline = true;
        console.warn("Indexer waiting for RPC node:", err.message);
      }
    };
    syncOnce().catch(handleSyncError);
    timer = setInterval(() => {
      syncOnce().catch(handleSyncError);
    }, intervalMs);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { syncOnce, start, stop };
}
