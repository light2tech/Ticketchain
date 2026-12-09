import { api } from "../api.js";
import {
  clearConfigCache,
  formatDate,
  formatEth,
  friendlyError,
  shortAddress,
} from "../config.js";
import {
  connectWallet,
  ensureAuthSession,
  getSignedContracts,
  initWalletUI,
  renderTxStatus,
  runTx,
  switchNetwork,
} from "../wallet.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let walletState = null;
let adminToken = null;
let pendingConfirmAction = null;

function showGateMessage(title, desc, showLoginBtn = false, actionBtn = null) {
  const gateEl = document.getElementById("admin-gate");
  const contentEl = document.getElementById("admin-content");
  const loginBtn = document.getElementById("admin-login-btn");

  contentEl.classList.add("hidden");
  gateEl.classList.remove("hidden");
  gateEl.innerHTML = `<h2>${escapeHtml(title)}</h2><p class="muted">${escapeHtml(desc)}</p>${
    actionBtn
      ? `<button id="${escapeHtml(actionBtn.id)}" type="button" class="btn btn-primary" style="margin-top: 0.65rem;">${escapeHtml(actionBtn.label)}</button>`
      : ""
  }`;
  if (actionBtn?.onClick) {
    document.getElementById(actionBtn.id)?.addEventListener("click", actionBtn.onClick);
  }
  if (loginBtn) {
    loginBtn.classList.toggle("hidden", !showLoginBtn);
  }
}

function showDeployGate(expectedChainId) {
  const gateEl = document.getElementById("admin-gate");
  const contentEl = document.getElementById("admin-content");
  const loginBtn = document.getElementById("admin-login-btn");

  contentEl.classList.add("hidden");
  gateEl.classList.remove("hidden");
  if (loginBtn) {
    loginBtn.classList.add("hidden");
  }
  gateEl.innerHTML = `
    <h2>Deploy Smart Contracts to Chain ${escapeHtml(expectedChainId)}</h2>
    <p class="muted">No contracts are deployed on chain ${escapeHtml(expectedChainId)} yet. Click below to deploy <strong>EventTicket</strong> and <strong>TicketMarketplace</strong> directly from your connected MetaMask wallet (${escapeHtml(shortAddress(walletState.address))}).</p>
    <p class="muted" style="font-size: 0.9rem;">Make sure this wallet has test ETH on chain ${escapeHtml(expectedChainId)} for gas. Once deployed, this wallet becomes the on-chain Admin and your pending organiser applications will appear automatically.</p>
    <button id="deploy-contracts-btn" type="button" class="btn btn-primary" style="margin-top: 0.5rem;">Deploy Contracts with MetaMask</button>
  `;
  document
    .getElementById("deploy-contracts-btn")
    ?.addEventListener("click", deployContractsWithMetaMask);
}

