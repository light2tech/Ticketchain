import crypto from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2";
import { ethers } from "npm:ethers@6.13.5";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
  Deno.env.get("SUPABASE_SECRET_KEY") ||
  "";
const RPC_URL =
  Deno.env.get("RPC_URL") ||
  Deno.env.get("SEPOLIA_RPC_URL") ||
  "https://ethereum-sepolia-rpc.publicnode.com";
const CHAIN_ID = Number(Deno.env.get("CHAIN_ID") || 11155111);
const SCANNER_PRIVATE_KEY = Deno.env.get("SCANNER_PRIVATE_KEY") || "";
const CAPTCHA_SECRET =
  Deno.env.get("CAPTCHA_SECRET") || crypto.randomBytes(32).toString("hex");
const APP_URL = Deno.env.get("APP_URL") || "";
const STORAGE_BUCKET = "ticketchain-uploads";

const SESSION_COOKIE = "tc_account_session";
const ACCOUNT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WALLET_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const VERIFICATION_TTL_MS = 10 * 60 * 1000;
const CAPTCHA_TTL_MS = 5 * 60 * 1000;
const RESERVATION_TTL_MS = 120 * 1000;
const QR_MAX_AGE_SECONDS = 45;

const ALLOWED_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
};

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function corsHeadersFor(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  let allowed = false;
  if (origin) {
    try {
      const parsed = new URL(origin);
      const appOrigin = APP_URL ? new URL(APP_URL).origin : "";
      allowed =
        (Boolean(appOrigin) && parsed.origin === appOrigin) ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1";
    } catch {
      allowed = false;
    }
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  };
  if (allowed && origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers["Vary"] = "Origin";
  }
  return headers;
}

function json(req: Request, status: number, body: unknown, extraHeaders?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeadersFor(req), ...(extraHeaders || {}) },
  });
}

