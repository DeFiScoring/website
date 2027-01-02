/**
 * worker/handlers/account-risk-v1.js — signed-in customer routes for asset
 * watchlists (#226), subject alert rules (#227) and alert delivery
 * preferences (#228).
 *
 *   GET    /api/v1/watchlists/assets                        lists, items, quota, previous visit
 *   POST   /api/v1/watchlists/assets                        { name }                     create a list
 *   POST   /api/v1/watchlists/assets/import                 { source, items, dry_run, list_id }
 *   PATCH  /api/v1/watchlists/assets/{list_id}              { name }                     rename
 *   DELETE /api/v1/watchlists/assets/{list_id}
 *   PUT    /api/v1/watchlists/assets/{list_id}/items/{asset_id}  { note?, snapshot_id? } add (idempotent)
 *   DELETE /api/v1/watchlists/assets/{list_id}/items/{asset_id}
 *   GET    /api/v1/alerts/metrics?subject_type=
 *   GET    /api/v1/alerts/rules                             v1 rules, legacy wallet rules read-only, channels, quota
 *   POST   /api/v1/alerts/rules
 *   POST   /api/v1/alerts/rules/dry-run                     replay of past published data; nothing is sent or stored
 *   PUT    /api/v1/alerts/rules/{id}                        If-Match: version
 *   DELETE /api/v1/alerts/rules/{id}
 *   GET    /api/v1/alerts/events                            what the rules recorded, what was sent, when it was seen
 *   POST   /api/v1/alerts/events/{id}/acknowledge
 *   GET    /api/v1/alerts/preferences
 *   PUT    /api/v1/alerts/preferences                       If-Match: version (0 for the first write)
 *
 * handleAccountRiskV1(request, env, opts) answers these paths and returns null
 * for any other, so the router can call it just before handleV1 (the public
 * /api/v1 reads, which read no cookie). The router line is a request to
 * session 03 on #200; this module edits no shared file.
 *
 * Every route needs a session (requireSession). Signed-out, expired and
 * revoked sessions get the session check's 401 before any store is read.
 * Ownership is enforced in each store's SQL: another user's list or rule is
 * 404, the same as a missing one.
 *
 * Nothing here sends a notification. A dry run replays stored published
 * history only; with none it says `no_history`.
 */

import { requireSession, newId as authNewId } from "../lib/auth.js";
import { getSubscription, tierLimit, TIERS } from "../lib/tiers.js";
import { D1AssetWatchlistStore, QUOTA_KEY as AWL_QUOTA_KEY } from "../lib/asset-watchlist-store-d1.js";
import { withRatings } from "../lib/asset-watchlist-read.js";
import { prefetchAssetResolver } from "../lib/asset-registry-resolver.js";
import { alertRulesService, availabilityFrom } from "../lib/alert-rules-v1.js";
import { handleV1Rankings } from "./v1/rankings.js";
import { D1RuleRepo } from "../lib/alert-rules-store-d1.js";
import { publishedHistory, watchlistAssets } from "../lib/subject-alert-source.js";
import { userStatusView } from "../lib/alert-delivery.js";
import { syncAlertLanes } from "../lib/plan-membership-sync.js";
import { maskDestination } from "./admin/alerts.js";
import { validatePreferences, D1AlertPreferences } from "../lib/alert-preferences.js";

export const ACCOUNT_RISK_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/watchlists/assets", issue: 226 },
  { method: "POST", path: "/api/v1/watchlists/assets", issue: 226 },
  { method: "POST", path: "/api/v1/watchlists/assets/import", issue: 226 },
  { method: "PATCH", path: "/api/v1/watchlists/assets/{list_id}", issue: 226 },
  { method: "DELETE", path: "/api/v1/watchlists/assets/{list_id}", issue: 226 },
  { method: "PUT", path: "/api/v1/watchlists/assets/{list_id}/items/{asset_id}", issue: 226 },
  { method: "DELETE", path: "/api/v1/watchlists/assets/{list_id}/items/{asset_id}", issue: 226 },
  { method: "GET", path: "/api/v1/alerts/metrics", issue: 227 },
  { method: "GET", path: "/api/v1/alerts/rules", issue: 227 },
  { method: "POST", path: "/api/v1/alerts/rules", issue: 227 },
  { method: "POST", path: "/api/v1/alerts/rules/dry-run", issue: 227 },
  { method: "PUT", path: "/api/v1/alerts/rules/{id}", issue: 227 },
  { method: "DELETE", path: "/api/v1/alerts/rules/{id}", issue: 227 },
  { method: "GET", path: "/api/v1/alerts/events", issue: 811 },
  { method: "POST", path: "/api/v1/alerts/events/{id}/acknowledge", issue: 721 },
  { method: "GET", path: "/api/v1/alerts/preferences", issue: 228 },
  { method: "PUT", path: "/api/v1/alerts/preferences", issue: 228 },
]);