async function deployContractsWithMetaMask() {
  const statusEl = document.getElementById("tx-status");
  const btn = document.getElementById("deploy-contracts-btn");
  if (!walletState?.signer || !walletState?.address) return;

  if (btn) {
    btn.disabled = true;
    btn.textContent = "Deploying...";
  }

  try {
    renderTxStatus(statusEl, "waiting", "Sign wallet login message to prepare deployment...");
    const token = await ensureAuthSession(
      walletState.signer,
      walletState.address
    );

    const artifacts = await api.getDeployArtifacts();
    if (artifacts.alreadyDeployed) {
      clearConfigCache();
      adminToken = token;
      renderTxStatus(statusEl, "confirmed", "Contracts are already deployed!");
      await checkAdminAccess();
      return;
    }

    const TicketFactory = new window.ethers.ContractFactory(
      artifacts.EventTicket.abi,
      artifacts.EventTicket.bytecode,
      walletState.signer
    );
    renderTxStatus(
      statusEl,
      "waiting",
      "Step 1/5: Confirm EventTicket deployment in MetaMask..."
    );
    const ticket = await TicketFactory.deploy(walletState.address);
    renderTxStatus(statusEl, "pending", "Step 1/5: Waiting for EventTicket confirmation...");
    await ticket.waitForDeployment();
    const ticketAddr = await ticket.getAddress();
    const deployReceipt = await ticket.deploymentTransaction().wait();

    const MarketFactory = new window.ethers.ContractFactory(
      artifacts.TicketMarketplace.abi,
      artifacts.TicketMarketplace.bytecode,
      walletState.signer
    );
    renderTxStatus(
      statusEl,
      "waiting",
      "Step 2/5: Confirm TicketMarketplace deployment in MetaMask..."
    );
    const marketplace = await MarketFactory.deploy(
      ticketAddr,
      walletState.address,
      Number(artifacts.platformFeeBps || 250),
      walletState.address
    );
    renderTxStatus(statusEl, "pending", "Step 2/5: Waiting for TicketMarketplace confirmation...");
    await marketplace.waitForDeployment();
    const marketAddr = await marketplace.getAddress();

    renderTxStatus(
      statusEl,
      "waiting",
      "Step 3/5: Confirm linking Marketplace in MetaMask..."
    );
    const setMpTx = await ticket.setMarketplace(marketAddr);
    renderTxStatus(statusEl, "pending", "Step 3/5: Waiting for setMarketplace confirmation...");
    await setMpTx.wait();

    renderTxStatus(
      statusEl,
      "waiting",
      "Step 4/5: Confirm granting ORGANISER_ROLE in MetaMask..."
    );
    const grantOrgTx = await ticket.grantOrganiser(walletState.address);
    renderTxStatus(statusEl, "pending", "Step 4/5: Waiting for grantOrganiser confirmation...");
    await grantOrgTx.wait();

    const scannerAddr = artifacts.scannerAddress || walletState.address;
    renderTxStatus(
      statusEl,
      "waiting",
      "Step 5/5: Confirm granting SCANNER_ROLE in MetaMask..."
    );
    const SCANNER_ROLE = await ticket.SCANNER_ROLE();
    const grantScanTx = await ticket.grantRole(SCANNER_ROLE, scannerAddr);
    renderTxStatus(statusEl, "pending", "Step 5/5: Waiting for grantRole(SCANNER_ROLE) confirmation...");
    await grantScanTx.wait();

    renderTxStatus(statusEl, "pending", "Saving deployed contract addresses to backend...");
    await api.registerDeployment(
      {
        eventTicketAddress: ticketAddr,
        marketplaceAddress: marketAddr,
        deployBlock: deployReceipt?.blockNumber || 0,
        scannerAddress: scannerAddr,
      },
      token
    );

    clearConfigCache();
    adminToken = token;
    renderTxStatus(
      statusEl,
      "confirmed",
      `Contracts deployed on chain ${artifacts.chainId}! EventTicket: ${shortAddress(ticketAddr)}`
    );
    await checkAdminAccess();
  } catch (err) {
    renderTxStatus(statusEl, "failed", friendlyError(err));
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Deploy Contracts with MetaMask";
    }
  }
}

