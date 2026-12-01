import { api } from "../api.js";
import { formatDate, shortAddress } from "../config.js";
import { initWalletUI } from "../wallet.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let html5Scanner = null;
let lastPayload = null;
let busy = false;

function renderScanResult(result) {
  const box = document.getElementById("scan-result-box");
  box.className = "scan-result-panel";

  if (result.status === "VALID") {
    box.classList.add("scan-result-valid");
    box.innerHTML = `
      <p class="scan-status-word" style="color: #6ee7b7;">VALID</p>
      <p><strong>${escapeHtml(result.event?.name || `Event #${result.eventId}`)}</strong></p>
      <p class="muted">Token #${result.tokenId} &bull; Owner <span class="mono">${escapeHtml(shortAddress(result.owner))}</span></p>
      ${result.event?.event_date ? `<p class="muted">${escapeHtml(formatDate(result.event.event_date))}</p>` : ""}
      <button id="confirm-checkin-btn" type="button" class="btn btn-accent" style="margin-top: 0.75rem; width: 100%;">
        Confirm Check-In (Mark Used)
      </button>
    `;
    document
      .getElementById("confirm-checkin-btn")
      ?.addEventListener("click", confirmMarkUsed);
  } else if (result.status === "MARKED_USED") {
    box.classList.add("scan-result-valid");
    box.innerHTML = `
      <p class="scan-status-word" style="color: #6ee7b7;">CHECKED IN</p>
      <p>Token #${result.tokenId} marked as used on-chain.</p>
      <p class="mono muted" style="font-size: 0.8rem;">Tx: ${escapeHtml(shortAddress(result.txHash))}</p>
    `;
  } else if (result.status === "USED") {
    box.classList.add("scan-result-invalid");
    box.innerHTML = `
      <p class="scan-status-word" style="color: #fca5a5;">USED</p>
      <p><strong>${escapeHtml(result.reason || "Ticket already scanned")}</strong></p>
      <p class="muted">Token #${result.tokenId} cannot enter twice.</p>
    `;
  } else {
    box.classList.add("scan-result-invalid");
    box.innerHTML = `
      <p class="scan-status-word" style="color: #fca5a5;">INVALID</p>
      <p><strong>${escapeHtml(result.reason || "Ticket verification failed")}</strong></p>
    `;
  }
}

async function handleDecodedText(rawText) {
  if (busy) return;
  busy = true;
  try {
    const payload = JSON.parse(rawText);
    lastPayload = payload;
    const result = await api.verifyScan(payload);
    renderScanResult(result);
  } catch (err) {
    renderScanResult({
      status: "INVALID",
      reason: err.message || "Invalid QR format",
    });
  } finally {
    busy = false;
  }
}

async function confirmMarkUsed() {
  if (!lastPayload) return;
  const btn = document.getElementById("confirm-checkin-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Submitting to relayer...";
  }
  try {
    const res = await api.markScanUsed(lastPayload);
    renderScanResult(res);
  } catch (err) {
    renderScanResult({
      status: "INVALID",
      reason: err.message || "Failed to mark ticket used",
    });
  }
}

document.getElementById("verify-manual-btn").addEventListener("click", () => {
  const raw = document.getElementById("manual-qr-input").value.trim();
  if (raw) handleDecodedText(raw);
});

const startBtn = document.getElementById("start-cam-btn");
const stopBtn = document.getElementById("stop-cam-btn");

startBtn.addEventListener("click", async () => {
  if (!window.Html5Qrcode) return;
  try {
    html5Scanner = new window.Html5Qrcode("qr-reader");
    await html5Scanner.start(
      { facingMode: "environment" },
      { fps: 10, qrbox: { width: 240, height: 240 } },
      (decodedText) => {
        document.getElementById("manual-qr-input").value = decodedText;
        handleDecodedText(decodedText);
      },
      () => {}
    );
    startBtn.classList.add("hidden");
    stopBtn.classList.remove("hidden");
  } catch (err) {
    renderScanResult({
      status: "INVALID",
      reason: `Camera unavailable (${err.message || err}). Paste QR JSON payload below.`,
    });
  }
});

stopBtn.addEventListener("click", async () => {
  if (html5Scanner) {
    await html5Scanner.stop().catch(() => {});
    html5Scanner = null;
  }
  stopBtn.classList.add("hidden");
  startBtn.classList.remove("hidden");
});

initWalletUI();
