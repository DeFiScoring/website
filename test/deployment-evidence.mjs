// Deployment-level control and audit evidence (#506). Synthetic fixtures only:
// every protocol, address and commit below is invented. No network.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { load as yamlLoad } from "js-yaml";
import { D1 } from "./d1.mjs";
import { mintId } from "../worker/lib/ids.js";
import {
  DEPLOYMENT_EVIDENCE_VERSION, UNKNOWN, FIELD_SPECS, CONTROL_FACET_NAMES, CORRESPONDENCE_STATES, PROXY_PATTERNS,
  LIMITATION_STATEMENT, AUDIT_COUNT_RULE, NOT_ADMITTED_HOSTS,
  validateDeployment, deploymentState, validateControlObservation, validateSignerIndependence, controlState,
  validateAuditRecord, correspondence, auditRecordFromPage, validateBugBounty, serializeFact, auditEvidence, sourceAdmission,
  controlFactChangesFromEvent, EVENT_FACT_MAP,
} from "../worker/lib/deployment-evidence.js";
import { collectControlEvents, createMemoryControlEventStore, topicOf, FAMILIES } from "../worker/lib/control-events.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

// Deterministic ids: a counter in the last byte keeps the body's top bits zero.
let seq = 0;
const rnd = () => { const b = new Uint8Array(16); b[15] = ++seq; b[14] = 0x5a; return b; };
const PRT = mintId("protocol", { random: rnd });
const DEP = mintId("deployment", { random: rnd });
const AST = mintId("asset", { random: rnd });

const CHAIN = "eip155:1";
const PROXY = "0x" + "a1".repeat(20);
const IMPL = "0x" + "b2".repeat(20);
const ADMIN = "0x" + "c3".repeat(20);
const HASH = "d4".repeat(32);
const SRC = "fixture:deployment-evidence/primary";

const deployment = (over = {}) => ({
  protocol_id: PRT, chain_id: CHAIN, address: PROXY, deployment_id: null, role_label: "pool",
  proxy_pattern: "eip1967", implementation_address: IMPL, implementation_code_hash: HASH,
  implementation_commit: "1a2b3c4d", implementation_changed_at: "2026-03-01T00:00:00Z",
  source_verification: { state: "verified_exact", named_source: "synthetic-explorer" },
  as_of: "2026-12-01T00:00:00Z", source_ref: SRC, ...over,
});
const obs = (over = {}) => ({
  protocol_id: PRT, chain_id: CHAIN, address: PROXY, facet: "timelock_delay", value_state: "value", value: 172800,
  observed_at: "2026-11-01T00:00:00Z", recorded_at: "2026-11-02T00:00:00Z", source_class: "chain_state", source_ref: SRC, ...over,
});
const audit = (over = {}) => ({
  protocol_id: PRT, auditor: "Synthetic Audits", report_ref: "fixture:report-1", report_sha256: UNKNOWN,
  report_date: "2026-02-01", scope_as_stated: "pool and router contracts", not_reviewed_as_stated: "oracle adapters",
  audited_commit: "1a2b3c4d", unresolved_findings: 0, remediation_status: "all_resolved_per_report",
  correspondence: "not-assessed", correspondence_basis: null, verified_at: UNKNOWN, source_ref: "fixture:report-1", ...over,
});

// ── identifiers ─────────────────────────────────────────────────────────────
check("fixture ids use the #149 prefixes and stay distinct", PRT.startsWith("prt_") && DEP.startsWith("dep_") && AST.startsWith("ast_") && new Set([PRT, DEP, AST]).size === 3);
check("deployment record needs a prt_ protocol id: ast_ and dep_ are refused",
  validateDeployment(deployment({ protocol_id: AST })).problems.includes("protocol_id_not_prt")
  && validateDeployment(deployment({ protocol_id: DEP })).problems.includes("protocol_id_not_prt"));
check("deployment_id, when set, must be a dep_ id (not the protocol or token id)",
  validateDeployment(deployment({ deployment_id: DEP })).ok
  && validateDeployment(deployment({ deployment_id: PRT })).problems.includes("deployment_id_not_dep")
  && validateDeployment(deployment({ deployment_id: AST })).problems.includes("deployment_id_not_dep"));

// ── fixture: proxy with resolved implementation ────────────────────────────
{
  const d = deployment();
  check("fixture proxy-resolved: validates and is resolved", validateDeployment(d).ok && deploymentState(d) === "resolved", validateDeployment(d));
  const u = deployment({ proxy_pattern: "unknown", implementation_address: UNKNOWN, implementation_code_hash: UNKNOWN, implementation_commit: UNKNOWN, implementation_changed_at: UNKNOWN });
  check("proxy pattern unknown is proxy-unresolved, distinct from not_a_proxy",
    validateDeployment(u).ok && deploymentState(u) === "proxy-unresolved"
    && deploymentState(deployment({ proxy_pattern: "not_a_proxy", implementation_address: "not_applicable" })) === "resolved");
  check("a proxy whose implementation is unknown is proxy-unresolved",
    deploymentState(deployment({ implementation_address: UNKNOWN })) === "proxy-unresolved");
  check("not_a_proxy requires implementation 'not_applicable'; a proxy may not use it",
    validateDeployment(deployment({ proxy_pattern: "not_a_proxy", implementation_address: IMPL })).problems.includes("implementation_must_be_not_applicable_for_non_proxy")
    && !validateDeployment(deployment({ implementation_address: "not_applicable" })).ok);
  check("unknown must be explicit: null, false, 0 and '' are refused",
    ["proxy_pattern", "implementation_commit", "implementation_code_hash"].every((k) =>
      [null, false, 0, ""].every((v) => !validateDeployment(deployment({ [k]: v })).ok)));
  check("tombstoned deployments keep their record", deploymentState(deployment({ tombstoned_at: "2026-12-05T00:00:00Z" })) === "tombstoned");
  check("source verification needs a named source unless unknown",
    !validateDeployment(deployment({ source_verification: { state: "verified_exact" } })).ok
    && validateDeployment(deployment({ source_verification: { state: "unknown" } })).ok);
  check("a declared state must match the derived one", validateDeployment(deployment({ state: "proxy-unresolved" })).problems.includes("state_inconsistent"));
}