async function checkAdminAccess() {
  if (!walletState?.address || !walletState?.signer) {
    adminToken = null;
    showGateMessage(
      "Connect Admin Wallet",
      "Connect a MetaMask wallet to deploy contracts or verify DEFAULT_ADMIN_ROLE on-chain.",
      false,
      {
        id: "gate-connect-wallet-btn",
        label: "Connect MetaMask",
        onClick: async () => {
          try {
            walletState = await connectWallet();
            await checkAdminAccess();
          } catch (err) {
            renderTxStatus(document.getElementById("tx-status"), "failed", err?.message || "Could not connect wallet.");
          }
        },
      }
    );
    return;
  }
  if (walletState.wrongNetwork) {
    showGateMessage(
      "Wrong Network",
      `Switch MetaMask from chain ${walletState.chainId} to expected chain ${walletState.expectedChainId} to continue.`,
      false,
      {
        id: "gate-switch-network-btn",
        label: `Switch to Chain ${walletState.expectedChainId}`,
        onClick: async () => {
          try {
            await switchNetwork(walletState.expectedChainId);
            window.location.reload();
          } catch (err) {
            renderTxStatus(document.getElementById("tx-status"), "failed", err?.message || "Could not switch network.");
          }
        },
      }
    );
    return;
  }

  try {
    const { ticket, cfg } = await getSignedContracts(walletState.signer);
    const DEFAULT_ADMIN_ROLE = await ticket.DEFAULT_ADMIN_ROLE();
    const isAdmin = await ticket.hasRole(DEFAULT_ADMIN_ROLE, walletState.address);
    if (!isAdmin) {
      adminToken = null;
      const deployerHint = cfg?.addresses?.deployer
        ? ` Initial admin is the deployer wallet (${shortAddress(cfg.addresses.deployer)}).`
        : "";
      showGateMessage(
        "Access denied",
        `Wallet ${shortAddress(walletState.address)} does not hold DEFAULT_ADMIN_ROLE on-chain.${deployerHint}`
      );
      return;
    }

    const stored = JSON.parse(
      localStorage.getItem("ticketchain_session") || "null"
    );
    if (
      stored &&
      stored.address?.toLowerCase() === walletState.address.toLowerCase() &&
      Number(stored.expiresAt) > Date.now() + 30_000
    ) {
      adminToken = stored.token;
    } else {
      adminToken = null;
    }

    if (!adminToken) {
      showGateMessage(
        "Admin Wallet Verified",
        "Click 'Sign In as Admin' to sign a session challenge and unlock admin APIs.",
        true
      );
      return;
    }

    document.getElementById("admin-login-btn")?.classList.add("hidden");
    document.getElementById("admin-gate").classList.add("hidden");
    document.getElementById("admin-content").classList.remove("hidden");
    await loadAllAdminData();
  } catch (err) {
    const msg = err?.message || "Unable to verify admin access.";
    if (msg.toLowerCase().includes("not deployed")) {
      showDeployGate(walletState.expectedChainId, msg);
    } else {
      showGateMessage("Access denied", msg);
    }
  }
}

async function loadContractStatus() {
  const { ticket, marketplace } = await getSignedContracts(walletState.signer);
  const [ticketPaused, marketPaused, feeBps, feeRecipient] = await Promise.all([
    ticket.paused(),
    marketplace.paused(),
    marketplace.platformFeeBps(),
    marketplace.feeRecipient(),
  ]);

  document.getElementById("ticket-pause-state").textContent = ticketPaused
    ? "PAUSED"
    : "ACTIVE";
  document.getElementById("market-pause-state").textContent = marketPaused
    ? "PAUSED"
    : "ACTIVE";
  document.getElementById("platform-fee-input").value = String(feeBps);
  document.getElementById("fee-recipient-input").value = feeRecipient;
}

async function loadAllAdminData(query = "") {
  if (!adminToken) return;
  try {
    await loadContractStatus();
    const [appsRes, overviewRes, auditRes] = await Promise.all([
      api.getAdminApplications(adminToken),
      api.getAdminOverview(query, adminToken),
      api.getAdminAuditLog(adminToken),
    ]);

    renderCounts(overviewRes.counts);
    renderApplications(appsRes.applications);
    renderFlagged(overviewRes.flaggedActivity);
    renderMonitoring(overviewRes.monitoring);
    renderAuditLog(auditRes.actions);
  } catch (err) {
    renderTxStatus(document.getElementById("tx-status"), "failed", err.message);
  }
}

