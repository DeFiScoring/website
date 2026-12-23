// Read-only sources and coverage view (#241). Source rows come from the real
// #430 aggregate(); coverage bodies follow the #397 /api/v1/coverage mapping.
// Offline: no network, no DOM.
import fs from "node:fs";
import crypto from "node:crypto";
import { aggregate, SOURCE_STATE } from "../worker/lib/source-monitor.js";
import { renderSources, renderCoverage, reasonText, redact } from "../assets/js/admin-sources-view.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 400)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const CONTROL = /<\s*(button|form|input|select|textarea)\b|javascript:/i;
const HANDLER_IN_TAG = (h) => /<[^>]*\son[a-z]+\s*=/i.test(h.replace(/"[^"]*"/g, '""'));
const LEAK = "fx-" + crypto.randomBytes(8).toString("hex");
const T = "2026-12-10T00:00:00.000Z";
const at = (min) => new Date(Date.parse(T) - min * 60_000).toISOString();
const okR = (id, min, extra = {}) => ({ source_id: id, at: at(min), ok: true, error: null, latency_ms: 100, attempts: 1, drift: null, value: 100, data_as_of: Date.parse(at(min)), ...extra });
const badR = (id, min, error, extra = {}) => ({ source_id: id, at: at(min), ok: false, error, latency_ms: 100, attempts: 1, drift: null, value: null, data_as_of: null, ...extra });
const CFG = { now: T, monitorLastRunAt: at(1), intervalMs: 15 * 60_000, failAfter: 3 };

const sources = [
  { source_id: "s-ok", configured: true, licence_class: "display_only" },
  { source_id: "s-rate", configured: true, licence_class: "display_only" },
  { source_id: "s-fail", configured: true, licence_class: "display_only" },
  { source_id: "s-drift", configured: true, licence_class: "display_only" },
  { source_id: "s-wrong", configured: true, licence_class: "display_only" },
  { source_id: "s-nolic", configured: true },
  { source_id: "s-off", configured: false, licence_class: "display_only" },
];
const probeRows = [
  okR("s-ok", 30), okR("s-ok", 15), okR("s-ok", 1, { attempts: 2 }),
  okR("s-rate", 60), badR("s-rate", 30, "rate_limited"), badR("s-rate", 15, "rate_limited"), badR("s-rate", 1, "rate_limited"),
  badR("s-fail", 30, "timeout"), badR("s-fail", 15, "network"), badR("s-fail", 1, "http_error"),
  badR("s-drift", 1, "schema_drift", { drift: { missing: [`result.${LEAK}`], wrong_type: [] } }),
  badR("s-wrong", 1, "wrong_answer", { drift: { missing: [], wrong_type: [], got: `<img src=x onerror=alert(1)>${LEAK}` } }),
  okR("s-nolic", 1),
];
const rows = aggregate(sources, probeRows, CFG);
const by = Object.fromEntries(rows.map((r) => [r.source_id, r]));
const html = renderSources(rows, { monitorLastRunAt: CFG.monitorLastRunAt, contract: "2" });
const rowHtml = (id) => (html.match(new RegExp(`<tr data-source="${id}"[\\s\\S]*?</tr>`)) || [""])[0];

// ---- the fixture really exercises #430's states ---------------------------------------
check("fixture: #430 aggregate() yields ok, rate-limited, failing, schema-drift, misconfigured, not-configured",
  by["s-ok"].state === SOURCE_STATE.OK && by["s-rate"].state === SOURCE_STATE.RATE_LIMITED && by["s-fail"].state === SOURCE_STATE.FAILING
  && by["s-drift"].state === SOURCE_STATE.SCHEMA_DRIFT && by["s-wrong"].state === SOURCE_STATE.MISCONFIGURED && by["s-off"].state === SOURCE_STATE.NOT_CONFIGURED,
  rows.map((r) => [r.source_id, r.state]));

// ---- four questions, four columns -------------------------------------------------------
check("a rate limit reads 'Our rate budget', never 'Failing'", rowHtml("s-rate").includes("Our rate budget") && !rowHtml("s-rate").includes("Failing") && rowHtml("s-rate").includes("Yes: our rate budget"));
check("an outage reads Failing and opens an incident", rowHtml("s-fail").includes("Failing") && /data-col="incident">Yes</.test(rowHtml("s-fail")));
check("upstream, data, terms and incident are four separate cells on every row",
  rows.every((r) => ["state", "data", "licence", "incident"].every((c) => rowHtml(r.source_id).includes(`data-col="${c}"`))));
check("an unknown licence reads 'Terms unknown' and is not styled ok, while upstream stays OK",
  rowHtml("s-nolic").includes("Terms unknown") && /data-col="state"><span class="pill pill--ok">OK</.test(rowHtml("s-nolic")) && /data-col="licence"><span class="pill pill--unknown"/.test(rowHtml("s-nolic")));
check("a retry that recovered is shown as a reason, not a failure", rowHtml("s-ok").includes("Recovered after retry (2)") && /data-col="incident">No</.test(rowHtml("s-ok")));

const staleRows = aggregate(sources, probeRows, { ...CFG, monitorLastRunAt: at(120) });
const staleHtml = renderSources(staleRows, { monitorLastRunAt: at(120) });
check("monitor not run recently: configured sources read Unknown, never OK",
  !/pill--ok">OK</.test(staleHtml) && (staleHtml.match(/data-state="unknown"/g) || []).length === 6 && staleHtml.includes("Monitor has not run recently"));
const dataStale = renderSources([{ ...by["s-ok"], data_status: "stale", data_age_ms: 3 * 3600_000, reasons: ["data_stale:10800s"] }]);
check("stale data from a healthy source is a data cell, not an outage",
  dataStale.includes("Stale data") && dataStale.includes("Age 3 h") && /data-col="state"><span class="pill pill--ok">OK</.test(dataStale) && /data-col="incident">No</.test(dataStale));

// ---- redaction of upstream text ------------------------------------------------------------
check("a wrong answer's upstream value and drift field names are not echoed",
  !html.includes(LEAK) && !/<img/i.test(html) && rowHtml("s-wrong").includes("Wrong answer from upstream") && rowHtml("s-drift").includes("Response shape changed"));
check("reasons: allowlisted codes keep numbers and probe errors only",
  reasonText("consecutive_failures:3:rate_limited") === "Consecutive failures (3, rate limited)" && reasonText("slow:9000ms") === "Slow response (9000ms)"
  && reasonText(`made_up:${LEAK}`) === "Other" && reasonText(`intermittent:${LEAK}`) === "Intermittent failure" && reasonText(null) === "Other");
const hostile = "<img src=x onerror=alert(1)>";
const evil = renderSources([{ source_id: hostile, state: hostile, data_status: hostile, licence: hostile, reasons: [hostile], last_success: hostile, consecutive_failures: hostile, data_age_ms: hostile, endpoint_url: `https://x.example/${LEAK}`, api_key: LEAK }]);
check("source text is escaped, unknown states read Unknown, secret and URL fields dropped",
  !/<img/i.test(evil) && !HANDLER_IN_TAG(evil) && evil.includes('data-state="unknown"') && /data-col="state"><span class="pill pill--unknown">Unknown</.test(evil) && !evil.includes(LEAK) && !JSON.stringify(redact({ rpc_url: LEAK })).includes(LEAK));
check("no sources is worded", renderSources([]).includes('data-state="no_sources"'));
check("the sources view renders no control", !CONTROL.test(html + staleHtml + evil) && !HANDLER_IN_TAG(html));

// ---- coverage (#397) -------------------------------------------------------------------------
const cov = (o) => ({ snapshot_id: "snap-1", cohort: "top-100", snapshot_at: "2026-12-09T00:00:00Z", chain: "*", metric: "entity", status: "computed", numerator: 91, denominator: 100, ratio: 0.91, reason: null, reference: null, remainder: null, rules_version: "1.0.0", ...o });
const body = { status: "populated", policy_version: "1.0.0", data: [
  cov({}),
  cov({ metric: "cap_weighted", status: "not-available", numerator: null, denominator: null, ratio: null, reason: "no reference capitalization" }),
  cov({ metric: "cap_weighted", chain: "eip155:1", status: "partial-reference", ratio: 0.5, numerator: 5, denominator: 10, reference: { source: "ref-a", as_of: "2026-12-08", licence: null } }),
  cov({ metric: "cap_weighted", chain: "eip155:10", status: "stale-reference", ratio: 0, numerator: 0, denominator: 10, reference: { source: "ref-a", as_of: "2026-11-01", licence: "display_only" } }),
] };
const ch = renderCoverage(body);
check("computed coverage shows its percentage and fraction", ch.includes("91.00%") && ch.includes("91 of 100"));
check("not-available coverage reads 'Not available', never 0%", ch.includes('data-value="not_available">Not available') && !/>0(\.00)?%</.test(ch.split('data-status="partial-reference"')[0]));
const naZero = renderCoverage({ data: [cov({ status: "not-available", ratio: 0, numerator: 0, denominator: 0 }), cov({ status: "computed", ratio: null, numerator: null, denominator: null })] });
check("not-available with ratio 0, and a computed row with no ratio, both read Not available, never 0%", (naZero.match(/data-value="not_available">Not available</g) || []).length === 2 && !/%/.test(naZero.replace(/never as 0%/, "")));
check("a real zero under a stale reference is shown as 0.00% and labelled Stale reference", ch.includes("0.00%") && ch.includes("Stale reference"));
check("a reference without a licence reads 'Terms unknown'", ch.includes("ref-a · 2026-12-08 · Terms unknown"));
check("all-chains is worded", ch.includes("All chains"));
const err = renderCoverage({ error: "registry_unavailable", message: LEAK }, { httpStatus: 503 });
check("a read failure says it is not zero coverage and echoes no server text", err.includes("This is not zero coverage") && !err.includes(LEAK) && !/%/.test(err));
check("404 reads no published snapshot", renderCoverage({ error: "not_found", message: LEAK }, { httpStatus: 404 }).includes("No published snapshot") );
check("empty and none-yet are worded differently", renderCoverage({ status: "empty", data: [] }).includes('data-state="empty"') && renderCoverage({ status: "none-yet", data: [] }).includes('data-state="none_yet"'));
const evilCov = renderCoverage({ data: [cov({ cohort: hostile, chain: hostile, metric: hostile, status: hostile, reason: hostile, reference: { source: hostile, as_of: hostile, licence: hostile, source_url: LEAK } })] });
check("coverage text is escaped, an unknown status is not a value, URL fields dropped", !/<img/i.test(evilCov) && !HANDLER_IN_TAG(evilCov) && evilCov.includes('data-status="unknown"') && !evilCov.includes(LEAK));
check("the coverage view renders no control", !CONTROL.test(ch + err + evilCov));

// ---- Local source incident rehearsal (#818) ----------------------------------------------------
const { createRehearsal, projectCatalog } = await import("../docs/ops/source-operations/rehearsal.js");
const admission = JSON.parse(fs.readFileSync(new URL("../docs/decisions/cloudflare-network-admission.json", import.meta.url), "utf8"));
const catalog = projectCatalog(admission);
check("source operations catalog agrees with all 25 admission decisions and the two isolated test modes",
  catalog.production.length === 25 && catalog.tests.length === 2
    && catalog.production.every((row, i) => row.slug === admission.production[i].slug
      && row.decision === admission.production[i].decision && row.effective === admission.production[i].effective_source
      && row.publication === "not_published")
    && catalog.tests.map(r => r.slug).join(",") === admission.test_namespaces.map(r => r.slug).join(","));
for (const kind of ["fork", "stale"]) {
  const rehearsal = await createRehearsal(kind);
  const act = (action, role = "owner", options = {}) => rehearsal.act({ action, role, ...options });
  check(kind + ": support and expired elevation refuse the freeze",
    (await act("freeze", "denied")).reason === "role_denied"
      && (await act("freeze", "owner", { elevation: "expired" })).reason === "elevation_expired");
  check(kind + ": phone can acknowledge without recording a privileged action",
    (await act("acknowledge", "operator", { surface: "phone" })).ok
      && (await act("freeze", "owner", { surface: "phone" })).reason === "desktop_review_required");
  check(kind + ": early resume and invented enable action are refused",
    (await act("resume")).reason === "action_out_of_order"
      && (await act("enable_network")).reason === "unknown_action_or_role");
  await act("freeze");
  const [replay, concurrent] = await Promise.all([act("replay"), act("replay")]);
  const duplicate = await act("replay");
  check(kind + ": retry keeps the same replay receipt and one candidate",
    replay.ok && concurrent.reason === "action_in_progress" && duplicate.duplicate
      && duplicate.state.audit.filter(row => row.action === "replay").length === 1);
  check(kind + ": only independent approved role can review",
    (await act("review")).reason === "independent_review_required" && (await act("review", "reviewer")).ok);
  const result = await act("resume", "reviewer");
  check(kind + ": closure changes the generation and records redacted, attributable checksum evidence",
    result.ok && result.state.activeGeneration === 2 && result.state.stage === "closed"
      && result.state.originalChecksum.length === 64 && result.state.replacementChecksum.length === 64
      && result.state.originalChecksum !== result.state.replacementChecksum
      && result.state.report.closable && result.state.report.audit_refs.operator && result.state.report.audit_refs.reviewer
      && result.state.audit.map(r => r.actor).join(",") === "operator,owner,owner,reviewer,reviewer"
      && result.state.audit.every(r => /^test-audit-\d+$/.test(r.reference)));
}
for (const problem of ["gap", "mismatch"]) {
  const rehearsal = await createRehearsal("fork", { [problem]: true });
  await rehearsal.act({ action: "freeze", role: "owner" });
  const candidate = await rehearsal.act({ action: "replay", role: "owner" });
  const review = await rehearsal.act({ action: "review", role: "reviewer" });
  const resume = await rehearsal.act({ action: "resume", role: "reviewer" });
  check(problem + ": refused recovery keeps publication withheld and generation unchanged",
    (problem === "gap" ? candidate.reason === "replay_incomplete" : review.reason === "checksum_mismatch")
      && !resume.ok && resume.state.publication === "withheld" && resume.state.activeGeneration === 1);
}

// ---- module hygiene ----------------------------------------------------------------------------
const src = fs.readFileSync(new URL("../assets/js/admin-sources-view.js", import.meta.url), "utf8");
check("the view module makes no request and imports nothing", !/\bfetch\s*\(|XMLHttpRequest|^\s*import\s/m.test(src));
check("no network request was attempted", fetched === 0, fetched);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nadmin-sources-view: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
