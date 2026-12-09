import { api } from "../api.js";
import { formatBps, formatDate, formatEth, shortAddress } from "../config.js";
import { connectWallet, initWalletUI, renderTxStatus } from "../wallet.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let walletState = null;
// Kept strictly in JS memory; persistent sessions use HttpOnly cookies across pages
let accountToken = "";
let dashboardData = null;

const statusEl = document.getElementById("account-status");
const authView = document.getElementById("auth-view");
const dashboardView = document.getElementById("dashboard-view");
const tabLogin = document.getElementById("tab-login");
const tabRegister = document.getElementById("tab-register");
const loginForm = document.getElementById("login-form");
const registerForm = document.getElementById("register-form");

function switchAuthTab(mode) {
  const isLogin = mode === "login";
  tabLogin.classList.toggle("active", isLogin);
  tabRegister.classList.toggle("active", !isLogin);
  tabLogin.setAttribute("aria-selected", String(isLogin));
  tabRegister.setAttribute("aria-selected", String(!isLogin));
  loginForm.classList.toggle("hidden", !isLogin);
  registerForm.classList.toggle("hidden", isLogin);
  renderTxStatus(statusEl, "idle");
}

tabLogin.addEventListener("click", () => switchAuthTab("login"));
tabRegister.addEventListener("click", () => switchAuthTab("register"));

function showAuthView() {
  document.body.classList.remove("is-authenticated");
  dashboardView.classList.add("hidden");
  authView.classList.remove("hidden");
}

function showDashboardView() {
  document.body.classList.add("is-authenticated");
  authView.classList.add("hidden");
  dashboardView.classList.remove("hidden");
}

function renderKPIs(summary) {
  const kpiEl = document.getElementById("dashboard-kpis");
  const totalRevenue =
    BigInt(summary.totalPrimaryRevenueWei || "0") +
    BigInt(summary.totalRoyaltyEarnedWei || "0");

  const items = [
    ["Created Events", String(summary.createdEventsCount || 0)],
    ["Total Earnings", `${formatEth(totalRevenue, 5)} ETH`],
    ["Tickets Owned", String(summary.ownedTicketsCount || 0)],
    ["Active Listings", String(summary.activeListingsCount || 0)],
    ["Tracked Events", String(summary.trackedEventsCount || 0)],
  ];

  kpiEl.innerHTML = items
    .map(
      ([label, val]) => `
      <div class="card">
        <div class="card-body">
          <div class="muted" style="font-size: 0.82rem;">${escapeHtml(label)}</div>
          <div class="kpi-value">${escapeHtml(val)}</div>
        </div>
      </div>
    `
    )
    .join("");
}

function populateAvailableEvents(availableEvents, trackedEvents) {
  const select = document.getElementById("track-event-select");
  const trackedSet = new Set((trackedEvents || []).map((e) => e.eventId));
  if (!availableEvents?.length) {
    select.innerHTML = `<option value="">No published events available yet</option>`;
    return;
  }

  select.innerHTML =
    `<option value="">Select an event to track...</option>` +
    availableEvents
      .map((ev) => {
        const suffix = trackedSet.has(ev.eventId) ? " (Tracked — update note)" : "";
        return `<option value="${ev.eventId}">#${ev.eventId} ${escapeHtml(ev.name)} — ${escapeHtml(formatDate(ev.eventDate))}${escapeHtml(suffix)}</option>`;
      })
      .join("");
}

