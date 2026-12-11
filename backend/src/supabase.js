function cleanEnvVal(raw, optionalPrefix = "") {
  let val = String(raw || "").trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  if (optionalPrefix && val.startsWith(`${optionalPrefix}=`)) {
    val = val.slice(optionalPrefix.length + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).trim();
    }
  }
  return val;
}

function findEnvVar(directNames, pattern) {
  for (const name of directNames) {
    if (process.env[name]) {
      return { name, value: process.env[name] };
    }
  }
  if (pattern) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v && pattern.test(k)) {
        return { name: k, value: v };
      }
    }
  }
  return { name: "", value: "" };
}

function resolveSupabaseInputs() {
  const urlMatch = findEnvVar(
    [
      "SUPABASE_URL",
      "NEXT_PUBLIC_SUPABASE_URL",
      "VITE_SUPABASE_URL",
      "SUPABASE_PROJECT_URL",
      "STORAGE_SUPABASE_URL",
    ],
    /^(?!.*(?:JWKS|FUNCTIONS|DB|POSTGRES)).*SUPABASE.*URL$/i
  );
  const keyMatch = findEnvVar(
    [
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_SECRET_KEY",
      "STORAGE_SUPABASE_SERVICE_ROLE_KEY",
      "STORAGE_SUPABASE_SECRET_KEY",
    ],
    /SUPABASE.*(?:SERVICE_ROLE_KEY|SECRET_KEY)$/i
  );

  const rawUrl = cleanEnvVal(urlMatch.value, urlMatch.name).replace(/\/+$/, "");
  const serviceKey = cleanEnvVal(keyMatch.value, keyMatch.name);
  return {
    rawUrl,
    serviceKey,
    urlVarName: urlMatch.name,
    keyVarName: keyMatch.name,
  };
}

function getSupabaseEnv() {
  const { rawUrl, serviceKey } = resolveSupabaseInputs();
  if (!rawUrl || !serviceKey) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  return { url: parsed.origin, serviceKey };
}

export function getSupabaseDiagnostics() {
  const { rawUrl, serviceKey, urlVarName, keyVarName } = resolveSupabaseInputs();
  let validUrl = false;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      validUrl = parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      validUrl = false;
    }
  }

  const detectedKeys = Object.keys(process.env)
    .filter((k) => /SUPABASE/i.test(k) && Boolean(process.env[k]))
    .sort();

  return {
    configured: Boolean(rawUrl && validUrl && serviceKey),
    hasUrl: Boolean(rawUrl),
    validUrl,
    hasKey: Boolean(serviceKey),
    urlVarName: urlVarName || null,
    keyVarName: keyVarName || null,
    detectedKeys,
  };
}

export function hasSupabaseConfig() {
  return Boolean(getSupabaseEnv());
}

export async function supabaseRest(table, { method = "GET", query = "", body, prefer = "" } = {}) {
  const env = getSupabaseEnv();
  if (!env) {
    throw new Error("Supabase environment variables are not configured.");
  }

  const qs = query ? `?${query}` : "";
  const headers = {
    apikey: env.serviceKey,
    Authorization: `Bearer ${env.serviceKey}`,
    "Content-Type": "application/json",
  };
  if (prefer) {
    headers.Prefer = prefer;
  }

  const res = await fetch(`${env.url}/rest/v1/${encodeURIComponent(table)}${qs}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });

  if (res.status === 204) {
    return null;
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    let msg = data?.message || data?.error || `Supabase error (${res.status})`;
    if (data?.code === "PGRST205") {
      msg = `${msg} — Run supabase/schema.sql in your Supabase SQL Editor to create the tables.`;
    } else if (data?.code === "42501") {
      msg = `${msg} — Run the GRANT statements at the bottom of supabase/schema.sql in your Supabase SQL Editor.`;
    }
    const err = new Error(msg);
    err.status = res.status;
    err.code = data?.code;
    throw err;
  }
  return data;
}
