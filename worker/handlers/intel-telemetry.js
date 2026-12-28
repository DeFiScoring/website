import { CORS_HEADERS, json } from "../lib/json-response.js";

// ---------------------------------------------------------------------------
// Market Intelligence (anonymized telemetry)
//
// Three endpoints:
//   POST /api/intel/event   – ingest one anonymized event (gated by client opt-in)
//   GET  /api/intel/summary – admin: rolling window aggregates (JSON)
//   GET  /api/intel/export  – admin: CSV export of daily aggregates
//
// Privacy
// -------
// The browser sends sha256(walletAddress) (already hashed). The Worker
// re-keys it with HMAC-SHA256 using INTEL_SALT before storage so that a
// stolen DB cannot be reversed by precomputing hashes of known wallets.
//
// Admin auth
// ----------
// `Authorization: Bearer <ADMIN_TOKEN>` against env.ADMIN_TOKEN. This is
// a shared-secret MVP gate; replace with Cloudflare Access before opening
// the dashboard URL externally.
// ---------------------------------------------------------------------------

const INTEL_EVENT_TYPES = new Set(["score_render", "profiler_run", "approvals_scan"]);
// The names in _data/risk_profiles.yml, which is what the risk profiler sends.
// "Moderate" is what pages from before that file send; it stays readable.
export const INTEL_RISK_PROFILES = ["Conservative", "Balanced", "Aggressive", "Degen", "Moderate"];

