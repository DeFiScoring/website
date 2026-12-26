/* What the data infrastructure still needs before it can be called operational
 * (#146, #148, #193, #195, #196, #197, #201, #203, #531, #755).
 *
 *   node scripts/verification/operational-evidence.mjs [--json]
 *     [--baseline FILE]   the saved body of GET /api/admin/health?view=baseline
 *     [--coverage FILE]   the saved result of evidenceCoverage() (worker/lib/raw-evidence.js, #1557)
 *
 * It reads the repository's own records, and exports that an operator saved. It
 * opens no connection and reads no credential. A topic with no export says
 * "none filed", never "met". It cannot tell a real export from an invented one:
 * whoever files the export vouches for it. Questions for the owner:
 * docs/decisions/data-infrastructure-owner-decisions.md
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DATASETS } from "../../worker/lib/freshness.js";
import { BASELINE_SCHEMA } from "../../worker/lib/health-baseline.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DAY = 86400e3;
const CITING = ["price_observations", "supply_observations"];

/** Does this saved baseline hold what #148 asks for? Judged from its days, not from its own `complete`. */
export function judgeBaseline(b, { now = Date.now() } = {}) {
  if (b?.schema !== BASELINE_SCHEMA) return { ok: false, problems: ["not_a_baseline_export"], over: [] };
  const problems = [], w = b.window ?? {};
  if (b.available !== true) problems.push(`unavailable:${b.reason ?? "no_reason"}`);
  const whole = Number.isSafeInteger(w.days) && w.days >= 7 && w.days <= 366 && Number.isSafeInteger(w.from) && w.from % DAY === 0 && w.to - w.from === w.days * DAY;
  if (!whole) problems.push("window_is_not_seven_whole_days");
  else if (w.to > now) problems.push("window_not_over");
  const want = whole ? Array.from({ length: w.days }, (_, i) => new Date(w.from + i * DAY).toISOString().slice(0, 10)) : [];
  const on = Object.entries(b.jobs ?? {}).filter(([, j]) => j?.enabled);
  if (!on.length) problems.push("no_enabled_job");
  for (const [name, j] of on) {
    const days = Array.isArray(j.days) ? j.days : [];
    if (days.length !== want.length || want.some((d, i) => days[i]?.day !== d)) problems.push(`${name}:days_missing`);
    for (const d of days) {
      if (d.coverage !== "full") problems.push(`${name}:${d.day}:${d.coverage}`);
      else if (!(d.runs_recorded >= d.expected_runs)) problems.push(`${name}:${d.day}:fewer_runs_than_expected`);
      if (!d.queue) problems.push(`${name}:${d.day}:no_queue_sample`);
    }
  }
  if (b.uncatalogued_jobs?.length) problems.push(`uncatalogued:${b.uncatalogued_jobs.join(",")}`);
  // Set against the thresholds in use. Reported, not a failure: the owner sets the thresholds.
  const pairs = [["max_gap_ms", "not_firing_after_ms"], ["max_consecutive_failures", "consecutive_failures"], ["max_lag_ms", "lag_budget_ms"]];
  const over = on.flatMap(([job, j]) => pairs
    .filter(([o, t]) => j.observed?.[o] != null && j.thresholds_in_use?.[t] != null && j.observed[o] >= j.thresholds_in_use[t])
    .map(([o, t]) => ({ job, observed: o, value: j.observed[o], threshold: j.thresholds_in_use[t] })));
  return { ok: !problems.length, problems, over };
}

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

/** The #196 count: the result of evidenceCoverage() (#1557). Judged from its tables; a table without rows is not covered. */
export function judgeCoverage(c) {
  const t = c?.tables;
  if (!t || typeof t !== "object" || !Object.values(t).every((r) => isCount(r?.rows) && isCount(r.without_manifest) && r.without_manifest <= r.rows)) return { ok: false, problems: ["not_a_coverage_result"] };
  const problems = [...new Set([...CITING, ...Object.keys(t)])].flatMap((name) => {
    const r = Object.hasOwn(t, name) ? t[name] : null;
    return !r ? [`${name}:not_counted`] : r.rows === 0 ? [`${name}:no_rows`] : r.without_manifest ? [`${name}:${r.without_manifest}_without_manifest`] : [];
  });
  return { ok: !problems.length, problems };
}

