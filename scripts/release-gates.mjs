#!/usr/bin/env node
// Release gate evaluator (#246), with the release-contract checks from #83.
//
// Deterministic and non-AI (#101): it reads one release-evidence bundle (JSON,
// schema "release-evidence/1") and emits a gate report (schema
// "release-gate-report/1"). It fetches nothing, calls no provider and writes
// nothing except the report to stdout. Report-only: the exit code is 1 when a
// gate blocks, but nothing wires it into CI or deploy yet. That placement
// belongs to #107 / session 03. The one blocking use is test/release-candidates.mjs
// (#554), which runs these evaluators over the modules on main inside `npm test`.
//
//   node scripts/release-gates.mjs bundle.json [--now ISO] [--pretty] [--candidate <sha>]
//   (--candidate emits the fail-closed release-gate-artifact/1, see candidateArtifact)
//
// Gate states (#246): pass | fail | not_applicable (only while the bundle says
// the gate's feature flag is off; a flag it does not state is an error) |
// waived (named role, reason, expiry, and the audit row that recorded it; an
// expired waiver fails) | error (evaluation error; blocks like fail).
//
// The six gates and their source-of-truth issues:
//   provenance          #112: every published snapshot item has evidence refs, model version, as-of
//   no_fabrication      #250, #119–#124: no usable value under timeout/error/malformed/...
//   top25_reconciliation #111: price × supply = capitalization with source and time, or a published exception
//   control_plane        #236: every mutating route audited; one complete audit row per mutation
//   workflows            #108, #116: discover→inspect→compare→export at desktop and 390px by keyboard
//   restore_rehearsal    #112, #244: restored outputs hash to the archived hash, off production
//
// Contract checks (#83), reported beside the gates and blocking the same way:
//   data_status         value objects follow the #119 vocabulary (STATUS_VERSION "1")
//   genuine_zero        an affirmative empty answer is observed_zero, never unavailable or null
//   freshness           a value's status agrees with its age and the dataset budget (#146)
//   withheld            a withheld score has value null, a non-usable status and a reason
//   export_reproducible the same snapshot input renders byte-identical exports; the hash matches
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUNDLE_SCHEMA = "release-evidence/1";
export const REPORT_SCHEMA = "release-gate-report/1";

// Pinned copy of the #119 vocabulary (worker/lib/data-status.js in #265,
// STATUS_VERSION "1"). test/release-contract.mjs compares the two once that
// module is on the branch, so the copy cannot drift silently.
export const STATUS_VERSION = "1";
export const STATUSES = Object.freeze([
  "observed", "observed_zero", "stale", "partial",
  "unavailable", "insufficient", "unpriced", "demo", "conflicting",
]);
export const USABLE = Object.freeze(["observed", "observed_zero", "stale", "partial"]);

export const GATES = Object.freeze([
  { key: "provenance",           flag: "risk_snapshots",  issue: "#112" },
  { key: "no_fabrication",       flag: null,              issue: "#250" },
  { key: "top25_reconciliation", flag: "top25_ranking",   issue: "#111" },
  { key: "control_plane",        flag: null,              issue: "#236" },
  { key: "workflows",            flag: "research_views",  issue: "#108" },
  { key: "restore_rehearsal",    flag: "risk_snapshots",  issue: "#244" },
]);
export const CONTRACTS = Object.freeze(["data_status", "genuine_zero", "freshness", "withheld", "export_reproducible"]);

// Provisional until product sets the waiver rule (#246: "product owns the
// waiver rule"). A waiver by any other role is rejected.
export const WAIVER_ROLES = Object.freeze(["release_manager", "designated_owner"]);

export const OUTAGE_CONDITIONS = Object.freeze(["timeout", "error", "empty", "malformed", "partial", "conflicting", "stale"]);
export const OUTAGE_PATHS = Object.freeze(["wallet", "protocol", "asset", "nft", "export"]);
export const WORKFLOW_STEPS = Object.freeze(["discover", "inspect", "compare", "export"]);
export const VIEWPORTS = Object.freeze(["desktop", "390"]);
export const DEGRADED_STATES = Object.freeze(["loading", "empty", "degraded"]);
// A workflow run names the engines it ran in, joined with "+". "none" is what
// the browser matrix writes when no engine ran; it is not an engine (#564).
export const WORKFLOW_ENGINES = Object.freeze(["chromium", "firefox", "webkit"]);

// ── helpers ────────────────────────────────────────────────────────────────
export function canonicalJson(v) {
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
  }
  if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("non-finite number in canonical JSON");
  return JSON.stringify(v);
}
export function sha256(s) { return createHash("sha256").update(s).digest("hex"); }
export function contentHash(v) { return "sha256:" + sha256(canonicalJson(v)); }