// ── control observations ───────────────────────────────────────────────────
check("control observation validates; unknown facet and bad source class refused",
  validateControlObservation(obs()).ok && !validateControlObservation(obs({ facet: "audit_count" })).ok
  && validateControlObservation(obs({ source_class: "rumour" })).problems.includes("source_class_invalid"));
check("value_state value needs a value; none/unknown must not carry one",
  validateControlObservation(obs({ value: null })).problems.includes("value_missing")
  && validateControlObservation(obs({ value_state: "none", value: 0 })).problems.includes("value_present_without_value_state")
  && validateControlObservation(obs({ value_state: "none", value: null })).ok);
check("integer facets: seconds, signatures, signers are non-negative integers",
  !validateControlObservation(obs({ value: "48h" })).ok && !validateControlObservation(obs({ facet: "signer_count", value: -1 })).ok);
check("holder facets need a holder type",
  validateControlObservation(obs({ facet: "admin_role", value: ADMIN, holder_type: "eoa" })).ok
  && !validateControlObservation(obs({ facet: "admin_role", value: ADMIN })).ok);
check("recorded_at before observed_at is refused", validateControlObservation(obs({ recorded_at: "2026-10-01T00:00:00Z" })).problems.includes("recorded_before_observed"));
check("signer independence is never an observation field",
  validateControlObservation(obs({ signer_independence: true })).problems.includes("signer_independence_not_an_observation"));
check("signer independence: reviewed statement with reviewer and date; computed values refused",
  validateSignerIndependence({ statement: "Signers are employees of one firm.", reviewer: "analyst:a", reviewed_at: "2026-11-05", source_ref: SRC }).ok
  && !validateSignerIndependence({ statement: "independent", reviewed_at: "2026-11-05", source_ref: SRC }).ok
  && validateSignerIndependence({ statement: true, reviewer: "x", reviewed_at: "2026-11-05", source_ref: SRC, computed: true }).problems.includes("signer_independence_must_not_be_computed"));

// fixture: single-key admin without timelock
{
  const as_of = "2026-12-01T00:00:00Z";
  const admin = controlState([obs({ facet: "admin_role", value: ADMIN, holder_type: "eoa" })], { as_of });
  const tl = controlState([obs({ value_state: "none", value: null })], { as_of });
  check("fixture single-key admin without timelock: admin is an EOA value, timelock is none",
    admin.state === "value" && admin.holder_type === "eoa" && tl.state === "none", { admin, tl });
}

// fixture: timelock none versus unknown — never merge
{
  const as_of = "2026-12-01T00:00:00Z";
  const none = controlState([obs({ value_state: "none", value: null })], { as_of });
  const notAssessed = controlState([], { as_of });
  const reportedUnknown = controlState([obs({ value_state: "unknown", value: null })], { as_of });
  const mixed = controlState([obs({ value_state: "none", value: null, source_ref: "s1" }), obs({ value_state: "unknown", value: null, source_ref: "s2" })], { as_of });
  check("fixture timelock none vs unknown: none stays none, no observation is unknown (not_assessed)",
    none.state === "none" && notAssessed.state === "unknown" && notAssessed.reason === "not_assessed");
  check("a source reporting unknown is unknown, never none", reportedUnknown.state === "unknown" && reportedUnknown.reason === "sources_report_unknown");
  check("unknown from one source does not overwrite or merge with none from another", mixed.state === "none" && mixed.sources.length === 2);
  check("none never reads as zero or false", none.value === undefined && !("value" in none));
}

// stale and conflicting
{
  const as_of = "2026-12-01T00:00:00Z";
  const two = [obs({ value: 172800, source_ref: "s1" }), obs({ value_state: "none", value: null, source_ref: "s2" })];
  check("conflicting: none against a value from two sources", controlState(two, { as_of }).state === "conflicting");
  check("conflicting: two different values", controlState([obs({ source_ref: "s1" }), obs({ value: 3600, source_ref: "s2" })], { as_of }).state === "conflicting");
  check("a source's newer observation supersedes its older one",
    controlState([obs({ value: 3600, observed_at: "2026-01-01T00:00:00Z", recorded_at: "2026-01-02T00:00:00Z" }), obs()], { as_of }).value === 172800);
  const stale = controlState([obs()], { as_of, max_age_ms: 7 * 86_400_000 });
  check("stale: older than a supplied limit keeps the last state beside it", stale.state === "stale" && stale.last_state === "value" && stale.last_value === 172800);
  const unset = controlState([obs()], { as_of });
  check("unset staleness limit: freshness unknown, never stale, never defaulted", unset.state === "value" && unset.freshness === UNKNOWN);
  check("as-of: observations recorded after as_of are invisible",
    controlState([obs({ recorded_at: "2026-12-02T00:00:00Z" })], { as_of }).state === "unknown");
  check("controlState needs an as_of", throws(() => controlState([obs()], {})));
}