/** The repository's records. `read` is injected in tests. */
export function loadRecords(read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8")) {
  const json = (f) => JSON.parse(read(f));
  const wrangler = read("wrangler.jsonc").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  return {
    datasets: DATASETS, licences: json("docs/data-contracts/source-licences.json").licences, plane: json("docs/architecture/data-plane.json"),
    ceiling: json("docs/architecture/load-prices.json").ceiling?.approved_monthly_usd ?? null, recovery: json("docs/architecture/recovery-classes.json").classes,
    ingest: /"INGEST_ENABLED"\s*:\s*"1"/.test(wrangler), bound: ["EVIDENCE_BUCKET", "RECOVERY_CONTROL"].filter((n) => new RegExp(`"(?:binding|name)"\\s*:\\s*"${n}"`).test(wrangler)),
  };
}

/**
 * One row per topic. state: "needs_owner" (a decision is open), "needs_evidence"
 * (decided; nothing filed from a deployed run), "evidence_rejected" (filed, and
 * it does not show what is claimed), "met".
 */
export function assess(r, { baseline = null, coverage = null, now = Date.now() } = {}) {
  const b = baseline && judgeBaseline(baseline, { now }), c = coverage && judgeCoverage(coverage);
  const unapproved = Object.values(r.datasets).filter((d) => d.approved !== true).length;
  const active = r.licences.filter((l) => l.state === "active" && l.decision_ref).length;
  const open = r.plane.open_decisions.filter((d) => d.status !== "decided").map((d) => d.id);
  const pending = r.recovery.filter((x) => x.rpo === "pending_owner" || x.rto === "pending_owner").length;
  const has = (n) => r.bound.includes(n);
  const topic = (id, issues, facts, decisions, evidence) => {
    const owner = decisions.filter(Boolean);
    return { id, issues, facts, owner, evidence, state: evidence?.ok === false ? "evidence_rejected" : owner.length ? "needs_owner" : evidence ? "met" : "needs_evidence" };
  };
  return [
    topic("scheduled jobs", ["#148"], [`ingestion is ${r.ingest ? "on" : "off"}`], [], b),
    topic("freshness budgets", ["#146"], [`${unapproved} of ${Object.keys(r.datasets).length} budgets are not approved`], [unapproved && "E1"], b),
    topic("late data", ["#197"], ["late rows are stored; no cutoff is published"], ["E2"], null),
    topic("provider monitoring", ["#201"], ["nothing schedules the monitor"], ["E3"], null),
    topic("licensed sources", ["#114", "#195"], [`${active} of ${r.licences.length} source licences are active`], [!active && "E4"], null),
    topic("evidence storage", ["#196"], [`the evidence bucket is ${has("EVIDENCE_BUCKET") ? "" : "not "}bound`], [!has("EVIDENCE_BUCKET") && "E5"], c),
    topic("data-plane record", ["#193"], [`status: ${r.plane.status}`, `open: ${open.join(", ") || "none"}`], [(r.plane.status !== "accepted" || open.length > 0) && "E6"], null),
    topic("cost", ["#203"], [`ceiling: ${r.ceiling == null ? "none" : `$${r.ceiling} a month`}`, `measured cost: ${r.plane.cost_model.verdict}`], [r.plane.cost_model.verdict === "not_computed" && "E7"], null),
    topic("recovery objectives", ["#531"], [`${pending} of ${r.recovery.length} data classes have no targets`], [pending && "E8"], null),
    topic("recovery fence", ["#755"], [`the control record is ${has("RECOVERY_CONTROL") ? "" : "not "}bound`], [!has("RECOVERY_CONTROL") && "E9"], null),
  ];
}

export function render(topics) {
  const filed = (e) => (!e ? "none filed" : e.ok ? "accepted" : `rejected: ${e.problems.slice(0, 5).join("; ")}${e.problems.length > 5 ? `; and ${e.problems.length - 5} more` : ""}`);
  return topics.map((t) => [
    `${t.state.padEnd(18)}${t.id} (${t.issues.join(", ")})`,
    ...t.facts.map((f) => `    ${f}`),
    ...(t.owner.length ? [`    owner decision: ${t.owner.join(", ")}`] : []),
    `    deployed evidence: ${filed(t.evidence)}`,
    ...(t.evidence?.over ?? []).map((o) => `    at or over a threshold: ${o.job} ${o.observed} ${o.value}, threshold ${o.threshold}`),
  ].join("\n")).join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = (k) => { const i = process.argv.indexOf(k); return i < 0 ? null : JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8")); };
  const b = file("--baseline");
  const topics = assess(loadRecords(), { baseline: b && (b.baseline ?? b), coverage: file("--coverage") });
  console.log(process.argv.includes("--json") ? JSON.stringify(topics, null, 2) : render(topics));
  if (topics.some((t) => t.state === "evidence_rejected")) process.exitCode = 1;
}
