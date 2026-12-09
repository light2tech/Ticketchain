import { api } from "../api.js";
import { formatBps, formatDate, formatEth, shortAddress } from "../config.js";
import {
  ensureAuthSession,
  getSignedContracts,
  initWalletUI,
  renderTxStatus,
  runTx,
} from "../wallet.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let walletState = null;
let currentEvent = null;
let authToken = null;
let userProfile = null;
let currentCaptcha = null;
let accountProfile = null;
let trackedEventIds = new Set();

async function syncVerificationState() {
  if (!walletState?.address || !walletState?.signer) {
    authToken = null;
    userProfile = null;
    return;
  }
  try {
    const existing = JSON.parse(
      localStorage.getItem("ticketchain_session") || "null"
    );
    if (
      existing &&
      existing.address?.toLowerCase() === walletState.address.toLowerCase() &&
      Number(existing.expiresAt) > Date.now() + 30_000
    ) {
      authToken = existing.token;
      userProfile = await api.getMe(authToken);
    } else {
      authToken = null;
      userProfile = null;
    }
  } catch {
    authToken = null;
    userProfile = null;
  }
}

async function refreshCaptcha() {
  try {
    currentCaptcha = await api.getCaptcha();
    const promptEl = document.getElementById("captcha-prompt");
    const answerEl = document.getElementById("captcha-answer");
    if (promptEl && currentCaptcha?.prompt) {
      promptEl.textContent = currentCaptcha.prompt;
    }
    if (answerEl) {
      answerEl.value = "";
    }
  } catch {
    // ignore
  }
}

async function syncAccountState() {
  try {
    const res = await api.getAccountSession();
    accountProfile = res?.authenticated ? res.account : null;
    trackedEventIds = new Set((res?.trackedEventIds || []).map((id) => Number(id)));
  } catch {
    accountProfile = null;
    trackedEventIds = new Set();
  }
}

async function loadEvent() {
  const container = document.getElementById("event-detail");
  const params = new URLSearchParams(window.location.search);
  const eventId = params.get("id");

  if (!eventId) {
    container.innerHTML = `<div class="empty-state">Missing event ID. <a href="/index.html">Return to events</a></div>`;
    return;
  }

  try {
    const { event } = await api.getEvent(eventId);
    currentEvent = event;
    await Promise.all([syncVerificationState(), syncAccountState()]);
    renderEvent();
    await refreshCaptcha();
  } catch (err) {
    container.innerHTML = `<div class="banner banner-error">${escapeHtml(err.message)}</div>`;
  }
}