const AWL = "/api/v1/watchlists/assets";
const ALERTS = "/api/v1/alerts";
const MAX_BODY = 64 * 1024;

function json(data, status = 200, extra = {}) {
  return new Response(data == null ? null : JSON.stringify(data), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}
const methodNotAllowed = (allow) => json({ error: "method_not_allowed" }, 405, { allow: allow.join(", ") });

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return { error: json({ error: "payload_too_large" }, 413) };
  if (!text) return { body: {} };
  try { return { body: JSON.parse(text) }; } catch { return { error: json({ error: "invalid_json" }, 400) }; }
}

function ifMatch(request) {
  const h = request.headers.get("if-match");
  if (h == null) return null;
  const v = h.replace(/^W\//, "").replace(/"/g, "").trim();
  return /^\d+$/.test(v) ? Number(v) : NaN;
}

// A malformed % escape names no asset. It must not throw before the session check.
const decoded = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

/** Which route of this module a path is, or null. Exported for the dispatch test. */
export function matchAccountRiskRoute(pathname) {
  const p = pathname.replace(/\/+$/, "");
  if (p === AWL) return { route: "awl" };
  if (p === AWL + "/import") return { route: "awl_import" };
  let m = /^\/api\/v1\/watchlists\/assets\/(awl_[0-9a-z]{26})$/.exec(p);
  if (m) return { route: "awl_list", list_id: m[1] };
  m = /^\/api\/v1\/watchlists\/assets\/(awl_[0-9a-z]{26})\/items\/([^/]{1,64})$/.exec(p);
  if (m) return { route: "awl_item", list_id: m[1], asset_id: decoded(m[2]) };
  if (p.startsWith(AWL + "/")) return { route: "awl_not_found" };
  if (p === ALERTS + "/metrics") return { route: "metrics" };
  if (p === ALERTS + "/rules") return { route: "rules" };
  if (p === ALERTS + "/rules/dry-run") return { route: "dry_run" };
  m = /^\/api\/v1\/alerts\/rules\/([A-Za-z0-9_-]{1,64})$/.exec(p);
  if (m) return { route: "rule", id: m[1] };
  if (p === ALERTS + "/events") return { route: "events" };
  m = /^\/api\/v1\/alerts\/events\/([A-Za-z0-9:_.-]{1,200})\/acknowledge$/.exec(p.replace(/%3A/gi, ":"));
  if (m) return { route: "event_ack", id: m[1] };
  if (p === ALERTS + "/preferences") return { route: "preferences" };
  if (p === ALERTS || p.startsWith(ALERTS + "/")) return { route: "alerts_not_found" };
  return null;
}

/* ---------- shared lookups ---------- */

async function userChannels(db, userId) {
  const { results } = await db.prepare(
    "SELECT id, kind, label, destination, is_verified FROM alert_channels WHERE user_id = ? ORDER BY created_at ASC"
  ).bind(userId).all();
  // A destination leaves alert_channels only masked, enough for its owner to tell
  // two channels apart; a token never does. A mask that shows nothing is null.
  const masked = (c) => { const m = maskDestination(c.kind, c.destination); return m && m !== "…" && !m.startsWith("[") ? m : null; };
  return (results || []).map((c) => ({ id: c.id, kind: c.kind, label: c.label ?? null, destination_masked: masked(c), verified: c.is_verified === 1 }));
}

async function legacyRules(db, userId) {
  const { results } = await db.prepare(
    "SELECT id, wallet_address, kind, params_json, channels_json, is_active FROM alert_rules WHERE user_id = ? ORDER BY created_at ASC"
  ).bind(userId).all();
  return results || [];
}

async function publishedSnapshotCount(db) {
  try {
    const r = await db.prepare("SELECT COUNT(*) AS n FROM risk_snapshots WHERE state = 'published'").first();
    return Number(r?.n ?? 0);
  } catch (e) {
    // Before the snapshot tables exist there is nothing published. Any other
    // failure is unknown, not zero: "no published snapshot" would be false.
    if (/no such table/i.test(String(e?.message))) return 0;
    throw e;
  }
}

// The asset_watchlist.size value from the tier table, or undefined when the
// owner has not set one (#223). tierLimit() would turn a missing key into 0,
// which reads as "limit reached"; the store needs "not configured" instead.
function watchlistLimit(tier) {
  const v = (TIERS[tier] || TIERS.free)?.limits?.[AWL_QUOTA_KEY];
  return Number.isInteger(v) ? v : undefined;
}

/* ---------- #226 asset watchlists ---------- */

/**
 * What an item shows beside its name: its published ratings (withRatings) and
 * its row in the published ranking that holds it. Rank and cap are left out
 * when the rankings could not be read; `not-in-a-published-snapshot` means that
 * no ranking holds the asset.
 */
async function withPublishedData(lists, lastVisitAt, env, request, opts) {
  if (!lists.some((l) => l.items.length)) return lists;
  const [rated, rows] = await Promise.all([
    withRatings(env.HEALTH_DB, lists, { now: (opts.now || Date.now)(), lastVisitAt }),
    rankedRows(env, request, opts).catch((e) => { console.error("[watchlists] rankings not read:", e?.message || e); return null; }),
  ]);
  if (!rows) return rated;
  const place = (id) => {
    const r = rows.get(id), cap = r?.circulating_market_cap;
    return { rank: r?.rank ?? null, rank_status: r?.rank_status ?? "unranked", rank_reason: r ? r.reason ?? null : "not-in-a-published-snapshot",
      cap_usd: cap?.value ?? null, cap_status: cap?.value == null ? "unavailable" : "observed", cap_as_of: cap?.value == null ? null : r.as_of };
  };
  return rated.map((l) => ({ ...l, items: l.items.map((it) => ({ ...it, ...place(it.asset_id) })) }));
}

/** The published row of every ranked asset, by asset id. */
async function rankedRows(env, request, opts) {
  const { results } = await env.HEALTH_DB.prepare("SELECT DISTINCT cohort_id FROM rank_snapshots WHERE cohort_id <> 'nft' ORDER BY cohort_id").all();
  const by = new Map();
  for (const { cohort_id } of results) {
    // A list longer than one page is walked: a row left out would read as "not ranked".
    for (let next = `/api/v1/rankings/${cohort_id}?include=all&limit=500`; next;) {
      const res = await handleV1Rankings(new Request(new URL(next, request.url)), env, opts), body = await res.json();
      if (res.status === 404) break;
      if (res.status !== 200) throw new Error(`rankings answered ${res.status}`);
      for (const r of body.data) if (!by.has(r.subject.subject_id)) by.set(r.subject.subject_id, { ...r, as_of: body.meta.as_of });
      next = body.links.next;
    }
  }
  return by;
}

async function assetWatchlists(request, env, auth, match, opts) {
  const db = env.HEALTH_DB, user = auth.user, method = request.method;
  let body = {};
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    const r = await readBody(request);
    if (r.error) return r.error;
    body = r.body && typeof r.body === "object" ? r.body : {};
  }
  // Prefetch only the ids and tickers this request can touch.
  const ids = [], tickers = [];
  if (match.route === "awl" && method === "GET") {
    const { results } = await db.prepare(`SELECT DISTINCT i.asset_id FROM asset_watchlist_items i
      JOIN asset_watchlists l ON l.id = i.list_id WHERE l.user_id = ?`).bind(user.id).all();
    for (const r of results || []) ids.push(r.asset_id);
  }
  if (match.route === "awl_item") ids.push(match.asset_id);
  if (match.route === "awl_import" && Array.isArray(body.items)) {
    for (const it of body.items.slice(0, 500)) {
      const raw = typeof it?.item === "string" ? it.item.trim() : "";
      if (/^ast_/.test(raw)) ids.push(raw);
      else if (raw && (it.kind === "token" || it.kind == null) && !raw.includes(":")) tickers.push(raw);
    }
  }
  const needsRegistry = (match.route === "awl" && method === "GET" && ids.length) || match.route === "awl_item" || match.route === "awl_import";
  let resolver = { byId: () => null };
  if (needsRegistry) {
    const pre = opts.resolver || (await prefetchAssetResolver(db, { ids, tickers }));
    if (!pre.available) return json({ error: "registry_unavailable", reason: "The asset registry is not available, so items cannot be checked." }, 503);
    resolver = pre;
  }
  const store = new D1AssetWatchlistStore(db, { resolver, clock: opts.now || Date.now });
  const sub = await getSubscription(env, user.id);
  const limit = watchlistLimit(sub.tier);
  const out = (r, okStatus = 200) => (r.ok ? json(r, okStatus) : json(r, r.http || 400));

  switch (match.route) {
    case "awl":
      if (method === "GET") {
        const [lists, quota, visit] = await Promise.all([store.listLists(user.id), store.quota(user.id, limit),
          // A page that only asks which lists exist (the Watch control) is not a visit to the lists.
          new URL(request.url).searchParams.get("visit") === "0" ? store.lastVisit(user.id) : store.recordVisit(user.id)]);
        return json({ ok: true, lists: await withPublishedData(lists, visit.last_visit_at, env, request, opts), quota, last_visit_at: visit.last_visit_at });
      }
      if (method === "POST") return out(await store.createList(user.id, { name: body.name }), 201);
      return methodNotAllowed(["GET", "POST"]);
    case "awl_import":
      if (method !== "POST") return methodNotAllowed(["POST"]);
      // Legacy server rows are keyed by wallet; proving control of that wallet
      // is not wired here, so only browser-local items are accepted (#226).
      if (body.source === "legacy") return json({ ok: false, error: "legacy_import_not_available", reason: "Import from the legacy wallet list needs wallet proof, which this route does not take yet." }, 409);
      return out(await store.importItems(user.id, { source: body.source, items: body.items, dry_run: body.dry_run, list_id: body.list_id ?? null, limit, snapshot_id: body.snapshot_id ?? null }));
    case "awl_list":
      if (method === "PATCH") return out(await store.renameList(user.id, match.list_id, { name: body.name }));
      if (method === "DELETE") { const r = await store.deleteList(user.id, match.list_id); return r.ok ? json(null, 204) : out(r); }
      return methodNotAllowed(["PATCH", "DELETE"]);
    case "awl_item":
      if (method === "PUT") { const r = await store.putItem(user.id, match.list_id, match.asset_id, { note: body.note ?? null, snapshot_id: body.snapshot_id ?? null, limit }); return out(r, r.created ? 201 : 200); }
      if (method === "DELETE") { const r = await store.removeItem(user.id, match.list_id, match.asset_id); return r.ok ? json(null, 204) : out(r); }
      return methodNotAllowed(["PUT", "DELETE"]);
    default:
      return json({ error: "not_found" }, 404);
  }
}

