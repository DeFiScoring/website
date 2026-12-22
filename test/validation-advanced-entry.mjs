// #516 entry gates for advanced model families. Checks the committed table, the
// three fixtures from the issue, model cards / class parameters / registry
// entries against the table, the proposed outside-compute row against the
// #202 register rules, and site copy. Documentation facts only; no model is
// built or fitted here. Also the #509 lending_liquidation row and its synthetic
// reference case (validation/lib/liquidation-reference.js), hand-computed.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkTable, checkReferences, checkSiteCopy, familiesNamed } from "../validation/lib/advanced-entry.js";
import { validate as validateRegister } from "../scripts/prerequisites.mjs";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { simulate, referenceMarket, REFERENCE_SCENARIOS, missingInputs, q, str } from "../validation/lib/liquidation-reference.js";
import { lintReportText } from "../scripts/validation/walk-forward.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const TABLE = JSON.parse(read("docs/models/advanced-model-entry.json"));
const clone = () => JSON.parse(JSON.stringify(TABLE));

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail ?? null).slice(0, 500)));
}

// --- committed table ------------------------------------------------------------
{
  const p = checkTable(TABLE);
  check("committed table: no problems", p.length === 0, p);
  const want = ["regime_switching", "tail_dependence", "survival", "gradient_boosted_trees", "anomaly_detection", "bayesian_aggregation", "graph_deep", "reinforcement_learning"];
  const ids = TABLE.families.map((f) => f.id);
  check("every family named in #516 has a row", want.every((w) => ids.includes(w)), { missing: want.filter((w) => !ids.includes(w)) });
  check("every family row has target, extended issue (or a decline reason), gates and venue",
    TABLE.families.every((f) => f.target && f.execution_venue && (f.state === "declined" ? f.decline_reason : f.extends_issue)));
  check("each gate kind names its artifact and the issue that measures it",
    Object.values(TABLE.gate_kinds).every((g) => g.artifact && Number.isInteger(g.issue)));
  const met = TABLE.gates.filter((g) => g.state === "met");
  check("no gate is met today: every minimum is pending baseline measurement, so unmeasured stays unmet",
    met.length === 0 && TABLE.gates.every((g) => g.minimum === "pending_baseline_measurement"), met);
  check("no family is gate_met today", !TABLE.families.some((f) => f.state === "gate_met"));
  check("every unmet gate names its blocking issue", TABLE.gates.every((g) => g.state !== "not_measurable_yet" || Number.isInteger(g.blocking_issue)));
  check("execution venue is 'unknown' wherever no prototype was measured (never a guessed venue)",
    TABLE.families.every((f) => ["unknown", "not_applicable"].includes(f.execution_venue)));
}

// --- the three fixtures from the issue (each must fail) -------------------------
{
  const t = clone();
  const g = t.gates.find((x) => x.family === "survival" && x.kind === "archive_depth");
  Object.assign(g, { state: "met", minimum: 365, value: 400, measured_at: "2026-12-01", evidence: null });
  const p = checkTable(t);
  check("fixture: a gate marked met with no evidence link fails", p.includes("survival/archive_depth:met_without_evidence"), p);
}
{
  const t = clone();
  const g = t.gates.find((x) => x.family === "survival" && x.kind === "reviewed_events");
  Object.assign(g, { state: "met", value: 40, measured_at: "2026-12-01", evidence: "https://example.invalid/ledger" });
  const p = checkTable(t);
  check("fixture: a gate marked met while its minimum is pending baseline measurement fails", p.includes("survival/reviewed_events:met_while_minimum_pending"), p);
}
{
  const p = checkReferences(TABLE, [{ path: "fixture/card.md", text: "Factor: liquidity. Method: quantile regression forest.", methods: ["quantile_forest"] }]);
  check("fixture: a family named in a model card with no row here fails", p.includes("fixture/card.md:names_family_without_row:quantile_forest"), p);
}
{
  const p = checkReferences(TABLE, [{ path: "fixture/card2.md", text: "Severity uses a GARCH-free copula fit of joint tails." }]);
  check("fixture: a card naming a listed family that is not gate_met fails", p.includes("fixture/card2.md:names_tail_dependence_while_gate_unmet"), p);
  const t = clone();
  t.families.find((f) => f.id === "graph_deep").state = "gate_met";
  check("fixture: a family marked gate_met with unmet gates fails", checkTable(t).includes("graph_deep:gate_met_with_unmet_gate"));
}