// ── audits and correspondence ──────────────────────────────────────────────
{
  const d = deployment();
  const m = correspondence(audit(), d);
  check("matches only with a basis: deployed commit, as-of and source recorded",
    m.state === "matches" && m.basis.implementation_commit === "1a2b3c4d" && m.basis.as_of && m.basis.source_ref, m);
  check("fixture changed-since: implementation changed after the audit date",
    correspondence(audit(), deployment({ implementation_commit: "9f9f9f9f", implementation_changed_at: "2026-06-01T00:00:00Z" })).state === "changed-since");
  check("fixture not-stated: audit with no stated commit", correspondence(audit({ audited_commit: "not-stated" }), d).state === "not-stated");
  check("audited commit not yet read: not-assessed", correspondence(audit({ audited_commit: UNKNOWN }), d).state === "not-assessed");
  check("no deployed implementation evidence: not-assessed",
    correspondence(audit(), deployment({ implementation_commit: UNKNOWN, implementation_changed_at: UNKNOWN })).state === "not-assessed"
    && correspondence(audit(), deployment({ proxy_pattern: "unknown", implementation_address: UNKNOWN })).state === "not-assessed"
    && correspondence(audit(), null).state === "not-assessed");
  check("audit record validates; matches without basis is refused",
    validateAuditRecord(audit()).ok && validateAuditRecord(audit({ correspondence: "matches" })).problems.includes("matches_without_basis")
    && validateAuditRecord(audit({ correspondence: "matches", correspondence_basis: m.basis })).ok);
  check("audit record: changed-since needs a basis; not-stated needs audited_commit not-stated",
    !validateAuditRecord(audit({ correspondence: "changed-since" })).ok && !validateAuditRecord(audit({ correspondence: "not-stated" })).ok
    && validateAuditRecord(audit({ correspondence: "not-stated", audited_commit: "not-stated" })).ok);
  check("audit record: unknown values are explicit (report hash, unresolved findings, remediation)",
    !validateAuditRecord(audit({ report_sha256: null })).ok && !validateAuditRecord(audit({ unresolved_findings: null })).ok
    && !validateAuditRecord(audit({ remediation_status: "Resolved" })).ok);
  check("an audit record may not carry a score, rating, weight or points field",
    validateAuditRecord(audit({ trust_score: 10 })).problems.some((x) => x.startsWith("audit_record_carries_score")));
}

// ── serialization: as-of, source and limitation on every rendered fact ─────
{
  const as_of = "2026-12-01T00:00:00Z";
  const a = serializeFact("audit", audit(), { as_of });
  const c = serializeFact("control", { facet: "timelock_delay", ...controlState([obs()], { as_of }) }, { as_of });
  const s = serializeFact("scanner", { source_ref: "fixture:scan", scope_as_stated: "router" }, { as_of });
  const b = serializeFact("bounty", { state: "unknown", source_ref: SRC }, { as_of });
  check("every rendered audit, scanner, control and bounty fact carries as_of, source and the limitation statement",
    [a, c, s, b].every((x) => x.as_of === as_of && x.source_ref && x.limitation === LIMITATION_STATEMENT));
  check("audit items carry scope, not-reviewed and verification date (unknown until verified)",
    a.scope_as_stated && a.not_reviewed_as_stated && a.verified_at === UNKNOWN && s.not_reviewed_as_stated === UNKNOWN);
  check("an undated or unsourced audit fact is never rendered",
    throws(() => serializeFact("audit", audit(), {})) && throws(() => serializeFact("audit", audit({ source_ref: "" }), { as_of })));
  check("serialized matches without basis is shown as not-assessed",
    serializeFact("audit", audit({ correspondence: "matches", correspondence_basis: null }), { as_of }).correspondence === "not-assessed");
  check("limitation statement says a result does not show a protocol is safe", /does not show that a protocol is safe/.test(LIMITATION_STATEMENT));
}

// ── one source, one time, two answers; abbreviated commits ──────────────────
{
  const as_of = "2026-12-01T00:00:00Z";
  const a = obs(), b = obs({ value: 0 }), later = obs({ value: 60, observed_at: "2026-11-10T00:00:00Z", recorded_at: "2026-11-11T00:00:00Z" });
  const both = [controlState([a, b], { as_of }), controlState([b, a], { as_of })];
  check("a source that gives two values for the same time is conflicting, in either order", both.every((s) => s.state === "conflicting" && s.reason === "source_disagrees_with_itself"), both);
  check("the same reading recorded twice is one reading", controlState([a, { ...a }], { as_of }).state === "value");
  check("a later reading from that source settles it", [[a, b, later], [later, b, a], [a, later, b]].every((l) => controlState(l, { as_of }).value === 60));
  const dep = deployment({ implementation_commit: "1a2b3c4d5e6f7a8b" });
  check("an abbreviated audited commit is the same commit, also after a dated implementation change", correspondence(audit(), dep).state === "matches", correspondence(audit(), dep));
  check("fewer than seven characters never match", correspondence(audit({ audited_commit: "1a2b3c" }), dep).state === "changed-since");
}

