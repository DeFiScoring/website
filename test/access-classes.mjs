// Access classes (#223): the proposed access map, synthetic tier fixtures and
// the refusal renderer. Facts only; no network, no accounts.
//   - every row has exactly one class; ids unique; the doc table equals the JSON;
//   - every research page and every /api/v1 route the research scripts call
//     has a row (a new route without a class fails here);
//   - published data is public; personal features are never public;
//   - min tier = lowest tier whose limit for the key is above zero;
//   - fixture limits equal worker/lib/tiers.js; pricing rows both state agree;
//   - lapsed never widens access and keeps data; quota cases at limit-1/at/over;
//   - each typed refusal renders distinctly; the legacy upgrade_required reads
//     as tier_required; an unknown refusal never reads as allowed.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const rd = (f) => fs.readFileSync(path.join(root, f), "utf8");
const json = (f) => JSON.parse(rd(f));
const { TIERS, TIER_RANK, tierAllows } = await import(path.join(root, "worker/lib/tiers.js"));
const map = json("assets/fixtures/access/access-map.json");
const acc = json("assets/fixtures/access/accounts.json");
const ref = json("assets/fixtures/access/refusals.json");
const rows = map.rows;
const ORDER = Object.keys(TIER_RANK).sort((a, b) => TIER_RANK[a] - TIER_RANK[b]);

// ── Map shape ───────────────────────────────────────────────────────────
check("map is marked proposed (pending product approval)", map.status === "proposed", map.status);
check("row ids unique", new Set(rows.map((r) => r.id)).size === rows.length, null);
const badClass = rows.filter((r) => !map.classes.includes(r.class) || (r.class === "paid") !== !!r.min_tier || (r.min_tier && !TIERS[r.min_tier]));
check(`every row has exactly one class, paid rows name a real min tier (${rows.length} rows)`, !badClass.length, badClass.map((r) => r.id));
check("every row's refusals are typed reasons", rows.every((r) => r.refusals.every((x) => map.refusals.includes(x))), null);
check("signed-in and paid rows can refuse sign_in_required; paid rows can refuse tier_required and billing_unavailable",
  rows.every((r) => r.class === "public" || r.refusals.includes("sign_in_required")) &&
  rows.filter((r) => r.class === "paid").every((r) => r.refusals.includes("tier_required") && r.refusals.includes("billing_unavailable")), null);
check("public rows never refuse for sign-in, tier, lapse or billing", rows.filter((r) => r.class === "public").every((r) =>
  !r.refusals.some((x) => ["sign_in_required", "tier_required", "subscription_lapsed", "billing_unavailable"].includes(x))), null);

// ── Coverage: pages and routes in the code have a row ─────────────────────
const pages = [];
(function walk(dir) {
  for (const f of fs.readdirSync(path.join(root, dir))) {
    const p = path.join(dir, f);
    if (fs.statSync(path.join(root, p)).isDirectory()) walk(p);
    else if (f.endsWith(".html")) { const m = rd(p).match(/^permalink:\s*(\S+)/m); if (m) pages.push(m[1]); }
  }
})("research");
const pageRoutes = new Set(rows.filter((r) => r.kind === "page").map((r) => r.route));
const noPage = pages.filter((p) => !pageRoutes.has(p));
check(`every research page has a class (${pages.length} pages)`, pages.length >= 5 && !noPage.length, noPage);

const norm = (s) => s.replace(/^GET /, "").replace(/\{[^}]+\}/g, "{}").replace(/\?.*$/, "");
const apiRoutes = new Set(rows.filter((r) => r.kind === "api").map((r) => norm(r.route)));
const used = new Set();
for (const f of fs.readdirSync(path.join(root, "assets/js")).filter((f) => /^research-.*\.js$/.test(f))) {
  const src = rd("assets/js/" + f);
  // String concatenations: "/api/v1/assets/" + encodeURIComponent(id) + "/timeline"
  for (const m of src.matchAll(/"(\/api\/v1\/[^"?]*)"((?:\s*\+\s*(?:encodeURIComponent\([^)]*\)|"[^"]*"))*)/g)) {
    let r = m[1];
    for (const t of m[2].matchAll(/encodeURIComponent\([^)]*\)|"([^"]*)"/g)) {
      if (t[1] !== undefined && t[1].includes("?")) { r += t[1].replace(/\?.*$/, ""); break; } // query string starts: path ends
      r += t[1] !== undefined ? t[1] : "{}";
    }
    if (!/\/api\/v1\/[a-z]/.test(r)) continue;
    used.add(r.replace(/\?.*$/, ""));
  }
  // Documented templates in comments: GET /api/v1/x/{id}/y
  for (const m of src.matchAll(/\/api\/v1\/[a-z_/{}]+/g)) if (m[0].includes("{")) used.add(norm(m[0]));
}
const unmapped = [...used].map(norm).filter((u) => !apiRoutes.has(u));
check(`every /api/v1 route the research scripts call has a class (${used.size} found)`, used.size >= 6 && !unmapped.length, unmapped);
const mut = new Set(apiRoutes); mut.delete("/api/v1/ratings/{}");
check("coverage check catches a route without a class (mutation)", [...used].map(norm).some((u) => !mut.has(u)), null);