// --- S09: common gates alone cannot qualify the lending cascade ----------------
{
  const f = TABLE.families.find((x) => x.id === "lending_liquidation");
  const cascade = { cascade_impact_estimate: 177, cascade_replenishment_estimate: 177,
    cascade_shared_collateral_edges: 517, cascade_two_baseline_comparison: 509 };
  check("all four cascade-specific conditions remain unmet and have the recorded owner",
    Object.entries(cascade).every(([id, owner]) => f.additional_entry_conditions.some((c) =>
      c.id === id && c.owner_issue === owner && c.state === "not_met" && c.evidence === null)));
  const t = clone();
  const family = t.families.find((x) => x.id === "lending_liquidation");
  for (const g of t.gates.filter((x) => x.family === family.id)) {
    Object.assign(g, { state: "met", minimum: 1, value: 1, measured_at: "2026-12-01", evidence: "fixture:synthetic" });
  }
  family.state = "gate_met";
  check("common gates met cannot bypass unmet family-specific conditions",
    checkTable(t).includes("lending_liquidation:gate_met_with_unmet_gate"));
  family.state = "gate_unmet";
  check("common gates met but additional conditions unmet accurately remains gate_unmet",
    !checkTable(t).includes("lending_liquidation:all_gates_met_but_state_unmet"));
  family.additional_entry_conditions[0].state = "met";
  check("additional condition marked met without evidence is refused",
    checkTable(t).includes("lending_liquidation/lending_track_gate:met_without_evidence"));
  family.additional_entry_conditions.push({ ...family.additional_entry_conditions[0] });
  check("duplicate family-specific conditions are refused",
    checkTable(t).includes("lending_liquidation/lending_track_gate:duplicate_condition"));
}

// --- cards, class parameters and registry against the table ---------------------
{
  const docs = [];
  const walk = (dir, rel) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, f.name);
      const name = `${rel}/${f.name}`;
      if (f.isDirectory()) walk(child, name);
      else docs.push({ path: name, text: read(name) });
    }
  };
  walk(path.join(root, "docs/models/cards"), "docs/models/cards");
  for (const d of fs.readdirSync(path.join(root, "docs/models/classes"))) {
    for (const f of fs.readdirSync(path.join(root, "docs/models/classes", d))) docs.push({ path: `docs/models/classes/${d}/${f}`, text: read(`docs/models/classes/${d}/${f}`) });
  }
  for (const m of LEGACY_MODELS) docs.push({ path: `registry:${m.family.family_id}@${m.version}`, text: JSON.stringify(m) });
  const p = checkReferences(TABLE, docs);
  check(`cards, class parameters and registry entries (${docs.length}) name no family that is not gate_met`, p.length === 0, p);
}

