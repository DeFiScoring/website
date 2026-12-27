// Source eligibility (#195, #114, #161) and ranking readiness (#169, #170).
// Synthetic vendors and thresholds only; none is a decision. Offline.
import { TERMS } from "./lib/test-licences.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as L from "../worker/lib/licence-register.js";
import { sourceEligibility, allSourceEligibility, independentCount, freshnessBoundary, ELIGIBILITY } from "../worker/lib/source-eligibility.js";
import { rankingReadiness, REQUIRED_INPUTS } from "../worker/lib/ranking-readiness.js";
import { PUBLICATION_CHANNELS, PUBLICATION_RIGHTS } from "../worker/lib/publication-gate.js";
import { RIGHTS, ANSWERS, rightDecision, termsProblems } from "../worker/lib/source-rights.js";
import { SOURCE_POLICY_V1 } from "../worker/lib/source-policy.js";
import { DATASETS } from "../worker/lib/freshness.js";
import { GATES } from "../worker/lib/cohort-expansion.js";
import { declarationProblems } from "../worker/handlers/build-snapshot.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const throws = (f) => { try { f(); return false; } catch (e) { return e instanceof TypeError; } };
const NOW = Date.parse("2026-12-26T00:00:00Z"), DAY = 86400000;
const row = (source, x = {}) => ({ licence_id: `lic-${source}`, source, state: "active", redistribution: "api", attribution: null, upstreams: [source],
  effective: "2026-01-01", expires: null, decision_ref: "fixture", terms: TERMS(), ...x });
const reg = (...licences) => ({ schema: "source-licences/1", licences });
const of = (r, source = "v", o = {}) => sourceEligibility(r, source, { now: NOW, ...o });

/* ---------------------------------------------------------- the four answers */
for (const [name, x, status, reason] of [
  ["in force, all channels", {}, "licensed", null],
  ["in force, ends within 30 days", { expires: "2027-01-10" }, "licensed", "licence_expiring"],
  ["page only", { redistribution: "display_only" }, "restricted", "licence_display_only_excludes_api"],
  ["page and export only", { redistribution: "display_and_export" }, "restricted", "licence_display_and_export_excludes_api"],
  ["no redistribution", { redistribution: "none" }, "restricted", "licence_none_excludes_page"],
  ["expired by date", { expires: "2026-12-01" }, "restricted", "licence_expired"],
  ["proposed", { state: "proposed" }, "under_review", "licence_proposed"],
  ["under review", { state: "under_review" }, "under_review", "licence_under_review"],
  ["starts tomorrow", { effective: "2026-12-27" }, "under_review", "licence_under_review"],
  ["terminated", { state: "terminated" }, "rejected", "licence_terminated"],
  ["rejected", { state: "rejected", redistribution: "none" }, "rejected", "licence_rejected"],
]) {
  const e = of(reg(row("v", x)));
  check(`${name}: ${status}${reason ? ` (${reason})` : ""}`, e.status === status && e.reason === reason, e);
}
check("a source that is not in the register is under review", of(reg(row("other"))).status === "under_review" && of(reg(row("other"))).reason === "not_in_register");
for (const [name, bad] of [["no register", null], ["another schema", { schema: "x", licences: [] }], ["an active row without a decision", reg(row("v", { decision_ref: null }))], ["one bad row beside a good one", reg(row("v"), row("w", { state: "granted" }))]]) {
  const e = of(bad);
  check(`${name}: nothing is licensed`, e.status === "under_review" && e.reason === "register_invalid" && Object.values(e.channels).every((c) => !c.permitted), e);
}
check("a rejection needs a recorded decision", L.registerProblems(reg(row("v", { state: "rejected", redistribution: "none", decision_ref: null }))).length === 1);
check("a rejected row cannot keep a redistribution class", L.registerProblems(reg(row("v", { state: "rejected" }))).length === 1);
check("a rejected row is withheld on every channel", L.CHANNELS.every((c) => L.fieldDecision(reg(row("v", { state: "rejected", redistribution: "api" })), "lic-v", c, NOW).reason === "licence_rejected"));

/* -------------------------------------------------------------- boundaries */
const page = of(reg(row("v", { redistribution: "display_only", attribution: "Data: V" })));
check("a page-only source is permitted on the page and names why the others are not",
  page.channels.page.permitted && page.channels.export.reason === "licence_display_only_excludes_export" && page.channels.api.reason === "licence_display_only_excludes_api", page.channels);