// ── Published data is public; personal data is not ───────────────────────
check("every published-data row is public", rows.filter((r) => r.data === "published").every((r) => r.class === "public"), rows.filter((r) => r.data === "published" && r.class !== "public").map((r) => r.id));
check("no personal feature is public", rows.filter((r) => r.data === "personal").every((r) => r.class !== "public"), null);
check("M1 journey rows (index, detail, compare, rating, changelog, methodology, export) are public",
  ["page.research-index", "page.research-asset", "page.research-compare", "page.research-rating", "page.research-changelog", "page.methodology", "feature.evidence-export"]
    .every((id) => (rows.find((r) => r.id === id) || {}).class === "public"), null);

// ── Tier invariants ──────────────────────────────────────────────────────
const lowest = (key) => ORDER.find((t) => (TIERS[t].limits[key] || 0) > 0);
const tierRows = rows.filter((r) => r.class !== "public" && r.quota_key && r.quota_status !== "proposed");
const wrongTier = tierRows.filter((r) => (r.class === "signed_in" ? lowest(r.quota_key) !== "free" : lowest(r.quota_key) !== r.min_tier));
check(`class and min tier follow worker/lib/tiers.js for existing keys (${tierRows.map((r) => r.quota_key).join(", ")})`, tierRows.length >= 2 && !wrongTier.length,
  wrongTier.map((r) => [r.id, r.quota_key, lowest(r.quota_key)]));
const proposed = rows.filter((r) => r.quota_status === "proposed");
check("proposed quota keys are not in the tier table yet and carry no value", proposed.every((r) => ORDER.every((t) => !(r.quota_key in TIERS[t].limits)) && !("limit" in r)), proposed.map((r) => r.quota_key));
check("every existing quota key named is in the tier table", rows.filter((r) => r.quota_key && r.quota_status !== "proposed").every((r) => r.quota_key in TIERS.free.limits), null);

// ── Fixtures equal the tier table ────────────────────────────────────────
const active = acc.accounts.filter((a) => a.subscription_status === "active");
check("one synthetic active account per tier", ORDER.every((t) => active.some((a) => a.tier === t)), active.map((a) => a.tier));
check("fixture limits equal worker/lib/tiers.js", active.every((a) => JSON.stringify(a.limits) === JSON.stringify(TIERS[a.tier].limits)), null);
check("fixtures are synthetic (no email, wallet address or name)", acc.accounts.every((a) => a.synthetic === true) && !/@|0x[0-9a-f]{8,}/i.test(JSON.stringify(acc)), null);
const lapsed = acc.accounts.find((a) => a.subscription_status === "past_due");
check("lapsed: entitled tier is no higher than paid tier, data retained, free limits", lapsed && TIER_RANK[lapsed.entitled_tier] <= TIER_RANK[lapsed.tier] &&
  lapsed.data_retained === true && JSON.stringify(lapsed.limits) === JSON.stringify(TIERS.free.limits), lapsed);
const down = acc.accounts.find((a) => a.billing_lookup === "failed");
check("billing lookup failed: no entitlement (fails closed)", down && down.entitled_tier === null && down.limits === null, down);
const qBad = acc.quota_cases.flatMap((q) => q.cases.filter((c) => tierAllows(q.tier, q.key, c.used + 1) !== c.allowed).map((c) => [q.tier, c.used]));
check("quota cases at limit-1, at and over match tierAllows()", acc.quota_cases.length === 3 && acc.quota_cases.every((q) => q.limit === TIERS[q.tier].limits[q.key]) && !qBad.length, qBad);
check("API keys change budget only: budget equals the account tier's bulk_api.requests.day",
  acc.api_keys.every((k) => k.budget === TIERS[acc.accounts.find((a) => a.id === k.account).tier].limits[k.budget_key]), null);

// Pricing rows both sources state.
const pricing = rd("pricing/index.html");
const cell = (row, tier) => { const m = pricing.match(new RegExp("<th>" + row + "[^<]*(?:<small>[^<]*</small>)?</th>([\\s\\S]*?)</tr>")); if (!m) return null;
  const c = m[1].match(new RegExp('data-tier-label="' + tier + '"[^>]*>([^<]*)<')); return c ? c[1].trim() : null; };
const L = (t) => TIERS[t.toLowerCase()].limits;
check("pricing: linked wallets equal wallets.linked (Free/Pro/Plus)", ["Free", "Pro", "Plus"].every((t) => cell("Linked wallets", t) === String(L(t)["wallets.linked"])),
  ["Free", "Pro", "Plus"].map((t) => [cell("Linked wallets", t), L(t)["wallets.linked"]]));