// --- outside compute goes to the #202 register, never as an M0-M2 dependency -----
{
  const reg = JSON.parse(read("docs/architecture/prerequisites.json"));
  for (const r of TABLE.proposed_register_rows) {
    const { submitted_to, submission, ...row } = r;
    const p = validateRegister({ ...reg, rows: [...reg.rows, row] }).filter((x) => x.startsWith(`${r.id}:`));
    check(`proposed row ${r.id} passes the #202 register rules`, p.length === 0, p);
    check(`proposed row ${r.id} blocks no M0-M2 issue`, !r.consumers.some((c) => c.relation === "blocked_by" && ["M0", "M1", "M2"].includes(c.milestone)));
  }
  const t = clone();
  t.proposed_register_rows[0].consumers.push({ issue: "#511", milestone: "M2", relation: "blocked_by" });
  check("fixture: an outside-compute row blocking an M2 issue fails", checkTable(t).includes("row:outside-compute-model-research:blocks_M2:#511"));
  const ids = new Set(reg.rows.map((r) => r.id));
  const leaked = reg.rows.flatMap((r) => (r.consumers || []).filter((c) => c.issue === "#516" && c.relation === "blocked_by").map(() => r.id));
  check("no register row is a blocked_by dependency of #516", leaked.length === 0, leaked);
  console.log(`NOTE  proposed row(s) ${TABLE.proposed_register_rows.map((r) => r.id).join(", ")} ${TABLE.proposed_register_rows.every((r) => ids.has(r.id)) ? "are" : "are not yet"} in the #202 register (submitted for the owner's decision)`);
}

