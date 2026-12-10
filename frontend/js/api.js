import { API_URL } from "./config.js";

async function request(path, options = {}) {
  const { headers: customHeaders, ...restOptions } = options;
  const fetchOptions = {
    credentials: API_URL ? "include" : "same-origin",
    ...restOptions,
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      ...(customHeaders || {}),
    },
  };

  let res;
  try {
    res = await fetch(`${API_URL}${path}`, fetchOptions);
  } catch (err) {
    // Retry once after brief pause in case the backend was restarting or waking up
    await new Promise((r) => setTimeout(r, 600));
    try {
      res = await fetch(`${API_URL}${path}`, fetchOptions);
    } catch {
      throw new Error(
        err?.message === "Failed to fetch"
          ? "Unable to reach the TicketChain backend server. Refresh the page and try again."
          : err?.message || "Network request failed."
      );
    }
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || data.reason || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  getEvents(organiser = "") {
    const qs = organiser ? `?organiser=${encodeURIComponent(organiser)}` : "";
    return request(`/api/events${qs}`);
  },
  getEvent(eventId) {
    return request(`/api/events/${encodeURIComponent(eventId)}`);
  },
  uploadEventMetadata(payload, token) {
    return request("/api/events/metadata", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
  },
  getTickets(owner) {
    return request(`/api/tickets?owner=${encodeURIComponent(owner)}`);
  },
  getCaptcha() {
    return request("/api/tickets/captcha");
  },
  purchaseCheck(payload, token) {
    return request("/api/tickets/purchase-check", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
  },
  releasePurchase(reservationId, token) {
    return request("/api/tickets/purchase-release", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reservationId }),
    });
  },
  getNonce(address) {
    return request(`/api/auth/nonce?address=${encodeURIComponent(address)}`);
  },
  verifyAuth(address, signature) {
    return request("/api/auth/verify", {
      method: "POST",
      body: JSON.stringify({ address, signature }),
    });
  },
  getMe(token) {
    return request("/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
  },
  requestVerificationCode(contactType, contactValue, token) {
    return request("/api/auth/request-code", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ contactType, contactValue }),
    });
  },
  confirmVerificationCode(code, token) {
    return request("/api/auth/confirm-code", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ code }),
    });
  },
  getListings(eventId = "") {
    const qs = eventId ? `?eventId=${encodeURIComponent(eventId)}` : "";
    return request(`/api/listings${qs}`);
  },
  verifyScan(payload) {
    return request("/api/scan/verify", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  markScanUsed(payload) {
    return request("/api/scan/mark-used", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  confirmScanTx(payload) {
    return request("/api/scan/confirm-tx", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  applyOrganiser(payload) {
    return request("/api/organisers/apply", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  getAdminApplications(token) {
    return request("/api/admin/applications", {
      headers: { Authorization: `Bearer ${token}` },
    });
  },
  decideAdminApplication(id, payload, token) {
    return request(`/api/admin/applications/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
  },
  getAdminOverview(query, token) {
    const qs = query ? `?q=${encodeURIComponent(query)}` : "";
    return request(`/api/admin/overview${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  },
  getAdminAuditLog(token) {
    return request("/api/admin/audit-log", {
      headers: { Authorization: `Bearer ${token}` },
    });
  },
  recordAdminAction(payload, token) {
    return request("/api/admin/audit-log", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
  },
  getDeployArtifacts() {
    return request("/api/deploy/artifacts");
  },
  registerDeployment(payload, token) {
    return request("/api/deploy/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
  },
  registerAccount(payload) {
    return request("/api/account/register", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  loginAccount(payload) {
    return request("/api/account/login", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  loginDemoAccount() {
    return request("/api/account/demo", {
      method: "POST",
    });
  },
  resetDemoAccount(token = "") {
    return request("/api/account/demo/reset", {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  },
  logoutAccount(token = "") {
    return request("/api/account/logout", {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  },
  getAccountSession(token = "") {
    return request("/api/account/session", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  },
  getAccountMe(token = "") {
    return request("/api/account/me", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  },
  updateAccountWallet(walletAddress, token = "") {
    return request("/api/account/wallet", {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: JSON.stringify({ walletAddress }),
    });
  },
  getAccountDashboard(token = "") {
    return request("/api/account/dashboard", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  },
  trackEvent(eventId, note = "", token = "") {
    return request("/api/account/tracked-events", {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: JSON.stringify({ eventId, note }),
    });
  },
  untrackEvent(eventId, token = "") {
    return request(`/api/account/tracked-events/${encodeURIComponent(eventId)}`, {
      method: "DELETE",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  },
};