check("pricing: score history equals history.days (Free/Pro/Plus)", ["Free", "Pro", "Plus"].every((t) => cell("Score history", t) === L(t)["history.days"] + " days"), null);
check("pricing: email alerts from Pro equals alerts.rules > 0 from Pro", ["Free", "Pro", "Plus"].every((t) => (cell("Email alerts", t) === "✓") === (L(t)["alerts.rules"] > 0)), null);

// ── Doc equals JSON ──────────────────────────────────────────────────────
const doc = rd("docs/access-classes.md");
const docIds = [...doc.matchAll(/^\| `([a-z]+\.[a-z0-9-]+)` \| [^|]+ \| [^|]+ \| ([^|]+) \|/gm)].map((m) => [m[1], m[2].trim()]);
const cls = (r) => (r.class === "paid" ? "paid (from " + r.min_tier + ")" : r.class);
check("docs/access-classes.md table lists exactly the JSON rows with the same classes",
  JSON.stringify(docIds) === JSON.stringify(rows.map((r) => [r.id, cls(r)])), docIds.slice(0, 3));

// ── Refusal renderer ─────────────────────────────────────────────────────
const sb = { window: {} };
vm.createContext(sb);
vm.runInContext(rd("assets/js/access-state.js"), sb);
const A = sb.window.DefiAccess;
check("renderer knows exactly the map's typed reasons", JSON.stringify([...A.REASONS]) === JSON.stringify(map.refusals), A.REASONS);
check("fixtures: one envelope (or more) per reason", map.refusals.every((r) => ref.envelopes.some((e) => e.reason === r)), null);
check("fixtures: every envelope reads as its reason (legacy upgrade_required → tier_required)", ref.envelopes.every((e) => A.reason(e) === e.reason),
  ref.envelopes.map((e) => [e.reason, A.reason(e)]));
const out = Object.fromEntries(map.refusals.map((r) => [r, A.html(ref.envelopes.find((e) => e.reason === r && !e.alias_of_legacy), { feature: "Asset watchlists" })]));
const labels = Object.values(out).map((h) => h.match(/<strong>([^<]*)<\/strong>/)[1]);
check("each reason renders a distinct label and data-access-reason", new Set(labels).size === labels.length && Object.entries(out).every(([r, h]) => h.includes('data-access-reason="' + r + '"')), labels);
check("sign_in_required: says a free account is enough and public content stays open", /You need an account for asset watchlists\. A free account is enough\./.test(out.sign_in_required) && /stays open/.test(out.sign_in_required), out.sign_in_required);
check("sign_in_required: what it says holds for every feature, also those that keep no list", ["Portfolio analysis", "Watching an asset", undefined].every((f, i) =>
  A.html({ status: 401, body: { error: "sign_in_required" } }, { feature: f }).includes("You need an account for " + ["portfolio analysis", "watching an asset", "this feature"][i] + ". A free account is enough.")) && !/keeps a list/.test(Object.values(out).join()));
check("tier_required: names the required and current plan", /Pro plan/.test(out.tier_required) && /Your plan: Free/.test(out.tier_required), out.tier_required);
const qe = ref.envelopes.filter((e) => e.reason === "quota_exhausted").map((e) => A.html(e));
check("quota_exhausted: used/limit, reset time when there is one, none invented when there is not",
  /5 of 5 watched wallets/.test(qe[0]) && /does not reset by itself/.test(qe[0]) && /resets at 2026-12-11 09:30 UTC/.test(qe[1]) && /data-reset-at="2026-12-11T09:30:00Z"/.test(qe[1]), qe);
check("rate_limited: seconds to wait from Retry-After", /Try again in 30 seconds/.test(A.html({ http: 429, headers: { "retry-after": "30" }, body: { error: "rate_limited" } })), null);
check("subscription_lapsed: data kept, feature paused", /saved data is kept/.test(out.subscription_lapsed) && /paused/.test(out.subscription_lapsed), out.subscription_lapsed);
check("billing_unavailable: paid paused, public not affected", /paused rather than guessed/.test(out.billing_unavailable) && /Public research/.test(out.billing_unavailable), null);
const unk = A.html({ body: { error: "teapot" } });
check("unknown refusal: 'Not available', never allowed", A.reason({ body: { error: "teapot" } }) === "unknown" && /Not available/.test(unk), unk);
check("renderer escapes feature names", !/<img/.test(A.html(ref.envelopes[0], { feature: "<img src=x>" })), null);
const all = Object.values(out).join(" ");
check("no dark patterns: no countdown, urgency or pre-checked upgrade copy", !/(only \d+ left|hurry|act now|limited time|don'?t miss|checked)/i.test(all), null);

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