/* ---------- #227 subject alert rules ---------- */

function rulesServiceFor(env, opts) {
  const db = env.HEALTH_DB;
  return alertRulesService({
    repo: opts.ruleRepo || new D1RuleRepo(db),
    legacyRules: (uid) => legacyRules(db, uid),
    channels: (uid) => userChannels(db, uid),
    // No class has a gate-passed model today, so only `coverage` is offered for
    // assets and watchlists; portfolios offer nothing until a dated series is
    // recorded (#227 rule). opts lets a test or a later wiring supply both.
    availability: async () => availabilityFrom({
      gateRows: opts.gateRows ? await opts.gateRows() : [],
      publishedSnapshots: opts.publishedSnapshots ? await opts.publishedSnapshots() : await publishedSnapshotCount(db),
      portfolioSeries: opts.portfolioSeries ? await opts.portfolioSeries() : false,
    }),
    // Past published snapshots; with none the service answers available:false,
    // reason no_history, and no events.
    history: opts.history || ((type, id, user) => publishedHistory(db, type, id, user)),
    // A rule may watch only a list its owner has.
    ownsSubject: opts.ownsSubject || (async (uid, type, id) => type !== "asset_watchlist" || (await watchlistAssets(db, uid, id)) !== null),
    newId: opts.newRuleId || (() => "sar_" + authNewId().toLowerCase().replace(/[^0-9a-z]/g, "").slice(0, 26)),
    now: opts.now || Date.now,
  });
}