function renderDashboard(query = "") {
  if (!dashboardData) return;
  const q = query.trim().toLowerCase();
  const {
    account,
    summary,
    createdEvents,
    trackedEvents,
    ownedTickets,
    recentTransactions,
    applications,
    availableEvents,
  } = dashboardData;

  document.getElementById("account-heading").textContent = `Welcome, ${account.fullName}`;
  document.getElementById("account-subheading").textContent = account.walletAddress
    ? `${account.email} · Linked wallet ${shortAddress(account.walletAddress)}`
    : `${account.email} · Link a wallet below to track on-chain events and tickets`;
  document.getElementById("account-wallet-input").value = account.walletAddress || "";

  const resetDemoBtn = document.getElementById("reset-demo-btn");
  const demoBanner = document.getElementById("demo-mode-banner");
  if (resetDemoBtn) {
    resetDemoBtn.classList.toggle("hidden", !account.isDemo);
  }
  if (demoBanner) {
    if (account.isDemo) {
      demoBanner.textContent =
        "Presentation Demo Mode — Explore Events, Resale Market, and My Tickets from the top navigation bar. Use Reset Demo Data anytime between rehearsals.";
      demoBanner.classList.remove("hidden");
    } else {
      demoBanner.classList.add("hidden");
      demoBanner.textContent = "";
    }
  }

  renderKPIs(summary);
  populateAvailableEvents(availableEvents, trackedEvents);

  // Tracked Events
  const trackedEl = document.getElementById("tracked-events-list");
  const filteredTracked = trackedEvents.filter(
    (ev) =>
      !q ||
      ev.name.toLowerCase().includes(q) ||
      ev.venue.toLowerCase().includes(q) ||
      ev.note.toLowerCase().includes(q) ||
      String(ev.eventId) === q
  );
  if (!filteredTracked.length) {
    trackedEl.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        ${
          trackedEvents.length
            ? "No tracked events match your search filter."
            : 'No events in your watchlist yet. Pick an event above or browse <a href="/index.html" style="color: var(--primary); text-decoration: underline;">Upcoming Events</a>.'
        }
      </div>
    `;
  } else {
    trackedEl.innerHTML = filteredTracked
      .map(
        (ev) => `
        <article class="card">
          <div class="card-body">
            <h3 class="card-title">${escapeHtml(ev.name)}</h3>
            <p class="muted" style="margin: 0 0 0.65rem; font-size: 0.85rem;">
              #${ev.eventId} · ${escapeHtml(ev.venue || "Venue TBA")} · ${escapeHtml(formatDate(ev.eventDate))}
            </p>
            ${
              ev.note
                ? `<p style="margin: 0 0 0.65rem; font-size: 0.88rem;">Note: ${escapeHtml(ev.note)}</p>`
                : ""
            }
            <div class="meta-list tabular-nums">
              <div class="meta-row"><span class="muted">Face Price</span><strong>${escapeHtml(formatEth(ev.facePrice))} ETH</strong></div>
              <div class="meta-row"><span class="muted">Remaining</span><span>${ev.remaining} / ${ev.supply}</span></div>
              <div class="meta-row"><span class="muted">Resale Listings</span><span>${ev.activeListings}</span></div>
            </div>
            <div style="display: flex; gap: 0.5rem; margin-top: 0.75rem;">
              <a href="/event.html?id=${ev.eventId}" class="btn btn-secondary btn-sm" style="flex: 1;">Open Event</a>
              <button type="button" class="btn btn-danger btn-sm untrack-btn" data-id="${ev.eventId}">Remove</button>
            </div>
          </div>
        </article>
      `
      )
      .join("");
  }

  // Created Events
  const createdEl = document.getElementById("created-events-list");
  const filteredCreated = createdEvents.filter(
    (ev) =>
      !q ||
      ev.name.toLowerCase().includes(q) ||
      ev.venue.toLowerCase().includes(q) ||
      String(ev.eventId) === q
  );
  if (!filteredCreated.length) {
    createdEl.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        ${
          !account.walletAddress
            ? "Link your organiser wallet address above to see your created events and earnings."
            : createdEvents.length
            ? "No created events match your search filter."
            : 'No events created by this wallet yet. Visit the <a href="/organiser.html" style="color: var(--primary); text-decoration: underline;">Organiser Portal</a> to create one.'
        }
      </div>
    `;
  } else {
    createdEl.innerHTML = filteredCreated
      .map(
        (ev) => `
        <article class="card">
          <div class="card-body">
            <h3 class="card-title">${escapeHtml(ev.name)}</h3>
            <p class="muted" style="margin: 0 0 0.65rem; font-size: 0.85rem;">
              #${ev.eventId} · ${escapeHtml(formatDate(ev.eventDate))}
            </p>
            <div class="meta-list tabular-nums">
              <div class="meta-row"><span class="muted">Sold / Supply</span><strong>${ev.sold} / ${ev.supply}</strong></div>
              <div class="meta-row"><span class="muted">Primary Revenue</span><strong>${escapeHtml(formatEth(ev.primaryRevenueWei, 6))} ETH</strong></div>
              <div class="meta-row"><span class="muted">Royalties (${escapeHtml(formatBps(ev.royaltyBps))})</span><strong>${escapeHtml(formatEth(ev.royaltyEarnedWei, 6))} ETH</strong></div>
              <div class="meta-row"><span class="muted">Resale Trades</span><span>${ev.resaleCount}</span></div>
            </div>
            <a href="/event.html?id=${ev.eventId}" class="btn btn-secondary btn-sm" style="margin-top: 0.75rem; width: 100%;">View Event</a>
          </div>
        </article>
      `
      )
      .join("");
  }

  // Owned Tickets
  const ticketsEl = document.getElementById("owned-tickets-list");
  const filteredTickets = ownedTickets.filter(
    (t) =>
      !q ||
      t.eventName.toLowerCase().includes(q) ||
      t.status.toLowerCase().includes(q) ||
      String(t.tokenId) === q
  );
  if (!filteredTickets.length) {
    ticketsEl.innerHTML = `
      <div class="empty-state">
        ${
          !account.walletAddress
            ? "Link your wallet address to track tickets you own."
            : ownedTickets.length
            ? "No tickets match your filter."
            : "No tickets owned by your linked wallet yet."
        }
      </div>
    `;
  } else {
    ticketsEl.innerHTML = filteredTickets
      .map(
        (t) => `
        <div style="border: 1px solid var(--border); border-radius: 10px; padding: 0.8rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
            <strong>Token #${t.tokenId} · ${escapeHtml(t.eventName)}</strong>
            <span class="tag ${t.status === "valid" ? "tag-valid" : t.status === "listed" ? "tag-listed" : "tag-used"}">${escapeHtml(t.status)}</span>
          </div>
          <p class="muted tabular-nums" style="margin: 0.35rem 0 0; font-size: 0.84rem;">
            Paid ${escapeHtml(formatEth(t.mintPrice))} ETH · ${escapeHtml(formatDate(t.eventDate))}${
          t.listingPrice ? ` · Listed at ${escapeHtml(formatEth(t.listingPrice))} ETH` : ""
        }
          </p>
        </div>
      `
      )
      .join("");
  }

  // Organiser Applications
  const appsEl = document.getElementById("account-applications-list");
  if (!applications.length) {
    appsEl.innerHTML = `<div class="empty-state">No organiser applications found for this email or wallet.</div>`;
  } else {
    appsEl.innerHTML = applications
      .map(
        (app) => `
        <div style="border: 1px solid var(--border); border-radius: 10px; padding: 0.8rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
            <strong>${escapeHtml(app.organisation)}</strong>
            <span class="tag ${app.status === "approved" ? "tag-valid" : app.status === "rejected" ? "tag-used" : "tag-listed"}">${escapeHtml(app.status)}</span>
          </div>
          <div class="mono muted" style="font-size: 0.8rem; margin-top: 0.25rem;">${escapeHtml(app.wallet_address)}</div>
          <p class="muted" style="margin: 0.35rem 0 0; font-size: 0.85rem;">${escapeHtml(app.event_description)}</p>
        </div>
      `
      )
      .join("");
  }

  // Activity Ledger
  const ledgerEl = document.getElementById("account-ledger");
  const filteredTx = recentTransactions.filter(
    (tx) =>
      !q ||
      tx.event_name.toLowerCase().includes(q) ||
      String(tx.event_id || "") === q ||
      String(tx.token_id || "") === q
  );
  if (!filteredTx.length) {
    ledgerEl.innerHTML = `<div class="empty-state">No on-chain activity recorded yet for your wallet or tracked events.</div>`;
  } else {
    ledgerEl.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Action</th>
              <th>Event</th>
              <th>Token</th>
              <th class="num">Amount (ETH)</th>
              <th class="num">Block</th>
              <th>Tx Hash</th>
            </tr>
          </thead>
          <tbody>
            ${filteredTx
              .map(
                (tx) => `
                <tr>
                  <td>${escapeHtml(tx.event_name)}</td>
                  <td class="tabular-nums">${tx.event_id ? `#${tx.event_id}` : "-"}</td>
                  <td class="tabular-nums">${tx.token_id ? `#${tx.token_id}` : "-"}</td>
                  <td class="num">${escapeHtml(formatEth(tx.amount_wei || "0", 5))}</td>
                  <td class="num">${tx.block_number}</td>
                  <td class="mono muted">${escapeHtml(shortAddress(tx.tx_hash))}</td>
                </tr>
              `
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  document.querySelectorAll(".untrack-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const eventId = Number(btn.dataset.id);
      try {
        await api.untrackEvent(eventId, accountToken);
        renderTxStatus(statusEl, "confirmed", `Removed event #${eventId} from tracked watchlist.`);
        await loadDashboard();
      } catch (err) {
        renderTxStatus(statusEl, "failed", err.message || "Failed to remove event.");
      }
    });
  });
}

