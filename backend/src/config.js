import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { ethers } from "ethers";
import { hasSupabaseConfig, supabaseRest } from "./supabase.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "../..");

const preEnvPort = process.env.PORT;
dotenv.config({ path: path.join(ROOT_DIR, ".env") });
const isBehindNginx =
  Boolean(process.env.NGINX_PORT) &&
  Boolean(preEnvPort) &&
  preEnvPort === process.env.NGINX_PORT;
if (preEnvPort && !isBehindNginx) {
  process.env.PORT = preEnvPort;
}

function getCliPort() {
  const idx = process.argv.indexOf("--port");
  if (idx !== -1 && process.argv[idx + 1]) {
    const parsed = Number(process.argv[idx + 1]);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  const eqArg = process.argv.find((a) => a.startsWith("--port="));
  if (eqArg) {
    const parsed = Number(eqArg.slice("--port=".length));
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function isDirWritable(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const isServerless = Boolean(
  process.env.VERCEL ||
    process.env.VERCEL_ENV ||
    process.env.AWS_LAMBDA_FUNCTION_NAME
);

const localSharedDir = path.join(ROOT_DIR, "shared");
const RUNTIME_SHARED_DIR =
  !isServerless && isDirWritable(localSharedDir)
    ? localSharedDir
    : "/tmp/ticketchain-shared";

const localBackendDir = path.join(ROOT_DIR, "backend");
const localUploadsDir = path.join(localBackendDir, "uploads");
const canWriteLocalBackend = !isServerless && isDirWritable(localBackendDir);
const canWriteLocalUploads = !isServerless && isDirWritable(localUploadsDir);

export function loadContractsConfig() {
  const sharedDir = path.join(ROOT_DIR, "shared");
  const useOverlay = RUNTIME_SHARED_DIR !== sharedDir;
  const addresses =
    (useOverlay
      ? readJsonIfExists(path.join(RUNTIME_SHARED_DIR, "addresses.json"))
      : null) || readJsonIfExists(path.join(sharedDir, "addresses.json"));
  const eventTicketAbi =
    (useOverlay
      ? readJsonIfExists(path.join(RUNTIME_SHARED_DIR, "abis", "EventTicket.json"))
      : null) || readJsonIfExists(path.join(sharedDir, "abis", "EventTicket.json"));
  const ticketMarketplaceAbi =
    (useOverlay
      ? readJsonIfExists(
          path.join(RUNTIME_SHARED_DIR, "abis", "TicketMarketplace.json")
        )
      : null) ||
    readJsonIfExists(path.join(sharedDir, "abis", "TicketMarketplace.json"));

  return {
    addresses,
    abis: {
      EventTicket: eventTicketAbi,
      TicketMarketplace: ticketMarketplaceAbi,
    },
  };
}

const SUPABASE_CONTRACTS_CACHE = new Map();

export async function loadContractsConfigAsync(targetChainId = config.chainId) {
  const local = loadContractsConfig();
  const chainIdNum = Number(targetChainId);
  if (
    local?.addresses?.EventTicket &&
    local?.addresses?.TicketMarketplace &&
    Number(local.addresses.chainId) === chainIdNum
  ) {
    return local;
  }

  if (hasSupabaseConfig()) {
    const cached = SUPABASE_CONTRACTS_CACHE.get(chainIdNum);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    try {
      const rows = await supabaseRest("contract_configs", {
        query: `chain_id=eq.${encodeURIComponent(chainIdNum)}&select=chain_id,network,addresses,abis&limit=1`,
      });
      const row = rows?.[0];
      if (row?.addresses?.EventTicket && row?.abis?.EventTicket) {
        const value = {
          addresses: { ...row.addresses, chainId: Number(row.chain_id) },
          abis: {
            EventTicket: row.abis.EventTicket || local.abis.EventTicket,
            TicketMarketplace:
              row.abis.TicketMarketplace || local.abis.TicketMarketplace,
          },
        };
        SUPABASE_CONTRACTS_CACHE.set(chainIdNum, {
          value,
          expiresAt: Date.now() + 15_000,
        });
        return value;
      }
    } catch {
      // fall back to local disk config
    }
  }

  return local;
}

export function clearSupabaseContractsCache(targetChainId) {
  if (targetChainId !== undefined) {
    SUPABASE_CONTRACTS_CACHE.delete(Number(targetChainId));
  } else {
    SUPABASE_CONTRACTS_CACHE.clear();
  }
}

const DEFAULT_PUBLIC_RPCS = {
  31337: "http://127.0.0.1:8545",
  11155111: process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com",
  80002: process.env.AMOY_RPC_URL || "https://rpc-amoy.polygon.technology",
};

const VERIFIED_RPC_URL_CACHE = new Map();

export async function resolveRpcUrlForChain(chainId = config.chainId) {
  const target = Number(chainId);
  const cached = VERIFIED_RPC_URL_CACHE.get(target);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const candidate =
    target === Number(config.chainId)
      ? config.rpcUrl
      : DEFAULT_PUBLIC_RPCS[target] || config.rpcUrl;

  if (candidate && DEFAULT_PUBLIC_RPCS[target] && candidate !== DEFAULT_PUBLIC_RPCS[target]) {
    try {
      const res = await fetch(candidate, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const data = await res.json();
        const actualChain = Number(BigInt(data?.result || "0x0"));
        if (actualChain === target) {
          VERIFIED_RPC_URL_CACHE.set(target, { url: candidate, expiresAt: Date.now() + 60_000 });
          return candidate;
        }
        const fallback = DEFAULT_PUBLIC_RPCS[target];
        VERIFIED_RPC_URL_CACHE.set(target, { url: fallback, expiresAt: Date.now() + 60_000 });
        return fallback;
      }
    } catch {
      const fallback = DEFAULT_PUBLIC_RPCS[target];
      if (fallback) return fallback;
    }
  }

  return candidate || DEFAULT_PUBLIC_RPCS[target] || config.rpcUrl;
}

export async function getChainProvider(chainId = config.chainId) {
  const target = Number(chainId);
  const rpcUrl = await resolveRpcUrlForChain(target);
  const net = ethers.Network.from(target);
  return new ethers.JsonRpcProvider(rpcUrl, net, { staticNetwork: net });
}

const defaultChainId = Number(process.env.CHAIN_ID || 11155111);
const defaultRpcUrl =
  process.env.RPC_URL ||
  (defaultChainId === 31337
    ? "http://127.0.0.1:8545"
    : process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com");

const appEnvPort = isBehindNginx
  ? process.env.DEFAULT_APP_PORT || process.env.PORT || 3000
  : preEnvPort || process.env.DEFAULT_APP_PORT || process.env.PORT || 3000;
const resolvedPort = Number(getCliPort() || appEnvPort);

export const config = {
  rootDir: ROOT_DIR,
  port: resolvedPort,
  rpcUrl: defaultRpcUrl,
  chainId: defaultChainId,
  scannerPrivateKey: process.env.SCANNER_PRIVATE_KEY || "",
  frontendDir: path.join(ROOT_DIR, "frontend"),
  sharedDir: path.join(ROOT_DIR, "shared"),
  runtimeSharedDir: RUNTIME_SHARED_DIR,
  uploadsDir: canWriteLocalUploads ? localUploadsDir : "/tmp/ticketchain-uploads",
  dbPath: canWriteLocalBackend
    ? path.join(localBackendDir, "ticketchain.db")
    : "/tmp/ticketchain.db",
};