function isoMs(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
const nonEmpty = (s) => typeof s === "string" && s.trim().length > 0;
// Evidence cannot be dated after the evaluation. Five minutes allow for clock skew, as for a value's age.
const SKEW_MS = 5 * 60 * 1000;
const isFuture = (s, nowMs) => { const t = isoMs(s); return t !== null && t > nowMs + SKEW_MS; };

// Exact decimal arithmetic on strings or safe integers/finite numbers, so a
// capitalization reconciles without float rounding (#163).
function toDec(x) {
  const s = typeof x === "number" ? (Number.isFinite(x) ? String(x) : null) : x;
  if (typeof s !== "string" || !/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s)) return null;
  let [mant, exp] = s.toLowerCase().split("e");
  const neg = mant.startsWith("-"); if (neg) mant = mant.slice(1);
  const [i, f = ""] = mant.split(".");
  let scale = f.length - Number(exp || 0);
  let int = BigInt(i + f);
  if (scale < 0) { int *= 10n ** BigInt(-scale); scale = 0; }
  return { int: neg ? -int : int, scale };
}
function decEq(a, b) {
  const s = Math.max(a.scale, b.scale);
  return a.int * 10n ** BigInt(s - a.scale) === b.int * 10n ** BigInt(s - b.scale);
}
// price × supply, rounded half-up to the capitalization's own scale, must
// equal the capitalization exactly.
export function reconciles(price, supply, cap) {
  const p = toDec(price), q = toDec(supply), c = toDec(cap);
  if (!p || !q || !c) return false;
  const prod = { int: p.int * q.int, scale: p.scale + q.scale };
  if (prod.scale <= c.scale) return decEq(prod, c);
  const div = 10n ** BigInt(prod.scale - c.scale);
  const neg = prod.int < 0n;
  const abs = neg ? -prod.int : prod.int;
  let r = abs / div; if ((abs % div) * 2n >= div) r += 1n;
  return decEq({ int: neg ? -r : r, scale: c.scale }, c);
}

// ── contract checks on value objects ───────────────────────────────────────
/** Problems with one #119 value object, as strings ([] when it conforms). */
export function valueObjectProblems(v, where = "value") {
  const p = [];
  if (!v || typeof v !== "object") return [`${where}: not an object`];
  if (!STATUSES.includes(v.status)) return [`${where}: status ${JSON.stringify(v.status)} is outside vocabulary v${STATUS_VERSION}`];
  const usable = USABLE.includes(v.status);
  if (!usable && v.value !== null && v.value !== undefined) p.push(`${where}: status ${v.status} carries value ${JSON.stringify(v.value)} (must be null)`);
  if (!usable && !nonEmpty(v.reason)) p.push(`${where}: status ${v.status} has no reason`);
  if (v.status === "observed" || v.status === "observed_zero" || v.status === "stale") {
    if (isoMs(v.as_of) === null) p.push(`${where}: ${v.status} without a valid ISO as_of`);
    if (!nonEmpty(v.source)) p.push(`${where}: ${v.status} without a source`);
  }
  if (v.status === "observed_zero" && !isZeroLike(v.value)) p.push(`${where}: observed_zero with non-zero value ${JSON.stringify(v.value)}`);
  if (v.status === "partial" && !(typeof v.coverage === "number" && v.coverage >= 0 && v.coverage < 1)) {
    p.push(`${where}: partial without coverage in [0, 1)`);
  }
  return p;
}
function isZeroLike(x) {
  return x === 0 || x === "0" || (Array.isArray(x) && x.length === 0) || (typeof x === "string" && /^0(\.0+)?$/.test(x));
}

/** Freshness: status must agree with age against the budget (#146 semantics). */
export function freshnessProblems(v, budget, nowMs, where = "value") {
  const p = [];
  if (!budget || !(budget.stale_after_ms > 0) || !(budget.withhold_after_ms > budget.stale_after_ms)) {
    return [`${where}: no valid budget (budget-unset)`];
  }
  const usable = USABLE.includes(v.status);
  const at = isoMs(v.as_of);
  if (at === null) {
    if (usable) p.push(`${where}: usable status ${v.status} with no as_of (unknown-age must be withheld)`);
    return p;
  }
  const age = nowMs - at;
  if (age < -SKEW_MS) { if (usable) p.push(`${where}: as_of in the future but status ${v.status} (invalid-age must be withheld)`); return p; }
  if (age >= budget.withhold_after_ms) { if (usable) p.push(`${where}: age ${fmtAge(age)} ≥ withhold ${fmtAge(budget.withhold_after_ms)} but status ${v.status}`); }
  // The stale budget is inclusive (#759): at exactly stale_after a value is still fresh.
  else if (age > budget.stale_after_ms) { if (v.status === "observed" || v.status === "observed_zero") p.push(`${where}: age ${fmtAge(age)} > stale ${fmtAge(budget.stale_after_ms)} but labelled ${v.status}`); }
  else if (v.status === "stale") p.push(`${where}: labelled stale at age ${fmtAge(age)} ≤ stale ${fmtAge(budget.stale_after_ms)}`);
  return p;
}
function fmtAge(ms) {
  const h = ms / 3600000;
  return h >= 48 ? `${(h / 24).toFixed(1)}d` : h >= 1 ? `${h.toFixed(1)}h` : `${Math.round(ms / 60000)}m`;
}

