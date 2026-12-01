import { api } from "../api.js";
import { formatDate, formatEth } from "../config.js";
import { initWalletUI } from "../wallet.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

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
          <p>An organiser can create the first event from the <a href="/organiser.html" style="color: var(--primary); text-decoration: underline;">Organiser Portal</a>.</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = events
      .map((ev) => {
        const media = ev.imageUrl
          ? `<img class="card-media" src="${escapeHtml(ev.imageUrl)}" alt="${escapeHtml(ev.name)}" />`
          : `<div class="card-placeholder">TicketChain Event</div>`;

        return `
          <article class="card">
            ${media}
            <div class="card-body">
              <h2 class="card-title">${escapeHtml(ev.name)}</h2>
              <p class="muted" style="margin: 0 0 0.75rem; font-size: 0.88rem;">
                ${escapeHtml(ev.venue || "Venue TBA")}
              </p>
              <div class="meta-list">
                <div class="meta-row">
                  <span class="muted">Date</span>
                  <span>${escapeHtml(formatDate(ev.eventDate))}</span>
                </div>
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

initWalletUI();
loadEvents();
