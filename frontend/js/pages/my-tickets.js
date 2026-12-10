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
const qrTimers = new Map();

function clearAllQrTimers() {
  for (const t of qrTimers.values()) {
    clearInterval(t);
  }
  qrTimers.clear();
}

async function generateRotatingQr(tokenId, eventId) {
  const panel = document.getElementById(`qr-panel-${tokenId}`);
  const canvas = document.getElementById(`qr-canvas-${tokenId}`);
  const timerEl = document.getElementById(`qr-timer-${tokenId}`);
  const payloadEl = document.getElementById(`qr-payload-${tokenId}`);
  if (!panel || !canvas || !walletState?.signer) return;

  panel.classList.remove("hidden");

  async function refreshQr() {
    if (!walletState?.signer) return;
    const timestamp = Math.floor(Date.now() / 1000);
    const message = `TicketChain|${tokenId}|${eventId}|${timestamp}`;
    timerEl.textContent = "Sign in wallet to generate QR...";

    const signature = await walletState.signer.signMessage(message);
    const payload = JSON.stringify({ tokenId, eventId, timestamp, signature });

    if (typeof window.QRious === "function") {
      new window.QRious({
        element: canvas,
        value: payload,
        size: 210,
        level: "M",
      });
    } else {
      timerEl.textContent = "QR canvas library unavailable — copy the JSON payload below.";
    }
    if (payloadEl) {
      payloadEl.value = payload;
    }

    let remaining = 30;
    timerEl.textContent = `Valid — refreshes in ${remaining}s`;

    if (qrTimers.has(tokenId)) {
      clearInterval(qrTimers.get(tokenId));
    }
    const interval = setInterval(async () => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(interval);
        qrTimers.delete(tokenId);
        await refreshQr();
      } else {
        timerEl.textContent = `Refreshes in ${remaining}s`;
      }
    }, 1000);
    qrTimers.set(tokenId, interval);
  }

  await refreshQr();
}