// ── gates ──────────────────────────────────────────────────────────────────
const evaluators = {
  provenance(e, nowMs) {
    const f = [];
    const snaps = e.snapshots;
    if (!Array.isArray(snaps) || !snaps.length) return ["no published snapshots in the evidence"];
    for (const s of snaps) {
      const id = s.id ?? "(no id)";
      if (!nonEmpty(s.model_version)) f.push(`snapshot ${id}: no model_version`);
      if (isoMs(s.as_of) === null) f.push(`snapshot ${id}: no valid as_of`);
      if (isFuture(s.as_of, nowMs)) f.push(`snapshot ${id}: as_of ${s.as_of} is after the evaluation`);
      const snapRefs = Array.isArray(s.evidence_refs) ? s.evidence_refs.filter(nonEmpty) : [];
      for (const [i, it] of (s.items || []).entries()) {
        const w = `snapshot ${id} item ${it.subject ?? i}`;
        const refs = Array.isArray(it.evidence_refs) ? it.evidence_refs.filter(nonEmpty) : snapRefs;
        if (it.value !== null && it.value !== undefined && !refs.length) f.push(`${w}: published value without evidence references`);
        if (it.value != null && it.status !== undefined && !USABLE.includes(it.status)) f.push(`${w}: status ${it.status} carries value ${JSON.stringify(it.value)}`);
        if (it.value === null || it.value === undefined) {
          if (USABLE.includes(it.status)) f.push(`${w}: withheld value with usable status ${it.status}`);
          if (!nonEmpty(it.reason)) f.push(`${w}: withheld without a reason`);
        }
      }
      if (!(s.items || []).length) f.push(`snapshot ${id}: no items`);
    }
    return f;
  },

  no_fabrication(e, nowMs) {
    const f = [];
    const cases = e.cases;
    if (!Array.isArray(cases) || !cases.length) return ["no outage cases in the evidence"];
    for (const c of cases) {
      const w = `${c.path}/${c.condition}`;
      if (!OUTAGE_PATHS.includes(c.path) || !OUTAGE_CONDITIONS.includes(c.condition)) { f.push(`${w}: unknown path or condition`); continue; }
      const o = c.output || {};
      const st = o.status;
      if (["timeout", "error", "malformed"].includes(c.condition)) {
        if (USABLE.includes(st) || st === undefined) f.push(`${w}: an unreadable source produced status ${st ?? "(none)"}`);
        if (o.value != null) f.push(`${w}: an unreadable source produced value ${JSON.stringify(o.value)}`);
        if (o.score != null) f.push(`${w}: an unreadable source produced score ${o.score}`);
        if (Array.isArray(o.rows) && o.rows.some((r) => r.value != null || r.value_usd != null)) f.push(`${w}: an unreadable source produced valued rows`);
        if (o.cached === true) f.push(`${w}: an unreadable answer was cached`);
      } else if (c.condition === "empty") {
        if (st !== "observed_zero" && st !== "insufficient") f.push(`${w}: a verified-empty answer is ${st}, not observed_zero/insufficient`);
        if (o.score != null && st === "insufficient") f.push(`${w}: score ${o.score} beside insufficient`);
        if (Array.isArray(o.rows) && o.rows.length) f.push(`${w}: a verified-empty answer produced ${o.rows.length} row(s)`);
      } else if (c.condition === "partial") {
        if (!["partial", "insufficient", "unavailable"].includes(st)) f.push(`${w}: a partial answer is labelled ${st}`);
        if (st === "partial" && !(o.coverage >= 0 && o.coverage < 1)) f.push(`${w}: partial without coverage < 1`);
      } else if (c.condition === "conflicting") {
        if (!["conflicting", "partial", "insufficient"].includes(st)) f.push(`${w}: a conflicting answer is labelled ${st}`);
      } else if (c.condition === "stale") {
        if (st === "observed" || st === "observed_zero") f.push(`${w}: a stale answer is labelled ${st}`);
        if (st === "stale" && isoMs(o.as_of) === null) f.push(`${w}: stale without its as_of`);
      }
      const unreadable = ["timeout", "error", "malformed"].includes(c.condition);
      if (st === undefined && !unreadable) f.push(`${w}: the output has no status`);
      if (st !== undefined && !USABLE.includes(st) && o.score != null && !unreadable && c.condition !== "empty") f.push(`${w}: score ${o.score} beside ${st}`);
      // A suite with its own pinned clock states it per case; without one the bundle's clock applies.
      const at = c.evaluated_at === undefined ? nowMs : isoMs(c.evaluated_at);
      if (at === null) f.push(`${w}: the evaluation time ${JSON.stringify(c.evaluated_at)} cannot be read`);
      else if (isFuture(o.as_of, at)) f.push(`${w}: as_of ${o.as_of} is after the evaluation`);
      if (o.status !== undefined) for (const p of valueObjectProblems(o, w)) f.push(p);
    }
    return f;
  },

  top25_reconciliation(e, nowMs) {
    const f = [];
    const rows = e.rows;
    if (!Array.isArray(rows) || !rows.length) return ["no ranking rows in the evidence"];
    if (rows.length > 25) f.push(`${rows.length} rows; the gate covers the top 25`);
    // Fewer rows are complete only when the evidence says that no more assets were eligible.
    if (rows.length < 25 && e.eligible_rows !== rows.length) f.push(`${rows.length} rows; fewer than 25 need eligible_rows to state that number (got ${JSON.stringify(e.eligible_rows) ?? "none"})`);
    const ids = rows.map((r) => r.asset_id);
    if (!ids.every(nonEmpty)) f.push("a row does not name its asset");
    for (const id of new Set(ids.filter((x, i) => nonEmpty(x) && ids.indexOf(x) !== i))) f.push(`${id} is ranked more than once`);
    const ranks = rows.map((r) => r.rank).sort((a, b) => a - b);
    ranks.forEach((r, i) => { if (r !== i + 1) f.push(`ranks not contiguous from 1: position ${i + 1} holds rank ${r}`); });
    for (const r of rows) {
      const w = `rank ${r.rank} ${r.asset_id ?? ""}`.trim();
      if (r.exception) {
        if (!nonEmpty(r.exception.reason) || r.exception.published !== true) f.push(`${w}: exception without a published reason`);
        if (r.capitalization?.value != null) f.push(`${w}: excepted row still shows a capitalization`);
        continue;
      }
      const cap = r.capitalization || {};
      const pr = cap.price || {}, sp = cap.supply || {};
      for (const [n, x] of [["price", pr], ["supply", sp]]) {
        if (!nonEmpty(x.source)) f.push(`${w}: ${n} without a source`);
        if (isoMs(x.as_of) === null) f.push(`${w}: ${n} without a valid as_of`);
        if (isFuture(x.as_of, nowMs)) f.push(`${w}: ${n} as_of ${x.as_of} is after the evaluation`);
        if (toDec(x.value) && toDec(x.value).int < 0n) f.push(`${w}: ${n} ${x.value} is below zero`);
      }
      if (!reconciles(pr.value, sp.value, cap.value)) f.push(`${w}: price ${pr.value} × supply ${sp.value} ≠ capitalization ${cap.value}`);
    }
    return f;
  },

  control_plane(e, nowMs) {
    const f = [];
    const routes = e.routes, muts = e.mutations;
    if (!Array.isArray(routes) || !routes.length) return ["no route inventory in the evidence"];
    for (const r of routes) {
      if (typeof r.mutating !== "boolean") f.push(`${r.method} ${r.path}: the inventory does not say whether the route changes anything`);
      if (r.mutating && !r.audited) f.push(`${r.method} ${r.path}: mutating route with no audit write`);
    }
    const mutating = new Set(routes.filter((r) => r.mutating).map((r) => `${r.method} ${r.path}`));
    if (!Array.isArray(muts)) f.push("no list of mutations in the release window (an empty list says there were none)");
    for (const m of Array.isArray(muts) ? muts : []) {
      const w = `mutation ${m.id} (${m.route})`;
      if (!mutating.has(m.route)) f.push(`${w}: route missing from the inventory`);
      const rows = m.audit_rows || [];
      if (rows.length !== 1) { f.push(`${w}: ${rows.length} audit rows (exactly one required)`); continue; }
      const a = rows[0];
      for (const k of ["actor", "scope", "reason"]) if (!nonEmpty(a[k])) f.push(`${w}: audit row without ${k}`);
      for (const k of ["before", "after"]) if (!(k in a)) f.push(`${w}: audit row without ${k}`);
      if (isoMs(a.at) === null) f.push(`${w}: audit row without a valid timestamp`);
      if (isFuture(a.at, nowMs)) f.push(`${w}: audit row dated after the evaluation`);
      if (m.committed === true && a.committed === false) f.push(`${w}: change committed but its audit row was not`);
    }
    return f;
  },

  workflows(e) {
    const f = [];
    const runs = e.runs;
    if (!Array.isArray(runs) || !runs.length) return ["no workflow runs in the evidence"];
    for (const vp of VIEWPORTS) {
      const at = runs.filter((r) => r.viewport === vp && r.input === "keyboard");
      if (!at.length) { f.push(`no keyboard run at ${vp}`); continue; }
      // Every run counts: no retry tolerance is set, so a passing run does not hide a failing one.
      for (const run of at) {
        for (const step of WORKFLOW_STEPS) {
          const s = (run.steps || []).find((x) => x.name === step);
          if (!s) f.push(`${vp}: step ${step} not exercised`);
          else if (s.reached !== true) f.push(`${vp}: step ${step} unreachable${s.note ? ` (${s.note})` : ""}`);
        }
        for (const st of DEGRADED_STATES) {
          if (!(run.states_covered || []).includes(st)) f.push(`${vp}: ${st} state not exercised`);
        }
      }
    }
    if (runs.some((r) => !nonEmpty(r.engine))) f.push("a run does not name its browser engine");
    for (const r of runs) {
      if (!nonEmpty(r.engine)) continue;
      const unknown = r.engine.split("+").filter((x) => !WORKFLOW_ENGINES.includes(x));
      if (unknown.length) f.push(`${r.viewport}: ${JSON.stringify(r.engine)} is not a browser engine (${WORKFLOW_ENGINES.join(", ")})`);
    }
    return f;
  },

  restore_rehearsal(e, nowMs) {
    const f = [];
    const rs = e.rehearsals;
    if (!Array.isArray(rs) || !rs.length) return ["no restore rehearsal recorded"];
    let good = 0;
    for (const r of rs) {
      const w = `rehearsal ${r.model_version}/${r.snapshot_id}`;
      const local = [];
      if (r.environment === "production" || !nonEmpty(r.environment)) local.push(`${w}: must run off production (got ${r.environment ?? "none"})`);
      const at = isoMs(r.rehearsed_at);
      if (at === null) local.push(`${w}: undated`);
      else if (at > nowMs) local.push(`${w}: dated in the future`);
      if (!/^sha256:[0-9a-f]{64}$/.test(r.archived_hash || "")) local.push(`${w}: archived_hash is not sha256:<hex>`);
      if (r.restored_outputs === undefined) local.push(`${w}: restored outputs not attached; a claimed hash is not evidence`);
      else {
        const got = contentHash(r.restored_outputs);
        if (got !== r.archived_hash) local.push(`${w}: restored outputs hash to ${got.slice(0, 19)}…, archived ${String(r.archived_hash).slice(0, 19)}…`);
        if (r.restored_hash && r.restored_hash !== got) local.push(`${w}: recorded restored_hash does not match the attached outputs`);
      }
      if (!local.length) good++;
      f.push(...local);
    }
    return good ? f : f.length ? f : ["no passing rehearsal"];
  },
};

