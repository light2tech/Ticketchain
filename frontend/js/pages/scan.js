import { api } from "../api.js";
import { formatDate, friendlyError, shortAddress } from "../config.js";
import { getSignedContracts, initWalletUI } from "../wallet.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let walletState = null;
let html5Scanner = null;
let cameraRunning = false;
let lastPayload = null;
let lastResult = null;
let busy = false;
let lastScannedRaw = "";
let lastScannedAt = 0;

function setCamStatus(text) {
  const el = document.getElementById("cam-status");
  if (el) el.textContent = text;
}

function parseQrPayload(rawText) {
  let cleaned = String(rawText || "").trim();
  if (!cleaned) {
    throw new Error("Paste or scan a QR JSON payload first.");
  }
  // Handle accidental outer quotes when copied from JSON strings
  if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
    try {
      const unwrapped = JSON.parse(cleaned);
      if (typeof unwrapped === "string") cleaned = unwrapped.trim();
    } catch {
      // ignore
    }
  }
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("QR payload must be a JSON object with tokenId, eventId, timestamp, and signature.");
  }
  return parsed;
}

function renderCheckinFeedback(message, allowStaffWallet = false) {
  const fb = document.getElementById("checkin-feedback");
  if (!fb) return;
  fb.classList.remove("hidden");
  fb.innerHTML = `
    <div class="banner banner-error" style="margin: 0.75rem 0 0; text-align: left;">
      <span>${escapeHtml(message)}</span>
    </div>
    ${
      allowStaffWallet
        ? `<button id="staff-wallet-checkin-btn" type="button" class="btn btn-primary btn-sm" style="margin-top: 0.65rem; width: 100%;">
            Check In Using Connected Wallet (SCANNER_ROLE)
          </button>`
        : ""
    }
  `;
  document
    .getElementById("staff-wallet-checkin-btn")
    ?.addEventListener("click", confirmWithStaffWallet);
}

