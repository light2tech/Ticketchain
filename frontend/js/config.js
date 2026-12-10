function resolveApiUrl() {
  const raw =
    typeof window !== "undefined" ? window.__TICKETCHAIN_CONFIG__?.apiUrl || "" : "";
  if (!raw) return "";
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href.replace(/\/+$/, "");
    }
  } catch {
    // ignore malformed runtime apiUrl
  }
  return "";
}

export const API_URL = resolveApiUrl();

let cachedConfig = null;

export function clearConfigCache() {
  cachedConfig = null;
}

export async function getConfig() {
  if (cachedConfig) return cachedConfig;
  let res;
  try {
    res = await fetch(`${API_URL}/api/config`);
  } catch {
    await new Promise((r) => setTimeout(r, 600));
    res = await fetch(`${API_URL}/api/config`);
  }
  if (!res.ok) {
    throw new Error("Failed to load TicketChain configuration from backend");
  }
  cachedConfig = await res.json();
  return cachedConfig;
}

export function shortAddress(addr) {
  if (!addr) return "";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export function formatEth(weiValue, decimals = 4) {
  if (weiValue === null || weiValue === undefined) return "0";
  const ethStr = window.ethers.formatEther(BigInt(weiValue));
  const [whole, frac = ""] = ethStr.split(".");
  if (!frac) return whole;
  const trimmed = frac.slice(0, decimals).replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}

export function formatDate(unixSeconds) {
  if (!unixSeconds) return "-";
  return new Date(Number(unixSeconds) * 1000).toLocaleString();
}

export function formatBps(bps) {
  return `${(Number(bps) / 100).toFixed(2).replace(/\.00$/, "")}%`;
}

const ERROR_MESSAGES = {
  ZeroAddress: "An invalid zero address was provided.",
  InvalidName: "Event name cannot be empty.",
  InvalidDates: "Event date must be in the future and resale deadline must be on or before the event date.",
  InvalidSupply: "Ticket supply must be greater than zero.",
  InvalidMaxResaleBps: "Maximum resale cap must be at least 100% (10000 bps).",
  InvalidRoyaltyBps: "Organiser royalty cannot exceed 50% (5000 bps).",
  InvalidMaxPerWallet: "Max tickets per wallet must be at least 1.",
  EventNotFound: "Event not found on-chain.",
  EventNotActive: "This event is no longer active.",
  InvalidQuantity: "Ticket quantity must be at least 1.",
  InsufficientSupply: "Not enough tickets remaining for this event.",
  WalletLimitExceeded: "Purchase exceeds the maximum tickets allowed per wallet.",
  IncorrectPayment: "Payment sent does not match the exact ticket total.",
  PayoutFailed: "Recipient rejected ETH transfer.",
  TicketNotFound: "Ticket does not exist.",
  TicketAlreadyUsed: "This ticket has already been scanned and cannot be transferred or resold.",
  TransferRestricted: "Tickets can only be transferred through the TicketChain marketplace.",
  FeeTooHigh: "Platform fee cannot exceed 5% (500 bps).",
  NotTicketOwner: "Only the ticket owner can list this ticket.",
  ResaleDeadlinePassed: "The resale deadline for this event has already passed.",
  PriceExceedsCap: "Listing price exceeds the event's maximum resale price cap.",
  MarketplaceNotApproved: "Please approve the TicketChain marketplace before listing.",
  AlreadyListed: "This ticket is already listed for resale.",
  ListingNotActive: "This resale listing is no longer active.",
  NotSeller: "Only the listing seller can cancel.",
  BuyerIsSeller: "You cannot purchase your own resale listing.",
  EnforcedPause: "This contract is currently paused by the administrator.",
  AccessControlUnauthorizedAccount: "Your connected wallet does not have the required on-chain role (e.g. ORGANISER_ROLE).",
};

export function friendlyError(err, contracts = []) {
  if (!err) return "Unknown error occurred.";
  if (err.code === "ACTION_REJECTED" || err.code === 4001) {
    return "Transaction cancelled in wallet.";
  }
  if (err.code === "INSUFFICIENT_FUNDS") {
    return "Insufficient ETH balance to pay for this transaction and gas.";
  }

  const rawData = err?.data || err?.info?.error?.data || err?.revert?.args;
  if (typeof rawData === "string" && rawData.startsWith("0x")) {
    for (const contract of contracts) {
      if (!contract?.interface) continue;
      try {
        const parsed = contract.interface.parseError(rawData);
        if (parsed?.name && ERROR_MESSAGES[parsed.name]) {
          return ERROR_MESSAGES[parsed.name];
        }
        if (parsed?.name) {
          return `Transaction reverted: ${parsed.name}`;
        }
      } catch {
        // try next interface
      }
    }
  }

  const msg = err.shortMessage || err.reason || err.message || "";
  for (const [key, friendly] of Object.entries(ERROR_MESSAGES)) {
    if (msg.includes(key)) return friendly;
  }
  if (msg.toLowerCase().includes("user rejected")) {
    return "Transaction cancelled in wallet.";
  }
  return msg || "Transaction failed.";
}