async function loadDashboard() {
  try {
    if (!accountToken) {
      const session = await api.getAccountSession();
      if (!session?.authenticated) {
        dashboardData = null;
        showAuthView();
        return;
      }
    }
    dashboardData = await api.getAccountDashboard(accountToken);
    showDashboardView();
    renderDashboard(document.getElementById("dashboard-search").value);
  } catch (err) {
    accountToken = "";
    dashboardData = null;
    showAuthView();
  }
}

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("login-submit-btn");
  btn.disabled = true;
  try {
    const email = document.getElementById("login-email").value.trim();
    const password = document.getElementById("login-password").value;
    const res = await api.loginAccount({ email, password });
    accountToken = res.token || "";
    renderTxStatus(statusEl, "confirmed", "Signed in successfully.");
    loginForm.reset();
    await loadDashboard();
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Login failed.");
  } finally {
    btn.disabled = false;
  }
});

registerForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("register-submit-btn");
  const fullName = document.getElementById("reg-name").value.trim();
  const email = document.getElementById("reg-email").value.trim();
  const password = document.getElementById("reg-password").value;
  const confirm = document.getElementById("reg-confirm").value;
  const walletAddress = document.getElementById("reg-wallet").value.trim();

  if (password !== confirm) {
    renderTxStatus(statusEl, "failed", "Passwords do not match.");
    return;
  }

  btn.disabled = true;
  try {
    const res = await api.registerAccount({
      fullName,
      email,
      password,
      walletAddress,
    });
    accountToken = res.token || "";
    renderTxStatus(statusEl, "confirmed", "Account created and signed in.");
    registerForm.reset();
    await loadDashboard();
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Registration failed.");
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("reg-use-wallet-btn").addEventListener("click", async () => {
  try {
    if (!walletState?.address) {
      walletState = await connectWallet();
    }
    if (!walletState?.address) {
      renderTxStatus(statusEl, "failed", "Connect MetaMask first to fill your wallet address.");
      return;
    }
    document.getElementById("reg-wallet").value = walletState.address;
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Could not connect wallet.");
  }
});

document.getElementById("fill-connected-wallet-btn").addEventListener("click", () => {
  if (!walletState?.address) {
    renderTxStatus(statusEl, "failed", "Connect MetaMask first to fill your wallet address.");
    return;
  }
  document.getElementById("account-wallet-input").value = walletState.address;
});

document.getElementById("wallet-link-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const walletAddress = document.getElementById("account-wallet-input").value.trim();
    await api.updateAccountWallet(walletAddress, accountToken);
    renderTxStatus(
      statusEl,
      "confirmed",
      walletAddress ? "Linked wallet updated." : "Wallet unlinked."
    );
    await loadDashboard();
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Failed to update wallet.");
  }
});

