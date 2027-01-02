// Signed-in customer routes for asset watchlists (#226), subject alert rules
// (#227) and alert delivery preferences (#228): worker/handlers/account-risk-v1.js
// on migration 0060.
//
// node:sqlite D1 shim with every migration applied. Users, sessions, channels
// and assets are synthetic; the registry is seeded from the #152 lifecycle
// fixtures. No fetch, no notification, no paid service.
//
// What it pins:
//   - every route refuses a missing, forged, expired or suspended-user session
//     with 401 before any store is read;
//   - owner isolation: another user's list, item or rule is 404, never shown,
//     changed or removed;
//   - asset watchlists: unset quota is 503 quota_not_configured (never allowed
//     by default), the watched-wallet quota is not consumed, a tombstoned
//     registry asset is refused with its successor, an ambiguous ticker is
//     not guessed, a missing registry is 503 registry_unavailable;
//   - alert rules: D1RuleRepo gives the same answers as MemoryRuleRepo,
//     If-Match conflicts are 409, quota counts legacy wallet rules, a rule on
//     a metric with no live source is refused, the dry run is labelled a
//     replay and with no history says no_history;
//   - preferences: unknown zone, equal start/end and a channel the user does
//     not own are refused; If-Match is required and enforced; no row reads
//     as "no quiet period";
//   - no channel token appears in any answer, and a destination only masked.
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { handleAccountRiskV1, matchAccountRiskRoute, ACCOUNT_RISK_ROUTES } from "../worker/handlers/account-risk-v1.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordEvaluation, recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { publishCohort, publishRevision, repointCurrent } from "../worker/lib/snapshot.js";
import { PARAMS } from "./fixtures/snapshot-cohort-25.mjs";
import { appendPrice, appendSupply } from "../worker/lib/observations.js";
import { buildSnapshot, persistSnapshot } from "../worker/lib/rank-snapshot.js";
import { licenceForTest } from "./lib/test-licences.mjs";
import { VISIT_GAP_MS } from "../worker/lib/asset-watchlist-store-d1.js";
import { D1RuleRepo } from "../worker/lib/alert-rules-store-d1.js";
import { MemoryRuleRepo, alertRulesService, availabilityFrom } from "../worker/lib/alert-rules-v1.js";
import { applyEvent, resolveTicker } from "../worker/lib/registry-lifecycle.js";
import { quietState } from "../worker/lib/alert-delivery.js";
import { collectAccountExport } from "../worker/lib/account-export.js";
import { savedViewChecks } from "./lib/saved-views-checks.mjs";

licenceForTest("src:fixture");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIG = path.join(ROOT, "migrations");
const FX = Object.fromEntries(["01-ticker-collision", "03-redenomination"].map((n) =>
  [n, JSON.parse(fs.readFileSync(path.join(ROOT, "test/fixtures/registry-lifecycle", n + ".json"), "utf8"))]));
const KEY = "test-session-key";
const NOW = 1_790_000_000_000;
const DAY = 86_400_000;