function renderCounts(counts) {
  const el = document.getElementById("overview-counts");
  const items = [
    ["Events", counts.events],
    ["Tickets Minted", counts.tickets],
    ["Active Listings", counts.activeListings],
    ["Transactions", counts.transactions],
    ["Gate Scans", counts.scans],
    ["Pending Applications", counts.pendingApplications],
  ];
  el.innerHTML = items
    .map(
      ([label, val]) => `
      <div class="card"><div class="card-body">
        <div class="muted" style="font-size: 0.84rem;">${escapeHtml(label)}</div>
        <div style="font-size: 1.65rem; font-weight: 800;">${Number(val)}</div>
      </div></div>
    `
    )
    .join("");
}

function renderApplications(apps) {
  const el = document.getElementById("applications-list");
  if (!apps.length) {
    el.innerHTML = `<p class="muted">No organiser applications submitted yet.</p>`;
    return;
  }

  el.innerHTML = apps
    .map(
      (app) => `
      <div style="border: 1px solid var(--border); border-radius: 10px; padding: 0.85rem;">
        <div style="display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.5rem;">
          <div>
            <strong>${escapeHtml(app.organisation)}</strong> — ${escapeHtml(app.name)} (${escapeHtml(app.email)})
            <div class="mono muted" style="font-size: 0.82rem;">${escapeHtml(app.wallet_address)}</div>
          </div>
          <span class="tag ${app.status === "approved" ? "tag-valid" : app.status === "rejected" ? "tag-used" : "tag-listed"}">${escapeHtml(app.status)}</span>
        </div>
        <p class="muted" style="margin: 0.5rem 0;">${escapeHtml(app.event_description)}</p>
        ${
          app.status === "pending"
            ? `
              <div style="display: flex; gap: 0.5rem;">
                <button type="button" class="btn btn-accent btn-sm approve-app-btn" data-id="${app.id}" data-wallet="${escapeHtml(app.wallet_address)}">Approve &amp; Grant Role</button>
                <button type="button" class="btn btn-danger btn-sm reject-app-btn" data-id="${app.id}">Reject</button>
              </div>
            `
            : app.tx_hash
            ? `<div class="mono muted" style="font-size: 0.78rem;">Tx: ${escapeHtml(app.tx_hash)}</div>`
            : ""
        }
      </div>
    `
    )
    .join("");

  document.querySelectorAll(".approve-app-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const statusEl = document.getElementById("tx-status");
      try {
        const id = Number(btn.dataset.id);
        const applicant = btn.dataset.wallet;
        const { ticket } = await getSignedContracts(walletState.signer);

        const receipt = await runTx(
          statusEl,
          () => ticket.grantOrganiser(applicant),
          { contracts: [ticket] }
        );
        await api.decideAdminApplication(
          id,
          { decision: "approved", txHash: receipt.hash },
          adminToken
        );
        await loadAllAdminData(
          document.getElementById("monitor-search-input").value.trim()
        );
      } catch (err) {
        renderTxStatus(statusEl, "failed", err.message || "Approval failed.");
      }
    });
  });

  document.querySelectorAll(".reject-app-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const statusEl = document.getElementById("tx-status");
      try {
        const id = Number(btn.dataset.id);
        await api.decideAdminApplication(id, { decision: "rejected" }, adminToken);
        renderTxStatus(statusEl, "confirmed", "Application rejected.");
        await loadAllAdminData(
          document.getElementById("monitor-search-input").value.trim()
        );
      } catch (err) {
        renderTxStatus(statusEl, "failed", err.message || "Reject failed.");
      }
    });
  });
}

function renderFlagged(flagged) {
  const el = document.getElementById("flagged-list");
  if (!flagged.length) {
    el.innerHTML = `<p class="muted">No flagged activity detected.</p>`;
    return;
  }
  el.innerHTML = flagged
    .map(
      (f) => `
      <div class="banner banner-warn" style="margin-bottom: 0;">
        <div>
          <strong>${escapeHtml(f.type)}</strong> &bull; <span class="mono">${escapeHtml(f.wallet)}</span>
          <div style="font-size: 0.85rem;">${escapeHtml(f.detail)}</div>
        </div>
      </div>
    `
    )
    .join("");
}