// ── audit count is never safety evidence ───────────────────────────────────
const AUDIT_COUNT_RE = /audit(s)?_?(count|total|number|num)|num_?audits|n_?audits|audits_claimed|audit_?score|auditcount/i;
function keysDeep(v, out = []) {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.push(k); keysDeep(x, out); }
  return out;
}
{
  const as_of = "2026-12-01T00:00:00Z";
  const one = auditEvidence([audit()], () => deployment(), { as_of });
  const many = auditEvidence(Array.from({ length: 12 }, (_, i) => audit({ report_ref: `fixture:report-${i}`, source_ref: `fixture:report-${i}` })), () => deployment(), { as_of });
  const outputs = [one, many, correspondence(audit(), deployment()), serializeFact("audit", audit(), { as_of }), controlState([obs()], { as_of })];
  check("S08 deployment-evidence outputs: no key maps an audit count, score, rating, weight or points",
    outputs.every((o) => keysDeep(o).every((k) => !AUDIT_COUNT_RE.test(k) && !/score|rating|weight|points|grade|band/i.test(k))));
  check("auditEvidence is a per-audit list: twelve audits give twelve entries and no aggregate",
    Array.isArray(many) && many.length === 12 && JSON.stringify(many[0]) === JSON.stringify({ ...one[0], report_ref: "fixture:report-0", source_ref: "fixture:report-0" }));
  check("an injected audit count changes nothing in any output",
    JSON.stringify(correspondence({ ...audit(), audits_claimed: 12, audit_count: 12 }, deployment())) === JSON.stringify(correspondence(audit(), deployment())));
  const srcs = ["worker/lib/deployment-evidence.js", "worker/lib/protocol-track.js", "worker/lib/loss-events.js"].filter((f) => existsSync(f));
  check("S08 libraries read no audit count (static scan)",
    srcs.every((f) => !/audits?\.length|\.\s*audit_?count\b|\[\s*['"]audit_?count|\bnum_?audits\b|\baudits_claimed\b/i.test(readFileSync(f, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""))), srcs);
  // Gated class model parameters and evaluators: a bare audit count may never be a key or a read.
  const classDirs = readdirSync("docs/models/classes", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  const paramFiles = classDirs.flatMap((d) => readdirSync(path.join("docs/models/classes", d)).filter((f) => f.endsWith(".json")).map((f) => path.join("docs/models/classes", d, f)));
  const paramHits = paramFiles.flatMap((f) => keysDeep(JSON.parse(readFileSync(f, "utf8"))).filter((k) => AUDIT_COUNT_RE.test(k)).map((k) => `${f}:${k}`));
  check(`gated class parameter documents (${paramFiles.length}) have no audit-count key`, paramFiles.length > 0 && paramHits.length === 0, paramHits);
  const evaluators = readdirSync("worker/lib").filter((f) => /^class-.*\.js$/.test(f) && f !== "class-gate.js");
  const evalHits = evaluators.filter((f) => /\.audits?\.length|\baudit_?count\b|\bnum_?audits\b|\baudits_claimed\b|\.audit_?count\b/i.test(readFileSync(path.join("worker/lib", f), "utf8")));
  check(`gated class evaluators (${evaluators.length}) read no bare audit count`, evaluators.length > 0 && evalHits.length === 0, evalHits);
  check("the audit-count guards catch what they target",
    ["const n = d.audits.length;", "if (x.audit_count > 2)", "num_audits", "dossier.audits_claimed"].every((c) => /\.audits?\.length|\baudit_?count\b|\bnum_?audits\b|\baudits_claimed\b|\.audit_?count\b/i.test(c))
    && keysDeep({ weights: { audit_count: 0.1 } }).some((k) => AUDIT_COUNT_RE.test(k)) && keysDeep({ n_audits: 1 }).some((k) => AUDIT_COUNT_RE.test(k)));
  check("the rule text is fixed", /never improves a rating/.test(AUDIT_COUNT_RULE));
}

// ── existing audit pages ───────────────────────────────────────────────────
{
  const files = readdirSync("_audits").filter((f) => f.endsWith(".md"));
  const recs = files.map((f) => {
    const src = readFileSync(path.join("_audits", f), "utf8");
    const fm = yamlLoad(/^---\n([\s\S]*?)\n---/.exec(src)[1]);
    for (const k of ["date"]) if (fm[k] instanceof Date) fm[k] = fm[k].toISOString().slice(0, 10);
    return { f, rec: auditRecordFromPage(fm, { protocol_id: PRT }) };
  });
  const bad = recs.map(({ f, rec }) => ({ f, v: validateAuditRecord(rec) })).filter((x) => !x.v.ok);
  check(`every existing audit page (${files.length}) validates with a correspondence state`, files.length >= 6 && bad.length === 0, bad);
  check("no audit page reaches matches without a recorded basis",
    recs.every(({ rec }) => CORRESPONDENCE_STATES.includes(rec.correspondence) && (rec.correspondence !== "matches" || rec.correspondence_basis)));
  check("pages carry no audited commit field, so every page is not-assessed and the commit is unknown",
    recs.every(({ rec }) => rec.correspondence === "not-assessed" && rec.audited_commit === UNKNOWN));
  check("page status is kept as stated, not promoted to a remediation state",
    recs.every(({ rec }) => rec.remediation_status === UNKNOWN && rec.status_as_stated_by_page));
}

// ── rendered audit pages: as-of, source and the limitation statement ───────
{
  const layout = readFileSync("_layouts/audit.html", "utf8");
  const block = /<section class="defi-audit__evidence"[\s\S]*?<\/section>/.exec(layout)?.[0] || "";
  check("the audit layout renders the fixed limitation statement verbatim", block.includes(LIMITATION_STATEMENT), block.slice(0, 200));
  check("the audit layout's evidence block carries as-of (report date), source (report link), correspondence and what was not reviewed (scope is shown beside it)",
    /page\.date/.test(block) && /page\.report_url/.test(block) && /page\.correspondence\s*\|\s*default:\s*"not-assessed"/.test(block)
    && /page\.scope/.test(layout) && /page\.not_reviewed\s*\|\s*default:\s*"unknown"/.test(block));
  // What a reader sees: the two defaults are sentences, and a value the page
  // does record is printed as it is.
  const { Liquid } = await import("liquidjs");
  const shown = (page) => new Liquid().parseAndRenderSync(block, { page: { date: "2026-01-02", report_url: "https://example.test/report", ...page } })
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const nothing = shown({}), recorded = shown({ correspondence: "changed-since", not_reviewed: "The oracle adapter" });
  check("with nothing recorded, the evidence block says so in words and shows no internal default",
    /Does the deployed code match what was reviewed\? Not checked by DeFi Scoring/.test(nothing)
    && /Parts the report says it did not review Not recorded here; see the report/.test(nothing)
    && !/not-assessed|unknown/.test(nothing), nothing);
  check("a recorded correspondence and a recorded unreviewed part are printed as they are",
    /reviewed\? changed-since/.test(recorded) && /did not review The oracle adapter/.test(recorded)
    && !/Not checked by DeFi Scoring|Not recorded here/.test(recorded), recorded);
  check("no audit page sets correspondence: matches (none has a recorded basis)",
    readdirSync("_audits").filter((f) => f.endsWith(".md")).every((f) => !/^correspondence:\s*["']?matches/m.test(readFileSync(path.join("_audits", f), "utf8"))));
  const dash = readFileSync("dashboard/audits.html", "utf8");
  const table = dash.indexOf("<table class=\"recent-audits defi-cards\"");
  const card = dash.slice(dash.indexOf("Audits for tracked protocols"), table);
  check("the audits dashboard table carries the limitation statement above the table", table > 0 && card.includes(LIMITATION_STATEMENT));
}

// ── audit copy: nothing implies an audited or scanned protocol is safe ─────
{
  const SAFE_CLAIMS = [
    /\b(is|are|been|proven|verified|considered|deemed)\s+(safe|secure|risk[- ]free)\b/i,
    /\bsafe to (use|deposit|hold|invest)\b/i,
    /\b(fully|thoroughly) audited\b/i,
    /\baudited\s+(and|&)\s+(safe|secure|trusted)\b/i,
    /\b(audit|scan)(s|ed|ning)?\b[^.<]{0,60}\b(guarantee[sd]?|ensures?|proves?)\b/i,
  ];
  const pages = [
    ...readdirSync("_audits").filter((f) => f.endsWith(".md")).map((f) => path.join("_audits", f)),
    "_layouts/audit.html", "dashboard/audits.html",
    ...(existsSync("audits") ? readdirSync("audits").filter((f) => f.endsWith(".html")).map((f) => path.join("audits", f)) : []),
  ].filter((f) => existsSync(f));
  // A sentence that negates (not, never, no) is a limitation, not a claim.
  const claims = (text) => text.split(/(?<=[.!?])\s+|\n{2,}|<\/?(?:p|li|td|div|h\d)[^>]*>/i)
    .filter((s) => !/\b(not|never|no|cannot)\b/i.test(s))
    .flatMap((s) => SAFE_CLAIMS.map((re) => re.exec(s)).filter(Boolean).map((m) => m[0]));
  const hits = [];
  for (const f of pages) for (const m of claims(readFileSync(f, "utf8"))) hits.push(`${f}: ${m}`);
  check(`audit copy (${pages.length} files) implies no audited or scanned protocol is safe`, pages.length >= 8 && hits.length === 0, hits);
  check("the claim patterns catch the copy they target",
    ["This protocol is fully audited.", "Audited and secure.", "The scan ensures the vault is sound.", "Funds are safe to deposit."].every((s) => claims(s).length > 0)
    && claims(LIMITATION_STATEMENT).length === 0);
}

// ── bounty and #195 source admission ───────────────────────────────────────
check("bug bounty: dated fact; value needs programme and scope; unknown stays unknown",
  validateBugBounty({ protocol_id: PRT, state: "value", programme_ref: "fixture:bounty", scope_as_stated: "core", max_award_as_stated: UNKNOWN, observed_at: "2026-11-01", source_ref: SRC }).ok
  && validateBugBounty({ protocol_id: PRT, state: "unknown", observed_at: "2026-11-01", source_ref: SRC }).ok
  && !validateBugBounty({ protocol_id: PRT, state: "value", observed_at: "2026-11-01", source_ref: SRC }).ok);
check("sources without a #195 grant are refused as evidence and allowed only as reviewer pointers",
  NOT_ADMITTED_HOSTS.every((h) => !sourceAdmission(`https://${h}/x`).admitted && sourceAdmission(`https://${h}/x`, { role: "pointer" }).pointer_only)
  && validateBugBounty({ protocol_id: PRT, state: "value", programme_ref: "https://immunefi.com/bug-bounty/x", scope_as_stated: "core", max_award_as_stated: UNKNOWN, observed_at: "2026-11-01", source_ref: SRC }).problems.includes("programme_ref_not_admitted_195")
  && validateDeployment(deployment({ source_ref: "https://api.llama.fi/protocol/x" })).problems.includes("source_not_admitted_195"));

// ── contract document ──────────────────────────────────────────────────────
{
  const doc = readFileSync("docs/data-contracts/deployment-evidence.md", "utf8");
  check("contract doc states the library version and has a History line for it",
    doc.includes(`Version: ${DEPLOYMENT_EVIDENCE_VERSION}`) && new RegExp(`- ${DEPLOYMENT_EVIDENCE_VERSION.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} \\(`).test(doc));
  const missing = [];
  for (const [rec, fields] of Object.entries(FIELD_SPECS)) {
    const start = doc.indexOf(`#### ${rec}`);
    const end = doc.indexOf("\n#", start + 5);
    const sec = start < 0 ? "" : doc.slice(start, end < 0 ? undefined : end);
    for (const [k, s] of Object.entries(fields)) {
      if (!s.type || !s.unit || !s.source_class || !s.unknown) missing.push(`${rec}.${k}:spec`);
      if (!sec.includes(`| \`${k}\` |`)) missing.push(`${rec}.${k}:doc`);
    }
    const docFields = [...sec.matchAll(/^\| `([a-z_0-9]+)` \|/gm)].map((m) => m[1]);
    for (const k of docFields) if (!fields[k]) missing.push(`${rec}.${k}:lib`);
  }
  check("every field has type, unit, source class and explicit unknown value, in the library and the doc", missing.length === 0, missing);
  check("contract doc lists every enumeration value",
    [...PROXY_PATTERNS, ...CONTROL_FACET_NAMES, ...CORRESPONDENCE_STATES].every((v) => doc.includes(`\`${v}\``)));
  check("contract doc carries the limitation statement, the audit count rule and the #127 security section",
    doc.includes(LIMITATION_STATEMENT) && /Audit count is never safety evidence/.test(doc) && /#127/.test(doc) && /not\*\* written into a public issue/.test(doc));
}

// ── #508 control events close and reopen #506 facts ────────────────────────
{
  // A synthetic chain served through the #205 adapter shape; the real collector stores the events.
  const T = 1_780_000_000;
  const hash = (n, salt = "m") => "0x" + (salt + n.toString(16)).padStart(64, "0").replace(/[^0-9a-f]/g, "e");
  const word = (a) => "0x" + "0".repeat(24) + a.slice(2);
  const NEW_IMPL = "0x" + "e7".repeat(20), NEW_ADMIN = "0x" + "f8".repeat(20), NEW_OWNER = "0x" + "a9".repeat(20);
  const blocks = [];
  const add = (logs = []) => { const n = blocks.length; const h = hash(n); blocks.push({ number: n, hash: h, parentHash: n ? blocks[n - 1].hash : hash(0, "p"), timestamp: T + n * 12,
    logs: logs.map((l, i) => ({ blockNumber: n, blockHash: h, logIndex: i, transactionHash: hash(1000 + n * 10 + i, "t"), address: PROXY, data: "0x", ...l })) }); };
  const ok = (value) => ({ ok: true, value });
  const adapter = {
    async getHead() { return ok({ number: blocks.length - 1, hash: blocks.at(-1).hash }); },
    async getBlock({ block }) { const b = blocks[block]; return b ? ok({ number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp }) : { ok: false, error: { code: "not_found" } }; },
    async getLogs({ fromBlock, toBlock }) { const out = []; for (let n = fromBlock; n <= toBlock && n < blocks.length; n++) out.push(...blocks[n].logs.map((l) => ({ ...l }))); return ok(out); },
  };
  add();
  add([{ topics: [topicOf("Upgraded(address)"), word(NEW_IMPL)] }]);
  add([{ topics: [topicOf("AdminChanged(address,address)")], data: "0x" + word(ADMIN).slice(2) + word(NEW_ADMIN).slice(2) }]);
  add([{ topics: [topicOf("OwnershipTransferred(address,address)"), word(ADMIN), word(NEW_OWNER)] }]);
  add([{ topics: [topicOf("RoleGranted(bytes32,address,address)"), hash(7, "r"), word(NEW_OWNER), word(ADMIN)] }]);
  add([{ topics: [topicOf("Paused(address)")] }]);
  add([{ topics: [topicOf("OwnershipTransferred(address,address)"), word(NEW_OWNER), word("0x" + "0".repeat(40))] }]);
  add([{ topics: [topicOf("BeaconUpgraded(address)"), word(NEW_IMPL)] }]);
  const store = createMemoryControlEventStore();
  await collectControlEvents({ deployments: [{ id: "dep:fixture-pool", protocol: "fixture-protocol", chain_id: 1, address: PROXY, start_block: 1 }],
    adapter, store, now: (T + 200) * 1000, source_id: "node:fixture", licence_id: "lic:fixture" });
  const evs = await store.listEvents();
  check("fixture chain: the #508 collector stores seven observed control events", evs.length === 7 && evs.every((e) => e.state === "observed"), evs.map((e) => e.family));
  const REC = "2026-12-01T00:00:00Z";
  const ctx = { protocol_id: PRT, recorded_at: REC, deployment: deployment() };
  const ch = evs.map((e) => controlFactChangesFromEvent(e, ctx));
  const [up, adm, own, role, pause, renounce, beacon] = ch;

  check("every family has a declared effect on #506 facts", Object.keys(FAMILIES).every((f) => ["deployment", "facet", "none"].includes(EVENT_FACT_MAP[f]?.effect)));
  check("implementation change closes the deployment record and reopens it with the new implementation, commit and code hash unknown",
    up.deployment?.closes.valid_to === evs[0].envelope.observed_at && up.deployment.closes.closed_by === `control-event:${evs[0].key}`
    && up.deployment.opens.implementation_address === NEW_IMPL && up.deployment.opens.implementation_commit === UNKNOWN && up.deployment.opens.implementation_code_hash === UNKNOWN
    && up.deployment.opens.implementation_changed_at === evs[0].envelope.observed_at && up.deployment.opens.chain_id === CHAIN && validateDeployment(up.deployment.opens).ok,
    { up, v: up.deployment && validateDeployment(up.deployment.opens) });
  check("after the upgrade, an audit of the old commit is changed-since, never matches",
    correspondence(audit({ report_date: "2026-02-01" }), up.deployment.opens).state === "changed-since" && correspondence(audit(), deployment()).state === "matches");
  check("a beacon upgrade names no implementation: the reopened record is proxy-unresolved and audits are not-assessed",
    beacon.deployment.opens.implementation_address === UNKNOWN && beacon.deployment.opens.state === "proxy-unresolved" && correspondence(audit(), beacon.deployment.opens).state === "not-assessed");
  check("admin change reopens upgrade_authority with the new admin read from the event (holder type unknown)",
    adm.observations.length === 1 && adm.observations[0].facet === "upgrade_authority" && adm.observations[0].value === NEW_ADMIN && adm.observations[0].holder_type === "unknown"
    && adm.observations[0].closes_prior === true && validateControlObservation(adm.observations[0]).ok, adm);
  check("ownership transfer reopens admin_role with the new owner; transfer to the zero address is a verified none, not unknown",
    own.observations[0].facet === "admin_role" && own.observations[0].value === NEW_OWNER
    && renounce.observations[0].value_state === "none" && renounce.observations[0].value === null && validateControlObservation(renounce.observations[0]).ok);
  check("a role change reopens admin_role as unknown (a reviewer maps the role); it never sets a value",
    role.observations[0].facet === "admin_role" && role.observations[0].value_state === "unknown" && role.reason === "needs_review" && validateControlObservation(role.observations[0]).ok);
  check("pause, timelock and oracle events change no #506 fact", pause.observations.length === 0 && pause.deployment === null && pause.reason === "no_506_fact"
    && ["timelock_operation", "oracle_configuration"].every((f) => EVENT_FACT_MAP[f].effect === "none"));
  check("event observations carry as-of, source (the event key) and chain_state class",
    [adm, own, role, renounce].every((c) => c.observations.every((o) => o.observed_at && o.recorded_at === REC && o.source_ref.startsWith("control-event:") && o.source_class === "chain_state")));

  // closes_prior: the older curated view is closed by the event, from any source, without becoming a conflict.
  const curated = obs({ facet: "upgrade_authority", value: ADMIN, holder_type: "multisig", source_ref: "fixture:docs/curated", observed_at: "2026-01-01T00:00:00Z", recorded_at: "2026-01-02T00:00:00Z" });
  const before = controlState([curated], { as_of: REC });
  const after = controlState([curated, adm.observations[0]], { as_of: REC });
  const plain = controlState([curated, { ...adm.observations[0], closes_prior: false }], { as_of: REC });
  check("closes_prior: the event replaces the earlier view (value = new admin), where an ordinary observation would conflict",
    before.state === "value" && before.value === ADMIN && after.state === "value" && after.value === NEW_ADMIN && after.source_refs.join() === adm.observations[0].source_ref
    && plain.state === "conflicting", { before, after, plain });
  check("closes_prior: as of a date before the event, the earlier view still stands", controlState([curated, adm.observations[0]], { as_of: "2026-06-01T00:00:00Z" }).value === ADMIN);
  const reviewed = obs({ facet: "admin_role", value: NEW_OWNER, holder_type: "multisig", source_ref: "fixture:review", observed_at: "2026-12-02T00:00:00Z", recorded_at: "2026-12-02T00:00:00Z" });
  check("closes_prior: a role change leaves admin_role unknown until a later observation reviews it",
    controlState([curated, role.observations[0]], { as_of: REC }).state === "unknown" && controlState([curated, role.observations[0], reviewed], { as_of: "2026-12-03T00:00:00Z" }).value === NEW_OWNER);
  check("closes_prior must be a boolean", validateControlObservation(obs({ closes_prior: "yes" })).problems.includes("closes_prior_not_boolean") && validateControlObservation(obs({ closes_prior: false })).ok);

  // Refusals: reorged and unknown events change nothing; a mismatched deployment is not reopened.
  check("a superseded (reorged) event changes no fact", controlFactChangesFromEvent({ ...evs[0], state: "superseded_by_reorg" }, ctx).reason === "event_not_observed"
    && controlFactChangesFromEvent({ ...evs[1], envelope: { ...evs[1].envelope, value: { ...evs[1].envelope.value, class: "anomaly" } } }, ctx).reason === "not_an_observed_event");
  check("an implementation change for another contract, or with no deployment record, is not applied",
    controlFactChangesFromEvent(evs[0], { ...ctx, deployment: deployment({ address: ADMIN }) }).reason === "deployment_record_mismatch"
    && controlFactChangesFromEvent(evs[0], { ...ctx, deployment: null }).reason === "deployment_record_missing");
  check("mapping needs the prt_ protocol id and dates", throws(() => controlFactChangesFromEvent(evs[1], { ...ctx, protocol_id: "fixture-protocol" })) && throws(() => controlFactChangesFromEvent(evs[1], { ...ctx, recorded_at: undefined })));
  check("no mapped output labels an event exploit, attack, incident or safe", !/exploit|attack|incident|\bsafe\b/i.test(JSON.stringify(ch)));
}

// ── proposed schema on top of every landed migration ───────────────────────
{
  const db = new D1("./migrations");
  const sql = readFileSync("test/fixtures/deployment-evidence/proposed-deployment-evidence.sql", "utf8");
  let applied = true; try { db.db.exec(sql); db.db.exec(sql); } catch (e) { applied = e.message; }
  check("proposed schema applies (twice) after every landed migration", applied === true, applied);
  const ins = (table, row) => { try { const k = Object.keys(row); db.db.prepare(`INSERT INTO ${table} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...Object.values(row)); return true; } catch { return false; } };
  const prov = { source_ref: SRC, observed_at: 1, recorded_at: 2, recorded_by: "steward:t", evidence_locator: "fixture:x" };
  const depRow = { protocol_id: PRT, chain_id: CHAIN, address: PROXY, role_label: "pool", proxy_pattern: "eip1967", implementation_address: IMPL,
    implementation_code_hash: HASH, implementation_commit: "1a2b3c4d", implementation_changed_at: "2026-03-01T00:00:00Z",
    source_verification_state: "verified_exact", source_verification_named_source: "synthetic-explorer", valid_from: 1, ...prov };
  check("schema: a valid deployment inserts; an ast_ protocol id and a not_a_proxy with an implementation are refused",
    ins("protocol_deployments", depRow) && !ins("protocol_deployments", { ...depRow, address: IMPL, protocol_id: AST })
    && !ins("protocol_deployments", { ...depRow, address: ADMIN, proxy_pattern: "not_a_proxy" }));
  const ob = { protocol_id: PRT, chain_id: CHAIN, address: PROXY, facet: "timelock_delay", source_class: "chain_state", ...prov };
  check("schema: value_state value needs a value; none and unknown carry none",
    ins("protocol_control_observations", { ...ob, value_state: "value", value: "172800" }) && ins("protocol_control_observations", { ...ob, value_state: "none" })
    && ins("protocol_control_observations", { ...ob, value_state: "unknown" }) && !ins("protocol_control_observations", { ...ob, value_state: "value" })
    && !ins("protocol_control_observations", { ...ob, value_state: "none", value: "0" }));
  const ar = { protocol_id: PRT, auditor: "Synthetic Audits", report_ref: "fixture:r", report_sha256: "unknown", report_date: "2026-02-01",
    scope_as_stated: "pool", not_reviewed_as_stated: "oracle", audited_commit: "unknown", unresolved_findings: "unknown", remediation_status: "unknown",
    correspondence: "not-assessed", verified_at: "unknown", valid_from: 1, ...prov };
  check("schema: matches without a basis and not-stated with a commit are refused",
    ins("protocol_audit_records", ar) && !ins("protocol_audit_records", { ...ar, correspondence: "matches" })
    && !ins("protocol_audit_records", { ...ar, correspondence: "not-stated", audited_commit: "1a2b3c4d" })
    && ins("protocol_audit_records", { ...ar, correspondence: "matches", audited_commit: "1a2b3c4d", basis_chain_id: CHAIN, basis_address: PROXY,
      basis_implementation: "1a2b3c4d", basis_as_of: "2026-12-01", basis_source_ref: SRC }));
  check("schema: closes_prior defaults to 0 and accepts only 0 or 1",
    ins("protocol_control_observations", { ...ob, value_state: "unknown", closes_prior: 1 }) && !ins("protocol_control_observations", { ...ob, value_state: "unknown", closes_prior: 2 })
    && db.db.prepare("SELECT COUNT(*) AS n FROM protocol_control_observations WHERE closes_prior = 0").get().n >= 3);
  let noDelete = false; try { db.db.exec("DELETE FROM protocol_audit_records"); } catch { noDelete = true; }
  let noUpdate = false; try { db.db.exec("UPDATE protocol_control_observations SET value_state = 'unknown', value = NULL"); } catch { noUpdate = true; }
  check("schema: audit records are never deleted; control observations are append-only", noDelete && noUpdate);
  const facetsCols = db.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'registry_control_facets'").get().sql;
  check("schema: registry_control_facets is unchanged (four #151 facets)", /facet IN \('issuer_control','freeze','upgrade','custody'\)/.test(facetsCols));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