check("its attribution is carried", page.attributions.join() === "Data: V");
check("asked for the page alone, it is licensed", of(reg(row("v", { redistribution: "display_only" })), "v", { channels: ["page"] }).status === "licensed");
const two = (a, b) => of(reg(row("v", a), row("v", { licence_id: "lic-v2", ...b })));
check("two rows: the worst one decides", two({}, { state: "under_review" }).status === "under_review" && two({ redistribution: "none" }, {}).status === "restricted" && two({ state: "under_review" }, { state: "terminated" }).status === "rejected");
check("two rows: a channel needs both", two({}, { redistribution: "display_only" }).channels.page.permitted && !two({}, { redistribution: "display_only" }).channels.api.permitted);
check("the earliest end date is shown", two({ expires: "2028-01-01" }, { expires: "2027-06-01" }).expires === "2027-06-01");
const fresh = freshnessBoundary(["price", "supply:circulating", "nav"]);
check("freshness bounds come from freshness.js and say whether they are approved",
  fresh.price.withhold_after_ms === DATASETS.price_observation.withhold_after_ms && fresh.price.approved === DATASETS.price_observation.approved && fresh["supply:circulating"].dataset === "supply_observation");
check("an input with no freshness budget has no bound, not a guessed one", fresh.nav === null && freshnessBoundary(["constructor"]).constructor === null);
check("time and channels are required to be valid", throws(() => sourceEligibility(reg(), "v", {})) && throws(() => of(reg(), "v", { channels: ["mail"] })) && throws(() => of(reg(), "v", { channels: [] })));

/* ------------------------------------ rights besides showing the value (#195 R6, R7, R11) */
for (const [answer, status] of [["not_read", "under_review"], ["unclear", "under_review"], ["refused", "restricted"], ["permitted", "licensed"]]) {
  const e = of(reg(row("v", { terms: TERMS({ derive: answer }) })));
  check(`deriving a rank, terms ${answer}: ${status}`, e.status === status && e.reason === (answer === "permitted" ? null : `right_derive_${answer}`) && e.rights.derive.permitted === (answer === "permitted"), e);
}
{
  const only = (right) => reg(row("v", { terms: TERMS(Object.fromEntries(RIGHTS.map((r) => [r, r === right ? "permitted" : "refused"]))) }));
  check("a yes to one use is not a yes to another", RIGHTS.every((a) => RIGHTS.every((b) => rightDecision(only(a), "lic-v", b, NOW).permitted === (a === b))));
  check("showing a value does not allow training on it", of(reg(row("v", { terms: TERMS({ model_training: "refused" }) }))).channels.api.permitted && of(reg(row("v", { terms: TERMS({ model_training: "refused" }) }))).rights.model_training.reason === "right_model_training_refused");
  check("a caller that only shows the value need not derive", of(only("store_raw"), "v", { rights: [] }).status === "licensed" && of(only("store_raw"), "v", { rights: ["store_raw"] }).status === "licensed");
  for (const [name, x] of [["expired", { expires: "2026-12-01" }], ["terminated", { state: "terminated" }]]) {
    const r = reg(row("v", x)), no = reg(row("v", { ...x, terms: TERMS({ keep_after_end: "refused" }) }));
    check(`${name}: only what was stored may be kept, and only if the terms say so`, RIGHTS.every((k) => rightDecision(r, "lic-v", k, NOW).permitted === (k === "keep_after_end")) && !rightDecision(no, "lic-v", "keep_after_end", NOW).permitted);
  }
  check("permitted terms grant nothing while the licence is under review", RIGHTS.every((k) => rightDecision(reg(row("v", { state: "under_review" })), "lic-v", k, NOW).reason === "licence_under_review"));
  check("terms dated ahead were not read", rightDecision(reg(row("v", { terms: { ...TERMS(), read_on: "2026-12-27" } })), "lic-v", "derive", NOW).reason === "terms_read_in_future");
  check("two rows: a use needs both", !of(reg(row("v"), row("v", { licence_id: "lic-v2", terms: undefined }))).rights.derive.permitted);
  check("unknown licence, right or time", rightDecision(reg(), "lic-v", "derive", NOW).reason === "licence_unknown" && throws(() => rightDecision(reg(row("v")), "lic-v", "constructor", NOW)) && throws(() => rightDecision(reg(row("v")), "lic-v", "derive")) && throws(() => of(reg(row("v")), "v", { rights: ["display"] })));
  for (const [name, terms] of [["no link", { ...TERMS(), urls: [] }], ["no date", { ...TERMS(), read_on: null }], ["an impossible answer", TERMS({ derive: "yes" })], ["an unknown right", TERMS({ resale: "permitted" })],
    ["a link that is not https", { ...TERMS(), urls: ["http://vendor.example"] }], ["a date that is no day", { ...TERMS(), read_on: "soon" }], ["a list", []]])
    check(`terms with ${name} make the register invalid`, termsProblems(row("v", { terms })).length > 0 && L.registerProblems(reg(row("v", { terms }))).length > 0 && !rightDecision(reg(row("v", { terms })), "lic-v", "derive", NOW).permitted);
  const real = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8"));
  check("every real row answers every right, with a link and a date for anything but not_read", real.licences.every((l) => RIGHTS.every((r) => ANSWERS.includes(l.terms?.rights?.[r])) && !termsProblems(l).length));
  check("no real source may be derived from, stored or trained on today", real.licences.every((l) => RIGHTS.every((r) => !rightDecision(real, l.licence_id, r, NOW).permitted)));
}

