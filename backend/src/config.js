import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "../..");

dotenv.config({ path: path.join(ROOT_DIR, ".env") });

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function loadContractsConfig() {
  const sharedDir = path.join(ROOT_DIR, "shared");
  const addresses = readJsonIfExists(path.join(sharedDir, "addresses.json"));
  const eventTicketAbi = readJsonIfExists(
    path.join(sharedDir, "abis", "EventTicket.json")
  );
  const ticketMarketplaceAbi = readJsonIfExists(
    path.join(sharedDir, "abis", "TicketMarketplace.json")
  );

  return {
    addresses,
    abis: {
      EventTicket: eventTicketAbi,
      TicketMarketplace: ticketMarketplaceAbi,
    },
  };
}

const isVercel = Boolean(process.env.VERCEL);

export const config = {
  rootDir: ROOT_DIR,
  port: Number(process.env.PORT || 3000),
  rpcUrl: process.env.RPC_URL || "http://127.0.0.1:8545",
  chainId: Number(process.env.CHAIN_ID || 31337),
  scannerPrivateKey: process.env.SCANNER_PRIVATE_KEY || "",
  frontendDir: path.join(ROOT_DIR, "frontend"),
  sharedDir: path.join(ROOT_DIR, "shared"),
  uploadsDir: isVercel
    ? "/tmp/ticketchain-uploads"
    : path.join(ROOT_DIR, "backend", "uploads"),
  dbPath: isVercel
    ? "/tmp/ticketchain.db"
    : path.join(ROOT_DIR, "backend", "ticketchain.db"),
};
