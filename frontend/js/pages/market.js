import { api } from "../api.js";
import { formatBps, formatDate, formatEth, shortAddress } from "../config.js";
import {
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

async function populateEventFilter() {
  const select = document.getElementById("event-filter");
  const params = new URLSearchParams(window.location.search);
  const initialEventId = params.get("eventId") || "";

  try {
    const { events } = await api.getEvents();
    select.innerHTML = `<option value="">All Events</option>${events
      .map(
        (ev) =>
          `<option value="${ev.eventId}" ${String(ev.eventId) === initialEventId ? "selected" : ""}>${escapeHtml(ev.name)}</option>`
      )
      .join("")}`;
  } catch {
    // ignore filter fetch errors
  }

  select.addEventListener("change", () => loadListings());
}

async function loadListings() {
  const grid = document.getElementById("listings-grid");
  const filter = document.getElementById("event-filter")?.value || "";

  try {
    const { listings } = await api.getListings(filter);
    if (!listings.length) {
      grid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <h3>No active resale listings</h3>
          <p>Check back later or browse <a href="/index.html" style="color: var(--primary); text-decoration: underline;">primary tickets</a>.</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = listings
      .map((item) => {
        const isOwn =
          walletState?.address &&
          walletState.address.toLowerCase() === item.seller.toLowerCase();

        return `
          <article class="card">
            <div class="card-body">
              <div style="display: flex; justify-content: space-between; align-items: center;">
                <span class="mono muted">Token #${item.tokenId}</span>
                <span class="tag tag-listed">Resale</span>
              </div>
              <h2 class="card-title" style="margin-top: 0.4rem;">${escapeHtml(item.eventName)}</h2>
              <p class="muted" style="margin: 0 0 0.7rem; font-size: 0.85rem;">
                Seller: <span class="mono">${escapeHtml(shortAddress(item.seller))}</span>
              </p>

              <div class="meta-list">
                <div class="meta-row"><span class="muted">Resale Price</span><strong>${escapeHtml(formatEth(item.price))} ETH</strong></div>
                <div class="meta-row"><span class="muted">Seller Receives</span><span>${escapeHtml(formatEth(item.sellerAmount, 6))} ETH</span></div>
                <div class="meta-row"><span class="muted">Organiser Royalty (${escapeHtml(formatBps(item.royaltyBps))})</span><span>${escapeHtml(formatEth(item.royalty, 6))} ETH</span></div>
                <div class="meta-row"><span class="muted">Platform Fee (${escapeHtml(formatBps(item.platformFeeBps))})</span><span>${escapeHtml(formatEth(item.fee, 6))} ETH</span></div>
                <div class="meta-row"><span class="muted">Resale Deadline</span><span>${escapeHtml(formatDate(item.resaleDeadline))}</span></div>
              </div>

              <button
                type="button"
                class="btn btn-primary buy-resale-btn"
                data-token-id="${item.tokenId}"
                data-price-wei="${item.price}"
                style="width: 100%; margin-top: 0.9rem;"
                ${isOwn ? "disabled" : ""}
              >
                ${isOwn ? "Your Listing" : `Buy for ${escapeHtml(formatEth(item.price))} ETH`}
              </button>
            </div>
          </article>
        `;
      })
      .join("");

    document.querySelectorAll(".buy-resale-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const statusEl = document.getElementById("tx-status");
        if (!walletState?.signer) {
          statusEl.className = "banner banner-warn";
          statusEl.textContent = "Connect your wallet to buy a resale ticket.";
          return;
        }
        if (walletState.wrongNetwork) {
          statusEl.className = "banner banner-warn";
          statusEl.textContent = "Switch to the expected network first.";
          return;
        }

        let txStarted = false;
        try {
          const tokenId = Number(btn.dataset.tokenId);
          const priceWei = BigInt(btn.dataset.priceWei);
          const { ticket, marketplace } = await getSignedContracts(
            walletState.signer
          );
          txStarted = true;

          await runTx(
            statusEl,
            () => marketplace.buyResale(tokenId, { value: priceWei }),
            {
              contracts: [ticket, marketplace],
              onConfirmed: () => setTimeout(loadListings, 2000),
            }
          );
        } catch (err) {
          if (!txStarted) {
            renderTxStatus(statusEl, "failed", err?.message || "Unable to complete resale purchase.");
          }
        }
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="banner banner-error">${escapeHtml(err.message)}</div>`;
  }
}

initWalletUI({
  onUpdate: async (state) => {
    walletState = state;
    await loadListings();
  },
});
populateEventFilter();