// `licensed` is exactly what the publication gate accepts, for every state, class and date.
{
  let n = 0; const wrong = [];
  for (const state of L.LICENCE_STATES) for (const redistribution of Object.keys(L.REDISTRIBUTION)) for (const effective of ["2026-01-01", "2026-12-26", "2026-12-27", null]) for (const expires of [null, "2026-12-26", "2026-12-27", "2030-01-01"]) for (const second of [false, true]) for (const derive of ["permitted", "refused"]) {
    const r = reg(row("v", { state, redistribution, effective, expires, terms: TERMS({ derive }) }), ...(second ? [row("v", { licence_id: "lic-v2" })] : []));
    const gate = L.registerProblems(r).length === 0 && PUBLICATION_CHANNELS.every((c) => L.derivedDecision(r, r.licences.map((l) => l.licence_id), c, NOW).decision !== "withheld")
      && PUBLICATION_RIGHTS.every((x) => r.licences.every((l) => rightDecision(r, l.licence_id, x, NOW).permitted));
    const e = of(r); n++;
    if ((e.status === "licensed") !== gate || !ELIGIBILITY.includes(e.status) || (e.status !== "licensed" && !e.reason)) wrong.push({ state, redistribution, effective, expires, derive, second, status: e.status, gate });
  }
  check(`licensed means the publication gate permits it, in ${n} combinations`, wrong.length === 0, wrong.slice(0, 3));
}

/* ------------------------------------------------------------ independence */
const A = row("a"), B = row("b"), C = row("c", { upstreams: ["c", "a"] }), D = row("d", { upstreams: ["d", "a", "b"] });
check("sources that share an upstream count once", independentCount(reg(A, C), ["a", "c"]) === 1 && independentCount(reg(A, B), ["a", "b"]) === 2);
check("the largest independent set is found in any order", independentCount(reg(D, A, B), ["d", "a", "b"]) === 2 && independentCount(reg(A, B, D), ["b", "d", "a"]) === 2);
check("a source outside the register, or named twice, adds nothing", independentCount(reg(A), ["a", "a", "zz"]) === 1 && independentCount(null, ["a"]) === 0);