async function fresh({ registry = true } = {}) {
  const db = new D1(MIG);
  if (registry) for (const n of Object.keys(FX)) for (const e of FX[n].events) await applyEvent(db, e);
  else db.db.exec("DROP TABLE registry_names");   // registry absent: the tables are not all there
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
    ('usr_a', '0x00000000000000000000000000000000000000a1', 1, 1),
    ('usr_b', '0x00000000000000000000000000000000000000b2', 1, 1),
    ('usr_s', '0x00000000000000000000000000000000000000c3', 1, 1)`);
  db.db.exec(`UPDATE users SET suspended_at = 1 WHERE id = 'usr_s'`);
  db.db.exec(`INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('usr_a', 'pro', 'active', 1, 1), ('usr_b', 'pro', 'active', 1, 1)`);
  const sess = (id, user, exp) => db.db.exec(`INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at)
    VALUES ('${id}', '${user}', '0x00000000000000000000000000000000000000a1', ${Date.now()}, ${exp}, ${Date.now()})`);
  sess("ses_a", "usr_a", Date.now() + DAY); sess("ses_b", "usr_b", Date.now() + DAY);
  sess("ses_old", "usr_a", Date.now() - 1000); sess("ses_s", "usr_s", Date.now() + DAY);
  db.db.exec(`INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, verification_token, created_at, verified_at) VALUES
    ('ch_a1', 'usr_a', 'email', 'secret-a@example.invalid', 'Work', 1, NULL, 1, 2),
    ('ch_a2', 'usr_a', 'webhook', 'https://hooks.example.invalid/tok_SECRET', NULL, 0, 'vtok_SECRET', 1, NULL),
    ('ch_b1', 'usr_b', 'email', 'secret-b@example.invalid', NULL, 1, NULL, 1, 2)`);
  return db;
}
const cookie = (sid) => "ds_session=" + signSessionToken(sid, KEY);

function makeCall(db, baseOpts = {}) {
  let n = 0;
  return async (method, p, { sid = "ses_a", body, headers = {}, opts = {} } = {}) => {
    const h = { ...headers };
    if (sid) h.cookie = cookie(sid);
    if (body !== undefined) h["content-type"] = "application/json";
    const req = new Request("https://defiscoring.test" + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await handleAccountRiskV1(req, { HEALTH_DB: db, SESSION_HMAC_KEY: KEY }, {
      now: () => NOW, newRuleId: () => "sar_" + String(++n).padStart(26, "0"), ...baseOpts, ...opts,
    });
    if (!res) return null;
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null };
  };
}
const secretFree = (t) => !/secret-|tok_SECRET|vtok_SECRET|hooks\.example/.test(t);

/* ---------- dispatch ---------- */
{
  check("unowned paths return null (the router falls through to handleV1)",
    matchAccountRiskRoute("/api/v1/assets") === null && matchAccountRiskRoute("/api/v1/rankings/x") === null && matchAccountRiskRoute("/api/alerts/rules") === null);
  check("every declared route matches", ACCOUNT_RISK_ROUTES.every((r) => {
    const p = r.path.replace("{list_id}", "awl_" + "0".repeat(26)).replace("{asset_id}", "ast_" + "0".repeat(26)).replace("{id}", "sar_1");
    const m = matchAccountRiskRoute(p); return m && !m.route.endsWith("not_found");
  }));
  const db = await fresh();
  const call = makeCall(db);
  check("an unknown sub-path under the module's prefixes is a JSON 404, not null", (await call("GET", "/api/v1/alerts/nope")).status === 404 && (await call("GET", "/api/v1/watchlists/assets/x/y")).status === 404);
}

/* ---------- session gate ---------- */
{
  const db = await fresh();
  const call = makeCall(db);
  const paths = [["GET", "/api/v1/watchlists/assets"], ["POST", "/api/v1/watchlists/assets"], ["GET", "/api/v1/alerts/rules"],
    ["GET", "/api/v1/alerts/metrics?subject_type=asset"], ["POST", "/api/v1/alerts/rules/dry-run"], ["GET", "/api/v1/alerts/preferences"], ["PUT", "/api/v1/alerts/preferences"]];
  for (const [label, sid, hdr] of [["no cookie", null, {}], ["forged cookie", null, { cookie: "ds_session=ses_a.deadbeef" }], ["expired session", "ses_old", {}], ["suspended user", "ses_s", {}]]) {
    const all = [];
    for (const [m, p] of paths) all.push((await call(m, p, { sid, headers: hdr, body: m === "GET" ? undefined : {} })).status);
    check(`${label}: every route answers 401`, all.every((s) => s === 401), all);
  }
  check("nothing was written by refused calls", db.db.prepare("SELECT (SELECT COUNT(*) FROM asset_watchlists) + (SELECT COUNT(*) FROM alert_preferences) n").get().n === 0);
}

/* ---------- #226 asset watchlists ---------- */
{
  const db = await fresh();
  const call = makeCall(db);
  const RED = FX["03-redenomination"].ids, TIC = FX["01-ticker-collision"].ids;
  const c = await call("POST", "/api/v1/watchlists/assets", { body: { name: "Stablecoins" } });
  const listId = c.body?.list?.list_id;
  check("create a list: 201 with an awl_ id", c.status === 201 && /^awl_[0-9a-z]{26}$/.test(listId), c);
  check("duplicate name: 409", (await call("POST", "/api/v1/watchlists/assets", { body: { name: "Stablecoins" } })).status === 409);
  const { TIERS } = await import("../worker/lib/tiers.js");
  const approved = TIERS.pro.limits["asset_watchlist.size"];
  const gp = await call("GET", "/api/v1/watchlists/assets");
  check("GET: the Pro plan's own limit applies (50, set by the owner on 2026-12-22)", approved === 50 && gp.body.quota.limit === 50 && gp.body.quota.status === "known", gp.body.quota);
  delete TIERS.pro.limits["asset_watchlist.size"];
  const g0 = await call("GET", "/api/v1/watchlists/assets");
  check("GET: lists, quota unknown with reason quota_not_configured when the value is missing",
    g0.status === 200 && g0.body.lists.length === 1 && g0.body.quota.key === "asset_watchlist.size" && g0.body.quota.reason === "quota_not_configured" && g0.body.quota.limit === null, g0.body);
  check("GET: the first visit has no previous visit", gp.body.last_visit_at === null);
  const p0 = await call("PUT", `/api/v1/watchlists/assets/${listId}/items/${TIC.A}`, { body: {} });
  check("add with the quota value missing: 503 quota_not_configured, nothing written (never allowed by default)",
    p0.status === 503 && p0.body.error === "quota_not_configured" && db.db.prepare("SELECT COUNT(*) n FROM asset_watchlist_items").get().n === 0, p0);
  check("watched wallets are untouched by the asset list (separate quota key)", db.db.prepare("SELECT COUNT(*) n FROM watched_wallets").get().n === 0);

  // With a quota value supplied (test only), the registry decides what is added.
  TIERS.pro.limits["asset_watchlist.size"] = 3;
  try {
    const p1 = await call("PUT", `/api/v1/watchlists/assets/${listId}/items/${TIC.A}`, { body: { note: "watch" } });
    check("add a registry asset: 201, stored by canonical id", p1.status === 201 && p1.body.item.asset_id === TIC.A && p1.body.item.note === "watch", p1);
    const p1b = await call("PUT", `/api/v1/watchlists/assets/${listId}/items/${TIC.A}`, { body: { note: "watch" } });
    check("the same add again: 200, idempotent, still one row", p1b.status === 200 && db.db.prepare("SELECT COUNT(*) n FROM asset_watchlist_items").get().n === 1, p1b);
    const p2 = await call("PUT", `/api/v1/watchlists/assets/${listId}/items/${RED.A}`, { body: {} });
    check("a tombstoned (redenominated) asset is refused with its successor", p2.status === 409 && p2.body.error === "asset_retired" && p2.body.successor_id === RED.S, p2);
    const p3 = await call("PUT", `/api/v1/watchlists/assets/${listId}/items/ast_${"z".repeat(26)}`, { body: {} });
    check("an id the registry does not hold: 404 unknown_asset", p3.status === 404 && p3.body.error === "unknown_asset", p3);
    const g1 = await call("GET", "/api/v1/watchlists/assets");
    check("GET: item listed with its lifecycle; quota counts it; the same moment is still the first visit",
      g1.body.lists[0].items.length === 1 && g1.body.lists[0].items[0].lifecycle.status === "active" && g1.body.quota.used === 1 && g1.body.quota.limit === 3 && g1.body.last_visit_at === null, g1.body);

    // Import preview: a ticker the registry holds twice is ambiguous, never guessed.
    const amb = await resolveTicker(db, "ABC");
    const imp = await call("POST", "/api/v1/watchlists/assets/import", { body: { source: "local", dry_run: true, items: [{ item: "ABC", kind: "token" }, { item: TIC.B }, { item: "ethereum:0x" + "1".repeat(40) }] } });
    const abc = imp.body.imported.find((x) => x.source_item === "ABC") || imp.body.unmatched.find((x) => x.source_item === "ABC");
    check("import preview: ticker outcome follows the registry (ambiguous → unmatched, one holder → matched)",
      imp.status === 200 && imp.body.dry_run === true && (amb.status === "ambiguous" ? abc.reason === "ambiguous" : amb.status === "resolved" ? abc.asset_id === amb.id : abc.reason === "unknown_asset"), { amb, imp: imp.body });
    check("import preview: a canonical id matches; a chain:contract item is unknown_asset, not guessed",
      imp.body.imported.some((x) => x.asset_id === TIC.B) && imp.body.unmatched.some((x) => x.source_item.startsWith("ethereum:") && x.reason === "unknown_asset"), imp.body);
    check("import preview writes nothing", db.db.prepare("SELECT COUNT(*) n FROM asset_watchlist_items").get().n === 1);
    const leg = await call("POST", "/api/v1/watchlists/assets/import", { body: { source: "legacy", dry_run: true, items: [] } });
    check("legacy wallet-keyed import is refused until wallet proof is wired", leg.status === 409 && leg.body.error === "legacy_import_not_available", leg);

    // Owner isolation.
    const bGet = await call("GET", "/api/v1/watchlists/assets", { sid: "ses_b" });
    check("another user sees none of the lists", bGet.status === 200 && bGet.body.lists.length === 0, bGet.body);
    const bSteps = [
      await call("PATCH", `/api/v1/watchlists/assets/${listId}`, { sid: "ses_b", body: { name: "Mine now" } }),
      await call("DELETE", `/api/v1/watchlists/assets/${listId}/items/${TIC.A}`, { sid: "ses_b" }),
      await call("PUT", `/api/v1/watchlists/assets/${listId}/items/${TIC.B}`, { sid: "ses_b", body: {} }),
      await call("DELETE", `/api/v1/watchlists/assets/${listId}`, { sid: "ses_b" }),
    ];
    check("another user's rename, remove, add and delete are all 404", bSteps.every((r) => r.status === 404), bSteps.map((r) => r.status));
    check("…and the owner's list and item are unchanged", db.db.prepare("SELECT name FROM asset_watchlists").get().name === "Stablecoins" && db.db.prepare("SELECT COUNT(*) n FROM asset_watchlist_items").get().n === 1);
    check("rename by the owner: 200", (await call("PATCH", `/api/v1/watchlists/assets/${listId}`, { body: { name: "Stables" } })).status === 200);
    check("remove item by the owner: 204", (await call("DELETE", `/api/v1/watchlists/assets/${listId}/items/${TIC.A}`)).status === 204);
    check("delete list by the owner: 204", (await call("DELETE", `/api/v1/watchlists/assets/${listId}`)).status === 204 && db.db.prepare("SELECT COUNT(*) n FROM asset_watchlists").get().n === 0);
    check("wrong method: 405 with Allow", (await call("GET", `/api/v1/watchlists/assets/${listId}`)).status === 405);
  } finally {
    TIERS.pro.limits["asset_watchlist.size"] = approved;
  }
}
{
  const db = await fresh({ registry: false });
  const call = makeCall(db);
  const c = await call("POST", "/api/v1/watchlists/assets", { body: { name: "L" } });
  const r = await call("PUT", `/api/v1/watchlists/assets/${c.body.list.list_id}/items/ast_${"a".repeat(26)}`, { body: {} });
  check("registry absent: adding an item is 503 registry_unavailable (not 'unknown', not 'added')", r.status === 503 && r.body.error === "registry_unavailable", r);
}

/* ---------- #226 / #719: what changed since you last looked ---------- */
{
  const DAY0 = Date.parse("2026-12-01T12:00:00Z"), iso = (t) => new Date(t).toISOString(), day = (d) => DAY0 + d * DAY;
  const COH = "synthetic-watch", horizon = "P30D", direction = "higher_is_more_risk";
  const A = FX["01-ticker-collision"].ids.A, B = FX["01-ticker-collision"].ids.B, OLD = FX["03-redenomination"].ids.A, NEW = FX["03-redenomination"].ids.S;
  /** A database with a published model; publish(d, { id: severity | null }) publishes one snapshot. */
  const world = async () => {
    const db = await fresh();
    await registerFamily(db, { family_id: "watch-test", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, iso(day(-1)));
    const version = (v) => registerVersion(db, { family_id: "watch-test", version: v, class_label: "stablecoin", subject_types: ["asset"], params: { ...PARAMS, onboarding: { ...PARAMS.onboarding, effective_from: iso(day(v === "1.0.0" ? -2 : -1)) } }, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, iso(day(-1)));
    const v = { a: await version("1.0.0"), b: await version("1.1.0") };
    for (const x of [v.a, v.b]) await transition(db, x.version_id, "shadow", { actor_role: "model_owner", reason: "fixture", at: iso(day(-1)) });
    // A rating that names no stored input is refused (#179), so each rated asset gets one synthetic input.
    const input = async (subject_id, at) => {
      const S = { subject_type: "asset", subject_id }, M = { ...S, metric_key: "price_usd" };
      await recordObservation(db, { ...M, unit: "USD", source_id: "feed_a", source_class: "market_feed", evidence: syntheticEvidence("market_feed", `synthetic/${subject_id}`), value_text: "1", status: "observed", observed_at: at, ingested_at: at });
      const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD", window_start: at, window_end: at, computed_at: at, required_sources: ["feed_a"] }, await observationsAsOf(db, M, at));
      return recordFeature(db, feature, input_observation_ids);
    };
    const publish = async (d, values, { model = "a", cohort_id = COH, revision_of } = {}) => {
      const as_of = iso(day(d) - (revision_of ? 3_600_000 : 0)), items = [];
      for (const [subject_id, n] of Object.entries(values)) {
        const S = { subject_type: "asset", subject_id, version_id: v[model].version_id };
        const dimensions = [{ key: "peg", state: "assessed", severity: n ?? 0, band: "moderate", direction, horizon }];
        const overall = { severity: n, band: n < 40 ? "moderate" : "elevated", direction, horizon };
        const e = n == null ? null : await recordEvaluation(db, { ...S, params_hash: v[model].params_hash, as_of, evaluated_at: as_of, feature_ids: [await input(subject_id, as_of)], status: "complete", coverage: { value: 1 }, resolved_weights: { method: "worst_of" }, dimensions, overall });
        items.push({ ...S, evaluation_id: e?.evaluation_id ?? null, class_label: "stablecoin", decision_inputs: { subject: { class: "stablecoin" }, coverage: n == null ? 0 : 1 },
          decision: n == null ? { state: "withheld", reasons: ["input_stale"], overall: null, dimensions: [], label: "withheld" } : { state: "rated", reasons: [], overall, dimensions, label: overall.band } });
      }
      const job = { as_of, published_at: iso(day(d)), subjects: items.map((i) => ({ subject_type: "asset", subject_id: i.subject_id })), items };
      const r = revision_of ? await publishRevision(db, { ...job, revision_of, revision_reason: "Synthetic correction.", revision: { revision_kind: "data_correction", actor_role: "data_steward" } }) : await publishCohort(db, { ...job, cohort_id });
      if (r.state !== "published") throw new Error(JSON.stringify(r));
      return r.snapshot_id;
    };
    let now = day(0);
    const call = makeCall(db, { now: () => now });
    const { body } = await call("POST", "/api/v1/watchlists/assets", { body: { name: "Mine" } });
    const list = body.list.list_id;
    return { db, publish, call, list, at: (t) => { now = t; },
      add: (t, id) => { now = t; return call("PUT", `/api/v1/watchlists/assets/${list}/items/${id}`, { body: {} }); },
      look: async (t, q = "") => { now = t; const r = await call("GET", "/api/v1/watchlists/assets" + q); return { ...r.body, item: (id) => r.body.lists[0].items.find((i) => i.asset_id === id) }; } };
  };
  const H = 3_600_000;
  {
    const w = await world();
    await w.publish(0, { [A]: 30, [B]: 35 });
    await w.add(day(0) + H, A); await w.add(day(0) + H, B);
    const first = await w.look(day(0) + 2 * H);
    check("ratings: the first visit shows the published rating and compares with no earlier visit",
      first.item(A).rating.value === 30 && first.item(A).rating_at_added.value === 30 && !("rating_at_last_visit" in first.item(A)) && first.last_visit_at === null, first.item(A));
    check("…with the asset's name and ticker from the registry", first.item(A).symbol && first.item(A).name && first.item(A).symbol !== A, first.item(A));
    check("…and without a published ranking it is unranked, with the reason, and has no cap", first.item(A).rank_status === "unranked" && first.item(A).rank_reason === "not-in-a-published-snapshot" && first.item(A).cap_status === "unavailable", first.item(A));
    await w.publish(1, { [A]: 45, [B]: 35 });
    const second = await w.look(day(1) + H);
    check("next visit: the figure shown then and the one published now", second.item(A).rating_at_last_visit.value === 30 && second.item(A).rating.value === 45 && second.last_visit_at === day(0) + 2 * H, second.item(A));
    // The page's own code on this route's own answer: a stub cannot hide a missing field.
    const sb = { window: {} };
    for (const f of ["asset-watchlist.js", "asset-watchlist-page.js"]) vm.runInNewContext(fs.readFileSync(path.join(ROOT, "assets/js", f), "utf8"), sb);
    const PW = sb.window.DefiWatchlist, WC = sb.window.DefiWatchlistChanges, seen = PW.itemView(second.item(A));
    check("the page reads the route's answer: both changes, and the summary", seen.sinceVisit.startsWith("30 → 45 (+15) since last visit 2026-12-01") && seen.sinceAdded.startsWith("30 → 45 (+15)")
      && /: 1 with a higher risk severity, 1 unchanged\.$/.test(WC.changesText(WC.changes(second.lists, second.last_visit_at), second.last_visit_at)), seen);
    const reload = await w.look(day(1) + H + 60_000);
    check("a reload a minute later keeps the comparison", reload.item(A).rating_at_last_visit.value === 30 && reload.last_visit_at === second.last_visit_at, reload.item(A));
    await w.look(day(2), "?visit=0");
    const later = await w.look(day(2) + 60_000);
    check("the Watch control on another page is not a visit", later.last_visit_at === day(1) + H + 60_000 && later.item(A).rating_at_last_visit.value === 45, later);
    const edge = await w.look(day(2) + 60_000 + VISIT_GAP_MS);
    check("a pause of exactly the visit gap starts a new visit", edge.last_visit_at === day(2) + 60_000, edge.last_visit_at);
    check("another user's visits and items are separate", (await w.call("GET", "/api/v1/watchlists/assets", { sid: "ses_b" })).body.lists.length === 0);
  }
  {
    const w = await world();
    const s0 = await w.publish(0, { [A]: 30, [B]: 35 });
    await w.add(day(0) + H, A); await w.look(day(0) + 2 * H);
    await w.publish(0.5, { [A]: 41, [B]: 35 }, { revision_of: s0 });
    const c = (await w.look(day(1))).item(A);
    check("corrected since: the figure the user saw is kept, and marked corrected", c.rating_at_last_visit.value === 30 && c.rating_at_last_visit.corrected === true && c.rating.value === 41 && !c.rating.corrected, c);
    await repointCurrent(w.db, COH, s0, { reason: "fixture", actor_role: "model_owner", at: iso(day(2)) });
    const back = (await w.look(day(2) + H)).item(A);
    check("a rollback is followed: the current pointer decides, not the newest snapshot", back.rating.value === 30 && back.rating_at_last_visit.value === 41, back);
  }
  {
    const w = await world();
    await w.publish(0, { [A]: 30, [B]: null });
    await w.add(day(0) + H, A); await w.add(day(0) + H, B); await w.look(day(0) + 2 * H);
    await w.publish(1, { [A]: null, [B]: null }); await w.publish(2, { [A]: null, [B]: null }, { model: "b" });
    const r = await w.look(day(3));
    check("rated before and withheld now: no value, the reason, and lost since the first publication without one",
      r.item(A).rating.value === null && r.item(A).rating.withheld_reason === "input_stale" && r.item(A).coverage_state === "lost" && r.item(A).coverage_since === iso(day(1)), r.item(A));
    check("never rated: not reported as lost", r.item(B).coverage_state === "ok" && r.item(B).rating.value === null, r.item(B));
    await w.publish(4, { [A]: 50, [B]: 35 }, { model: "b" });
    const again = (await w.look(day(4) + H)).item(A);
    check("rated again under another model: both model versions are given", again.coverage_state === "ok" && again.rating.value === 50 && again.rating_at_added.model_version !== again.rating.model_version, again);
  }
  {
    const w = await world();
    await w.add(day(0) - H, A);
    const none = (await w.look(day(0) - H + 1)).item(A);
    check("nothing published: rating null, not zero", none.rating === null && none.rating_at_added === null && none.coverage_state === "ok", none);
    await w.publish(0, { [A]: 30, [B]: 35 }); await w.publish(1, { [A]: 52 }, { cohort_id: "synthetic-other" });
    const two = (await w.look(day(1) + H)).item(A);
    check("an asset in two cohorts shows the newest publication that holds it", two.rating.value === 52 && two.rating_at_added === null, two);
    w.db.db.exec("DROP TRIGGER IF EXISTS risk_snapshot_items_no_update");
    for (const t of w.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'risk_snapshot_items'").all()) w.db.db.exec(`DROP TRIGGER ${t.name}`);
    w.db.db.exec("UPDATE risk_snapshot_items SET item_json = replace(item_json, '52', '12')");
    const bad = (await w.look(day(1) + 2 * H)).item(A);
    check("a stored item that fails its hash is not shown, and not called unrated", bad.rating_unavailable === "integrity_error" && !("rating" in bad), bad);
    for (const t of w.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name LIKE 'risk_snapshot%'").all()) w.db.db.exec(`DROP TRIGGER ${t.name}`);
    w.db.db.exec("ALTER TABLE risk_snapshot_pointer_events RENAME TO gone");
    const down = await w.look(day(1) + 3 * H);
    check("ratings unreadable: the lists still load, and each item says so", down.ok === true && down.item(A).rating_unavailable === "store_unavailable" && !("rating" in down.item(A)), down);
  }
  {
    const w = await world();
    await w.publish(0, { [A]: 30, [OLD]: 20 });
    await w.add(day(0) + H, A);
    w.db.db.prepare("INSERT INTO asset_watchlist_items (list_id, asset_id, added_at) VALUES (?, ?, ?)").run(w.list, OLD, day(0) + H);
    const nameRow = w.db.db.prepare(`INSERT INTO registry_names (subject_id, name_kind, value, state, valid_from, valid_to, closed_at, source_ref, observed_at, recorded_at, recorded_by, evidence_locator)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'steward', 1700000000000, 1700000060000, 'steward:fixture', 'fixture:name')`);
    nameRow.run(OLD, "display_name", "Synthetic Old", "closed", 1700000000000, 1700172800000, 1700172860000);
    nameRow.run(OLD, "ticker", "SOLD", "closed", 1700000000000, 1700172800000, 1700172860000);
    nameRow.run(NEW, "display_name", "Synthetic New", "current", 1700172800000, null, null);
    const t = (await w.look(day(0) + 2 * H)).item(OLD);
    check("a retired asset keeps its last name, and names its successor and the date", t.name === "Synthetic Old" && t.symbol === "SOLD" && t.lifecycle.status === "tombstoned" && t.lifecycle.successor_id === NEW && t.lifecycle.successor_name === "Synthetic New" && t.lifecycle.date === "2023-11-16T22:13:20.000Z", t);
    // Rank and cap: from the published ranking that holds the asset.
    const subject = { subject_type: "asset", subject_id: A }, t0 = day(0);
    const ev = (k) => ({ source_id: "src:fixture", evidence_locator: `fixture:rank#${k}`, observed_at: t0, ingested_at: t0 + 1000, status: "observed" });
    const price = await appendPrice(w.db, { subject, ...ev("p"), quote_currency: "USD", price: "2", source_kind: "aggregator" });
    const supply = await appendSupply(w.db, { subject, ...ev("s"), definition: "circulating", amount_base: "1000", decimals: 0, units: "token", attribution: "third_party_computed", methodology_ref: "fixture" });
    const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(t0), max_observation_age_s: 86400, policies: { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" }, crawl: { complete: true },
      members: [{ ...subject, decision: "eligible", price: { amount: "2", currency: "USD", observed_at: iso(t0) }, supply: { base: "1000", decimals: 0, observed_at: iso(t0) },
        inputs: { price_obs_id: price.obs_id, supply_obs_id: supply.obs_id, source_verdict: "agreed" } }] });
    await persistSnapshot(w.db, built, { now: iso(t0 + H) });
    const placed = await w.look(day(0) + 2 * H);
    check("rank and cap are those of the published ranking, dated; an asset it does not hold is unranked",
      placed.item(A).rank === 1 && placed.item(A).rank_status === "ranked" && Number(placed.item(A).cap_usd) === 2000 && placed.item(A).cap_status === "observed" && Date.parse(placed.item(A).cap_as_of) === t0 &&
      placed.item(OLD).rank === null && placed.item(OLD).rank_reason === "not-in-a-published-snapshot", [placed.item(A), placed.item(OLD)]);
    const read = w.db.prepare;
    w.db.prepare = (sql) => { if (/rank_snapshots/.test(sql)) throw new Error("synthetic outage"); return read.call(w.db, sql); };
    const noRank = (await w.look(day(0) + 2 * H)).item(A);
    w.db.prepare = read;
    check("rankings unreadable: rank and cap are left out, never 'unranked', and the rating stays", !["rank", "rank_status", "cap_usd", "cap_status"].some((k) => k in noRank) && noRank.rating.value === 30, noRank);
    let n = 0; const prepare = w.db.prepare.bind(w.db);
    w.db.prepare = (sql) => { if (/risk_snapshot|model_versions/.test(sql)) n++; return prepare(sql); };
    await w.look(day(0) + 3 * H); const few = n; n = 0;
    for (let i = 1; i < 12; i++) await w.publish(i, { [A]: 30 + i, [OLD]: 20 });
    n = 0; await w.look(day(12));
    check("the reads do not grow with the number of publications", n <= few && few <= 8, { few, n });
  }
}

