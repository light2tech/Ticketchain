import { api } from "./api.js";
import { friendlyError, getConfig, shortAddress } from "./config.js";

const SESSION_KEY = "ticketchain_session";

function getStoredSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

function setStoredSession(session) {
  if (!session) {
    localStorage.removeItem(SESSION_KEY);
  } else {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  }
}

export async function getWalletState() {
  const cfg = await getConfig();
  if (!window.ethereum) {
    return {
      hasWallet: false,
      address: null,
      chainId: null,
      expectedChainId: Number(cfg.chainId),
      wrongNetwork: false,
      provider: null,
      signer: null,
    };
  }

  const provider = new window.ethers.BrowserProvider(window.ethereum);
  const accounts = await provider.send("eth_accounts", []);
  const network = await provider.getNetwork();
  const chainId = Number(network.chainId);
  const expectedChainId = Number(cfg.chainId);
  const address = accounts[0] ? window.ethers.getAddress(accounts[0]) : null;
  const signer = address ? await provider.getSigner() : null;

  return {
    hasWallet: true,
    address,
    chainId,
    expectedChainId,
    wrongNetwork: Boolean(address) && chainId !== expectedChainId,
    provider,
    signer,
  };
}

export async function connectWallet() {
  if (!window.ethereum) {
    throw new Error("No browser wallet detected. Please install MetaMask.");
  }
  const provider = new window.ethers.BrowserProvider(window.ethereum);
  await provider.send("eth_requestAccounts", []);
  return getWalletState();
}

function isUnrecognizedChainError(err) {
  const code =
    err?.code ??
    err?.data?.originalError?.code ??
    err?.info?.error?.code;
  const msg = String(err?.message || "").toLowerCase();
  return (
    code === 4902 ||
    msg.includes("unrecognized chain") ||
    msg.includes("not been added") ||
    msg.includes("try adding the chain")
  );
}

export async function switchNetwork(expectedChainId) {
  if (!window.ethereum) return;
  const targetId = Number(expectedChainId);
  const hexChainId = "0x" + targetId.toString(16);
  try {
    await window.ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: hexChainId }],
    });
  } catch (err) {
    if (!isUnrecognizedChainError(err)) {
      throw err;
    }
    if (targetId === 31337) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0x7a69",
            chainName: "Hardhat Local",
            rpcUrls: ["http://127.0.0.1:8545"],
            nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
          },
        ],
      });
    } else if (targetId === 80002) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0x13882",
            chainName: "Polygon Amoy Testnet",
            rpcUrls: ["https://rpc-amoy.polygon.technology"],
            nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
            blockExplorerUrls: ["https://amoy.polygonscan.com"],
          },
        ],
      });
    } else if (targetId === 11155111) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0xaa36a7",
            chainName: "Sepolia Testnet",
            rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com"],
            nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
            blockExplorerUrls: ["https://sepolia.etherscan.io"],
          },
        ],
      });
    } else {
      throw err;
    }
  }
}

export async function ensureAuthSession(signer, address) {
  const existing = getStoredSession();
  if (
    existing &&
    existing.address?.toLowerCase() === address.toLowerCase() &&
    Number(existing.expiresAt) > Date.now() + 30_000
  ) {
    return existing.token;
  }

  const { message } = await api.getNonce(address);
  const signature = await signer.signMessage(message);
  const verified = await api.verifyAuth(address, signature);
  setStoredSession(verified);
  return verified.token;
}

export async function getSignedContracts(signer) {
  const cfg = await getConfig();
  if (!cfg.addresses?.EventTicket || !cfg.addresses?.TicketMarketplace) {
    if (cfg.deployedChainId && cfg.deployedChainId !== Number(cfg.chainId)) {
      throw new Error(
        `Smart contracts are not deployed on chain ${cfg.chainId} yet (currently deployed on chain ${cfg.deployedChainId}). Open Admin (admin.html) to deploy with MetaMask.`
      );
    }
    throw new Error(
      "Smart contracts are not deployed yet. Open Admin (admin.html) to deploy with MetaMask."
    );
  }
  const ticket = new window.ethers.Contract(
    cfg.addresses.EventTicket,
    cfg.abis.EventTicket,
    signer
  );
  const marketplace = new window.ethers.Contract(
    cfg.addresses.TicketMarketplace,
    cfg.abis.TicketMarketplace,
    signer
  );
  return { ticket, marketplace, cfg };
}

