import { api } from "../api.js";
import { formatBps, formatDate, formatEth } from "../config.js";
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

function setDefaultDates() {
  const dateEl = document.getElementById("ev-date");
  const deadlineEl = document.getElementById("ev-deadline");
  if (!dateEl.value) {
    const evDt = new Date(Date.now() + 7 * 86400_000);
    dateEl.value = evDt.toISOString().slice(0, 16);
  }
  if (!deadlineEl.value) {
    const dlDt = new Date(Date.now() + 6 * 86400_000);
    deadlineEl.value = dlDt.toISOString().slice(0, 16);
  }
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });
}

async function checkOrganiserRole() {
  const noticeEl = document.getElementById("role-notice");
  if (!walletState?.address || !walletState?.signer) {
    noticeEl.textContent = "Connect a wallet holding ORGANISER_ROLE to publish events.";
    return;
  }
  try {
    const { ticket } = await getSignedContracts(walletState.signer);
    const ORGANISER_ROLE = await ticket.ORGANISER_ROLE();
    const hasRole = await ticket.hasRole(ORGANISER_ROLE, walletState.address);
    noticeEl.textContent = hasRole
      ? "ORGANISER_ROLE verified on-chain. Ready to publish."
      : "Connected wallet does not currently hold ORGANISER_ROLE.";
  } catch (err) {
    const msg = String(err?.message || "").toLowerCase();
    noticeEl.innerHTML = msg.includes("not deployed")
      ? `Smart contracts are not deployed on this chain yet. <a href="/admin.html">Go to Admin to deploy with MetaMask</a>.`
      : "Unable to check on-chain role (verify network &amp; deployment).";
  }
}

async function loadOrganiserEvents() {
  const listEl = document.getElementById("organiser-events");
  if (!walletState?.address) {
    listEl.innerHTML = `<div class="empty-state">Connect your wallet to see your published events, sales, and royalties.</div>`;
    return;
  }

  try {
    const { events } = await api.getEvents(walletState.address);
    if (!events.length) {
      listEl.innerHTML = `<div class="empty-state">No events created by this wallet yet.</div>`;
      return;
    }

    listEl.innerHTML = events
      .map(
        (ev) => `
        <article class="card">
          <div class="card-body">
            <h3 class="card-title">${escapeHtml(ev.name)}</h3>
            <div class="meta-list">
              <div class="meta-row"><span class="muted">Event Date</span><span>${escapeHtml(formatDate(ev.eventDate))}</span></div>
              <div class="meta-row"><span class="muted">Sold / Supply</span><strong>${ev.sold} / ${ev.supply}</strong></div>
              <div class="meta-row"><span class="muted">Primary Sales</span><strong>${escapeHtml(formatEth(ev.primaryRevenueWei, 6))} ETH</strong></div>
              <div class="meta-row"><span class="muted">Resale Royalties Earned (${escapeHtml(formatBps(ev.royaltyBps))})</span><strong>${escapeHtml(formatEth(ev.royaltyEarnedWei, 6))} ETH</strong></div>
              <div class="meta-row"><span class="muted">Resale Trades</span><span>${ev.resaleCount}</span></div>
            </div>
            <a href="/event.html?id=${ev.eventId}" class="btn btn-secondary btn-sm" style="margin-top: 0.75rem;">Open Event Page</a>
          </div>
        </article>
      `
      )
      .join("");
  } catch (err) {
    listEl.innerHTML = `<div class="banner banner-error">${escapeHtml(err.message)}</div>`;
  }
}

document
  .getElementById("create-event-form")
  .addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("tx-status");

    if (!walletState?.signer || !walletState?.address) {
      renderTxStatus(statusEl, "failed", "Connect your wallet first.");
      return;
    }
    if (walletState.wrongNetwork) {
      renderTxStatus(statusEl, "failed", "Switch to the expected network first.");
      return;
    }

    let txStarted = false;
    try {
      const name = document.getElementById("ev-name").value.trim();
      const venue = document.getElementById("ev-venue").value.trim();
      const description = document.getElementById("ev-description").value.trim();
      const eventDate = Math.floor(
        new Date(document.getElementById("ev-date").value).getTime() / 1000
      );
      const resaleDeadline = Math.floor(
        new Date(document.getElementById("ev-deadline").value).getTime() / 1000
      );
      const facePriceWei = window.ethers.parseEther(
        document.getElementById("ev-price").value
      );
      const supply = Number(document.getElementById("ev-supply").value);
      const maxResaleBps = Math.round(
        Number(document.getElementById("ev-max-resale").value) * 100
      );
      const royaltyBps = Math.round(
        Number(document.getElementById("ev-royalty").value) * 100
      );
      const maxPerWallet = Number(
        document.getElementById("ev-max-wallet").value
      );

      if (resaleDeadline > eventDate) {
        renderTxStatus(
          statusEl,
          "failed",
          "Resale deadline must be on or before the event date."
        );
        return;
      }

      renderTxStatus(
        statusEl,
        "waiting",
        "Sign login message to upload event metadata..."
      );
      const token = await ensureAuthSession(
        walletState.signer,
        walletState.address
      );

      const imageInput = document.getElementById("ev-image");
      let imageBase64 = "";
      let imageMimeType = "";
      if (imageInput.files && imageInput.files[0]) {
        const file = imageInput.files[0];
        if (file.size > 2 * 1024 * 1024) {
          renderTxStatus(
            statusEl,
            "failed",
            "Image exceeds 2 MB size limit. Please choose a smaller image."
          );
          return;
        }
        imageBase64 = await readFileAsBase64(file);
        imageMimeType = file.type;
      }

      renderTxStatus(statusEl, "waiting", "Uploading event metadata...");
      const { metadataURI } = await api.uploadEventMetadata(
        { name, venue, description, imageBase64, imageMimeType },
        token
      );

      const { ticket } = await getSignedContracts(walletState.signer);
      txStarted = true;
      await runTx(
        statusEl,
        () =>
          ticket.createEvent(
            name,
            metadataURI,
            eventDate,
            resaleDeadline,
            facePriceWei,
            supply,
            maxResaleBps,
            royaltyBps,
            maxPerWallet
          ),
        {
          contracts: [ticket],
          onConfirmed: async () => {
            setTimeout(loadOrganiserEvents, 2000);
          },
        }
      );
    } catch (err) {
      if (!txStarted) {
        renderTxStatus(
          statusEl,
          "failed",
          err?.shortMessage || err?.message || "Failed to create event."
        );
      }
    }
  });

document
  .getElementById("apply-organiser-form")
  ?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("tx-status");
    try {
      const payload = {
        walletAddress: document.getElementById("app-wallet").value.trim(),
        name: document.getElementById("app-name").value.trim(),
        email: document.getElementById("app-email").value.trim(),
        organisation: document.getElementById("app-org").value.trim(),
        eventDescription: document.getElementById("app-desc").value.trim(),
      };
      await api.applyOrganiser(payload);
      renderTxStatus(
        statusEl,
        "confirmed",
        "Application submitted! An admin will review it shortly."
      );
      e.target.reset();
      if (walletState?.address) {
        document.getElementById("app-wallet").value = walletState.address;
      }
    } catch (err) {
      renderTxStatus(statusEl, "failed", err.message);
    }
  });

setDefaultDates();
initWalletUI({
  onUpdate: async (state) => {
    walletState = state;
    const appWallet = document.getElementById("app-wallet");
    if (appWallet && state.address && !appWallet.value) {
      appWallet.value = state.address;
    }
    await checkOrganiserRole();
    await loadOrganiserEvents();
  },
});