/** The withheld contract on its own, for self-tests (#554). */
export function withheldProblems(cases) { return contractEvaluators.withheld({ cases }); }

// Where each contract keeps what it checks. A contract with nothing to check has proved nothing.
const CONTRACT_LIST = Object.freeze({ data_status: "values", genuine_zero: "cases", freshness: "cases", withheld: "cases", export_reproducible: "exports" });

const contractEvaluators = {
  data_status(c) {
    const f = [];
    for (const [i, v] of (c.values || []).entries()) f.push(...valueObjectProblems(v, v.label || `values[${i}]`));
    return f;
  },
  genuine_zero(c) {
    const f = [];
    for (const x of c.cases || []) {
      const w = x.label || x.path;
      if (x.upstream === "verified_empty") {
        if (x.output?.status !== "observed_zero") f.push(`${w}: a verified-empty upstream answer became ${x.output?.status}`);
        if (!isZeroLike(x.output?.value)) f.push(`${w}: a verified-empty upstream answer has value ${JSON.stringify(x.output?.value)}`);
      } else if (x.upstream === "unreadable") {
        if (x.output?.status === "observed_zero" || isZeroLike(x.output?.value)) f.push(`${w}: an unreadable upstream was reported as zero`);
      } else f.push(`${w}: upstream must be verified_empty or unreadable`);
    }
    return f;
  },
  freshness(c, nowMs) {
    const f = [];
    for (const x of c.cases || []) f.push(...freshnessProblems(x.output, c.budgets?.[x.dataset], nowMs, `${x.label || x.dataset}`));
    return f;
  },
  withheld(c) {
    const f = [];
    for (const x of c.cases || []) {
      const w = x.label || "case";
      const o = x.output || {};
      if (o.score !== null) f.push(`${w}: withheld score is ${JSON.stringify(o.score)} (must be null)`);
      // #119 rule 3 (#554): a partially assessed rating with no overall number is
      // `partial` and must state its coverage in [0, 1). Any other usable status fails.
      const partialWithCoverage = o.status === "partial" && typeof o.coverage === "number" && o.coverage >= 0 && o.coverage < 1;
      if (o.status === "partial" && !partialWithCoverage) f.push(`${w}: withheld as partial without coverage in [0, 1)`);
      else if (!partialWithCoverage && (USABLE.includes(o.status) || !STATUSES.includes(o.status))) f.push(`${w}: withheld with status ${o.status}`);
      if (!nonEmpty(o.reason)) f.push(`${w}: withheld without a reason`);
      for (const k of ["grade", "band", "tier"]) if (o[k] != null) f.push(`${w}: withheld score still shows ${k} ${o[k]}`);
      if (o.stored === true) f.push(`${w}: withheld score was stored as a row`);
    }
    return f;
  },
  export_reproducible(c) {
    const f = [];
    for (const x of c.exports || []) {
      const w = x.label || "export";
      const want = contentHash(x.snapshot);
      if (x.snapshot_hash !== want) f.push(`${w}: snapshot_hash ${String(x.snapshot_hash).slice(0, 19)}… does not match its content (${want.slice(0, 19)}…)`);
      for (const [fmt, pair] of Object.entries(x.renderings || {})) {
        if (!Array.isArray(pair) || pair.length < 2) { f.push(`${w}: ${fmt} needs two independent renderings`); continue; }
        if (!pair.every((r) => r === pair[0])) f.push(`${w}: ${fmt} renderings of the same snapshot differ`);
      }
      if (x.renderings?.json) {
        try {
          if (canonicalJson(JSON.parse(x.renderings.json[0])) !== canonicalJson(x.snapshot)) f.push(`${w}: JSON export differs from its snapshot`);
        } catch { f.push(`${w}: JSON export does not parse`); }
      }
    }
    return f;
  },
};