async function alertRules(request, env, auth, match, opts) {
  const user = auth.user, method = request.method;
  const svc = rulesServiceFor(env, opts);
  const send = (r) => json(r.body, r.status);
  // A stored rule on a portfolio decides how its wallets are scheduled (#848).
  const changed = async (r) => { if (r.status < 300) await syncAlertLanes(env, user.id); return send(r); };
  const limit = async () => tierLimit((await getSubscription(env, user.id)).tier, "alerts.rules");
  let body = {};
  if (method === "POST" || method === "PUT") {
    const r = await readBody(request);
    if (r.error) return r.error;
    body = r.body;
  }
  switch (match.route) {
    case "metrics":
      if (method !== "GET") return methodNotAllowed(["GET"]);
      return send(await svc.metrics(user, new URL(request.url).searchParams.get("subject_type")));
    case "rules":
      if (method === "GET") {
        const r = await svc.list(user, await limit());
        // Without the registry a row has no name and the page shows the id.
        const ids = r.body.rules.filter((x) => x.subject_type === "asset").map((x) => x.subject_id);
        const names = ids.length ? await prefetchAssetResolver(env.HEALTH_DB, { ids }).catch(() => ({ available: false })) : { available: false };
        if (names.available) for (const x of r.body.rules) { const a = x.subject_type === "asset" && names.byId(x.subject_id); if (a) x.subject_name = a.name ?? a.symbol; }
        return send(r);
      }
      if (method === "POST") return changed(await svc.create(user, await limit(), body));
      return methodNotAllowed(["GET", "POST"]);
    case "dry_run":
      if (method !== "POST") return methodNotAllowed(["POST"]);
      return send(await svc.dryRun(user, body));
    case "rule": {
      if (method === "PUT") {
        const v = ifMatch(request);
        if (Number.isNaN(v)) return json({ error: "invalid_if_match" }, 400);
        return changed(await svc.update(user, match.id, body, v));
      }
      if (method === "DELETE") return changed(await svc.remove(user, match.id));
      return methodNotAllowed(["PUT", "DELETE"]);
    }
    default:
      return json({ error: "not_found" }, 404);
  }
}

