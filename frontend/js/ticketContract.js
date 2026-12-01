import { friendlyError, getConfig } from "./config.js";
import {
  connectWallet as connectBrowserWallet,
  getSignedContracts,
  switchNetwork,
} from "./wallet.js";

function resolveEventId(eventId) {
  if (eventId !== undefined && eventId !== null) {
    return Number(eventId);
  }
  if (typeof window !== "undefined") {
    const paramId = Number(new URLSearchParams(window.location.search).get("id"));
    if (Number.isInteger(paramId) && paramId > 0) {
      return paramId;
    }
  }
  return 1;
}

/**
 * Connects MetaMask, switches to the backend-configured chain if needed,
 * and returns the signed EventTicket contract and connected wallet address.
 */
export async function connectWallet() {
  let state = await connectBrowserWallet();
  if (state.wrongNetwork) {
    await switchNetwork(state.expectedChainId);
    state = await connectBrowserWallet();
  }
  if (!state.signer || !state.address) {
    throw new Error("Wallet connection did not return an active account.");
  }

  const { ticket, marketplace, cfg } = await getSignedContracts(state.signer);
  return {
    contract: ticket,
    marketplace,
    address: state.address,
    chainId: state.chainId,
    config: cfg,
  };
}

/**
 * Reads on-chain EventInfo for an event (defaults to ?id= or event #1)
 * and returns formatted pricing and supply fields including `priceEth`.
 */
export async function getTicketInfo(contract, eventId) {
  if (!contract) {
    throw new Error("Contract instance is required. Connect your wallet first.");
  }
  const targetEventId = resolveEventId(eventId);
  const ev = await contract.events(targetEventId);
  if (!ev || ev.organiser === window.ethers.ZeroAddress) {
    throw new Error(`Event #${targetEventId} has not been created on-chain yet.`);
  }

  return {
    eventId: targetEventId,
    organiser: ev.organiser,
    name: ev.name,
    metadataURI: ev.metadataURI,
    eventDate: Number(ev.eventDate),
    resaleDeadline: Number(ev.resaleDeadline),
    priceWei: ev.facePrice,
    priceEth: window.ethers.formatEther(ev.facePrice),
    supply: Number(ev.supply),
    sold: Number(ev.sold),
    remaining: Number(ev.supply) - Number(ev.sold),
    maxResaleBps: Number(ev.maxResaleBps),
    royaltyBps: Number(ev.royaltyBps),
    maxPerWallet: Number(ev.maxPerWallet),
    active: Boolean(ev.active),
  };
}

/**
 * Sends an on-chain EventTicket.buyTicket(eventId, quantity) transaction
 * with exact ETH value and waits for confirmation.
 */
export async function buyTicket(contract, eventId, quantity = 1) {
  if (!contract) {
    throw new Error("Contract instance is required. Connect your wallet first.");
  }
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1) {
    throw new Error("Quantity must be at least 1.");
  }

  const info = await getTicketInfo(contract, eventId);
  if (!info.active) {
    throw new Error(`Event #${info.eventId} is not active.`);
  }
  if (info.remaining < qty) {
    throw new Error(`Only ${info.remaining} ticket(s) remaining for Event #${info.eventId}.`);
  }

  const totalCost = BigInt(info.priceWei) * BigInt(qty);
  const tx = await contract.buyTicket(info.eventId, qty, { value: totalCost });
  const receipt = await tx.wait();
  return {
    tx,
    receipt,
    eventId: info.eventId,
    quantity: qty,
    totalWei: totalCost,
  };
}

/**
 * Formats wallet, RPC, or custom EventTicket contract errors cleanly.
 */
export function errorMessage(err, contract) {
  return friendlyError(err, contract ? [contract] : []);
}

export { getConfig };