// ── report ─────────────────────────────────────────────────────────────────
// The waiver's audit row, from bundle.waiver_audit: a reference alone proves
// nothing. The row must record this waiver, for this gate, with the same terms.
export const waiverScope = (gate) => `release_gate:${gate}`;
function waiverAuditProblems(w, audit, nowMs) {
  if (!nonEmpty(w.audit_ref)) return ["not written to the audit log"];
  const rows = (Array.isArray(audit) ? audit : []).filter((r) => r?.id === w.audit_ref);
  if (rows.length !== 1) return [`audit row ${w.audit_ref}: ${rows.length} found (exactly one required)`];
  const a = rows[0], bad = [];
  if (a.committed !== true) bad.push("was not committed");
  if (a.scope !== waiverScope(w.gate)) bad.push(`is for ${a.scope ?? "(no scope)"}`);
  for (const k of ["actor", "reason"]) if (a[k] !== w[k]) bad.push(`records a different ${k}`);
  for (const k of ["role", "expires_at"]) if (a.after?.[k] !== w[k]) bad.push(`records a different ${k}`);
  const at = isoMs(a.at);
  if (at === null) bad.push("has no valid timestamp");
  else if (at > nowMs) bad.push("is dated after the evaluation");
  return bad.map((b) => `audit row ${w.audit_ref} ${b}`);
}

