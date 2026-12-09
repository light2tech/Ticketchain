import { api } from "../api.js";
import { formatDate, formatEth, shortAddress } from "../config.js";
import { connectWallet, initWalletUI, renderTxStatus } from "../wallet.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let walletState = null;

const authStatusEl = document.getElementById("landing-auth-status");
const signedInPanel = document.getElementById("landing-signedin-panel");
const authFormsPanel = document.getElementById("landing-auth-forms");
const tabRegister = document.getElementById("landing-tab-register");
const tabLogin = document.getElementById("landing-tab-login");
const registerForm = document.getElementById("landing-register-form");
const loginForm = document.getElementById("landing-login-form");

function switchLandingTab(mode) {
  const isRegister = mode === "register";
  tabRegister?.classList.toggle("active", isRegister);
  tabLogin?.classList.toggle("active", !isRegister);
  tabRegister?.setAttribute("aria-selected", String(isRegister));
  tabLogin?.setAttribute("aria-selected", String(!isRegister));
  registerForm?.classList.toggle("hidden", !isRegister);
  loginForm?.classList.toggle("hidden", isRegister);
  renderTxStatus(authStatusEl, "idle");
}

tabRegister?.addEventListener("click", () => switchLandingTab("register"));
tabLogin?.addEventListener("click", () => switchLandingTab("login"));

document.getElementById("hero-signup-btn")?.addEventListener("click", (e) => {
  switchLandingTab("register");
  const target = document.getElementById("auth-portal");
  if (target) {
    e.preventDefault();
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    document.getElementById("landing-reg-name")?.focus({ preventScroll: true });
  }
});

document.getElementById("hero-login-btn")?.addEventListener("click", (e) => {
  switchLandingTab("login");
  const target = document.getElementById("auth-portal");
  if (target) {
    e.preventDefault();
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    document.getElementById("landing-login-email")?.focus({ preventScroll: true });
  }
});

function renderSignedInHeroAndCard(account) {
  document.body.classList.add("is-authenticated");
  const heroGroup = document.getElementById("hero-cta-group");
  if (heroGroup) {
    heroGroup.innerHTML = `
      <a href="/account.html" class="btn btn-primary">Open Event Tracker</a>
      <a href="#events-section" class="btn btn-secondary">Browse Upcoming Events</a>
    `;
  }
  if (signedInPanel && authFormsPanel) {
    authFormsPanel.classList.add("hidden");
    signedInPanel.classList.remove("hidden");
    document.getElementById("landing-user-name").textContent = `Signed in as ${account.fullName}`;
    document.getElementById("landing-user-meta").textContent = account.walletAddress
      ? `${account.email} · Linked wallet ${shortAddress(account.walletAddress)}`
      : `${account.email} · No wallet linked yet`;
  }
}

function renderSignedOutCard() {
  document.body.classList.remove("is-authenticated");
  if (signedInPanel && authFormsPanel) {
    signedInPanel.classList.add("hidden");
    authFormsPanel.classList.remove("hidden");
  }
}

async function syncAccountSession() {
  try {
    const res = await api.getAccountSession();
    if (res?.authenticated && res?.account) {
      renderSignedInHeroAndCard(res.account);
      return;
    }
  } catch {
    // not signed in
  }
  renderSignedOutCard();
}

registerForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("landing-register-submit");
  const fullName = document.getElementById("landing-reg-name").value.trim();
  const email = document.getElementById("landing-reg-email").value.trim();
  const password = document.getElementById("landing-reg-password").value;
  const confirm = document.getElementById("landing-reg-confirm").value;
  const walletAddress = document.getElementById("landing-reg-wallet").value.trim();

  if (password !== confirm) {
    renderTxStatus(authStatusEl, "failed", "Passwords do not match.");
    return;
  }

  btn.disabled = true;
  try {
    await api.registerAccount({ fullName, email, password, walletAddress });
    renderTxStatus(authStatusEl, "confirmed", "Account created! Opening your Event Tracker...");
    window.location.href = "/account.html";
  } catch (err) {
    renderTxStatus(authStatusEl, "failed", err.message || "Registration failed.");
    btn.disabled = false;
  }
});

loginForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("landing-login-submit");
  const email = document.getElementById("landing-login-email").value.trim();
  const password = document.getElementById("landing-login-password").value;

  btn.disabled = true;
  try {
    await api.loginAccount({ email, password });
    renderTxStatus(authStatusEl, "confirmed", "Signed in! Opening your Event Tracker...");
    window.location.href = "/account.html";
  } catch (err) {
    renderTxStatus(authStatusEl, "failed", err.message || "Login failed.");
    btn.disabled = false;
  }
});

document.getElementById("landing-demo-btn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api.loginDemoAccount();
    renderTxStatus(authStatusEl, "confirmed", "Demo account active! Opening Event Tracker...");
    window.location.href = "/account.html";
  } catch (err) {
    renderTxStatus(authStatusEl, "failed", err.message || "Could not start demo account.");
    btn.disabled = false;
  }
});

document.getElementById("landing-use-wallet-btn")?.addEventListener("click", async () => {
  try {
    if (!walletState?.address) {
      walletState = await connectWallet();
    }
    if (!walletState?.address) {
      renderTxStatus(authStatusEl, "failed", "Connect MetaMask first to fill your wallet address.");
      return;
    }
    document.getElementById("landing-reg-wallet").value = walletState.address;
  } catch (err) {
    renderTxStatus(authStatusEl, "failed", err.message || "Could not connect wallet.");
  }
});

document.getElementById("landing-logout-btn")?.addEventListener("click", async () => {
  try {
    await api.logoutAccount();
  } catch {
    // ignore
  }
  window.location.reload();
});

async function loadEvents() {
  const grid = document.getElementById("events-grid");
  const errEl = document.getElementById("events-error");

  try {
    const { events } = await api.getEvents();
    errEl.classList.add("hidden");

    if (!events.length) {
      grid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <h3>No events published yet</h3>
          <p>An organiser can create the first event from the <a href="/organiser.html" style="color: var(--primary); text-decoration: underline;">Organiser Portal</a>, or <a href="#auth-portal" style="color: var(--primary); text-decoration: underline;">create an account below</a> to get ready.</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = events
      .map((ev) => {
        const media = ev.imageUrl
          ? `<img class="card-media" referrerpolicy="no-referrer" src="${escapeHtml(ev.imageUrl)}" alt="${escapeHtml(ev.name)}" onerror="this.style.display='none'" />`
          : `<div class="card-placeholder">TicketChain Event</div>`;

        return `
          <article class="card">
            ${media}
            <div class="card-body">
              <h3 class="card-title">${escapeHtml(ev.name)}</h3>
              <p class="muted" style="margin: 0 0 0.75rem; font-size: 0.88rem;">
                ${escapeHtml(ev.venue || "Venue TBA")} · ${escapeHtml(formatDate(ev.eventDate))}
              </p>
              <div class="meta-list tabular-nums">
                <div class="meta-row">
                  <span class="muted">Face Price</span>
                  <strong>${escapeHtml(formatEth(ev.facePrice))} ETH</strong>
                </div>
                <div class="meta-row">
                  <span class="muted">Remaining</span>
                  <span>${ev.remaining} / ${ev.supply}</span>
                </div>
              </div>
              <div style="margin-top: 1rem; display: flex; gap: 0.5rem;">
                <a href="/event.html?id=${ev.eventId}" class="btn btn-primary" style="flex: 1;">
                  ${ev.remaining > 0 ? "Buy Tickets" : "View Event"}
                </a>
                ${
                  ev.activeListings > 0
                    ? `<a href="/market.html?eventId=${ev.eventId}" class="btn btn-secondary">Resale (${ev.activeListings})</a>`
                    : ""
                }
              </div>
            </div>
          </article>
        `;
      })
      .join("");
  } catch (err) {
    errEl.textContent = err.message || "Failed to load events.";
    errEl.classList.remove("hidden");
  }
}

initWalletUI({
  onUpdate: (state) => {
    walletState = state;
  },
});
syncAccountSession();
loadEvents();