export function renderTxStatus(el, state, message = "") {
  if (!el) return;
  el.classList.remove(
    "hidden",
    "banner-info",
    "banner-success",
    "banner-error",
    "banner-warn"
  );
  if (state === "idle") {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  if (state === "waiting") {
    el.classList.add("banner-warn");
    el.textContent = message || "Waiting for wallet confirmation...";
  } else if (state === "pending") {
    el.classList.add("banner-info");
    el.textContent = message || "Transaction pending on-chain...";
  } else if (state === "confirmed") {
    el.classList.add("banner-success");
    el.textContent = message || "Transaction confirmed!";
  } else if (state === "failed") {
    el.classList.add("banner-error");
    el.textContent = message || "Transaction failed.";
  }
}

export async function runTx(statusEl, sendFn, { contracts = [], onConfirmed } = {}) {
  try {
    renderTxStatus(statusEl, "waiting", "Waiting for wallet signature...");
    const tx = await sendFn();
    renderTxStatus(
      statusEl,
      "pending",
      `Transaction pending (${shortAddress(tx.hash)})...`
    );
    const receipt = await tx.wait();
    renderTxStatus(
      statusEl,
      "confirmed",
      `Confirmed! Tx: ${shortAddress(receipt.hash)}`
    );
    if (onConfirmed) await onConfirmed(receipt);
    return receipt;
  } catch (err) {
    renderTxStatus(statusEl, "failed", friendlyError(err, contracts));
    throw err;
  }
}

export async function syncNavbarAuth() {
  try {
    const res = await api.getAccountSession();
    const authed = Boolean(res?.authenticated && res?.account);
    document.body.classList.toggle("is-authenticated", authed);
    return res?.account || null;
  } catch {
    document.body.classList.remove("is-authenticated");
    return null;
  }
}

export async function initWalletUI({ onUpdate } = {}) {
  const connectBtn = document.getElementById("connect-wallet-btn");
  const walletLabel = document.getElementById("wallet-address");
  const networkBanner = document.getElementById("network-banner");

  syncNavbarAuth();

  async function refresh() {
    const state = await getWalletState();
    if (walletLabel) {
      if (state.address) {
        walletLabel.textContent = shortAddress(state.address);
        walletLabel.classList.remove("hidden");
      } else {
        walletLabel.classList.add("hidden");
      }
    }
    if (connectBtn) {
      connectBtn.textContent = state.address ? "Connected" : "Connect Wallet";
      connectBtn.disabled = !state.hasWallet;
      if (!state.hasWallet) connectBtn.textContent = "Install MetaMask";
    }
    if (networkBanner) {
      if (state.wrongNetwork) {
        networkBanner.classList.remove("hidden");
        const localhostHint =
          state.chainId === 1337 && state.expectedChainId === 31337
            ? " MetaMask's default Localhost 8545 uses chain 1337 while Hardhat uses 31337."
            : "";
        networkBanner.innerHTML = `
          <div>
            <div>Wrong network detected (connected chain ${state.chainId}, expected ${state.expectedChainId}).${localhostHint}</div>
            <div id="switch-network-error" class="muted hidden" style="font-size: 0.85rem; margin-top: 0.25rem;"></div>
          </div>
          <div style="display: flex; gap: 0.5rem; align-items: center; flex-shrink: 0;">
            <button type="button" class="btn btn-sm btn-primary" id="switch-network-btn">Switch Network</button>
            <button type="button" class="btn btn-sm btn-secondary" id="dismiss-network-btn">Dismiss</button>
          </div>
        `;
        document
          .getElementById("dismiss-network-btn")
          ?.addEventListener("click", () => {
            networkBanner.classList.add("hidden");
          });
        document
          .getElementById("switch-network-btn")
          ?.addEventListener("click", async () => {
            const errEl = document.getElementById("switch-network-error");
            try {
              if (errEl) errEl.classList.add("hidden");
              await switchNetwork(state.expectedChainId);
              await refresh();
            } catch (err) {
              if (errEl) {
                const baseMsg = err?.message || "Could not switch network.";
                const tip =
                  state.expectedChainId === 31337
                    ? " Ensure `npx hardhat node` is running on http://127.0.0.1:8545, or edit MetaMask's Localhost 8545 Chain ID to 31337 (or deploy to Sepolia/Amoy)."
                    : "";
                errEl.textContent = `${baseMsg}${tip}`;
                errEl.classList.remove("hidden");
              }
            }
          });
      } else {
        networkBanner.classList.add("hidden");
      }
    }
    if (onUpdate) await onUpdate(state);
    return state;
  }

  if (connectBtn) {
    connectBtn.addEventListener("click", async () => {
      try {
        await connectWallet();
        await refresh();
      } catch (err) {
        if (networkBanner) {
          networkBanner.classList.remove("hidden");
          networkBanner.textContent = err.message || "Failed to connect wallet.";
        }
      }
    });
  }

  if (window.ethereum) {
    window.ethereum.on("accountsChanged", () => refresh());
    window.ethereum.on("chainChanged", () => refresh());
  }

  return refresh();
}