/* ---------- #227 subject alert rules ---------- */
{
  const db = await fresh();
  const live = { publishedSnapshots: async () => 1 };
  const call = makeCall(db, live);
  const none = await makeCall(db)("GET", "/api/v1/alerts/metrics?subject_type=asset");
  check("no published snapshot: the asset catalogue offers no metric and says why", none.status === 200 && none.body.metrics.length === 0 && none.body.unavailable.length > 0, none.body);
  const m = await call("GET", "/api/v1/alerts/metrics?subject_type=asset");
  check("with a published snapshot and no gate-passed class: only coverage is offered", m.body.metrics.map((x) => x.key).join() === "coverage", m.body);
  check("invalid subject type: 400", (await call("GET", "/api/v1/alerts/metrics?subject_type=wallet")).status === 400);
  const sev = await call("POST", "/api/v1/alerts/rules", { body: { subject_type: "asset", subject_id: "ast_x", metric: "rating.value", comparator: "above", trigger: 60 } });
  check("a metric with no live source is refused (400 unsupported_metric), never stored", sev.status === 400 && sev.body.error === "unsupported_metric" && db.db.prepare("SELECT COUNT(*) n FROM subject_alert_rules").get().n === 0, sev.body);
  const body = { subject_type: "asset", subject_id: "ast_x", metric: "coverage", comparator: "below", trigger: 80, clear: 85, dwell: { trigger_ticks: 2 }, channels: ["ch_a1"] };
  const cr = await call("POST", "/api/v1/alerts/rules", { body });
  check("create: 201, version 1, armed, dwell object accepted, no warning with a verified channel",
    cr.status === 201 && cr.body.rule.version === 1 && cr.body.rule.state === "armed" && cr.body.rule.dwell.trigger_ticks === 2 && cr.body.warnings.length === 0, cr.body);
  const id = cr.body.rule.id;
  const row = db.db.prepare("SELECT * FROM subject_alert_rules WHERE id = ?").get(id);
  check("stored in subject_alert_rules with channel ids only", row && row.channels_json === '["ch_a1"]' && row.trigger_level === 80 && row.clear_level === 85 && row.user_id === "usr_a", row);
  const cr2 = await call("POST", "/api/v1/alerts/rules", { body: { ...body, channels: ["ch_a2"] } });
  check("unverified channel only: saved with warning no_verified_channel", cr2.status === 201 && cr2.body.warnings.includes("no_verified_channel"), cr2.body);
  const foreign = await call("POST", "/api/v1/alerts/rules", { body: { ...body, channels: ["ch_b1"] } });
  check("another user's channel: 422 unknown_channel", foreign.status === 422 && foreign.body.fields.channels === "unknown_channel", foreign.body);

  db.db.exec(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, is_active, created_at, updated_at)
    VALUES ('rul_legacy', 'usr_a', '0x00000000000000000000000000000000000000a1', 'health_factor', '{"threshold":1.2}', '["email"]', 1, 1, 1)`);
  const ls = await call("GET", "/api/v1/alerts/rules");
  check("list: v1 rules then the legacy wallet rule read-only; quota counts both against alerts.rules",
    ls.status === 200 && ls.body.rules.length === 3 && ls.body.rules[2].legacy === true && ls.body.quota.key === "alerts.rules" && ls.body.quota.used === 3 && ls.body.quota.limit === 10, ls.body);
  check("list: channels carry id, kind, label, verified and the masked destination",
    JSON.stringify(ls.body.channels) === JSON.stringify([{ id: "ch_a1", kind: "email", label: "Work", destination_masked: "s…@example.invalid", verified: true },
      { id: "ch_a2", kind: "webhook", label: null, destination_masked: "https://hooks.example.invalid/…", verified: false }]), ls.body.channels);
  check("list: apart from the masked host, no destination or token anywhere", secretFree(ls.text.replace("https://hooks.example.invalid/…", "")), ls.text);
  db.db.exec("UPDATE alert_channels SET kind = 'telegram', destination = '1234' WHERE id = 'ch_a2'");
  const short = (await call("GET", "/api/v1/alerts/rules")).body.channels[1].destination_masked;
  db.db.exec("UPDATE alert_channels SET kind = 'webhook', destination = 'not a url' WHERE id = 'ch_a2'");
  check("list: a mask that shows nothing is null", short === null && (await call("GET", "/api/v1/alerts/rules")).body.channels[1].destination_masked === null, short);
  db.db.exec("UPDATE alert_channels SET destination = 'https://hooks.example.invalid/tok_SECRET' WHERE id = 'ch_a2'");

  const named = FX["01-ticker-collision"].ids.A, kept = await call("POST", "/api/v1/alerts/rules", { body: { ...body, subject_id: named } });
  const names = (await call("GET", "/api/v1/alerts/rules")).body.rules;
  check("list: a rule on an asset of the registry has its name, one on an unknown asset none", !!names.find((r) => r.id === kept.body.rule.id).subject_name && names.filter((r) => r.subject_id === "ast_x").every((r) => r.subject_name === undefined), names.map((r) => [r.subject_id, r.subject_name]));
  await call("DELETE", `/api/v1/alerts/rules/${kept.body.rule.id}`);
  const stale = await call("PUT", `/api/v1/alerts/rules/${id}`, { body: { trigger: 70, clear: 75 }, headers: { "if-match": "0" } });
  check("update with a stale If-Match: 409 with the current version", stale.status === 409 && stale.body.current_version === 1, stale.body);
  const bad = await call("PUT", `/api/v1/alerts/rules/${id}`, { body: { trigger: 70 }, headers: { "if-match": "abc" } });
  check("unparseable If-Match: 400", bad.status === 400);
  const up = await call("PUT", `/api/v1/alerts/rules/${id}`, { body: { trigger: 70, clear: 75 }, headers: { "if-match": '"1"' } });
  check("update with the right version: 200, version 2, re-armed because the levels changed", up.status === 200 && up.body.rule.version === 2 && up.body.rearmed === true, up.body);
  const pause = await call("PUT", `/api/v1/alerts/rules/${id}`, { body: { status: "paused" }, headers: { "if-match": "2" } });
  check("pause: version 3, not re-armed", pause.body.rule.version === 3 && pause.body.rearmed === false && db.db.prepare("SELECT status, version FROM subject_alert_rules WHERE id = ?").get(id).status === "paused", pause.body);

  const bRule = await call("PUT", `/api/v1/alerts/rules/${id}`, { sid: "ses_b", body: { status: "active" } });
  const bDel = await call("DELETE", `/api/v1/alerts/rules/${id}`, { sid: "ses_b" });
  const bList = await call("GET", "/api/v1/alerts/rules", { sid: "ses_b" });
  check("another user: update 404, delete 404, list empty", bRule.status === 404 && bDel.status === 404 && bList.body.rules.length === 0, [bRule.status, bDel.status, bList.body.rules.length]);

  const dr = await call("POST", "/api/v1/alerts/rules/dry-run", { body });
  check("dry run with no stored history: replay-labelled, available:false, no_history, no events, nothing stored",
    dr.status === 200 && dr.body.replay === true && dr.body.available === false && dr.body.reason === "no_history" && dr.body.events.length === 0 && /No alert was or will be sent/.test(dr.body.label), dr.body);
  const hist = [
    { at: NOW - 3 * DAY, state: { state: "rated", coverage: { value: 0.9 } } },
    { at: NOW - 2 * DAY, state: { state: "rated", coverage: { value: 0.7 } } },
    { at: NOW - 1 * DAY, state: { state: "rated", coverage: { value: 0.7 } } },
    { at: NOW, state: null },
  ];
  const dr2 = await call("POST", "/api/v1/alerts/rules/dry-run", { body, opts: { history: async () => hist } });
  check("dry run over supplied history: breach after the 2-tick dwell, the missing snapshot is a gap (coverage), never a clear",
    dr2.body.available === true && dr2.body.events.some((e) => e.type === "breached") && !dr2.body.events.some((e) => e.type === "cleared") && dr2.body.gaps.length === 1, dr2.body);
  check("the dry run wrote no rule", db.db.prepare("SELECT COUNT(*) n FROM subject_alert_rules").get().n === 2);

  check("delete by the owner: 204, then 404", (await call("DELETE", `/api/v1/alerts/rules/${id}`)).status === 204 && (await call("DELETE", `/api/v1/alerts/rules/${id}`)).status === 404);

  // Quota: free tier has alerts.rules 0.
  db.db.exec("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'usr_a'");
  const q = await call("POST", "/api/v1/alerts/rules", { body });
  check("free tier: 402 quota_reached, nothing stored", q.status === 402 && q.body.error === "quota_reached", q.body);
}

/* ---------- D1RuleRepo ≡ MemoryRuleRepo ---------- */
{
  const db = await fresh();
  const run = async (repo) => {
    let n = 0;
    const svc = alertRulesService({ repo, legacyRules: async () => [], channels: async (u) => (u === "usr_a" ? [{ id: "ch_a1", verified: true }] : []),
      availability: async () => availabilityFrom({ publishedSnapshots: 1 }), history: async () => [], newId: () => "sar_" + String(++n).padStart(26, "0"), now: () => NOW });
    const A = { id: "usr_a" }, B = { id: "usr_b" };
    const body = { subject_type: "asset_watchlist", subject_id: "awl_x", metric: "coverage", comparator: "below", trigger: 50, channels: ["ch_a1"], notify_coverage_loss: false };
    const out = [];
    const strip = (r) => JSON.parse(JSON.stringify(r, (k, v) => (k === "created_at" || k === "updated_at" ? undefined : v)));
    out.push(strip(await svc.create(A, 10, body)));
    out.push(strip(await svc.create(A, 10, { ...body, subject_id: "awl_y", dwell: { clear_secs: 600 } })));
    out.push(strip(await svc.update(A, "sar_" + "1".padStart(26, "0"), { trigger: 40, clear: 45 }, 1)));
    out.push(strip(await svc.update(A, "sar_" + "1".padStart(26, "0"), { trigger: 30 }, 1)));
    out.push(strip(await svc.update(B, "sar_" + "1".padStart(26, "0"), { trigger: 30 }, 2)));
    out.push(strip(await svc.remove(B, "sar_" + "2".padStart(26, "0"))));
    out.push(strip(await svc.list(A, 10)));
    out.push(strip(await svc.list(B, 10)));
    out.push(strip(await svc.remove(A, "sar_" + "2".padStart(26, "0"))));
    out.push(strip(await svc.list(A, 10)));
    return out;
  };
  const mem = await run(new MemoryRuleRepo());
  const d1 = await run(new D1RuleRepo(db));
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1))) : x));
  const firstDiff = mem.findIndex((x, i) => canon(x) !== canon(d1[i]));
  check("the same scenario gives identical answers on MemoryRuleRepo and D1RuleRepo (create, re-arm, stale version, foreign 404, list, remove)",
    firstDiff === -1, firstDiff === -1 ? null : { step: firstDiff, mem: canon(mem[firstDiff]), d1: canon(d1[firstDiff]) });
  check("notify_coverage_loss false and a secs-only dwell round-trip through D1", d1[1].body.rule.notify_coverage_loss === false && d1[1].body.rule.dwell.clear_secs === 600, d1[1]);
  const repo = new D1RuleRepo(db);
  const r1 = await repo.get("usr_a", "sar_" + "1".padStart(26, "0"));
  const [w1, w2] = await Promise.all([repo.update("usr_a", r1.id, r1.version, { trigger: 20, version: r1.version + 1 }), repo.update("usr_a", r1.id, r1.version, { trigger: 25, version: r1.version + 1 })]);
  check("two writers holding the same version: exactly one wins", [w1, w2].filter(Boolean).length === 1, [w1, w2]);
  let dup = false; try { await repo.insert({ ...r1 }); } catch { dup = true; }
  check("insert with an existing id throws (as MemoryRuleRepo)", dup);
  check("deleteForUser removes the user's rules without relying on the FK cascade", (await repo.deleteForUser("usr_a")) >= 1 && (await repo.countForUser("usr_a")) === 0);
}

check("a malformed % in an item path is matched, not thrown", matchAccountRiskRoute("/api/v1/watchlists/assets/awl_" + "a".repeat(26) + "/items/%E0%A4%A")?.route === "awl_item");

/* ---------- #228 preferences ---------- */
{
  const db = await fresh();
  const call = makeCall(db);
  const g0 = await call("GET", "/api/v1/alerts/preferences");
  check("no row: configured false, version 0, effect no_quiet_period (the UI never shows an unstored window)",
    g0.status === 200 && g0.body.configured === false && g0.body.version === 0 && g0.body.prefs === null && g0.body.effect === "no_quiet_period", g0.body);
  const prefs = { timezone: "America/New_York", quiet_start: "22:00", quiet_end: "07:00", days: [5, 1, 2, 3, 4], bypass_severity: "critical", channels: { ch_a2: { quiet: false } } };
  const noIm = await call("PUT", "/api/v1/alerts/preferences", { body: prefs });
  check("PUT without If-Match: 428 if_match_required, nothing stored", noIm.status === 428 && db.db.prepare("SELECT COUNT(*) n FROM alert_preferences").get().n === 0, noIm.body);
  const p1 = await call("PUT", "/api/v1/alerts/preferences", { body: prefs, headers: { "if-match": "0" } });
  check("first write with If-Match 0: version 1, days normalised", p1.status === 200 && p1.body.version === 1 && p1.body.prefs.days.join() === "1,2,3,4,5", p1.body);
  const again = await call("PUT", "/api/v1/alerts/preferences", { body: prefs, headers: { "if-match": "0" } });
  check("a second 'first write': 409 stale_version, current 1", again.status === 409 && again.body.current_version === 1, again.body);
  const g1 = await call("GET", "/api/v1/alerts/preferences");
  check("GET returns what is stored", g1.body.configured === true && g1.body.version === 1 && g1.body.prefs.timezone === "America/New_York");
  const stored = JSON.parse(db.db.prepare("SELECT prefs_json FROM alert_preferences WHERE user_id = 'usr_a'").get().prefs_json);
  const q = quietState(stored, "ch_a1", Date.parse("2026-11-03T04:00:00Z"));   // Mon 23:00 EST
  check("the stored shape is what quietState reads: Monday 23:00 New York is quiet; the overridden channel is not",
    q.quiet === true && quietState(stored, "ch_a2", Date.parse("2026-11-03T04:00:00Z")).quiet === false && q.tz_fallback === false, q);
  const bads = [
    [{ ...prefs, timezone: "Mars/Olympus" }, "timezone", "unknown_time_zone"],
    [{ ...prefs, quiet_end: "22:00" }, "quiet_end", "equals_start"],
    [{ ...prefs, quiet_start: "25:00" }, "quiet_start", "invalid_time"],
    [{ ...prefs, quiet_end: null }, "quiet_end", "invalid_time"],
    [{ ...prefs, days: [1, 1] }, "days", "invalid"],
    [{ ...prefs, bypass_severity: "info" }, "bypass_severity", "invalid"],
    [{ ...prefs, channels: { ch_b1: { quiet: false } } }, "channels.ch_b1", "unknown_channel"],
  ];
  for (const [b, f, why] of bads) {
    const r = await call("PUT", "/api/v1/alerts/preferences", { body: b, headers: { "if-match": "1" } });
    check(`refused: ${f} ${why}`, r.status === 422 && r.body.fields[f] === why, r.body);
  }
  check("refused writes leave version 1 in place", db.db.prepare("SELECT version FROM alert_preferences WHERE user_id = 'usr_a'").get().version === 1);
  const off = await call("PUT", "/api/v1/alerts/preferences", { body: { timezone: "Europe/London" }, headers: { "if-match": "1" } });
  check("a zone with no window is valid: version 2, no quiet period stored", off.status === 200 && off.body.version === 2 && !("quiet_start" in off.body.prefs), off.body);
  {
    // A channel that is removed must not block later saves.
    await call("PUT", "/api/v1/alerts/preferences", { body: prefs, headers: { "if-match": "2" } });
    db.db.exec("CREATE TEMP TABLE gone AS SELECT * FROM alert_channels WHERE id = 'ch_a2'; DELETE FROM alert_channels WHERE id = 'ch_a2'");
    const r = await call("PUT", "/api/v1/alerts/preferences", { body: prefs, headers: { "if-match": "3" } });
    check("an override for a channel removed since is dropped, and the save works", r.status === 200 && !r.body.prefs.channels, r.body);
    db.db.exec("INSERT INTO alert_channels SELECT * FROM gone; DROP TABLE gone; UPDATE alert_preferences SET version = 2 WHERE user_id = 'usr_a'");
  }
  const bG = await call("GET", "/api/v1/alerts/preferences", { sid: "ses_b" });
  check("another user sees no preferences", bG.body.configured === false, bG.body);
  const bP = await call("PUT", "/api/v1/alerts/preferences", { sid: "ses_b", body: { timezone: "UTC" }, headers: { "if-match": "2" } });
  check("another user's write with the owner's version is a 409 on their own (absent) row, not a write to the owner's", bP.status === 409 &&
    db.db.prepare("SELECT version FROM alert_preferences WHERE user_id = 'usr_a'").get().version === 2, bP.body);
}

/* ---------- account export (#255) ---------- */
{
  const db = await fresh();
  const call = makeCall(db, { publishedSnapshots: async () => 1 });
  const l = await call("POST", "/api/v1/watchlists/assets", { body: { name: "Mine" } });
  db.db.exec(`INSERT INTO asset_watchlist_items VALUES ('${l.body.list.list_id}','ast_${"a".repeat(26)}','n',1,NULL)`);
  await call("POST", "/api/v1/alerts/rules", { body: { subject_type: "asset", subject_id: "ast_x", metric: "coverage", comparator: "below", trigger: 80, channels: ["ch_a1"] } });
  await call("PUT", "/api/v1/alerts/preferences", { body: { timezone: "UTC", quiet_start: "23:00", quiet_end: "06:00" }, headers: { "if-match": "0" } });
  const ex = await collectAccountExport(db, "usr_a");
  const exB = await collectAccountExport(db, "usr_b");
  check("account export carries the asset list with its item, the subject rule and the preferences; complete",
    ex.complete === true && ex.asset_watchlists.length === 1 && ex.asset_watchlists[0].items[0].note === "n" && ex.subject_alert_rules.length === 1 &&
    ex.subject_alert_rules[0].trigger === 80 && ex.alert_preferences[0].prefs.quiet_start === "23:00", ex);
  check("another account's export holds none of it", exB.asset_watchlists.length === 0 && exB.subject_alert_rules.length === 0 && exB.alert_preferences.length === 0);
  const rulesText = JSON.stringify({ r: ex.subject_alert_rules, p: ex.alert_preferences, w: ex.asset_watchlists });
  check("the new sections carry no channel destination or token", secretFree(rulesText));
}

/* ---------- account deletion through the worker ---------- */
{
  const db = await fresh();
  db.db.exec("PRAGMA foreign_keys = OFF");
  for (const user of ["usr_a", "usr_b"]) {
    const list = `awl_${user}`;
    db.db.prepare("INSERT INTO asset_watchlists VALUES (?, ?, 'List', 1, 1)").run(list, user);
    db.db.prepare("INSERT INTO asset_watchlist_items VALUES (?, 'ast_fixture', NULL, 1, NULL)").run(list);
    db.db.prepare("INSERT INTO alert_preferences VALUES (?, '{}', 1, 1)").run(user);
    db.db.prepare("INSERT INTO asset_watchlist_visits VALUES (?, 1, NULL)").run(user);
    await new D1RuleRepo(db).insert({ id: `sar_${user}`, user_id: user, subject_type: "asset", subject_id: "ast_x",
      metric: "coverage", comparator: "below", trigger: 1, clear: 1, channels: [], status: "active",
      version: 1, created_at: 1, updated_at: 1 });
  }
  const tables = ["asset_watchlist_items", "asset_watchlists", "asset_watchlist_visits", "subject_alert_rules", "alert_preferences"];
  const counts = () => tables.map((t) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const erase = (sid) => worker.fetch(new Request("https://defiscoring.test/api/account/delete", {
    method: "POST", headers: sid ? { cookie: cookie(sid) } : {},
  }), { HEALTH_DB: db, SESSION_HMAC_KEY: KEY });
  const denied = await erase(null);
  check("account deletion refuses a signed-out caller without changing risk data", denied.status === 401 && counts().every((n) => n === 2));

  db.db.exec("CREATE TRIGGER fail_prefs BEFORE DELETE ON alert_preferences BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  const failed = await erase("ses_a");
  const failure = await failed.json();
  check("one failed delete rolls back all five risk deletes and preserves the session for retry",
    failed.status === 207 && failure.errors?.account_risk === "delete_query_failed" &&
    !failed.headers.has("set-cookie") && counts().every((n) => n === 2), failure);

  db.db.exec("DROP TRIGGER fail_prefs");
  const retried = await erase("ses_a");
  const result = await retried.json();
  check("retry deletes each caller-owned 0060 row even with foreign keys off",
    retried.status === 200 && tables.every((t) => result.deleted?.[t] === 1), result);
  check("account deletion preserves the second tenant's risk data and session",
    counts().every((n) => n === 1) && (await makeCall(db)("GET", "/api/v1/watchlists/assets", { sid: "ses_b" })).status === 200);
}

/* ---------- saved views (#233, migration 0064) ---------- */
await savedViewChecks(check, ROOT);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