async function intelHashWallet(clientSha256Hex, salt) {
  // HMAC-SHA256(client_hash, salt) → hex
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(clientSha256Hex || "")));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function intelRequireAdmin(request, env) {
  if (!env.ADMIN_TOKEN) {
    return json({ success: false, error: "ADMIN_TOKEN not configured on the Worker." }, 503);
  }
  const auth = request.headers.get("authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const got = m ? m[1].trim() : "";
  // Constant-time-ish length-aware comparison.
  if (got.length !== env.ADMIN_TOKEN.length) {
    return json({ success: false, error: "Unauthorized" }, 401);
  }
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ env.ADMIN_TOKEN.charCodeAt(i);
  if (diff !== 0) return json({ success: false, error: "Unauthorized" }, 401);
  return null;
}

export async function handleIntelEvent(request, env) {
  if (!env.HEALTH_DB) {
    return json({ success: false, error: "D1 binding HEALTH_DB unavailable" }, 503);
  }
  if (!env.INTEL_SALT) {
    return json({ success: false, error: "INTEL_SALT not configured" }, 503);
  }

  let payload;
  try { payload = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const eventType = String(payload.eventType || "").trim();
  if (!INTEL_EVENT_TYPES.has(eventType)) {
    return json({ success: false, error: "Unknown eventType" }, 400);
  }

  const clientHash = String(payload.hashedWallet || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clientHash)) {
    return json({ success: false, error: "hashedWallet must be a sha256 hex string" }, 400);
  }
  const hashed = await intelHashWallet(clientHash, env.INTEL_SALT);

  let score = null;
  if (payload.deFiScore != null) {
    const n = Math.round(Number(payload.deFiScore));
    if (Number.isFinite(n) && n >= 300 && n <= 850) score = n;
  }

  let riskProfile = null;
  if (payload.riskProfile && INTEL_RISK_PROFILES.includes(String(payload.riskProfile))) {
    riskProfile = String(payload.riskProfile);
  }

  const chain = (payload.chain && typeof payload.chain === "string")
    ? payload.chain.toLowerCase().slice(0, 24)
    : "ethereum";

  // Sanitize metadata: must be a plain object, capped serialized length.
  let metaStr = null;
  if (payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)) {
    try {
      const s = JSON.stringify(payload.metadata);
      if (s.length <= 2000) metaStr = s;
    } catch { /* ignore */ }
  }

  const today = new Date().toISOString().slice(0, 10);
  const nowMs = Date.now();
  const id = crypto.randomUUID();

  const unlimitedDelta = (metaStr && payload.metadata.unlimitedApprovals)
    ? Math.max(0, Math.min(50, Number(payload.metadata.unlimitedApprovals) | 0))
    : 0;

  // Insert the event row.
  await env.HEALTH_DB.prepare(
    "INSERT INTO intel_events (id, hashed_wallet, event_type, defi_score, risk_profile, chain, metadata, created_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, hashed, eventType, score, riskProfile, chain, metaStr, nowMs).run();

  // Upsert the daily aggregate. We compute unique_wallets via a follow-up
  // query rather than incrementing here (cheaper than tracking a set in SQL).
  await env.HEALTH_DB.prepare(
    "INSERT INTO intel_daily_aggregates " +
    "(date, chain, total_events, unique_wallets, score_sum, score_count, " +
    " aggressive_count, conservative_count, moderate_count, unlimited_approvals_count) " +
    "VALUES (?, ?, 1, 0, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(date, chain) DO UPDATE SET " +
    "  total_events              = total_events + 1, " +
    "  score_sum                 = score_sum + COALESCE(excluded.score_sum, 0), " +
    "  score_count               = score_count + excluded.score_count, " +
    "  aggressive_count          = aggressive_count + excluded.aggressive_count, " +
    "  conservative_count        = conservative_count + excluded.conservative_count, " +
    "  moderate_count            = moderate_count + excluded.moderate_count, " +
    "  unlimited_approvals_count = unlimited_approvals_count + excluded.unlimited_approvals_count"
  ).bind(
    today, chain,
    score == null ? 0 : score,
    score == null ? 0 : 1,
    riskProfile === "Aggressive" ? 1 : 0,
    riskProfile === "Conservative" ? 1 : 0,
    riskProfile === "Moderate" ? 1 : 0,
    unlimitedDelta
  ).run();

  // Recompute unique_wallets for today/chain (cheap: indexed scan over today's rows).
  const startOfDay = Date.parse(today + "T00:00:00Z");
  const endOfDay   = startOfDay + 86400000;
  const uniq = await env.HEALTH_DB.prepare(
    "SELECT COUNT(DISTINCT hashed_wallet) AS n FROM intel_events " +
    "WHERE chain = ? AND created_at >= ? AND created_at < ?"
  ).bind(chain, startOfDay, endOfDay).first();
  await env.HEALTH_DB.prepare(
    "UPDATE intel_daily_aggregates SET unique_wallets = ? WHERE date = ? AND chain = ?"
  ).bind((uniq && uniq.n) || 0, today, chain).run();

  return json({ success: true });
}

export async function handleIntelSummary(request, env, url) {
  const denied = intelRequireAdmin(request, env);
  if (denied) return denied;
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB unavailable" }, 503);

  const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get("days") || "30", 10) || 30));
  const cutoffMs = Date.now() - days * 86400000;
  const cutoffDate = new Date(cutoffMs).toISOString().slice(0, 10);

  const totalsRow = await env.HEALTH_DB.prepare(
    "SELECT " +
    "  COALESCE(SUM(total_events), 0)              AS total_events, " +
    "  COALESCE(SUM(score_sum), 0)                 AS score_sum, " +
    "  COALESCE(SUM(score_count), 0)               AS score_count, " +
    "  COALESCE(SUM(aggressive_count), 0)          AS aggressive_count, " +
    "  COALESCE(SUM(conservative_count), 0)        AS conservative_count, " +
    "  COALESCE(SUM(moderate_count), 0)            AS moderate_count, " +
    "  COALESCE(SUM(unlimited_approvals_count), 0) AS unlimited_approvals_count " +
    "FROM intel_daily_aggregates WHERE date >= ?"
  ).bind(cutoffDate).first();

  const uniqRow = await env.HEALTH_DB.prepare(
    "SELECT COUNT(DISTINCT hashed_wallet) AS n FROM intel_events WHERE created_at >= ?"
  ).bind(cutoffMs).first();

  const byTypeRows = await env.HEALTH_DB.prepare(
    "SELECT event_type, COUNT(*) AS n FROM intel_events WHERE created_at >= ? GROUP BY event_type"
  ).bind(cutoffMs).all();

  // The daily totals have a column for three of the profiles only, so the other
  // two are counted from the reports, which are kept for less time.
  const byProfileRows = await env.HEALTH_DB.prepare(
    "SELECT risk_profile, COUNT(*) AS n FROM intel_events " +
    "WHERE created_at >= ? AND risk_profile IN ('Balanced', 'Degen') GROUP BY risk_profile"
  ).bind(cutoffMs).all();
  const fromReports = Object.fromEntries((byProfileRows.results || []).map((r) => [r.risk_profile, r.n]));

  const dailyRows = await env.HEALTH_DB.prepare(
    "SELECT date, chain, total_events, unique_wallets, score_sum, score_count, " +
    "       aggressive_count, conservative_count, moderate_count, unlimited_approvals_count " +
    "FROM intel_daily_aggregates WHERE date >= ? ORDER BY date DESC, chain"
  ).bind(cutoffDate).all();

  const t = totalsRow || {};
  const denom = (t.score_count || 0);
  const avgScore = denom ? Math.round((t.score_sum || 0) / denom) : null;
  const profileCounts = {
    Conservative: t.conservative_count || 0,
    Balanced: fromReports.Balanced || 0,
    Aggressive: t.aggressive_count || 0,
    Degen: fromReports.Degen || 0,
    Moderate: t.moderate_count || 0,
  };
  const profilesTotal = Object.values(profileCounts).reduce((sum, n) => sum + n, 0);
  const aggressivePct = profilesTotal ? +(100 * (t.aggressive_count || 0) / profilesTotal).toFixed(1) : null;

  return json({
    success: true,
    window_days: days,
    totals: {
      total_events: t.total_events || 0,
      unique_wallets: (uniqRow && uniqRow.n) || 0,
      avg_defi_score: avgScore,
      aggressive_percent: aggressivePct,
      unlimited_approvals: t.unlimited_approvals_count || 0,
      profile_counts: profileCounts,
    },
    by_event_type: (byTypeRows.results || []).reduce(function (acc, r) { acc[r.event_type] = r.n; return acc; }, {}),
    daily: dailyRows.results || [],
  });
}