async function loadTickets() {
  clearAllQrTimers();
  const container = document.getElementById("tickets-container");
  const statusEl = document.getElementById("tx-status");

  let targetOwner = walletState?.address || "";
  let previewMode = false;

  if (!targetOwner) {
    const session = await api.getAccountSession().catch(() => null);
    if (session?.authenticated && session.account?.walletAddress) {
      targetOwner = session.account.walletAddress;
      previewMode = true;
    }
  }

  if (!targetOwner) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>Wallet not connected</h3>
        <p>Connect your wallet (or sign into an account with a linked wallet) to view owned tickets, list for resale, or generate gate check-in QR codes.</p>
      </div>
    `;
    return;
  }

  if (previewMode && statusEl) {
    statusEl.className = "banner banner-info";
    statusEl.textContent = `Previewing tickets for linked account wallet (${shortAddress(targetOwner)}). Connect MetaMask to sign resale listings or rotating gate QR passes.`;
  }

  try {
    const { tickets } = await api.getTickets(targetOwner);
    if (!tickets.length) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>No tickets owned yet</h3>
          <p>Browse <a href="/index.html" style="color: var(--primary); text-decoration: underline;">upcoming events</a> or the <a href="/market.html" style="color: var(--primary); text-decoration: underline;">resale market</a>.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = `<div class="grid">${tickets
      .map((tk) => {
        const tagClass =
          tk.status === "used"
            ? "tag-used"
            : tk.status === "listed"
            ? "tag-listed"
            : "tag-valid";
        const maxEth = formatEth(tk.maxResalePrice, 6);

        return `
          <article class="card">
            <div class="card-body">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
                <span class="mono muted">Token #${tk.tokenId}</span>
                <span class="tag ${tagClass}">${escapeHtml(tk.status)}</span>
              </div>
              <h2 class="card-title" style="margin-top: 0.45rem;">${escapeHtml(tk.eventName)}</h2>
              <div class="meta-list">
                <div class="meta-row"><span class="muted">Event Date</span><span>${escapeHtml(formatDate(tk.eventDate))}</span></div>
                <div class="meta-row"><span class="muted">Resale Deadline</span><span>${escapeHtml(formatDate(tk.resaleDeadline))}</span></div>
                <div class="meta-row"><span class="muted">Face Price</span><span>${escapeHtml(formatEth(tk.facePrice))} ETH</span></div>
                <div class="meta-row"><span class="muted">Max Resale Allowed</span><strong>${escapeHtml(maxEth)} ETH (${escapeHtml(formatBps(tk.maxResaleBps))})</strong></div>
                ${
                  tk.listed
                    ? `<div class="meta-row"><span class="muted">Listed At</span><strong>${escapeHtml(formatEth(tk.listingPrice))} ETH</strong></div>`
                    : ""
                }
              </div>

              ${
                tk.status === "valid"
                  ? `
                    <form class="form-grid list-form" data-token-id="${tk.tokenId}" data-max-wei="${tk.maxResalePrice}" style="margin-top: 0.85rem; padding-top: 0.85rem; border-top: 1px solid var(--border);">
                      <div class="form-row">
                        <label for="price-${tk.tokenId}">List for Resale (ETH, max ${escapeHtml(maxEth)})</label>
                        <input id="price-${tk.tokenId}" type="number" step="0.0001" min="0" value="${escapeHtml(formatEth(tk.facePrice, 6))}" required />
                        <span class="field-error hidden" id="err-${tk.tokenId}"></span>
                      </div>
                      <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
                        <button type="submit" class="btn btn-primary btn-sm" style="flex: 1;">List Ticket</button>
                        <button type="button" class="btn btn-accent btn-sm show-qr-btn" data-token-id="${tk.tokenId}" data-event-id="${tk.eventId}">Show Gate QR</button>
                      </div>
                    </form>
                    <div id="qr-panel-${tk.tokenId}" class="hidden" style="margin-top: 1rem; text-align: center;">
                      <div class="qr-box">
                        <canvas id="qr-canvas-${tk.tokenId}"></canvas>
                        <small id="qr-timer-${tk.tokenId}" style="font-weight: 600;"></small>
                      </div>
                      <div style="display: flex; gap: 0.5rem; margin-top: 0.6rem;">
                        <button type="button" class="btn btn-secondary btn-sm copy-qr-btn" data-token-id="${tk.tokenId}" style="flex: 1;">Copy QR JSON</button>
                        <button type="button" class="btn btn-secondary btn-sm download-qr-btn" data-token-id="${tk.tokenId}" style="flex: 1;">Download QR PNG</button>
                      </div>
                      <div class="form-row" style="margin-top: 0.6rem; text-align: left;">
                        <label for="qr-payload-${tk.tokenId}">Signed QR Payload</label>
                        <textarea id="qr-payload-${tk.tokenId}" rows="2" class="mono" readonly style="font-size: 0.74rem;"></textarea>
                      </div>
                    </div>
                  `
                  : tk.status === "listed"
                  ? `
                    <div style="margin-top: 0.85rem;">
                      <button type="button" class="btn btn-danger btn-sm cancel-list-btn" data-token-id="${tk.tokenId}" style="width: 100%;">Cancel Resale Listing</button>
                    </div>
                  `
                  : `<p class="muted" style="margin-top: 0.85rem; font-size: 0.86rem;">This ticket has already been checked in at the gate.</p>`
              }
            </div>
          </article>
        `;
      })
      .join("")}</div>`;

    bindTicketActions();
  } catch (err) {
    container.innerHTML = `<div class="banner banner-error">${escapeHtml(err.message)}</div>`;
  }
}

function bindTicketActions() {
  const statusEl = document.getElementById("tx-status");

  document.querySelectorAll(".list-form").forEach((form) => {
    const tokenId = Number(form.dataset.tokenId);
    const maxWei = BigInt(form.dataset.maxWei);
    const input = document.getElementById(`price-${tokenId}`);
    const errEl = document.getElementById(`err-${tokenId}`);

    function validatePrice() {
      try {
        const val = String(input.value || "").trim();
        if (!val) {
          errEl.textContent = "Enter a resale price in ETH.";
          errEl.classList.remove("hidden");
          return null;
        }
        const wei = window.ethers.parseEther(val);
        if (wei > maxWei) {
          errEl.textContent = `Price exceeds max cap (${formatEth(maxWei, 6)} ETH). Blocked before sending transaction.`;
          errEl.classList.remove("hidden");
          return null;
        }
        errEl.classList.add("hidden");
        return wei;
      } catch {
        errEl.textContent = "Invalid ETH amount.";
        errEl.classList.remove("hidden");
        return null;
      }
    }

    input.addEventListener("input", validatePrice);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const priceWei = validatePrice();
      if (priceWei === null) return;
      if (!walletState?.signer) {
        renderTxStatus(
          statusEl,
          "failed",
          "Connect MetaMask to sign and submit a resale listing."
        );
        return;
      }
      if (walletState.wrongNetwork) {
        renderTxStatus(statusEl, "failed", "Switch MetaMask to the expected network first.");
        return;
      }

      let txStarted = false;
      try {
        const { ticket, marketplace, cfg } = await getSignedContracts(
          walletState.signer
        );

        const approved = await ticket.getApproved(tokenId);
        const approvedAll = await ticket.isApprovedForAll(
          walletState.address,
          cfg.addresses.TicketMarketplace
        );

        txStarted = true;
        if (
          approved.toLowerCase() !== cfg.addresses.TicketMarketplace.toLowerCase() &&
          !approvedAll
        ) {
          await runTx(
            statusEl,
            () => ticket.approve(cfg.addresses.TicketMarketplace, tokenId),
            { contracts: [ticket, marketplace] }
          );
        }

        await runTx(
          statusEl,
          () => marketplace.listTicket(tokenId, priceWei),
          {
            contracts: [ticket, marketplace],
            onConfirmed: () => setTimeout(loadTickets, 2000),
          }
        );
      } catch (err) {
        if (!txStarted) {
          renderTxStatus(statusEl, "failed", err?.message || "Unable to list ticket.");
        }
      }
    });
  });

  document.querySelectorAll(".cancel-list-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!walletState?.signer) {
        renderTxStatus(statusEl, "failed", "Connect MetaMask to cancel this listing on-chain.");
        return;
      }
      let txStarted = false;
      try {
        const tokenId = Number(btn.dataset.tokenId);
        const { ticket, marketplace } = await getSignedContracts(
          walletState.signer
        );
        txStarted = true;
        await runTx(statusEl, () => marketplace.cancelListing(tokenId), {
          contracts: [ticket, marketplace],
          onConfirmed: () => setTimeout(loadTickets, 2000),
        });
      } catch (err) {
        if (!txStarted) {
          renderTxStatus(statusEl, "failed", err?.message || "Unable to cancel listing.");
        }
      }
    });
  });

  document.querySelectorAll(".show-qr-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tokenId = Number(btn.dataset.tokenId);
      const eventId = Number(btn.dataset.eventId);
      if (!walletState?.signer) {
        renderTxStatus(
          statusEl,
          "failed",
          "Connect MetaMask as the ticket owner to sign a live 30-second rotating QR pass."
        );
        return;
      }
      try {
        await generateRotatingQr(tokenId, eventId);
      } catch (err) {
        const timerEl = document.getElementById(`qr-timer-${tokenId}`);
        if (timerEl) timerEl.textContent = err.message || "Signing cancelled";
      }
    });
  });

  document.querySelectorAll(".copy-qr-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tokenId = Number(btn.dataset.tokenId);
      const payloadEl = document.getElementById(`qr-payload-${tokenId}`);
      if (!payloadEl?.value) return;
      try {
        await navigator.clipboard.writeText(payloadEl.value);
        const oldText = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(() => {
          btn.textContent = oldText;
        }, 1500);
      } catch {
        payloadEl.select();
      }
    });
  });

  document.querySelectorAll(".download-qr-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tokenId = Number(btn.dataset.tokenId);
      const canvas = document.getElementById(`qr-canvas-${tokenId}`);
      if (!canvas) return;
      const link = document.createElement("a");
      link.download = `ticketchain-ticket-${tokenId}.png`;
      link.href = canvas.toDataURL("image/png");
      link.click();
    });
  });
}

initWalletUI({
  onUpdate: async (state) => {
    walletState = state;
    await loadTickets();
  },
});