function applyWaiver(key, waivers, audit, nowMs) {
  const ws = (waivers || []).filter((w) => w.gate === key);
  if (!ws.length) return { status: "fail" };
  const notes = [];
  for (const w of ws) {
    const bad = [];
    if (!WAIVER_ROLES.includes(w.role)) bad.push(`role ${w.role ?? "(none)"} may not waive`);
    if (!nonEmpty(w.actor)) bad.push("no named actor");
    if (!nonEmpty(w.reason)) bad.push("no reason");
    bad.push(...waiverAuditProblems(w, audit, nowMs));
    const exp = isoMs(w.expires_at);
    if (exp === null) bad.push("no expiry");
    else if (exp <= nowMs) bad.push(`expired ${w.expires_at}`);
    if (!bad.length) return { status: "waived", waiver: w };
    notes.push(`waiver by ${w.actor ?? "?"} rejected: ${bad.join(", ")}`);
  }
  return { status: "fail", waiver_notes: notes };
}

export function evaluate(bundle, { now } = {}) {
  const nowMs = isoMs(now ?? bundle?.evaluated_at ?? "") ?? NaN;
  const report = {
    schema: REPORT_SCHEMA,
    candidate: bundle?.candidate ?? null,
    evaluated_at: Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null,
    status_version: STATUS_VERSION,
    gates: {},
    contracts: {},
    blocking: [],
  };
  if (!bundle || bundle.schema !== BUNDLE_SCHEMA || !Number.isFinite(nowMs)) {
    report.error = !bundle || bundle.schema !== BUNDLE_SCHEMA
      ? `bundle schema must be ${BUNDLE_SCHEMA}` : "no valid evaluation time (bundle.evaluated_at or --now)";
    report.blocking.push("bundle");
    report.result = "fail";
    return report;
  }
  const flags = bundle.flags || {};
  for (const g of GATES) {
    const ev = bundle.gates?.[g.key];
    let out;
    if (g.flag && typeof flags[g.flag] !== "boolean") {
      out = { status: "error", failures: [`the bundle does not say whether feature flag ${g.flag} is on or off`], source: g.issue };
    } else if (g.flag && flags[g.flag] === false) {
      out = { status: "not_applicable", reason: `feature flag ${g.flag} is off`, source: g.issue };
    } else if (ev === undefined || ev === null) {
      out = { status: "error", failures: [g.flag ? `flag ${g.flag} is on but no evidence was supplied` : "no evidence supplied"], source: g.issue };
    } else {
      try {
        const failures = evaluators[g.key](ev, nowMs);
        out = failures.length
          ? { ...applyWaiver(g.key, bundle.waivers, bundle.waiver_audit, nowMs), failures, source: g.issue }
          : { status: "pass", source: g.issue };
      } catch (err) {
        out = { status: "error", failures: [`evaluator threw: ${err.message}`], source: g.issue };
      }
    }
    report.gates[g.key] = out;
    if (out.status === "fail" || out.status === "error") report.blocking.push(g.key);
  }
  for (const k of CONTRACTS) {
    const c = bundle.contracts?.[k];
    if (c === undefined) { report.contracts[k] = { status: "not_supplied" }; continue; }
    try {
      const list = c?.[CONTRACT_LIST[k]];
      const failures = Array.isArray(list) && list.length ? contractEvaluators[k](c, nowMs) : [`no ${CONTRACT_LIST[k]} in the evidence`];
      report.contracts[k] = failures.length ? { status: "fail", failures } : { status: "pass" };
    } catch (err) {
      report.contracts[k] = { status: "error", failures: [`evaluator threw: ${err.message}`] };
    }
    if (report.contracts[k].status === "fail" || report.contracts[k].status === "error") report.blocking.push(`contract:${k}`);
  }
  report.result = report.blocking.length ? "fail" : "pass";
  return report;
}