/* ---------- #811 what the rules recorded, and what was sent ---------- */

const EVENTS_MAX = 100;

async function alertEvents(request, env, auth) {
  if (request.method !== "GET") return methodNotAllowed(["GET"]);
  const db = env.HEALTH_DB, uid = auth.user.id;
  const q = new URL(request.url).searchParams;
  const limit = Math.min(EVENTS_MAX, Math.max(1, Number.parseInt(q.get("limit") ?? "50", 10) || 50));
  const before = /^(\d{1,15})_([A-Za-z0-9:_.-]{1,200})$/.exec(q.get("before") ?? "");
  if (q.get("before") && !before) return json({ error: "invalid_cursor" }, 400);
  const at = before ? Number(before[1]) : Number.MAX_SAFE_INTEGER, id = before ? before[2] : "";
  // Both reads name the owner; an event is reached only through the owner's rule.
  const { results } = await db.prepare(
    `SELECT e.id, e.rule_id, e.type, e.at, e.event_json, a.at AS acknowledged_at FROM subject_alert_events e JOIN subject_alert_rules r ON r.id = e.rule_id
       LEFT JOIN subject_alert_acks a ON a.event_id = e.id
      WHERE r.user_id = ? AND (e.at < ? OR (e.at = ? AND e.id < ?)) ORDER BY e.at DESC, e.id DESC LIMIT ?`,
  ).bind(uid, at, at, id, limit + 1).all();
  const rows = (results || []).slice(0, limit);
  const sent = rows.length ? (await db.prepare(
    `SELECT d.event_id, d.channel_id, c.kind, c.label, d.status, d.reason, d.attempt, d.delivered_at, d.until_at FROM subject_alert_deliveries d
       LEFT JOIN alert_channels c ON c.id = d.channel_id AND c.user_id = d.user_id
      WHERE d.user_id = ? AND d.event_id IN (SELECT value FROM json_each(?)) ORDER BY d.id`,
  ).bind(uid, JSON.stringify(rows.map((r) => r.id))).all()).results || [] : [];
  // Later events that revise one of these, so that a corrected alert leads to its replacement.
  const fixes = rows.length ? (await db.prepare(
    `SELECT e.id, e.type, e.at, json_extract(e.event_json, '$.content.correction.corrects_event_id') AS corrects FROM subject_alert_events e JOIN subject_alert_rules r ON r.id = e.rule_id
      WHERE r.user_id = ? AND json_extract(e.event_json, '$.content.correction.corrects_event_id') IN (SELECT value FROM json_each(?)) ORDER BY e.at, e.id`,
  ).bind(uid, JSON.stringify(rows.map((r) => r.id))).all()).results || [] : [];
  const last = rows.at(-1);
  return json({
    events: rows.map((r) => {
      const e = JSON.parse(r.event_json);
      return {
        id: r.id, rule_id: r.rule_id, type: r.type, at: r.at, content: e.content ?? null,
        ...(e.since != null ? { since: e.since } : {}), ...(e.previous_value != null ? { previous_value: e.previous_value } : {}),
        notify: e.notify !== false,
        acknowledged_at: r.acknowledged_at ?? null,
        corrected_by: fixes.filter((f) => f.corrects === r.id).map((f) => ({ id: f.id, type: f.type, at: f.at })),
        // The receiver's own error text can quote its address, so only the reason code is shown.
        deliveries: sent.filter((d) => d.event_id === r.id).map((d) => ({
          channel: d.channel_id ? { id: d.channel_id, kind: d.kind, label: d.label ?? null } : null,
          status: d.status, ...userStatusView(d.status, d.reason), reason: d.reason, reason_text: userStatusView(d.status, d.reason).reason, attempts: d.attempt, delivered_at: d.delivered_at, until: d.until_at,
        })),
      };
    }),
    next_before: (results || []).length > limit ? `${last.at}_${last.id}` : null,
  });
}