// --- site copy --------------------------------------------------------------------
{
  const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n");
  const site = tracked.filter((f) => /\.(html|md)$/.test(f) && !/^(docs|test|worker|scripts|validation|migrations|node_modules|\.github)\//.test(f))
    .filter((f) => f.startsWith("_includes/") || f.startsWith("_layouts/") || read(f).startsWith("---"));
  const p = checkSiteCopy(site.map((f) => ({ path: f, text: read(f) })));
  check(`site copy (${site.length} rendered files) claims no machine-learning or predictive capability`, p.length === 0, p);
  check("fixture: site copy claiming machine learning fails", checkSiteCopy([{ path: "x.html", text: "Our machine-learning engine" }]).length === 1);
  check("fixture: plain risk wording passes", checkSiteCopy([{ path: "x.html", text: "Historical drawdown and liquidity at stated trade sizes" }]).length === 0);
}

// --- lending liquidation (#509): row, entry conditions and the SYNTHETIC reference case ----
{
  const f = TABLE.families.find((x) => x.id === "lending_liquidation");
  check("lending_liquidation has a row: gate_unmet, venue unknown, spec linked", f && f.state === "gate_unmet" && f.execution_venue === "unknown" && f.spec === "docs/models/lending-liquidation.md" && fs.existsSync(path.join(root, f.spec)));
  check("lending_liquidation: all four gates not measurable yet, each naming its blocking issue",
    TABLE.gates.filter((g) => g.family === "lending_liquidation").length === 4 && TABLE.gates.filter((g) => g.family === "lending_liquidation").every((g) => g.state === "not_measurable_yet" && Number.isInteger(g.blocking_issue)));
  const want = { lending_track_gate: 505, collateral_depth_observations: 177, position_source_admissible: 195, compute_row_approved: 202, replay_episodes_archived: 507, baseline_margin_set: 509 };
  check("#509 entry conditions listed as pass/fail checks with their owning issue, all not met and without evidence",
    f && Object.entries(want).every(([id, iss]) => f.additional_entry_conditions.some((c) => c.id === id && c.owner_issue === iss && c.state === "not_met" && c.evidence === null)));
  const row = TABLE.proposed_register_rows.find((r) => r.id === "position-level-lending-data");
  check("position-level lending data is a proposed, undecided #202 row; batch compute is a consumer of the existing compute row, not a second row",
    row && row.status === "undecided" && row.submitted_to === "#202" && f.proposed_register_row === row.id &&
    TABLE.proposed_register_rows.find((r) => r.id === "outside-compute-model-research").consumers.some((c) => c.issue === "#509"));
}
{
  const R = Object.fromEntries(Object.entries(REFERENCE_SCENARIOS).map(([k, fn]) => [k, simulate(fn())]));
  const pick = (r) => r.results && [r.results.shortfall, r.results.reserve_drawdown, r.results.bad_debt, r.results.liquidations, r.results.refused_attempts,
    `${r.results.positions_not_profitably_liquidatable}/${r.results.positions_eligible}`, r.results.liquidation_delay_steps.map((d) => `${d.position}${d.steps}`).join(","), r.baseline_single_step.positions_breaching];
  // Hand-computed in docs/models/lending-liquidation.md.
  const HAND = {
    R1_all_clear: ["0", "0", "0", 2, 0, "0/2", "B0,C0", 2],
    R2_depth_exhausted: ["228.75", "50", "178.75", 1, 5, "3/3", "B0", 3],
    R3_oracle_delay: ["0", "0", "0", 2, 0, "0/2", "B1,C1", 2],
    R4_unprofitable: ["0", "0", "0", 1, 2, "1/2", "B0", 2],
  };
  for (const [k, want] of Object.entries(HAND)) check(`reference case ${k}: reproduces the hand-computed results exactly`, JSON.stringify(pick(R[k])) === JSON.stringify(want), pick(R[k]));
  check("reference case R1: positions and depth after the run match the hand computation (B 5.625/375, C 2.25/150; depth 0, 1.875)",
    JSON.stringify(R.R1_all_clear.results.positions_after) === JSON.stringify([{ id: "A", collateral: "10", debt: "600" }, { id: "B", collateral: "5.625", debt: "375" }, { id: "C", collateral: "2.25", debt: "150" }]) &&
    JSON.stringify(R.R1_all_clear.results.depth_remaining) === JSON.stringify(["0", "1.875"]));
  check("reference case R2: C and A refused for depth at step 1 with the hand-computed unsold amounts (1.1875, 3.8125)",
    R.R2_depth_exhausted.refusals.filter((x) => x.step === 1).map((x) => `${x.position}:${x.reason}:${x.unsold}`).join(",") === "C:depth_exhausted:1.1875,A:depth_exhausted:3.8125");
  check("reference case R4: C refused as unprofitable with proceeds 153.3375 (< 150 + gas 10)",
    R.R4_unprofitable.refusals.every((x) => x.position === "C" && x.reason === "unprofitable" && x.proceeds === "153.3375"));
  check("reference case R5: missing depth gives insufficient and no number", R.R5_missing_depth.state === "insufficient" && R.R5_missing_depth.missing.includes("depth") && !("results" in R.R5_missing_depth));
  check("missing parameter evidence gives insufficient with the parameter named",
    simulate(referenceMarket({ params: { ...referenceMarket().params, liquidation_bonus: null } })).missing?.includes("params.liquidation_bonus") &&
    missingInputs(referenceMarket({ positions: [] })).includes("positions"));
  check("deterministic: a rerun and a reordered position list give identical output",
    Object.entries(REFERENCE_SCENARIOS).every(([k, fn]) => JSON.stringify(simulate(fn())) === JSON.stringify(R[k])) &&
    JSON.stringify(simulate({ ...referenceMarket({ price_path: ["100", "60", "60"] }), positions: [...referenceMarket().positions].reverse() })) === JSON.stringify(R.R2_depth_exhausted));
  check("exact arithmetic: 1/3 stays a fraction; decimals print exactly", str(q("1/3")) === "1/3" && str(q("88.2")) === "88.2" && str(q("3/10")) === "0.3");
  const doc = read("docs/models/lending-liquidation.md");
  check("the doc states the hand-computed R2 values and labels the case synthetic", ["228.75", "178.75", "3.4375", "384.9375"].every((v) => doc.includes(v)) && /\*\*synthetic\*\*/.test(doc));
  check("the doc and the reference code make no probability, forecast or accuracy claim (banned-phrase lint)",
    lintReportText(doc.split("\n")).length === 0 && !/\bfetch\(|https?:\/\//.test(read("validation/lib/liquidation-reference.js")), lintReportText(doc.split("\n")));
}

// --- term matching sanity -----------------------------------------------------------
check("terms: 'Bayesian' and 'LSTM' are detected; 'anomaly' alone (NFT wash gap wording) is not",
  familiesNamed(TABLE, "a Bayesian update").includes("bayesian_aggregation") && familiesNamed(TABLE, "an LSTM").includes("graph_deep")
  && familiesNamed(TABLE, "a wash-trading anomaly gap").length === 0);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