// ── candidate artifact (#246 task: applicability, cost, freshness, waivers) ─
// A gate report for ONE candidate commit, for S02 (evidence) and S03 (where
// it runs). Fail-closed on top of evaluate():
//   - the bundle must name the candidate commit it was produced from;
//   - "not_applicable" counts only when the bundle names where its flags came
//     from (flags_source), else it is an evaluation error;
//   - a pass or waiver on evidence older than the gate's max age, or on
//     undated or future-dated evidence (collected_at), is an evaluation error;
//   - outage conditions and paths nobody tried must be named with a reason;
//   - a contract with no evidence blocks;
//   - anything that is not pass, waived or declared not_applicable blocks.
// Cost figures are measured locally from repeated runs (runs stated); null
// means not measured yet, never zero. Tolerances for gates 5–6 stay unset
// until a baseline exists (#246 calibration rule).
// `producer` is the script that writes the gate's evidence, or null when none
// exists yet; `producer_issue` is the issue that owns the evidence. A gate with
// no producer says so in the artifact, so a missing one is never silent.
export const ARTIFACT_SCHEMA = "release-gate-artifact/1";
export const GATE_POLICY = Object.freeze({
  provenance:           { producer: null, producer_issue: "#112", stage: "pre-merge",  calibration: "exact (100%)", max_evidence_age_h: 24,   cost: { median_s: null, runs: 0, note: "no snapshot producer on main yet" } },
  no_fabrication:       { producer: "scripts/candidate-gates.mjs", producer_issue: "#246", stage: "pre-merge",  calibration: "exact (zero)", max_evidence_age_h: 24,   cost: { median_s: 0.58, runs: 3, note: "node test/release-candidates.mjs, 6 producers / 153 cases, 2026-12-14; test/causal-outage.mjs adds about 1 s" } },
  top25_reconciliation: { producer: null, producer_issue: "#111", stage: "pre-merge",  calibration: "exact (100%)", max_evidence_age_h: 24,   cost: { median_s: null, runs: 0, note: "no top-25 producer feeds the gate yet (first-cohort suite is synthetic)" } },
  control_plane:        { producer: null, producer_issue: "#236", stage: "pre-deploy", calibration: "exact (zero)", max_evidence_age_h: 24,   cost: { median_s: null, runs: 0, note: "route inventory from S12 not yet emitted as gate evidence" } },
  workflows:            { producer: "test/acceptance/browser-matrix.cjs", producer_issue: "#222", stage: "pre-deploy", calibration: "tolerance unset until baseline", max_evidence_age_h: 72, cost: { median_s: null, runs: 0, note: "browser journey evidence (S05/S11/S14) not yet emitted as gate evidence" } },
  restore_rehearsal:    { producer: null, producer_issue: "#244", stage: "periodic",   calibration: "frequency unset until baseline", max_evidence_age_h: 2160, cost: { median_s: null, runs: 0, note: "fixture rank-snapshot replay exists (scripts/replay-rank-snapshot.mjs); no model+snapshot restore yet" } },
});

// One good outage case proves one condition. A candidate shows every condition
// and every path at least once, or names what was not tried and why.
function outageGaps(e) {
  const cases = Array.isArray(e?.cases) ? e.cases : [], untried = Array.isArray(e?.not_covered) ? e.not_covered : [];
  return [["condition", OUTAGE_CONDITIONS], ["path", OUTAGE_PATHS]].flatMap(([k, all]) => all
    .filter((x) => !cases.some((c) => c?.[k] === x) && !untried.some((u) => u?.[k] === x && nonEmpty(u.reason)))
    .map((x) => `${k} ${x}: no outage case, and not_covered does not say why`));
}