/* --------------------------------------------------------------- readiness */
const dref = "fixture:not-a-decision";
const policy = { ...SOURCE_POLICY_V1, version: "fixture", price: { ...SOURCE_POLICY_V1.price, tolerance_bps: 100 }, supply: { ...SOURCE_POLICY_V1.supply, divergence_bps: 100 } };
const datasets = { price_observation: { approved: true }, supply_observation: { approved: true } };
const days = (n = 7, x = {}) => Array.from({ length: n }, (_, i) => ({ period_end: new Date(NOW - (n - i) * DAY).toISOString(), ...Object.fromEntries(Object.keys(GATES).map((g) => [g, "0"])), ...x }));
const gate = { threshold: "0.5", decision_ref: dref };
function world(size = 100) {
  const declaration = {
    schema: "rank-publications/1", publications: [],
    sources: [
      { source_id: "a", kind: "venue", attests: ["price"], licence_class: "redistributable", independence_group: "ga" },
      { source_id: "b", kind: "aggregator", attests: ["price", "supply:circulating"], licence_class: "redistributable", independence_group: "gb" },
    ],
    cohorts: [{ cohort_id: "fungible", size, cadence_s: 86400, max_observation_age_s: 86400, decision_ref: dref, gates: { entity_coverage: gate, withheld_rate: gate, unexplained_rank_changes: { threshold: "0", decision_ref: dref } } }],
  };
  return { size, now: NOW, register: reg(row("a"), row("b")), declaration, declaration_problems: declarationProblems(declaration), policy, datasets,
    measured: { 25: days(), 50: days() }, expansion_gates: Object.fromEntries(Object.keys(GATES).map((g) => [g, "1"])),
    runtime: { evidence_bucket: true, job_scheduled: true, job_enabled: true, ingest_configured: true } };
}
const unmet = (w) => rankingReadiness(w).checks.filter((c) => c.state === "unmet").map((c) => c.id);
for (const size of [25, 50, 100]) check(`${size} assets: ready when every record exists`, rankingReadiness(world(size)).ready === true, unmet(world(size)));
check("25 assets needs no expansion step; 100 needs both", !rankingReadiness(world(25)).checks.some((c) => c.id.startsWith("expansion")) && rankingReadiness(world(100)).checks.filter((c) => c.id.startsWith("expansion")).length === 2);
for (const [name, break_, ids] of [
  ["price source under review", (w) => { w.register = reg(row("a", { state: "under_review" }), row("b")); }, ["source.price.licensed", "source.price.independent", "source.class-matches-register"]],
  ["supply source rejected", (w) => { w.register = reg(row("a"), row("b", { state: "rejected", redistribution: "none" })); }, ["source.price.licensed", "source.supply:circulating.licensed", "source.price.independent", "source.class-matches-register"]],
  ["the two price sources share an upstream", (w) => { w.register = reg(row("a"), row("b", { upstreams: ["b", "a"] })); }, ["source.price.independent"]],
  ["no supply source", (w) => { w.declaration.sources[1].attests = ["price"]; }, ["source.supply:circulating.named", "source.supply:circulating.licensed"]],
  ["policy not calibrated", (w) => { w.policy = SOURCE_POLICY_V1; }, ["policy.calibrated"]],
  ["no policy in force", (w) => { w.policy = null; }, ["source.price.independent", "policy.calibrated"]],
  ["price freshness not approved", (w) => { w.datasets = { ...datasets, price_observation: { approved: false } }; }, ["freshness.price_observation"]],
  ["a threshold without a decision", (w) => { w.declaration.cohorts[0].gates.withheld_rate = { threshold: "0.5" }; }, ["gates.publication"]],
  ["another size declared", (w) => { w.declaration.cohorts[0].size = 25; }, ["declaration.cohort"]],
  ["declaration has a problem", (w) => { w.declaration_problems = ["x"]; }, ["declaration.valid"]],
  ["declaration was not checked", (w) => { delete w.declaration_problems; }, ["declaration.valid"]],
  ["six measured days at 25", (w) => { w.measured[25] = days(6); }, ["expansion.25-50"]],
  ["a missed threshold on one day at 50", (w) => { w.measured[50][3].withheld_rate = "1"; w.expansion_gates.withheld_rate = "0.9"; }, ["expansion.50-100"]],
  ["expansion thresholds not set", (w) => { delete w.expansion_gates; }, ["expansion.25-50", "expansion.50-100"]],
  ["no immutable store", (w) => { w.runtime.evidence_bucket = false; }, ["runtime.evidence-bucket"]],
  ["job settings not stated", (w) => { w.runtime = {}; }, ["runtime.evidence-bucket", "runtime.ingestion", "runtime.job-scheduled", "runtime.job-enabled"]],
]) {
  const w = world(); break_(w); const r = rankingReadiness(w), got = r.checks.filter((c) => c.state === "unmet");
  check(`${name}: not ready, and only that is listed`, r.ready === false && got.map((c) => c.id).join() === ids.join() && got.every((c) => c.detail && ["owner", "engineering", "measurement"].includes(c.who)), got);
}
check("an unrecorded size is refused", throws(() => rankingReadiness({ ...world(), size: 75 })));
check("nothing stated at all: not ready, no crash", rankingReadiness({ size: 100, now: NOW }).ready === false);

/* ------------------------------------------------------ this repository now */
const register = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8"));
const live = allSourceEligibility(register, { now: NOW });
check(`every source in the public register gets one answer (${live.length})`, live.length === new Set(register.licences.map((l) => l.source)).size && live.every((e) => ELIGIBILITY.includes(e.status)));
check("a source is licensed only with a recorded owner decision", live.filter((e) => e.status === "licensed").every((e) => register.licences.filter((l) => l.source === e.source).every((l) => l.decision_ref)));
const run = (...a) => spawnSync(process.execPath, ["scripts/ranking-readiness.mjs", ...a], { cwd: root, encoding: "utf8" });
for (const size of [25, 100]) {
  const r = run("--size", String(size), "--json"), j = JSON.parse(r.stdout), need = run("--size", String(size), "--require");
  check(`script, ${size} assets: reports without failing; --require fails exactly when it is not ready`, r.status === 0 && j.size === size && need.status === (j.ready ? 0 : 1) && REQUIRED_INPUTS.every((i) => j.checks.some((c) => c.id === `source.${i}.licensed`)), { r: r.stderr, need: need.status });
}
check("script: a wrong size or argument exits 2", run("--size", "75").status === 2 && run("--force").status === 2);

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