/** Says once that the owner has seen an alert. A second request answers with the first time. */
async function acknowledge(request, env, auth, id, now) {
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  const db = env.HEALTH_DB, uid = auth.user.id;
  await db.prepare(`INSERT INTO subject_alert_acks (event_id, user_id, at)
      SELECT e.id, r.user_id, ? FROM subject_alert_events e JOIN subject_alert_rules r ON r.id = e.rule_id WHERE e.id = ? AND r.user_id = ?
      ON CONFLICT (event_id) DO NOTHING`).bind(now, id, uid).run();
  const row = await db.prepare("SELECT at FROM subject_alert_acks WHERE event_id = ? AND user_id = ?").bind(id, uid).first();
  return row ? json({ id, acknowledged_at: row.at }) : json({ error: "not_found" }, 404);
}

/* ---------- #228 delivery preferences ---------- */

async function preferences(request, env, auth, opts) {
  const db = env.HEALTH_DB, user = auth.user;
  const store = new D1AlertPreferences(db, { clock: opts.now || Date.now });
  if (request.method === "GET") {
    const g = await store.get(user.id);
    return json({
      ...g,
      // Without stored preferences nothing is held back: alerts go out as they happen.
      effect: g.configured ? "stored" : "no_quiet_period",
    });
  }
  if (request.method !== "PUT") return methodNotAllowed(["GET", "PUT"]);
  const expected = ifMatch(request);
  if (expected == null) return json({ error: "if_match_required", reason: "Send If-Match with the version you read (0 when none is stored)." }, 428);
  if (Number.isNaN(expected)) return json({ error: "invalid_if_match" }, 400);
  const r = await readBody(request);
  if (r.error) return r.error;
  const v = validatePreferences(r.body, { channels: await userChannels(db, user.id), stored: (await store.get(user.id)).prefs });
  if (!v.ok) return json(v, v.status);
  const w = await store.put(user.id, v.prefs, expected);
  if (!w.ok) return json(w, w.status);
  return json({ ok: true, configured: true, version: w.version, prefs: v.prefs });
}

/* ---------- dispatcher ---------- */

/**
 * opts (tests and later wiring): { now, resolver, ruleRepo, gateRows, publishedSnapshots, portfolioSeries, history, newRuleId }.
 */
export async function handleAccountRiskV1(request, env, opts = {}) {
  const url = new URL(request.url);
  const match = matchAccountRiskRoute(url.pathname);
  if (!match) return null;
  if (match.route === "awl_not_found" || match.route === "alerts_not_found") return json({ error: "not_found" }, 404);
  if (!env?.HEALTH_DB) return json({ error: "store_unavailable" }, 503);
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  if (match.route.startsWith("awl")) return assetWatchlists(request, env, auth, match, opts);
  if (match.route === "events" || match.route === "event_ack") {
    try { return match.route === "events" ? await alertEvents(request, env, auth) : await acknowledge(request, env, auth, match.id, (opts.now || Date.now)()); } catch (e) {
      const unmigrated = /no such table/i.test(String(e?.message));   // before migrations 0071 and 0075
      if (unmigrated) return json({ error: "store_unavailable" }, 503);
      throw e;
    }
  }
  if (match.route === "preferences") return preferences(request, env, auth, opts);
  return alertRules(request, env, auth, match, opts);
}