function renderEvent() {
  if (!currentEvent) return;
  const ev = currentEvent;
  const container = document.getElementById("event-detail");
  const maxQty = Math.max(1, Math.min(ev.remaining, ev.maxPerWallet));
  const soldOut = ev.remaining === 0;
  const isVerified = Boolean(userProfile?.verified);

  const media = ev.imageUrl
    ? `<img class="card-media" style="height: 260px;" src="${escapeHtml(ev.imageUrl)}" alt="${escapeHtml(ev.name)}" />`
    : `<div class="card-placeholder" style="height: 220px;">TicketChain Event #${ev.eventId}</div>`;

  container.innerHTML = `
    <div class="two-col" style="margin-top: 1rem;">
      <article class="card">
        ${media}
        <div class="card-body">
          <h1 style="margin-top: 0;">${escapeHtml(ev.name)}</h1>
          <p class="muted">${escapeHtml(ev.description || "Verified on-chain ERC-721 ticketed event.")}</p>
          <div class="meta-list">
            <div class="meta-row"><span class="muted">Venue</span><span>${escapeHtml(ev.venue || "TBA")}</span></div>
            <div class="meta-row"><span class="muted">Organiser</span><span class="mono">${escapeHtml(shortAddress(ev.organiser))}</span></div>
            <div class="meta-row"><span class="muted">Event Date</span><span>${escapeHtml(formatDate(ev.eventDate))}</span></div>
            <div class="meta-row"><span class="muted">Remaining Supply</span><strong>${ev.remaining} / ${ev.supply}</strong></div>
          </div>
          <div style="display: flex; gap: 0.6rem; align-items: center; margin-top: 1rem; padding-top: 0.9rem; border-top: 1px solid var(--border); flex-wrap: wrap;">
            ${
              accountProfile
                ? `<button id="toggle-track-btn" type="button" class="btn ${trackedEventIds.has(Number(ev.eventId)) ? "btn-accent" : "btn-secondary"} btn-sm">
                    ${trackedEventIds.has(Number(ev.eventId)) ? "Tracking Event (Remove)" : "Track Event in Account"}
                  </button>
                  <a href="/account.html" class="btn btn-secondary btn-sm">Open Event Tracker</a>`
                : `<a href="/account.html" class="btn btn-secondary btn-sm">Sign In to Track Event</a>`
            }
          </div>
        </div>
      </article>

      <aside class="card">
        <div class="card-body">
          <h2 class="card-title">Primary Ticket Purchase</h2>
          <div class="meta-list">
            <div class="meta-row"><span class="muted">Face Price</span><strong>${escapeHtml(formatEth(ev.facePrice))} ETH</strong></div>
            <div class="meta-row"><span class="muted">Max Resale Cap</span><span>${escapeHtml(formatBps(ev.maxResaleBps))} (${escapeHtml(formatEth(ev.maxResalePrice))} ETH)</span></div>
            <div class="meta-row"><span class="muted">Organiser Royalty</span><span>${escapeHtml(formatBps(ev.royaltyBps))}</span></div>
            <div class="meta-row"><span class="muted">Resale Deadline</span><span>${escapeHtml(formatDate(ev.resaleDeadline))}</span></div>
            <div class="meta-row"><span class="muted">Max Per Wallet / User</span><span>${ev.maxPerWallet}</span></div>
          </div>

          <div id="verify-box" style="margin-top: 1rem; padding-top: 0.9rem; border-top: 1px solid var(--border);">
            ${
              !walletState?.address
                ? `<p class="field-hint">Connect your wallet to verify your email/phone and buy tickets.</p>`
                : isVerified
                ? `<div class="banner banner-success" style="margin-bottom: 0.75rem;">Verified (${escapeHtml(userProfile.contactType)}: ${escapeHtml(userProfile.contactMasked)})</div>`
                : `
                  <div class="form-grid" style="margin-bottom: 0.85rem;">
                    <strong>Step 1: Anti-Bot Verification</strong>
                    <div class="form-row-2">
                      <div class="form-row">
                        <label for="verify-type">Method</label>
                        <select id="verify-type">
                          <option value="email">Email</option>
                          <option value="phone">Phone</option>
                        </select>
                      </div>
                      <div class="form-row">
                        <label for="verify-contact">Email or Phone</label>
                        <input id="verify-contact" type="text" placeholder="you@example.com" />
                      </div>
                    </div>
                    <button id="send-code-btn" type="button" class="btn btn-secondary btn-sm">Send Verification Code</button>
                    <div id="code-confirm-row" class="form-row hidden">
                      <label for="verify-code">6-Digit Code</label>
                      <div style="display: flex; gap: 0.5rem;">
                        <input id="verify-code" type="text" maxlength="6" placeholder="123456" />
                        <button id="confirm-code-btn" type="button" class="btn btn-accent btn-sm">Verify</button>
                      </div>
                      <span id="verify-hint" class="field-hint"></span>
                    </div>
                  </div>
                `
            }
          </div>

          <form id="buy-form" class="form-grid" style="margin-top: 0.75rem;">
            <div class="form-row">
              <label for="buy-qty">Quantity</label>
              <input id="buy-qty" type="number" min="1" max="${maxQty}" value="1" ${soldOut ? "disabled" : ""} />
              <span class="field-hint" id="buy-total">Total: ${escapeHtml(formatEth(ev.facePrice))} ETH</span>
            </div>

            <div class="form-row" style="padding: 0.7rem; border: 1px solid var(--border); border-radius: 8px; background: var(--bg);">
              <label id="captcha-prompt" for="captcha-answer">Human check: Loading...</label>
              <div style="display: flex; gap: 0.5rem;">
                <input id="captcha-answer" type="text" placeholder="Enter answer" required ${soldOut ? "disabled" : ""} />
                <button id="refresh-captcha-btn" type="button" class="btn btn-secondary btn-sm">Refresh</button>
              </div>
            </div>

            <button id="buy-btn" type="submit" class="btn btn-primary" ${soldOut ? "disabled" : ""}>
              ${soldOut ? "Sold Out" : "Buy Primary Ticket(s)"}
            </button>
          </form>

          ${
            ev.activeListings > 0
              ? `<p style="margin-top: 1rem;"><a href="/market.html?eventId=${ev.eventId}" class="btn btn-secondary" style="width: 100%;">View ${ev.activeListings} Resale Listing(s)</a></p>`
              : ""
          }
        </div>
      </aside>
    </div>
  `;

  const qtyInput = document.getElementById("buy-qty");
  const totalEl = document.getElementById("buy-total");
  qtyInput?.addEventListener("input", () => {
    const qty = Math.max(1, Math.min(maxQty, Number(qtyInput.value || 1)));
    const totalWei = BigInt(ev.facePrice) * BigInt(qty);
    totalEl.textContent = `Total: ${formatEth(totalWei)} ETH`;
  });

  document
    .getElementById("refresh-captcha-btn")
    ?.addEventListener("click", refreshCaptcha);

  document
    .getElementById("toggle-track-btn")
    ?.addEventListener("click", async () => {
      const statusEl = document.getElementById("tx-status");
      const btn = document.getElementById("toggle-track-btn");
      const eventId = Number(ev.eventId);
      const isTracked = trackedEventIds.has(eventId);
      if (btn) btn.disabled = true;
      try {
        if (isTracked) {
          await api.untrackEvent(eventId);
          trackedEventIds.delete(eventId);
          renderTxStatus(statusEl, "confirmed", `Removed "${ev.name}" from your tracked watchlist.`);
        } else {
          await api.trackEvent(eventId, "");
          trackedEventIds.add(eventId);
          renderTxStatus(statusEl, "confirmed", `Added "${ev.name}" to your Account Event Tracker.`);
        }
        renderEvent();
        await refreshCaptcha();
      } catch (err) {
        if (btn) btn.disabled = false;
        renderTxStatus(statusEl, "failed", err.message || "Failed to update event tracking.");
      }
    });

  document
    .getElementById("send-code-btn")
    ?.addEventListener("click", async () => {
      const statusEl = document.getElementById("tx-status");
      try {
        const contactType = document.getElementById("verify-type").value;
        const contactValue = document.getElementById("verify-contact").value;
        renderTxStatus(statusEl, "waiting", "Sign wallet login message...");
        authToken = await ensureAuthSession(
          walletState.signer,
          walletState.address
        );
        const res = await api.requestVerificationCode(
          contactType,
          contactValue,
          authToken
        );
        document.getElementById("code-confirm-row")?.classList.remove("hidden");
        const hintEl = document.getElementById("verify-hint");
        if (hintEl) {
          hintEl.textContent = res.devCode
            ? `MVP Dev Code: ${res.devCode} (check server logs in production)`
            : `Code sent to ${res.contactMasked}`;
        }
        renderTxStatus(statusEl, "confirmed", "Verification code sent.");
      } catch (err) {
        renderTxStatus(statusEl, "failed", err.message);
      }
    });

  document
    .getElementById("confirm-code-btn")
    ?.addEventListener("click", async () => {
      const statusEl = document.getElementById("tx-status");
      try {
        const code = document.getElementById("verify-code").value.trim();
        await api.confirmVerificationCode(code, authToken);
        userProfile = await api.getMe(authToken);
        renderTxStatus(statusEl, "confirmed", "Contact verified!");
        renderEvent();
        await refreshCaptcha();
      } catch (err) {
        renderTxStatus(statusEl, "failed", err.message);
      }
    });

  document.getElementById("buy-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("tx-status");
    if (!walletState?.address || !walletState?.signer) {
      renderTxStatus(statusEl, "failed", "Please connect your wallet first.");
      return;
    }
    if (walletState.wrongNetwork) {
      renderTxStatus(
        statusEl,
        "failed",
        "Please switch to the expected network before buying."
      );
      return;
    }

    let reservationId = null;
    let txStarted = false;
    try {
      authToken = await ensureAuthSession(
        walletState.signer,
        walletState.address
      );
      const qty = Number(qtyInput.value || 1);
      const answer = document.getElementById("captcha-answer").value.trim();

      const checkRes = await api.purchaseCheck(
        {
          eventId: ev.eventId,
          quantity: qty,
          captcha: currentCaptcha
            ? {
                challengeId: currentCaptcha.challengeId,
                expiresAt: currentCaptcha.expiresAt,
                signature: currentCaptcha.signature,
                answer,
              }
            : null,
        },
        authToken
      );
      reservationId = checkRes.reservationId;

      const totalWei = BigInt(ev.facePrice) * BigInt(qty);
      const { ticket } = await getSignedContracts(walletState.signer);
      txStarted = true;

      await runTx(
        statusEl,
        () => ticket.buyTicket(ev.eventId, qty, { value: totalWei }),
        {
          contracts: [ticket],
          onConfirmed: async () => {
            setTimeout(loadEvent, 2000);
          },
        }
      );
    } catch (err) {
      if (reservationId && authToken) {
        await api.releasePurchase(reservationId, authToken).catch(() => {});
      }
      await refreshCaptcha();
      if (!txStarted) {
        renderTxStatus(
          statusEl,
          "failed",
          err?.shortMessage || err?.message || "Purchase check failed."
        );
      }
    }
  });
}

initWalletUI({
  onUpdate: async (state) => {
    walletState = state;
    await syncVerificationState();
    if (currentEvent) {
      renderEvent();
      await refreshCaptcha();
    }
  },
});
loadEvent();