// `now` is the wall clock that evidence age is measured against; the gates
// and contracts themselves are evaluated at the bundle's own evaluated_at, so
// synthetic fixtures with a pinned clock keep their meaning.
export function candidateArtifact(bundle, { now, commit } = {}) {
  const report = evaluate(bundle);
  const nowMs = isoMs(now ?? report.evaluated_at ?? "") ?? NaN;
  const blocking = new Set(report.blocking);
  const art = { schema: ARTIFACT_SCHEMA, candidate_commit: commit ?? null, evaluated_at: Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null, fixture_clock: report.evaluated_at,
    flags_source: bundle?.flags_source ?? null, gates: {}, contracts: report.contracts, notes: [] };
  // Without a clock no age and no expiry can be checked, and a comparison that cannot be made is not a pass.
  if (!Number.isFinite(nowMs)) { blocking.add("clock"); art.notes.push(`the evaluation time ${JSON.stringify(now ?? report.evaluated_at)} cannot be read`); }
  if (!/^[0-9a-f]{7,40}$/.test(commit || "")) { blocking.add("candidate"); art.notes.push("no candidate commit given (--candidate <sha>)"); }
  else if (bundle?.candidate?.sha !== commit) { blocking.add("candidate"); art.notes.push(`bundle was produced for ${bundle?.candidate?.sha ?? "(no sha)"}, not ${commit}`); }
  for (const g of GATES) {
    const pol = GATE_POLICY[g.key];
    const out = { ...report.gates[g.key], producer: pol.producer, producer_issue: pol.producer_issue, stage: pol.stage, calibration: pol.calibration, cost: pol.cost, max_evidence_age_h: pol.max_evidence_age_h };
    if (out.status === "not_applicable" && !nonEmpty(bundle?.flags_source)) {
      out.status = "error"; out.failures = [`${out.reason}, but the bundle does not say where its flags came from (flags_source)`];
    }
    if (out.status === "pass" || out.status === "waived") {
      const at = isoMs(bundle?.gates?.[g.key]?.collected_at ?? "");
      if (at === null) { out.status = "error"; out.failures = ["evidence is undated (collected_at)"]; }
      else if (at > nowMs + SKEW_MS) { out.status = "error"; out.failures = [`evidence is dated ${bundle.gates[g.key].collected_at}, after the evaluation`]; }
      else if (nowMs - at > pol.max_evidence_age_h * 3600e3) { out.status = "error"; out.failures = [`evidence collected ${bundle.gates[g.key].collected_at} is older than ${pol.max_evidence_age_h}h`]; }
    }
    // evaluate() read the waiver at the bundle's own time; it must still hold now.
    if (out.status === "waived" && !(isoMs(out.waiver.expires_at) > nowMs)) { out.status = "error"; out.failures = [...(out.failures || []), `the waiver expired at ${out.waiver.expires_at}`]; }
    if (g.key === "no_fabrication" && out.status === "pass") {
      const ahead = bundle.gates.no_fabrication.cases.filter((c) => c.evaluated_at !== undefined && isoMs(c.evaluated_at) > nowMs + SKEW_MS);
      const gaps = [...outageGaps(bundle.gates.no_fabrication), ...ahead.map((c) => `${c.path}/${c.condition}: evaluated at ${c.evaluated_at}, after the evaluation`)];
      if (gaps.length) { out.status = "error"; out.failures = gaps; }
      else if (bundle.gates.no_fabrication.not_covered?.length) out.not_covered = bundle.gates.no_fabrication.not_covered;
    }
    if (out.status === "fail" || out.status === "error") blocking.add(g.key);
    if (pol.producer === null) art.notes.push(`${g.key}: no evidence producer yet (${pol.producer_issue})`);
    art.gates[g.key] = out;
  }
  for (const [k, c] of Object.entries(report.contracts)) if (c.status === "not_supplied") { blocking.add(`contract:${k}`); art.notes.push(`contract ${k}: no evidence supplied`); }
  if (report.error) art.notes.push(report.error);
  art.blocking = [...blocking];
  art.result = art.blocking.length ? "fail" : "pass";
  return art;
}

// ── CLI ────────────────────────────────────────────────────────────────────
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const file = args.find((a, i) => !a.startsWith("--") && !["--now", "--candidate"].includes(args[i - 1]));
  const ni = args.indexOf("--now");
  if (!file) { console.error("usage: node scripts/release-gates.mjs bundle.json [--now ISO] [--pretty] [--candidate <sha>]"); process.exit(2); }
  let bundle;
  try { bundle = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { console.error(`cannot read ${file}: ${e.message}`); process.exit(2); }
  const ci = args.indexOf("--candidate");
  const report = ci >= 0
    ? candidateArtifact(bundle, { now: ni >= 0 ? args[ni + 1] : undefined, commit: args[ci + 1] })
    : evaluate(bundle, { now: ni >= 0 ? args[ni + 1] : undefined });
  console.log(JSON.stringify(report, null, args.includes("--pretty") ? 2 : 0));
  process.exitCode = report.result === "pass" ? 0 : 1;
}