function normalizePath(url: URL): string {
  let p = url.pathname;
  // Strip Supabase Edge Function prefix (/functions/v1/api or /api)
  p = p.replace(/^\/functions\/v1\/api/, "");
  if (p.startsWith("/api/api/")) p = p.slice(4);
  if (p.startsWith("/api/")) p = p.slice(4);
  if (p === "/api") p = "/";
  return p || "/";
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, expectedHex] = storedHash.split(":");
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function parseCookies(header = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function sessionCookieHeader(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAgeSec}`;
}

function extractAccountToken(req: Request): { token: string; viaCookie: boolean } {
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ")) {
    const t = auth.slice(7).trim();
    if (t) return { token: t, viaCookie: false };
  }
  const cookies = parseCookies(req.headers.get("cookie") || "");
  if (cookies[SESSION_COOKIE]) {
    return { token: cookies[SESSION_COOKIE], viaCookie: true };
  }
  return { token: "", viaCookie: false };
}

function verifyMutationOrigin(req: Request): boolean {
  if ((req.headers.get("x-requested-with") || "").trim() === "XMLHttpRequest") {
    return true;
  }
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    const appOrigin = APP_URL ? new URL(APP_URL).origin : "";
    return (
      (Boolean(appOrigin) && parsed.origin === appOrigin) ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

async function getContractConfig() {
  const { data } = await supabase
    .from("contract_configs")
    .select("chain_id, network, addresses, abis")
    .eq("chain_id", CHAIN_ID)
    .maybeSingle();
  return data || null;
}

function getRpcProvider(chainId = CHAIN_ID) {
  const net = ethers.Network.from(chainId);
  return new ethers.JsonRpcProvider(RPC_URL, net, { staticNetwork: net });
}

async function requireWalletAuth(req: Request) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return { error: "Authentication required", status: 401 };

  const { data: user } = await supabase
    .from("users")
    .select("address, session_expires_at, verified, contact_type, contact_value")
    .eq("session_token", token)
    .maybeSingle();

  if (!user || Number(user.session_expires_at) < Date.now()) {
    return { error: "Invalid or expired session", status: 401 };
  }
  return { user };
}

async function requireAccountAuth(req: Request) {
  const { token, viaCookie } = extractAccountToken(req);
  if (!token) return { error: "Account login required", status: 401 };

  if (viaCookie && ["POST", "PUT", "PATCH", "DELETE"].includes(req.method.toUpperCase()) && !verifyMutationOrigin(req)) {
    return { error: "Invalid request origin", status: 403 };
  }

  const { data: session } = await supabase
    .from("account_sessions")
    .select("token, account_id, expires_at")
    .eq("token", token)
    .maybeSingle();

  if (!session || Number(session.expires_at) < Date.now()) {
    if (session?.token) {
      await supabase.from("account_sessions").delete().eq("token", session.token);
    }
    return { error: "Account session expired. Please log in again.", status: 401 };
  }

  const { data: account } = await supabase
    .from("accounts")
    .select("id, email, full_name, wallet_address, created_at")
    .eq("id", session.account_id)
    .maybeSingle();

  if (!account) return { error: "Account not found", status: 401 };
  return {
    account: {
      id: account.id,
      email: account.email,
      fullName: account.full_name,
      walletAddress: account.wallet_address || "",
      createdAt: account.created_at,
    },
    token: session.token,
  };
}

function maskContact(type: string, value: string): string {
  if (!value) return "";
  if (type === "email") {
    const [local, domain] = value.split("@");
    return domain ? `${local.slice(0, 2)}***@${domain}` : value;
  }
  return `${value.slice(0, 3)}****${value.slice(-2)}`;
}

function normalizeContact(type: string, raw: string): string | null {
  const val = String(raw || "").trim();
  if (type === "email") {
    const lower = val.toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lower) ? lower : null;
  }
  if (type === "phone") {
    const digits = val.replace(/[\s\-()]/g, "");
    if (!/^\+?[0-9]{8,15}$/.test(digits)) return null;
    return digits.startsWith("+") ? digits : `+${digits}`;
  }
  return null;
}

function signCaptcha(challengeId: string, answer: string, expiresAt: number): string {
  return crypto
    .createHmac("sha256", CAPTCHA_SECRET)
    .update(`${challengeId}:${answer}:${expiresAt}`)
    .digest("hex");
}

async function enrichEventsBatch(rows: any[]) {
  if (!rows.length) return [];
  const ids = [...new Set(rows.map((r) => Number(r.event_id)).filter((id) => id > 0))];
  const { data: txRows } = await supabase
    .from("transactions")
    .select("event_id, event_name, amount_wei, royalty_wei")
    .in("event_id", ids)
    .in("event_name", ["TicketMinted", "Sold"]);
  const { data: listingRows } = await supabase
    .from("listings")
    .select("event_id")
    .in("event_id", ids)
    .eq("active", 1);

  const txMap = new Map<number, any[]>();
  for (const tx of txRows || []) {
    const k = Number(tx.event_id);
    if (!txMap.has(k)) txMap.set(k, []);
    txMap.get(k)!.push(tx);
  }
  const listingCount = new Map<number, number>();
  for (const l of listingRows || []) {
    const k = Number(l.event_id);
    listingCount.set(k, (listingCount.get(k) || 0) + 1);
  }

  return rows.map((row) => {
    const sold = Number(row.sold || 0);
    const supply = Number(row.supply || 0);
    let primaryRevenueWei = 0n;
    let royaltyEarnedWei = 0n;
    let resaleCount = 0;
    for (const tx of txMap.get(Number(row.event_id)) || []) {
      if (tx.event_name === "TicketMinted") {
        primaryRevenueWei += BigInt(tx.amount_wei || "0");
      } else if (tx.event_name === "Sold") {
        royaltyEarnedWei += BigInt(tx.royalty_wei || "0");
        resaleCount += 1;
      }
    }
    const maxResalePrice =
      (BigInt(row.face_price) * BigInt(row.max_resale_bps)) / 10000n;

    return {
      eventId: row.event_id,
      organiser: row.organiser,
      name: row.name,
      metadataURI: row.metadata_uri,
      eventDate: row.event_date,
      resaleDeadline: row.resale_deadline,
      facePrice: row.face_price,
      maxResalePrice: maxResalePrice.toString(),
      supply,
      sold,
      remaining: Math.max(0, supply - sold),
      maxResaleBps: row.max_resale_bps,
      royaltyBps: row.royalty_bps,
      maxPerWallet: row.max_per_wallet,
      active: Boolean(row.active),
      imageUrl: row.image_url || "",
      description: row.description || "",
      venue: row.venue || "",
      activeListings: listingCount.get(Number(row.event_id)) || 0,
      resaleCount,
      primaryRevenueWei: primaryRevenueWei.toString(),
      royaltyEarnedWei: royaltyEarnedWei.toString(),
    };
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeadersFor(req) });
  }

  const url = new URL(req.url);
  const path = normalizePath(url);
  const method = req.method.toUpperCase();

  try {
    // Health & Config
    if (method === "GET" && path === "/health") {
      return json(req, 200, {
        status: "ok",
        service: "ticketchain-supabase",
        chainId: CHAIN_ID,
        timestamp: new Date().toISOString(),
      });
    }

    if (method === "GET" && path === "/config") {
      const cfg = await getContractConfig();
      return json(req, 200, {
        chainId: CHAIN_ID,
        addresses: cfg?.addresses || null,
        deployedChainId: cfg?.chain_id || null,
        abis: cfg?.abis || { EventTicket: null, TicketMarketplace: null },
      });
    }

    // Events
    if (method === "GET" && path === "/events") {
      const organiser = String(url.searchParams.get("organiser") || "").trim().toLowerCase();
      let query = supabase
        .from("events")
        .select("*")
        .order("event_date", { ascending: true })
        .order("event_id", { ascending: false });
      if (organiser) query = query.eq("organiser", organiser);
      const { data: rows } = await query;
      return json(req, 200, { events: await enrichEventsBatch(rows || []) });
    }

    const eventMatch = path.match(/^\/events\/(\d+)$/);
    if (method === "GET" && eventMatch) {
      const eventId = Number(eventMatch[1]);
      const { data: row } = await supabase
        .from("events")
        .select("*")
        .eq("event_id", eventId)
        .maybeSingle();
      if (!row) return json(req, 404, { error: "Event not found" });
      const [event] = await enrichEventsBatch([row]);
      return json(req, 200, { event });
    }

    if (method === "POST" && path === "/events/metadata") {
      const authRes = await requireWalletAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });

      const cfg = await getContractConfig();
      if (!cfg?.addresses?.EventTicket || !cfg?.abis?.EventTicket) {
        return json(req, 503, { error: `Smart contracts are not deployed on chain ${CHAIN_ID} yet.` });
      }
      const provider = getRpcProvider(Number(cfg.chain_id || CHAIN_ID));
      const contract = new ethers.Contract(cfg.addresses.EventTicket, cfg.abis.EventTicket, provider);
      const role = await contract.ORGANISER_ROLE();
      const isOrg = await contract.hasRole(role, authRes.user!.address);
      if (!isOrg) return json(req, 403, { error: "Wallet does not hold ORGANISER_ROLE" });

      const body = await req.json();
      const name = String(body?.name || "").trim();
      const description = String(body?.description || "").trim();
      const venue = String(body?.venue || "").trim();
      let imageUrl = String(body?.imageUrl || "").trim();
      const imageBase64 = String(body?.imageBase64 || "").trim();
      const imageMimeType = String(body?.imageMimeType || "").trim();

      if (!name) return json(req, 400, { error: "Event name is required" });
      if (imageUrl && !imageUrl.startsWith("/uploads/") && !/^https?:\/\//i.test(imageUrl)) {
        return json(req, 400, { error: "imageUrl must be an http(s) or /uploads/ path" });
      }

      if (imageBase64) {
        const ext = ALLOWED_MIME[imageMimeType];
        if (!ext) return json(req, 400, { error: "Unsupported image format (use PNG, JPG, or WEBP)" });
        const cleaned = imageBase64.replace(/^data:[^;]+;base64,/, "");
        const buf = Buffer.from(cleaned, "base64");
        if (buf.length > 2 * 1024 * 1024) {
          return json(req, 400, { error: "Image exceeds 2 MB size limit" });
        }
        const imgName = `img-${crypto.randomUUID()}.${ext}`;
        const { error: uploadErr } = await supabase.storage
          .from(STORAGE_BUCKET)
          .upload(imgName, buf, { contentType: imageMimeType, upsert: false });
        if (uploadErr) return json(req, 500, { error: uploadErr.message });
        imageUrl = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(imgName).data.publicUrl;
      }

      const metaName = `meta-${crypto.randomUUID()}.json`;
      const metaBytes = new TextEncoder().encode(
        JSON.stringify({
          name,
          description,
          venue,
          image: imageUrl,
          createdBy: authRes.user!.address,
          createdAt: new Date().toISOString(),
        }, null, 2)
      );
      const { error: metaErr } = await supabase.storage
        .from(STORAGE_BUCKET)
        .upload(metaName, metaBytes, { contentType: "application/json", upsert: false });
      if (metaErr) return json(req, 500, { error: metaErr.message });
      const metadataURI = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(metaName).data.publicUrl;

      return json(req, 201, { metadataURI, imageUrl });
    }

    // Wallet Auth
    if (method === "GET" && path === "/auth/nonce") {
      const raw = String(url.searchParams.get("address") || "").trim();
      if (!ethers.isAddress(raw)) return json(req, 400, { error: "Valid wallet address required" });
      const address = raw.toLowerCase();
      const nonce = crypto.randomBytes(16).toString("hex");
      await supabase.from("users").upsert(
        { address, nonce, updated_at: new Date().toISOString() },
        { onConflict: "address" }
      );
      return json(req, 200, {
        address,
        nonce,
        message: `Sign in to TicketChain\nAddress: ${ethers.getAddress(raw)}\nNonce: ${nonce}`,
      });
    }

    if (method === "POST" && path === "/auth/verify") {
      const body = await req.json();
      const raw = String(body?.address || "").trim();
      const signature = String(body?.signature || "").trim();
      if (!ethers.isAddress(raw) || !signature) {
        return json(req, 400, { error: "Address and signature are required" });
      }
      const address = raw.toLowerCase();
      const { data: user } = await supabase
        .from("users")
        .select("nonce")
        .eq("address", address)
        .maybeSingle();
      if (!user?.nonce) return json(req, 400, { error: "No pending login nonce found" });

      const expected = `Sign in to TicketChain\nAddress: ${ethers.getAddress(raw)}\nNonce: ${user.nonce}`;
      let recovered = "";
      try {
        recovered = ethers.verifyMessage(expected, signature).toLowerCase();
      } catch {
        return json(req, 401, { error: "Invalid signature" });
      }
      if (recovered !== address) return json(req, 401, { error: "Signature does not match address" });

      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = Date.now() + WALLET_SESSION_TTL_MS;
      await supabase
        .from("users")
        .update({
          nonce: "",
          session_token: token,
          session_expires_at: expiresAt,
          updated_at: new Date().toISOString(),
        })
        .eq("address", address);

      return json(req, 200, { token, address, expiresAt });
    }

    if (method === "GET" && path === "/auth/me") {
      const authRes = await requireWalletAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const u = authRes.user!;
      return json(req, 200, {
        address: u.address,
        verified: Boolean(u.verified),
        contactType: u.contact_type || "",
        contactMasked: maskContact(u.contact_type, u.contact_value),
      });
    }

    if (method === "POST" && path === "/auth/request-code") {
      const authRes = await requireWalletAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const body = await req.json();
      const contactType = String(body?.contactType || "").trim();
      const normalized = normalizeContact(contactType, body?.contactValue);
      if (!normalized) {
        return json(req, 400, {
          error: contactType === "phone" ? "Enter a valid phone number (8-15 digits)" : "Enter a valid email address",
        });
      }
      const { data: conflict } = await supabase
        .from("users")
        .select("address")
        .eq("contact_value", normalized)
        .eq("verified", 1)
        .neq("address", authRes.user!.address)
        .maybeSingle();
      if (conflict) {
        return json(req, 409, { error: "This email or phone number is already verified on another wallet." });
      }
      const code = String(crypto.randomInt(100000, 1000000));
      const expiresAt = Date.now() + VERIFICATION_TTL_MS;
      await supabase
        .from("users")
        .update({
          contact_type: contactType,
          contact_value: normalized,
          verified: 0,
          verification_code: code,
          verification_expires_at: expiresAt,
          updated_at: new Date().toISOString(),
        })
        .eq("address", authRes.user!.address);

      return json(req, 200, {
        sent: true,
        contactType,
        contactMasked: maskContact(contactType, normalized),
        expiresAt,
      });
    }

    if (method === "POST" && path === "/auth/confirm-code") {
      const authRes = await requireWalletAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const body = await req.json();
      const code = String(body?.code || "").trim();
      if (!/^[0-9]{6}$/.test(code)) return json(req, 400, { error: "Enter the 6-digit verification code" });

      const { data: user } = await supabase
        .from("users")
        .select("contact_type, contact_value, verification_code, verification_expires_at")
        .eq("address", authRes.user!.address)
        .maybeSingle();
      if (!user?.verification_code || !user?.contact_value) {
        return json(req, 400, { error: "Request a verification code first" });
      }
      if (Number(user.verification_expires_at) < Date.now()) {
        return json(req, 400, { error: "Verification code expired" });
      }
      if (user.verification_code !== code) {
        return json(req, 400, { error: "Incorrect verification code" });
      }

      await supabase
        .from("users")
        .update({
          verified: 1,
          verification_code: "",
          verification_expires_at: 0,
          updated_at: new Date().toISOString(),
        })
        .eq("address", authRes.user!.address);

      return json(req, 200, {
        verified: true,
        contactType: user.contact_type,
        contactMasked: maskContact(user.contact_type, user.contact_value),
      });
    }

    // Tickets & Captcha
    if (method === "GET" && path === "/tickets") {
      const rawOwner = String(url.searchParams.get("owner") || "").trim();
      if (!ethers.isAddress(rawOwner)) return json(req, 400, { error: "Valid owner address is required" });
      const owner = rawOwner.toLowerCase();
      const { data: rows } = await supabase
        .from("tickets")
        .select("*")
        .eq("owner", owner)
        .order("token_id", { ascending: false });

      const ticketRows = rows || [];
      const eventIds = [...new Set(ticketRows.map((t) => Number(t.event_id)))];
      const tokenIds = ticketRows.map((t) => Number(t.token_id));
      const { data: evRows } = eventIds.length
        ? await supabase.from("events").select("*").in("event_id", eventIds)
        : { data: [] };
      const { data: lRows } = tokenIds.length
        ? await supabase.from("listings").select("*").in("token_id", tokenIds)
        : { data: [] };
      const evMap = new Map((evRows || []).map((e) => [Number(e.event_id), e]));
      const lMap = new Map((lRows || []).map((l) => [Number(l.token_id), l]));

      const tickets = ticketRows.map((row) => {
        const ev = evMap.get(Number(row.event_id)) || {};
        const l = lMap.get(Number(row.token_id));
        const listingActive = Boolean(l?.active);
        const maxResalePrice =
          ev.face_price && ev.max_resale_bps
            ? ((BigInt(ev.face_price) * BigInt(ev.max_resale_bps)) / 10000n).toString()
            : "0";
        return {
          tokenId: row.token_id,
          eventId: row.event_id,
          owner: row.owner,
          used: Boolean(row.used),
          listed: listingActive,
          listingPrice: listingActive ? l.price : null,
          status: row.used ? "used" : listingActive ? "listed" : "valid",
          mintPrice: row.mint_price,
          eventName: ev.name || `Event #${row.event_id}`,
          eventDate: ev.event_date || 0,
          resaleDeadline: ev.resale_deadline || 0,
          facePrice: ev.face_price || "0",
          maxResaleBps: ev.max_resale_bps || 10000,
          maxResalePrice,
          royaltyBps: ev.royalty_bps || 0,
          imageUrl: ev.image_url || "",
          venue: ev.venue || "",
        };
      });
      return json(req, 200, { tickets });
    }

    if (method === "GET" && path === "/tickets/captcha") {
      const a = crypto.randomInt(2, 12);
      const b = crypto.randomInt(2, 12);
      const challengeId = crypto.randomUUID();
      const expiresAt = Date.now() + CAPTCHA_TTL_MS;
      const signature = signCaptcha(challengeId, String(a + b), expiresAt);
      return json(req, 200, {
        mode: "challenge",
        challengeId,
        prompt: `Human check: What is ${a} + ${b}?`,
        expiresAt,
        signature,
      });
    }

    if (method === "POST" && path === "/tickets/purchase-check") {
      const authRes = await requireWalletAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const user = authRes.user!;
      if (!user.verified || !user.contact_value) {
        return json(req, 403, { error: "Email or phone verification is required before purchasing." });
      }
      const body = await req.json();
      const eventId = Number(body?.eventId);
      const quantity = Number(body?.quantity);
      if (!Number.isInteger(eventId) || eventId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
        return json(req, 400, { error: "Valid eventId and quantity required" });
      }
      const { data: ev } = await supabase.from("events").select("*").eq("event_id", eventId).maybeSingle();
      if (!ev) return json(req, 404, { error: "Event not found" });
      if (!ev.active) return json(req, 400, { error: "Event is not active" });

      const c = body?.captcha || {};
      const cId = String(c.challengeId || "").trim();
      const ans = String(c.answer || "").trim();
      const exp = Number(c.expiresAt || 0);
      const sig = String(c.signature || "").trim();
      if (!cId || !ans || !exp || !sig) return json(req, 400, { error: "Complete the CAPTCHA check before purchasing." });
      if (exp < Date.now()) return json(req, 400, { error: "CAPTCHA expired. Refresh and try again." });
      const expectedSig = signCaptcha(cId, ans, exp);
      if (sig.length !== expectedSig.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
        return json(req, 400, { error: "Incorrect CAPTCHA answer." });
      }
      const { data: usedC } = await supabase.from("used_captchas").select("challenge_id").eq("challenge_id", cId).maybeSingle();
      if (usedC) return json(req, 400, { error: "CAPTCHA challenge already used. Refresh it." });
      await supabase.from("used_captchas").insert({ challenge_id: cId, expires_at: exp });

      const now = Date.now();
      await supabase.from("user_purchases").delete().eq("status", "pending").lt("expires_at", now);
      const { data: existingRows } = await supabase
        .from("user_purchases")
        .select("quantity")
        .eq("user_key", user.contact_value)
        .eq("event_id", eventId);
      const alreadyCounted = (existingRows || []).reduce((acc, r) => acc + Number(r.quantity || 0), 0);
      const maxPerWallet = Number(ev.max_per_wallet);
      if (alreadyCounted + quantity > maxPerWallet) {
        return json(req, 403, { error: `Per-user limit exceeded (${alreadyCounted}/${maxPerWallet} used across your verified account).` });
      }
      const remaining = Number(ev.supply) - Number(ev.sold);
      if (quantity > remaining) {
        return json(req, 400, { error: `Only ${remaining} ticket(s) remaining.` });
      }
      const { data: inserted } = await supabase
        .from("user_purchases")
        .insert({
          user_key: user.contact_value,
          wallet_address: user.address,
          event_id: eventId,
          quantity,
          status: "pending",
          expires_at: now + RESERVATION_TTL_MS,
        })
        .select("id")
        .single();

      return json(req, 200, {
        allowed: true,
        reservationId: inserted.id,
        remainingQuota: maxPerWallet - alreadyCounted - quantity,
      });
    }

    if (method === "POST" && path === "/tickets/purchase-release") {
      const authRes = await requireWalletAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const body = await req.json();
      const reservationId = Number(body?.reservationId);
      if (!Number.isInteger(reservationId) || reservationId <= 0) {
        return json(req, 400, { error: "Invalid reservationId" });
      }
      await supabase
        .from("user_purchases")
        .delete()
        .eq("id", reservationId)
        .eq("wallet_address", authRes.user!.address)
        .eq("status", "pending");
      return json(req, 200, { released: true });
    }

    // Listings
    if (method === "GET" && path === "/listings") {
      const eventIdParam = url.searchParams.get("eventId");
      const cfg = await getContractConfig();
      const platformFeeBps = BigInt(cfg?.addresses?.platformFeeBps ?? 250);
      let query = supabase.from("listings").select("*").eq("active", 1);
      if (eventIdParam) {
        const eid = Number(eventIdParam);
        if (!Number.isInteger(eid) || eid <= 0) return json(req, 400, { error: "Invalid eventId filter" });
        query = query.eq("event_id", eid);
      }
      const { data: lRows } = await query.order("updated_at", { ascending: false });
      const activeRows = lRows || [];
      const eventIds = [...new Set(activeRows.map((l) => Number(l.event_id)))];
      const tokenIds = activeRows.map((l) => Number(l.token_id));
      const { data: evRows } = eventIds.length
        ? await supabase.from("events").select("*").in("event_id", eventIds)
        : { data: [] };
      const { data: tRows } = tokenIds.length
        ? await supabase.from("tickets").select("token_id, used").in("token_id", tokenIds)
        : { data: [] };
      const evMap = new Map((evRows || []).map((e) => [Number(e.event_id), e]));
      const usedMap = new Map((tRows || []).map((t) => [Number(t.token_id), Boolean(t.used)]));

      const listings = activeRows
        .filter((l) => !usedMap.get(Number(l.token_id)))
        .map((row) => {
          const ev = evMap.get(Number(row.event_id)) || {};
          const price = BigInt(row.price);
          const royaltyBps = Number(ev.royalty_bps || 0);
          const royalty = (price * BigInt(royaltyBps)) / 10000n;
          const fee = (price * platformFeeBps) / 10000n;
          const sellerAmount = price - royalty - fee;
          return {
            tokenId: row.token_id,
            eventId: row.event_id,
            seller: row.seller,
            price: row.price,
            sellerAmount: sellerAmount.toString(),
            royalty: royalty.toString(),
            fee: fee.toString(),
            platformFeeBps: Number(platformFeeBps),
            royaltyBps,
            facePrice: ev.face_price || "0",
            maxResaleBps: ev.max_resale_bps || 10000,
            eventName: ev.name || `Event #${row.event_id}`,
            eventDate: ev.event_date || 0,
            resaleDeadline: ev.resale_deadline || 0,
            organiser: ev.organiser || "",
            imageUrl: ev.image_url || "",
            venue: ev.venue || "",
          };
        });
      return json(req, 200, { listings });
    }

    // Organiser Application
    if (method === "POST" && path === "/organisers/apply") {
      const body = await req.json();
      const rawWallet = String(body?.walletAddress || "").trim();
      const name = String(body?.name || "").trim();
      const email = String(body?.email || "").trim().toLowerCase();
      const organisation = String(body?.organisation || "").trim();
      const eventDescription = String(body?.eventDescription || "").trim();
      if (!ethers.isAddress(rawWallet)) return json(req, 400, { error: "Valid walletAddress is required" });
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !organisation || !eventDescription) {
        return json(req, 400, { error: "Name, valid email, organisation, and event description are required" });
      }
      const walletAddress = rawWallet.toLowerCase();
      const { data: existing } = await supabase
        .from("organiser_applications")
        .select("id")
        .eq("wallet_address", walletAddress)
        .eq("status", "pending")
        .maybeSingle();
      if (existing) return json(req, 409, { error: "An application for this wallet is already pending review." });

      const { data: inserted, error: insertErr } = await supabase
        .from("organiser_applications")
        .insert({
          wallet_address: walletAddress,
          name,
          email,
          organisation,
          event_description: eventDescription,
          status: "pending",
        })
        .select("id")
        .single();
      if (insertErr) return json(req, 500, { error: insertErr.message });
      return json(req, 201, { id: inserted.id, walletAddress, status: "pending" });
    }

    // Scan Verification
    if (method === "POST" && (path === "/scan/verify" || path === "/scan/mark-used")) {
      const payload = await req.json();
      const tokenId = Number(payload?.tokenId);
      const eventId = Number(payload?.eventId);
      const timestamp = Number(payload?.timestamp);
      const signature = String(payload?.signature || "").trim();
      if (!Number.isInteger(tokenId) || tokenId <= 0 || !Number.isInteger(eventId) || eventId <= 0 || !Number.isInteger(timestamp) || !signature) {
        return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason: "Malformed QR payload", tokenId: 0, eventId: 0, signer: "" });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec - timestamp > QR_MAX_AGE_SECONDS || timestamp > nowSec + 15) {
        return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason: "QR code expired (older than 45 seconds). Ask fan to refresh.", tokenId, eventId, signer: "" });
      }
      let signer = "";
      try {
        signer = ethers.verifyMessage(`TicketChain|${tokenId}|${eventId}|${timestamp}`, signature).toLowerCase();
      } catch {
        return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason: "Invalid QR cryptographic signature", tokenId, eventId, signer: "" });
      }
      const cfg = await getContractConfig();
      const { data: evRow } = await supabase.from("events").select("name, event_date, venue").eq("event_id", eventId).maybeSingle();

      let verifiedSource: "onchain" | "database" | null = null;
      let ownerAddr = "";
      let isUsed = false;

      if (cfg?.addresses?.EventTicket && cfg?.abis?.EventTicket) {
        try {
          const provider = getRpcProvider(Number(cfg.chain_id || CHAIN_ID));
          const readContract = new ethers.Contract(cfg.addresses.EventTicket, cfg.abis.EventTicket, provider);
          const [owner, onChainEventId, usedFlag] = await Promise.all([
            readContract.ownerOf(tokenId),
            readContract.ticketEvent(tokenId),
            readContract.used(tokenId),
          ]);
          if (Number(onChainEventId) !== eventId) {
            return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason: "Ticket event ID mismatch", tokenId, eventId, signer });
          }
          if (owner.toLowerCase() !== signer) {
            return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason: "Signer does not own this ticket", tokenId, eventId, signer });
          }
          verifiedSource = "onchain";
          ownerAddr = owner.toLowerCase();
          isUsed = Boolean(usedFlag);
        } catch {
          verifiedSource = null;
        }
      }

      if (!verifiedSource) {
        const { data: dbTk } = await supabase
          .from("tickets")
          .select("token_id, event_id, owner, used")
          .eq("token_id", tokenId)
          .maybeSingle();
        if (!dbTk) {
          const reason = cfg?.addresses?.EventTicket
            ? "Ticket does not exist on-chain"
            : `Contracts are not deployed on chain ${CHAIN_ID} yet`;
          return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason, tokenId, eventId, signer });
        }
        if (Number(dbTk.event_id) !== eventId) {
          return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason: "Ticket event ID mismatch", tokenId, eventId, signer });
        }
        if (String(dbTk.owner || "").toLowerCase() !== signer) {
          return json(req, path === "/scan/mark-used" ? 400 : 200, { status: "INVALID", reason: "Signer does not own this ticket", tokenId, eventId, signer });
        }
        verifiedSource = "database";
        ownerAddr = signer;
        isUsed = Boolean(dbTk.used);
      }

      if (isUsed) {
        await supabase.from("scan_log").insert({ token_id: tokenId, event_id: eventId, signer, status: "USED", reason: "Ticket has already been scanned and used", tx_hash: "" });
        return json(req, path === "/scan/mark-used" ? 409 : 200, { status: "USED", reason: "Ticket has already been scanned and used", tokenId, eventId, owner: ownerAddr, signer, source: verifiedSource, event: evRow || null });
      }

      if (path === "/scan/verify") {
        await supabase.from("scan_log").insert({ token_id: tokenId, event_id: eventId, signer, status: "VALID", reason: "Valid unused ticket", tx_hash: "" });
        return json(req, 200, { status: "VALID", reason: "Valid unused ticket", tokenId, eventId, owner: ownerAddr, signer, source: verifiedSource, event: evRow || null });
      }

      if (verifiedSource === "database") {
        await supabase.from("tickets").update({ used: 1, used_tx: "demo-checkin", used_at: new Date().toISOString() }).eq("token_id", tokenId);
        await supabase.from("listings").update({ active: 0 }).eq("token_id", tokenId);
        await supabase.from("scan_log").insert({ token_id: tokenId, event_id: eventId, signer, status: "MARKED_USED", reason: "Checked in at gate (demo/database pass)", tx_hash: "" });
        return json(req, 200, { status: "MARKED_USED", tokenId, eventId, txHash: "", mode: "database" });
      }

      if (!SCANNER_PRIVATE_KEY) return json(req, 503, { error: "Scanner relayer key is not configured", canUseStaffWallet: true, tokenId, eventId });
      const provider = getRpcProvider(Number(cfg!.chain_id || CHAIN_ID));
      const relayer = new ethers.Wallet(SCANNER_PRIVATE_KEY, provider);
      const writeContract = new ethers.Contract(cfg!.addresses.EventTicket, cfg!.abis.EventTicket, relayer);
      const tx = await writeContract.markUsed(tokenId);
      const receipt = await tx.wait();
      await supabase.from("tickets").update({ used: 1, used_tx: receipt.hash, used_at: new Date().toISOString() }).eq("token_id", tokenId);
      await supabase.from("listings").update({ active: 0 }).eq("token_id", tokenId);
      await supabase.from("scan_log").insert({ token_id: tokenId, event_id: eventId, signer, status: "MARKED_USED", reason: "Checked in at gate", tx_hash: receipt.hash });
      return json(req, 200, { status: "MARKED_USED", tokenId, eventId, txHash: receipt.hash, mode: "onchain" });
    }

    // Account Register / Login / Event Tracker
    if (method === "POST" && path === "/account/register") {
      const body = await req.json();
      const fullName = String(body?.fullName || "").trim();
      const email = String(body?.email || "").trim().toLowerCase();
      const password = String(body?.password || "");
      const rawWallet = String(body?.walletAddress || "").trim();
      if (fullName.length < 2 || fullName.length > 100) {
        return json(req, 400, { error: "Full name must be between 2 and 100 characters" });
      }
      if (!/^[^\s@,()]+@[^\s@,()]+\.[^\s@,()]+$/.test(email) || email.length > 160) {
        return json(req, 400, { error: "Enter a valid email address" });
      }
      if (password.length < 8 || password.length > 128) {
        return json(req, 400, { error: "Password must be 8 to 128 characters" });
      }
      let walletAddress = "";
      if (rawWallet) {
        if (!ethers.isAddress(rawWallet)) return json(req, 400, { error: "Invalid EVM wallet address format" });
        walletAddress = rawWallet.toLowerCase();
      }
      const { data: existing } = await supabase.from("accounts").select("id").eq("email", email).maybeSingle();
      if (existing) {
        return json(req, 409, { error: "An account with this email already exists. Please log in instead." });
      }

      const passwordHash = hashPassword(password);
      const { data: created, error: createErr } = await supabase
        .from("accounts")
        .insert({ email, full_name: fullName, password_hash: passwordHash, wallet_address: walletAddress })
        .select("id, email, full_name, wallet_address, created_at")
        .single();
      if (createErr) return json(req, 500, { error: createErr.message });

      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = Date.now() + ACCOUNT_SESSION_TTL_MS;
      await supabase.from("account_sessions").insert({ token, account_id: created.id, expires_at: expiresAt });

      return json(
        req,
        201,
        {
          account: {
            id: created.id,
            email: created.email,
            fullName: created.full_name,
            walletAddress: created.wallet_address || "",
            createdAt: created.created_at,
          },
          token,
          expiresAt,
        },
        { "Set-Cookie": sessionCookieHeader(token, Math.floor(ACCOUNT_SESSION_TTL_MS / 1000)) }
      );
    }

    if (method === "POST" && path === "/account/login") {
      const body = await req.json();
      const email = String(body?.email || "").trim().toLowerCase();
      const password = String(body?.password || "");
      if (!email || !password) return json(req, 400, { error: "Email and password are required" });

      const { data: account } = await supabase
        .from("accounts")
        .select("id, email, full_name, password_hash, wallet_address, created_at")
        .eq("email", email)
        .maybeSingle();
      if (!account || !verifyPassword(password, account.password_hash)) {
        return json(req, 401, { error: "Invalid email or password" });
      }
      await supabase.from("account_sessions").delete().eq("account_id", account.id).lt("expires_at", Date.now());
      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = Date.now() + ACCOUNT_SESSION_TTL_MS;
      await supabase.from("account_sessions").insert({ token, account_id: account.id, expires_at: expiresAt });

      return json(
        req,
        200,
        {
          account: {
            id: account.id,
            email: account.email,
            fullName: account.full_name,
            walletAddress: account.wallet_address || "",
            createdAt: account.created_at,
          },
          token,
          expiresAt,
        },
        { "Set-Cookie": sessionCookieHeader(token, Math.floor(ACCOUNT_SESSION_TTL_MS / 1000)) }
      );
    }

    if (method === "POST" && path === "/account/logout") {
      const { token, viaCookie } = extractAccountToken(req);
      if (viaCookie && !verifyMutationOrigin(req)) {
        return json(req, 403, { error: "Invalid request origin" });
      }
      if (token) {
        await supabase.from("account_sessions").delete().eq("token", token);
      }
      return json(req, 200, { ok: true }, { "Set-Cookie": sessionCookieHeader("", 0) });
    }

    if (method === "GET" && path === "/account/session") {
      const authRes = await requireAccountAuth(req);
      if ("error" in authRes) {
        return json(req, 200, { authenticated: false, account: null, database: "supabase" });
      }
      const { data: refs } = await supabase
        .from("account_tracked_events")
        .select("event_id")
        .eq("account_id", authRes.account!.id);
      return json(req, 200, {
        authenticated: true,
        account: authRes.account,
        trackedEventIds: (refs || []).map((r) => Number(r.event_id)),
        database: "supabase",
      });
    }

    if (method === "GET" && path === "/account/me") {
      const authRes = await requireAccountAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const { data: refs } = await supabase
        .from("account_tracked_events")
        .select("event_id")
        .eq("account_id", authRes.account!.id);
      return json(req, 200, {
        account: authRes.account,
        trackedEventIds: (refs || []).map((r) => Number(r.event_id)),
      });
    }

    if (method === "POST" && path === "/account/wallet") {
      const authRes = await requireAccountAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const body = await req.json();
      const rawWallet = String(body?.walletAddress || "").trim();
      let walletAddress = "";
      if (rawWallet) {
        if (!ethers.isAddress(rawWallet)) return json(req, 400, { error: "Valid EVM wallet address is required" });
        walletAddress = rawWallet.toLowerCase();
      }
      const { data: updated, error: updErr } = await supabase
        .from("accounts")
        .update({ wallet_address: walletAddress, updated_at: new Date().toISOString() })
        .eq("id", authRes.account!.id)
        .select("id, email, full_name, wallet_address, created_at")
        .single();
      if (updErr) return json(req, 500, { error: updErr.message });
      return json(req, 200, {
        account: {
          id: updated.id,
          email: updated.email,
          fullName: updated.full_name,
          walletAddress: updated.wallet_address || "",
          createdAt: updated.created_at,
        },
      });
    }

    if (method === "GET" && path === "/account/dashboard") {
      const authRes = await requireAccountAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const account = authRes.account!;
      const wallet = account.walletAddress ? account.walletAddress.toLowerCase() : "";

      const { data: refs } = await supabase
        .from("account_tracked_events")
        .select("event_id, note, created_at")
        .eq("account_id", account.id)
        .order("id", { ascending: false });
      const trackedRefs = refs || [];
      const trackedIds = [...new Set(trackedRefs.map((r) => Number(r.event_id)))];

      const { data: createdRows } = wallet
        ? await supabase
            .from("events")
            .select("*")
            .eq("organiser", wallet)
            .order("event_date", { ascending: true })
            .order("event_id", { ascending: false })
        : { data: [] };

      const { data: trackedEvRows } = trackedIds.length
        ? await supabase.from("events").select("*").in("event_id", trackedIds)
        : { data: [] };

      const enrichedAll = await enrichEventsBatch([...(createdRows || []), ...(trackedEvRows || [])]);
      const evMap = new Map(enrichedAll.map((e) => [Number(e.eventId), e]));

      const createdEvents = (createdRows || []).map((r) => evMap.get(Number(r.event_id))).filter(Boolean);
      const trackedEvents = trackedRefs
        .map((ref) => {
          const ev = evMap.get(Number(ref.event_id));
          return ev ? { ...ev, note: ref.note || "", trackedAt: ref.created_at } : null;
        })
        .filter(Boolean);

      const { data: tRows } = wallet
        ? await supabase.from("tickets").select("token_id, event_id, used, mint_price").eq("owner", wallet).order("token_id", { ascending: false })
        : { data: [] };
      const { data: sRows } = wallet
        ? await supabase.from("listings").select("token_id, event_id, price, updated_at").eq("seller", wallet).eq("active", 1).order("updated_at", { ascending: false })
        : { data: [] };

      const ticketIds = (tRows || []).map((t) => Number(t.token_id));
      const { data: tlRows } = ticketIds.length
        ? await supabase.from("listings").select("token_id, active, price").in("token_id", ticketIds)
        : { data: [] };
      const tlMap = new Map((tlRows || []).map((l) => [Number(l.token_id), l]));

      const metaEventIds = [
        ...new Set([...(tRows || []).map((t) => Number(t.event_id)), ...(sRows || []).map((l) => Number(l.event_id))]),
      ];
      const { data: mEvRows } = metaEventIds.length
        ? await supabase.from("events").select("event_id, name, event_date, venue").in("event_id", metaEventIds)
        : { data: [] };
      const mEvMap = new Map((mEvRows || []).map((e) => [Number(e.event_id), e]));

      const ownedTickets = (tRows || []).map((r) => {
        const ev = mEvMap.get(Number(r.event_id)) || {};
        const l = tlMap.get(Number(r.token_id));
        const active = Boolean(l?.active);
        return {
          tokenId: r.token_id,
          eventId: r.event_id,
          eventName: ev.name || `Event #${r.event_id}`,
          eventDate: ev.event_date || 0,
          venue: ev.venue || "",
          mintPrice: r.mint_price,
          status: r.used ? "used" : active ? "listed" : "valid",
          listingPrice: active ? l.price : null,
        };
      });

      const activeListings = (sRows || []).map((r) => {
        const ev = mEvMap.get(Number(r.event_id)) || {};
        return {
          tokenId: r.token_id,
          eventId: r.event_id,
          eventName: ev.name || `Event #${r.event_id}`,
          eventDate: ev.event_date || 0,
          price: r.price,
          updatedAt: r.updated_at,
        };
      });

      const relevantEventIds = [
        ...new Set([...createdEvents.map((e) => Number(e!.eventId)), ...trackedEvents.map((e) => Number(e!.eventId))]),
      ];

      let recentTransactions: any[] = [];
      if (wallet || relevantEventIds.length > 0) {
        const filters: string[] = [];
        if (wallet) filters.push(`from_addr.eq.${wallet}`, `to_addr.eq.${wallet}`);
        if (relevantEventIds.length > 0) filters.push(`event_id.in.(${relevantEventIds.join(",")})`);
        const { data: txData } = await supabase
          .from("transactions")
          .select("tx_hash, event_name, event_id, token_id, from_addr, to_addr, amount_wei, royalty_wei, fee_wei, block_number, created_at")
          .or(filters.join(","))
          .order("id", { ascending: false })
          .limit(50);
        recentTransactions = txData || [];
      }

      const { data: appRows } = wallet
        ? await supabase
            .from("organiser_applications")
            .select("id, wallet_address, organisation, event_description, status, tx_hash, created_at, reviewed_at")
            .or(`email.ilike.${account.email.toLowerCase()},wallet_address.eq.${wallet}`)
            .order("id", { ascending: false })
        : await supabase
            .from("organiser_applications")
            .select("id, wallet_address, organisation, event_description, status, tx_hash, created_at, reviewed_at")
            .ilike("email", account.email.toLowerCase())
            .order("id", { ascending: false });

      const { data: availRows } = await supabase
        .from("events")
        .select("event_id, name, venue, event_date, face_price, supply, sold")
        .order("event_date", { ascending: true })
        .order("event_id", { ascending: false })
        .limit(100);

      let totalPrimaryRevenueWei = 0n;
      let totalRoyaltyEarnedWei = 0n;
      for (const ev of createdEvents) {
        totalPrimaryRevenueWei += BigInt(ev!.primaryRevenueWei || "0");
        totalRoyaltyEarnedWei += BigInt(ev!.royaltyEarnedWei || "0");
      }

      return json(req, 200, {
        account,
        summary: {
          createdEventsCount: createdEvents.length,
          totalPrimaryRevenueWei: totalPrimaryRevenueWei.toString(),
          totalRoyaltyEarnedWei: totalRoyaltyEarnedWei.toString(),
          ownedTicketsCount: ownedTickets.length,
          activeListingsCount: activeListings.length,
          trackedEventsCount: trackedEvents.length,
        },
        createdEvents,
        trackedEvents,
        ownedTickets,
        activeListings,
        recentTransactions,
        applications: appRows || [],
        availableEvents: (availRows || []).map((r) => ({
          eventId: r.event_id,
          name: r.name,
          venue: r.venue || "",
          eventDate: r.event_date,
          facePrice: r.face_price,
          supply: r.supply,
          sold: r.sold,
        })),
      });
    }

    if (method === "POST" && path === "/account/tracked-events") {
      const authRes = await requireAccountAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const body = await req.json();
      const eventId = Number(body?.eventId);
      const note = String(body?.note || "").trim().slice(0, 300);
      if (!Number.isInteger(eventId) || eventId <= 0) {
        return json(req, 400, { error: "Valid eventId is required" });
      }
      const { data: ev } = await supabase
        .from("events")
        .select("event_id, name")
        .eq("event_id", eventId)
        .maybeSingle();
      if (!ev) return json(req, 404, { error: "Event not found" });

      await supabase.from("account_tracked_events").upsert(
        { account_id: authRes.account!.id, event_id: eventId, note },
        { onConflict: "account_id,event_id" }
      );
      return json(req, 201, { tracked: true, eventId, eventName: ev.name, note });
    }

    const untrackMatch = path.match(/^\/account\/tracked-events\/(\d+)$/);
    if (method === "DELETE" && untrackMatch) {
      const authRes = await requireAccountAuth(req);
      if ("error" in authRes) return json(req, authRes.status!, { error: authRes.error });
      const eventId = Number(untrackMatch[1]);
      await supabase
        .from("account_tracked_events")
        .delete()
        .eq("account_id", authRes.account!.id)
        .eq("event_id", eventId);
      return json(req, 200, { tracked: false, eventId });
    }

    return json(req, 404, { error: "Not found" });
  } catch (err) {
    return json(req, 500, { error: err instanceof Error ? err.message : "Internal server error" });
  }
});