function renderMonitoring(m) {
  const el = document.getElementById("monitoring-panels");
  el.innerHTML = `
    <div>
      <strong>Events (${m.events.length})</strong>
      <div class="meta-list">${m.events.slice(0, 10).map((e) => `<div class="meta-row"><span>#${e.event_id} ${escapeHtml(e.name)}</span><span class="mono">${escapeHtml(shortAddress(e.organiser))} (${e.sold}/${e.supply})</span></div>`).join("") || '<span class="muted">None</span>'}</div>
    </div>
    <div>
      <strong>Tickets (${m.tickets.length})</strong>
      <div class="meta-list">${m.tickets.slice(0, 10).map((t) => `<div class="meta-row"><span>Token #${t.token_id} (Event #${t.event_id})</span><span class="mono">${escapeHtml(shortAddress(t.owner))} ${t.used ? "USED" : "UNUSED"}</span></div>`).join("") || '<span class="muted">None</span>'}</div>
    </div>
    <div>
      <strong>Listings (${m.listings.length})</strong>
      <div class="meta-list">${m.listings.slice(0, 10).map((l) => `<div class="meta-row"><span>Token #${l.token_id} (${l.active ? "ACTIVE" : "CLOSED"})</span><span class="mono">${escapeHtml(formatEth(l.price))} ETH by ${escapeHtml(shortAddress(l.seller))}</span></div>`).join("") || '<span class="muted">None</span>'}</div>
    </div>
    <div>
      <strong>Recent Transactions (${m.transactions.length})</strong>
      <div class="meta-list">${m.transactions.slice(0, 10).map((tx) => `<div class="meta-row"><span>${escapeHtml(tx.event_name)} ${tx.token_id ? `#${tx.token_id}` : ""}</span><span class="mono">${escapeHtml(shortAddress(tx.tx_hash))}</span></div>`).join("") || '<span class="muted">None</span>'}</div>
    </div>
    <div>
      <strong>Gate Scan Log (${m.scanLog.length})</strong>
      <div class="meta-list">${m.scanLog.slice(0, 10).map((s) => `<div class="meta-row"><span>Token #${s.token_id} — ${escapeHtml(s.status)}</span><span class="muted">${escapeHtml(s.reason)}</span></div>`).join("") || '<span class="muted">None</span>'}</div>
    </div>
  `;
}

function renderAuditLog(actions) {
  const el = document.getElementById("audit-log-list");
  if (!actions.length) {
    el.innerHTML = `<p class="muted">No admin actions recorded yet.</p>`;
    return;
  }
  el.innerHTML = actions
    .map(
      (a) => `
      <div class="meta-row">
        <div>
          <strong>${escapeHtml(a.action)}</strong>
          <div class="mono muted" style="font-size: 0.78rem;">Admin: ${escapeHtml(shortAddress(a.admin_address))} &bull; ${escapeHtml(a.parameters)}</div>
        </div>
        <div style="text-align: right;">
          <div class="muted" style="font-size: 0.78rem;">${escapeHtml(a.created_at)}</div>
          ${a.tx_hash ? `<div class="mono muted" style="font-size: 0.76rem;">${escapeHtml(shortAddress(a.tx_hash))}</div>` : ""}
        </div>
      </div>
    `
    )
    .join("");
}

function openTypedConfirm(expectedWord, title, desc, onConfirmed) {
  const dialog = document.getElementById("confirm-dialog");
  document.getElementById("confirm-dialog-title").textContent = title;
  document.getElementById("confirm-dialog-desc").textContent = desc;
  document.getElementById("confirm-expected-word").textContent = expectedWord;
  const input = document.getElementById("confirm-word-input");
  const errEl = document.getElementById("confirm-word-error");
  input.value = "";
  errEl.classList.add("hidden");
  pendingConfirmAction = { expectedWord, onConfirmed };
  dialog.showModal();
}

document
  .getElementById("confirm-cancel-btn")
  .addEventListener("click", () => {
    document.getElementById("confirm-dialog").close();
    pendingConfirmAction = null;
  });

document
  .getElementById("confirm-dialog-form")
  .addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!pendingConfirmAction) return;
    const val = document.getElementById("confirm-word-input").value.trim();
    const errEl = document.getElementById("confirm-word-error");
    if (val !== pendingConfirmAction.expectedWord) {
      errEl.textContent = `Please type ${pendingConfirmAction.expectedWord} exactly.`;
      errEl.classList.remove("hidden");
      return;
    }
    const fn = pendingConfirmAction.onConfirmed;
    pendingConfirmAction = null;
    document.getElementById("confirm-dialog").close();
    try {
      await fn();
    } catch (err) {
      renderTxStatus(
        document.getElementById("tx-status"),
        "failed",
        err.message || "Admin action failed."
      );
    }
  });

function bindPauseButtons() {
  const statusEl = document.getElementById("tx-status");
  const bind = (btnId, word, title, desc, fn) => {
    document.getElementById(btnId).addEventListener("click", () => {
      openTypedConfirm(word, title, desc, fn);
    });
  };

  bind(
    "pause-ticket-btn",
    "PAUSE",
    "Pause EventTicket",
    "Blocks new events and primary ticket purchases.",
    async () => {
      const { ticket } = await getSignedContracts(walletState.signer);
      const receipt = await runTx(statusEl, () => ticket.pause(), {
        contracts: [ticket],
      });
      await api.recordAdminAction(
        { action: "PAUSE_EVENT_TICKET", parameters: {}, txHash: receipt.hash },
        adminToken
      );
      await loadAllAdminData();
    }
  );

  bind(
    "unpause-ticket-btn",
    "UNPAUSE",
    "Unpause EventTicket",
    "Restores event creation and primary ticket purchases.",
    async () => {
      const { ticket } = await getSignedContracts(walletState.signer);
      const receipt = await runTx(statusEl, () => ticket.unpause(), {
        contracts: [ticket],
      });
      await api.recordAdminAction(
        { action: "UNPAUSE_EVENT_TICKET", parameters: {}, txHash: receipt.hash },
        adminToken
      );
      await loadAllAdminData();
    }
  );

  bind(
    "pause-market-btn",
    "PAUSE",
    "Pause TicketMarketplace",
    "Blocks resale listings and resale purchases.",
    async () => {
      const { marketplace } = await getSignedContracts(walletState.signer);
      const receipt = await runTx(statusEl, () => marketplace.pause(), {
        contracts: [marketplace],
      });
      await api.recordAdminAction(
        { action: "PAUSE_MARKETPLACE", parameters: {}, txHash: receipt.hash },
        adminToken
      );
      await loadAllAdminData();
    }
  );

  bind(
    "unpause-market-btn",
    "UNPAUSE",
    "Unpause TicketMarketplace",
    "Restores resale listings and resale purchases.",
    async () => {
      const { marketplace } = await getSignedContracts(walletState.signer);
      const receipt = await runTx(statusEl, () => marketplace.unpause(), {
        contracts: [marketplace],
      });
      await api.recordAdminAction(
        { action: "UNPAUSE_MARKETPLACE", parameters: {}, txHash: receipt.hash },
        adminToken
      );
      await loadAllAdminData();
    }
  );
}

document.getElementById("fee-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const statusEl = document.getElementById("tx-status");
  const errEl = document.getElementById("fee-error");
  const bps = Number(document.getElementById("platform-fee-input").value);
  if (!Number.isInteger(bps) || bps < 0 || bps > 500) {
    errEl.textContent = "Platform fee must be an integer between 0 and 500 bps (5%).";
    errEl.classList.remove("hidden");
    return;
  }
  errEl.classList.add("hidden");

  try {
    const { marketplace } = await getSignedContracts(walletState.signer);
    const receipt = await runTx(statusEl, () => marketplace.setPlatformFee(bps), {
      contracts: [marketplace],
    });
    await api.recordAdminAction(
      { action: "SET_PLATFORM_FEE", parameters: { bps }, txHash: receipt.hash },
      adminToken
    );
    await loadAllAdminData();
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Failed to update fee.");
  }
});

document
  .getElementById("recipient-form")
  .addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("tx-status");
    const recipient = document
      .getElementById("fee-recipient-input")
      .value.trim();
    if (!window.ethers.isAddress(recipient)) {
      renderTxStatus(statusEl, "failed", "Invalid recipient address.");
      return;
    }

    try {
      const { marketplace } = await getSignedContracts(walletState.signer);
      const receipt = await runTx(
        statusEl,
        () => marketplace.setFeeRecipient(recipient),
        { contracts: [marketplace] }
      );
      await api.recordAdminAction(
        {
          action: "SET_FEE_RECIPIENT",
          parameters: { recipient },
          txHash: receipt.hash,
        },
        adminToken
      );
      await loadAllAdminData();
    } catch (err) {
      renderTxStatus(
        statusEl,
        "failed",
        err.message || "Failed to update recipient."
      );
    }
  });

document
  .getElementById("grant-scanner-btn")
  .addEventListener("click", async () => {
    const statusEl = document.getElementById("tx-status");
    const addr = document.getElementById("scanner-address-input").value.trim();
    if (!window.ethers.isAddress(addr)) {
      renderTxStatus(statusEl, "failed", "Enter a valid scanner address.");
      return;
    }
    try {
      const { ticket } = await getSignedContracts(walletState.signer);
      const SCANNER_ROLE = await ticket.SCANNER_ROLE();
      const receipt = await runTx(
        statusEl,
        () => ticket.grantRole(SCANNER_ROLE, addr),
        { contracts: [ticket] }
      );
      await api.recordAdminAction(
        { action: "GRANT_SCANNER", parameters: { address: addr }, txHash: receipt.hash },
        adminToken
      );
      await loadAllAdminData();
    } catch (err) {
      renderTxStatus(statusEl, "failed", err.message || "Failed to grant scanner.");
    }
  });

document
  .getElementById("revoke-scanner-btn")
  .addEventListener("click", async () => {
    const statusEl = document.getElementById("tx-status");
    const addr = document.getElementById("scanner-address-input").value.trim();
    if (!window.ethers.isAddress(addr)) {
      renderTxStatus(statusEl, "failed", "Enter a valid scanner address.");
      return;
    }
    try {
      const { ticket } = await getSignedContracts(walletState.signer);
      const SCANNER_ROLE = await ticket.SCANNER_ROLE();
      const receipt = await runTx(
        statusEl,
        () => ticket.revokeRole(SCANNER_ROLE, addr),
        { contracts: [ticket] }
      );
      await api.recordAdminAction(
        { action: "REVOKE_SCANNER", parameters: { address: addr }, txHash: receipt.hash },
        adminToken
      );
      await loadAllAdminData();
    } catch (err) {
      renderTxStatus(statusEl, "failed", err.message || "Failed to revoke scanner.");
    }
  });

document
  .getElementById("monitor-search-form")
  .addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = document.getElementById("monitor-search-input").value.trim();
    await loadAllAdminData(q);
  });

document
  .getElementById("admin-login-btn")
  .addEventListener("click", async () => {
    if (!walletState?.signer || !walletState?.address) return;
    try {
      adminToken = await ensureAuthSession(
        walletState.signer,
        walletState.address
      );
      await checkAdminAccess();
    } catch (err) {
      renderTxStatus(
        document.getElementById("tx-status"),
        "failed",
        err.message || "Admin sign-in failed."
      );
    }
  });

bindPauseButtons();
initWalletUI({
  onUpdate: async (state) => {
    walletState = state;
    await checkAdminAccess();
  },
});