document.getElementById("track-event-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const eventId = Number(document.getElementById("track-event-select").value);
  const note = document.getElementById("track-event-note").value.trim();
  if (!eventId) {
    renderTxStatus(statusEl, "failed", "Select an event to track.");
    return;
  }
  try {
    await api.trackEvent(eventId, note, accountToken);
    document.getElementById("track-event-note").value = "";
    renderTxStatus(statusEl, "confirmed", `Tracking event #${eventId}.`);
    await loadDashboard();
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Failed to track event.");
  }
});

document.getElementById("dashboard-search").addEventListener("input", (e) => {
  renderDashboard(e.target.value);
});

document.getElementById("account-demo-btn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await api.loginDemoAccount();
    accountToken = res.token || "";
    renderTxStatus(statusEl, "confirmed", "Demo account loaded! Ready for presentation.");
    await loadDashboard();
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Could not launch demo account.");
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("reset-demo-btn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api.resetDemoAccount(accountToken);
    renderTxStatus(statusEl, "confirmed", "Demo events, tickets, listings, and watchlist restored.");
    await loadDashboard();
  } catch (err) {
    renderTxStatus(statusEl, "failed", err.message || "Failed to reset demo data.");
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("refresh-dashboard-btn").addEventListener("click", async () => {
  await loadDashboard();
  renderTxStatus(statusEl, "confirmed", "Event tracker refreshed.");
});

document.getElementById("logout-btn").addEventListener("click", async () => {
  try {
    await api.logoutAccount(accountToken);
  } catch {
    // clear client view anyway
  }
  accountToken = "";
  dashboardData = null;
  showAuthView();
  renderTxStatus(statusEl, "confirmed", "Signed out.");
});

initWalletUI({
  onUpdate: async (state) => {
    walletState = state;
  },
});

const initialMode = new URLSearchParams(window.location.search).get("mode");
if (initialMode === "register" || initialMode === "login") {
  switchAuthTab(initialMode);
}

loadDashboard();