function renderScanResult(result) {
  lastResult = result;
  const box = document.getElementById("scan-result-box");
  box.className = "scan-result-panel";

  if (result.status === "VALID") {
    box.classList.add("scan-result-valid");
    const sourceBadge =
      result.source === "database"
        ? `<p class="muted" style="font-size: 0.82rem;">Verified via off-chain demo pass &bull; Signature valid</p>`
        : "";
    box.innerHTML = `
      <p class="scan-status-word" style="color: #6ee7b7;">VALID</p>
      <p><strong>${escapeHtml(result.event?.name || `Event #${result.eventId}`)}</strong></p>
      <p class="muted">Token #${result.tokenId} &bull; Owner <span class="mono">${escapeHtml(shortAddress(result.owner))}</span></p>
      ${result.event?.event_date ? `<p class="muted">${escapeHtml(formatDate(result.event.event_date))}</p>` : ""}
      ${sourceBadge}
      <button id="confirm-checkin-btn" type="button" class="btn btn-accent" style="margin-top: 0.75rem; width: 100%;">
        Confirm Check-In (Mark Used)
      </button>
      <div id="checkin-feedback" class="hidden"></div>
    `;
    document
      .getElementById("confirm-checkin-btn")
      ?.addEventListener("click", confirmMarkUsed);
  } else if (result.status === "MARKED_USED") {
    box.classList.add("scan-result-valid");
    const txLine = result.txHash
      ? `<p class="mono muted" style="font-size: 0.8rem;">Tx: ${escapeHtml(shortAddress(result.txHash))}</p>`
      : `<p class="muted" style="font-size: 0.84rem;">Checked in via demo / database pass.</p>`;
    box.innerHTML = `
      <p class="scan-status-word" style="color: #6ee7b7;">CHECKED IN</p>
      <p>Token #${result.tokenId} marked as used.</p>
      ${txLine}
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

async function handleDecodedText(rawText, { fromCamera = false } = {}) {
  const trimmed = String(rawText || "").trim();
  const now = Date.now();
  if (fromCamera && trimmed === lastScannedRaw && now - lastScannedAt < 3500) {
    return;
  }
  if (busy) return;
  busy = true;
  if (fromCamera) {
    lastScannedRaw = trimmed;
    lastScannedAt = now;
  }

  try {
    const payload = parseQrPayload(trimmed);
    lastPayload = payload;
    const result = await api.verifyScan(payload);
    renderScanResult(result);
    if (fromCamera && cameraRunning && html5Scanner?.pause) {
      try {
        html5Scanner.pause(true);
        setCamStatus("QR captured — verify or resume below.");
      } catch {
        // ignore if pause unsupported
      }
      setTimeout(() => {
        if (cameraRunning && html5Scanner?.resume) {
          try {
            html5Scanner.resume();
            setCamStatus("Camera active — point at a fan's QR pass.");
          } catch {
            // ignore
          }
        }
      }, 2500);
    }
  } catch (err) {
    renderScanResult({
      status: "INVALID",
      reason: err?.message || "Invalid QR format",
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
    btn.textContent = "Checking in...";
  }
  try {
    const res = await api.markScanUsed(lastPayload);
    renderScanResult(res);
  } catch (err) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Confirm Check-In (Mark Used)";
    }
    const allowWallet =
      Boolean(err?.data?.canUseStaffWallet) || lastResult?.source === "onchain";
    renderCheckinFeedback(
      err?.message || "Failed to mark ticket used",
      allowWallet
    );
  }
}

async function confirmWithStaffWallet() {
  if (!lastPayload) return;
  const walletBtn = document.getElementById("staff-wallet-checkin-btn");
  if (!walletState?.signer || !walletState?.address) {
    renderCheckinFeedback(
      "Connect a MetaMask wallet holding SCANNER_ROLE first (top-right Connect Wallet).",
      true
    );
    return;
  }
  if (walletState.wrongNetwork) {
    renderCheckinFeedback(
      `Switch MetaMask to chain ${walletState.expectedChainId} first.`,
      true
    );
    return;
  }

  if (walletBtn) {
    walletBtn.disabled = true;
    walletBtn.textContent = "Confirming in MetaMask...";
  }
  try {
    const { ticket } = await getSignedContracts(walletState.signer);
    const tx = await ticket.markUsed(Number(lastPayload.tokenId));
    if (walletBtn) {
      walletBtn.textContent = `Pending (${shortAddress(tx.hash)})...`;
    }
    const receipt = await tx.wait();
    const confirmed = await api.confirmScanTx({
      tokenId: Number(lastPayload.tokenId),
      eventId: Number(lastPayload.eventId),
      signer: lastResult?.signer || "",
      txHash: receipt.hash,
    });
    renderScanResult(confirmed);
  } catch (err) {
    if (walletBtn) {
      walletBtn.disabled = false;
      walletBtn.textContent = "Check In Using Connected Wallet (SCANNER_ROLE)";
    }
    renderCheckinFeedback(
      friendlyError(err) || "Staff wallet check-in failed.",
      true
    );
  }
}

async function stopCamera() {
  const startBtn = document.getElementById("start-cam-btn");
  const stopBtn = document.getElementById("stop-cam-btn");
  if (html5Scanner) {
    try {
      await html5Scanner.stop();
    } catch {
      // ignore if already stopped
    }
    try {
      await html5Scanner.clear();
    } catch {
      // ignore clear error
    }
    html5Scanner = null;
  }
  cameraRunning = false;
  stopBtn?.classList.add("hidden");
  startBtn?.classList.remove("hidden");
  setCamStatus("Camera stopped. Click Start Camera or use Scan QR Image.");
}

async function startCamera() {
  const startBtn = document.getElementById("start-cam-btn");
  const stopBtn = document.getElementById("stop-cam-btn");

  if (!window.Html5Qrcode) {
    renderScanResult({
      status: "INVALID",
      reason:
        "Camera QR library failed to load. Use Scan QR Image or paste the JSON payload below.",
    });
    setCamStatus("QR camera library unavailable — use Scan QR Image or paste payload.");
    return;
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    renderScanResult({
      status: "INVALID",
      reason:
        "Browser camera API is unavailable in this context. Use Scan QR Image or paste the JSON payload below.",
    });
    setCamStatus("Camera blocked or unavailable — use Scan QR Image instead.");
    return;
  }

  await stopCamera();
  startBtn.disabled = true;
  setCamStatus("Requesting camera access...");

  const scanConfig = { fps: 10, qrbox: { width: 240, height: 240 } };
  const onDecodeSuccess = (decodedText) => {
    document.getElementById("manual-qr-input").value = decodedText;
    handleDecodedText(decodedText, { fromCamera: true });
  };

  try {
    const scanner = new window.Html5Qrcode("qr-reader");
    html5Scanner = scanner;

    let started = false;
    let lastErr = null;

    // Try rear camera first, then specific cameras (laptop front cams), then generic user cam
    const attempts = [{ facingMode: "environment" }];
    try {
      const cameras = await window.Html5Qrcode.getCameras();
      if (Array.isArray(cameras) && cameras.length > 0) {
        const backCam = cameras.find((c) => /back|rear|environment/i.test(c.label || ""));
        attempts.push((backCam || cameras[0]).id);
      }
    } catch {
      // getCameras may require permission first
    }
    attempts.push({ facingMode: "user" });

    for (const cameraConstraint of attempts) {
      try {
        await scanner.start(cameraConstraint, scanConfig, onDecodeSuccess, () => {});
        started = true;
        break;
      } catch (err) {
        lastErr = err;
        try {
          await scanner.stop();
        } catch {
          // not running
        }
      }
    }

    if (!started) {
      throw lastErr || new Error("No accessible camera found");
    }

    cameraRunning = true;
    startBtn.classList.add("hidden");
    stopBtn.classList.remove("hidden");
    setCamStatus("Camera active — point at a fan's QR pass.");
  } catch (err) {
    await stopCamera();
    const reason = `Camera unavailable (${err?.message || err}). Use Scan QR Image or paste QR JSON payload below.`;
    setCamStatus("Camera unavailable — use Scan QR Image or paste payload.");
    renderScanResult({ status: "INVALID", reason });
  } finally {
    startBtn.disabled = false;
  }
}

async function decodeQrImageFile(file) {
  if (!file) return;
  let decodedText = "";

  // 1. Try html5-qrcode's file scanner on dedicated hidden element
  if (window.Html5Qrcode) {
    const fileScanner = new window.Html5Qrcode("qr-file-reader");
    try {
      decodedText = await fileScanner.scanFile(file, false);
    } catch {
      decodedText = "";
    } finally {
      try {
        await fileScanner.clear();
      } catch {
        // ignore
      }
    }
  }

  // 2. Fallback to native BarcodeDetector if available (Chrome/Edge/Android)
  if (!decodedText && typeof window.BarcodeDetector === "function") {
    try {
      const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      const bitmap = await createImageBitmap(file);
      const codes = await detector.detect(bitmap);
      if (typeof bitmap.close === "function") bitmap.close();
      if (codes?.[0]?.rawValue) {
        decodedText = codes[0].rawValue;
      }
    } catch {
      // ignore fallback error
    }
  }

  if (!decodedText) {
    renderScanResult({
      status: "INVALID",
      reason: "Could not detect a TicketChain QR code in that image.",
    });
    return;
  }

  document.getElementById("manual-qr-input").value = decodedText;
  await handleDecodedText(decodedText, { fromCamera: false });
}

document.getElementById("verify-manual-btn").addEventListener("click", () => {
  const raw = document.getElementById("manual-qr-input").value.trim();
  handleDecodedText(raw, { fromCamera: false });
});

document.getElementById("start-cam-btn").addEventListener("click", startCamera);
document.getElementById("stop-cam-btn").addEventListener("click", stopCamera);

const uploadBtn = document.getElementById("upload-qr-btn");
const fileInput = document.getElementById("qr-file-input");
uploadBtn?.addEventListener("click", () => fileInput?.click());
fileInput?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) {
    await decodeQrImageFile(file);
  }
});

initWalletUI({
  onUpdate: async (state) => {
    walletState = state;
  },
});