export async function handleIntelExport(request, env, url) {
  const denied = intelRequireAdmin(request, env);
  if (denied) return denied;
  if (!env.HEALTH_DB) return json({ success: false, error: "D1 binding HEALTH_DB unavailable" }, 503);

  const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get("days") || "90", 10) || 90));
  const cutoffDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

  const rows = await env.HEALTH_DB.prepare(
    "SELECT date, chain, total_events, unique_wallets, score_sum, score_count, " +
    "       aggressive_count, conservative_count, moderate_count, unlimited_approvals_count " +
    "FROM intel_daily_aggregates WHERE date >= ? ORDER BY date DESC, chain"
  ).bind(cutoffDate).all();

  const header = [
    "date", "chain", "total_events", "unique_wallets",
    "avg_defi_score", "aggressive_count", "conservative_count", "moderate_count",
    "unlimited_approvals_count",
  ];
  const lines = [header.join(",")];
  for (const r of (rows.results || [])) {
    const avg = r.score_count ? Math.round((r.score_sum || 0) / r.score_count) : "";
    lines.push([
      r.date, r.chain, r.total_events, r.unique_wallets,
      avg, r.aggressive_count, r.conservative_count, r.moderate_count,
      r.unlimited_approvals_count,
    ].join(","));
  }

  return new Response(lines.join("\n") + "\n", {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="defiscoring-intel-' + cutoffDate + '.csv"',
      "Cache-Control": "no-store",
    },
  });
}
