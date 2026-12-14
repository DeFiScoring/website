// #516 entry gates for advanced model families. Checks the committed table, the
// three fixtures from the issue, model cards / class parameters / registry
// entries against the table, the proposed outside-compute row against the
// #202 register rules, and site copy. Documentation facts only; no model is
// built or fitted here.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkTable, checkReferences, checkSiteCopy, familiesNamed } from "../validation/lib/advanced-entry.js";
import { validate as validateRegister } from "../scripts/prerequisites.mjs";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const TABLE = JSON.parse(read("docs/models/advanced-model-entry.json"));
const clone = () => JSON.parse(JSON.stringify(TABLE));

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 500)));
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

// --- cards, class parameters and registry against the table ---------------------
{
  const docs = [];
  // Recursive: #524 (#667) moved the legacy cards into docs/models/cards/legacy/;
  // they are checked as before.
  for (const f of fs.readdirSync(path.join(root, "docs/models/cards"), { recursive: true })) {
    if (fs.statSync(path.join(root, "docs/models/cards", f)).isFile()) docs.push({ path: `docs/models/cards/${f}`, text: read(`docs/models/cards/${f}`) });
  }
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

// --- term matching sanity -----------------------------------------------------------
check("terms: 'Bayesian' and 'LSTM' are detected; 'anomaly' alone (NFT wash gap wording) is not",
  familiesNamed(TABLE, "a Bayesian update").includes("bayesian_aggregation") && familiesNamed(TABLE, "an LSTM").includes("graph_deep")
  && familiesNamed(TABLE, "a wash-trading anomaly gap").length === 0);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
