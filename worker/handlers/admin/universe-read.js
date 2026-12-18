/* DeFiScoring – Admin: read-only universe, coverage, licences and freshness (#241)
 *
 *   GET /api/admin/universe     universe.read   four sections, each read on its own
 *
 * Read-only by owner decision (#244: the console has no live controls). This
 * module has no write path: it issues SELECTs only and calls library reads.
 * Any other method is refused with 405 before anything is read.
 *
 * Sections and where each value comes from (nothing is computed here that a
 * library already computes):
 *   universe   lib/inclusion.js inclusionQueue() and policyAt(); pending
 *              corrections counted from correction_requests/correction_actions.
 *   coverage   coverage_metrics rows of the latest published snapshot per
 *              cohort (lib/coverage.js coverageSeries), mapped field for field
 *              as GET /api/v1/coverage maps them, beside the snapshot header
 *              totals and the previous published snapshot for the trend.
 *   licences   providers.licence_id. The #195 licence register has no store,
 *              so no basis can be resolved; the section says so.
 *   freshness  lib/freshness.js freshnessReport(), the one evaluation the
 *              source monitor's stale check also uses. As-of times come from
 *              the last successful job_runs row of the dataset's owner job
 *              (lib/job-lag.js publicDataAsOf) and only where the owner job
 *              is a catalogued job; otherwise as_of is null and the row
 *              reads unknown.
 *
 * An unknown count is null, never 0. A section that cannot be read is
 * { status: "unavailable" } and carries no server text.
 *
 * Contract: docs/data-contracts/admin-universe-view.md. Route wiring in
 * worker/index.js is requested through #200 (S03).
 */

import { requirePermission } from "../../lib/admin.js";
import { inclusionQueue, policyAt, POLICY_URL } from "../../lib/inclusion.js";
import { coverageSeries, WORDING, COVERAGE_RULES_VERSION, ALL_CHAINS } from "../../lib/coverage.js";
import { freshnessReport, DATASETS, FRESHNESS_REGISTRY_VERSION } from "../../lib/freshness.js";
import { publicDataAsOf, JOB_CATALOG } from "../../lib/job-lag.js";

export const ADMIN_UNIVERSE_CONTRACT = "1.0.0";
export const READ_ACTION = "universe.read";

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
}

/** GET only, then the permission check. Returns null to proceed, or a Response. */
export async function readOnlyGate(request, env, action) {
  if (request.method !== "GET") return json({ success: false, error: "method_not_allowed" }, 405, { allow: "GET" });
  const auth = await requirePermission(request, env, action);
  return auth instanceof Response ? auth : null;
}

async function section(fn) {
  try { return await fn(); } catch { return { status: "unavailable" }; }
}

// ---- 1. universe ---------------------------------------------------------------

const OPEN_CORRECTION_STATES = ["received", "needs-evidence", "under-review"];

async function pendingCorrections(db) {
  // Latest action per request; a request with no action yet is open (received).
  const r = await db.prepare(
    `SELECT COUNT(*) AS n FROM correction_requests q
      WHERE q.duplicate_of IS NULL
        AND COALESCE((SELECT a.state FROM correction_actions a WHERE a.request_id = q.request_id ORDER BY a.action_id DESC LIMIT 1), 'received')
            IN (${OPEN_CORRECTION_STATES.map(() => "?").join(",")})`,
  ).bind(...OPEN_CORRECTION_STATES).first();
  return r ? r.n : null;
}

export async function universeSection(db, now) {
  const q = await inclusionQueue(db);
  if (q.status === "unavailable") return { status: "unavailable" };
  const policy = policyAt(now);
  let corrections = null;
  try { corrections = await pendingCorrections(db); } catch { corrections = null; }
  return {
    status: q.counts.catalogued ? "populated" : "empty",
    policy_version: policy ? policy.version : null,
    policy_url: POLICY_URL,
    counts: q.counts,
    queue: q.rows.map((r) => ({
      subject_type: r.subject_type, subject_id: r.subject_id, decision: r.decision, reasons: r.reasons,
      class: r.class, chains: r.chains, decided_at: r.decided_at, decided_by_kind: r.decided_by_kind,
      review_by: r.review_by, override_expires_at: r.override_expires_at,
    })),
    pending_corrections: corrections,
  };
}

// ---- 2. coverage ---------------------------------------------------------------

/** The GET /api/v1/coverage data mapping (worker/handlers/v1/coverage.js), field for field. */
export function coverageRowOut(r) {
  return {
    snapshot_id: r.snapshot_id, cohort: r.cohort_id, snapshot_at: r.snapshot_at, chain: r.chain, metric: r.metric,
    status: r.status, numerator: r.numerator, denominator: r.denominator, ratio: r.ratio, reason: r.reason,
    reference: r.metric === "cap_weighted" ? { source: r.reference_source, as_of: r.reference_as_of, licence: r.reference_licence } : null,
    remainder: r.remainder, rules_version: r.rules_version, wording: WORDING[r.metric],
  };
}

const HEADER_COLS = "snapshot_id, cohort_id, revision, snapshot_at, published_at, status, n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending, inclusion_policy_version";

async function cohortCoverage(db, cohort) {
  const snaps = (await db.prepare(
    `SELECT ${HEADER_COLS} FROM rank_snapshots WHERE cohort_id = ? AND status = 'published' ORDER BY snapshot_at DESC, revision DESC LIMIT 2`,
  ).bind(cohort).all()).results || [];
  const [cur, prev] = snaps;
  const rows = (await coverageSeries(db, { snapshotId: cur.snapshot_id })).map(coverageRowOut);
  const prevRows = prev ? (await coverageSeries(db, { snapshotId: prev.snapshot_id })).map(coverageRowOut) : [];
  const withheld = (await db.prepare(
    `SELECT reason, COUNT(*) AS n FROM rank_snapshot_rows WHERE snapshot_id = ? AND row_status = 'withheld' GROUP BY reason ORDER BY reason`,
  ).bind(cur.snapshot_id).all()).results || [];
  const trend = rows.filter((r) => r.chain === ALL_CHAINS).map((r) => {
    const p = prevRows.find((x) => x.chain === r.chain && x.metric === r.metric);
    return { metric: r.metric, ratio: r.ratio, previous_ratio: p ? p.ratio : null, previous_snapshot_id: prev ? prev.snapshot_id : null };
  });
  const header = { ...cur };
  return {
    cohort, status: rows.length ? "populated" : "empty",
    snapshot: header,
    rows,
    withheld: withheld.map((w) => ({ reason: w.reason, count: w.n })),
    trend,
  };
}

export async function coverageSection(db) {
  const cohorts = ((await db.prepare(
    "SELECT DISTINCT cohort_id FROM rank_snapshots WHERE status = 'published' ORDER BY cohort_id",
  ).all()).results || []).map((r) => r.cohort_id);
  if (!cohorts.length) return { status: "none_yet", rules_version: COVERAGE_RULES_VERSION, cohorts: [] };
  const out = [];
  for (const c of cohorts) {
    try { out.push(await cohortCoverage(db, c)); } catch { out.push({ cohort: c, status: "unavailable" }); }
  }
  const unavailable = out.filter((c) => c.status === "unavailable").map((c) => c.cohort);
  return {
    status: unavailable.length === out.length ? "unavailable" : unavailable.length ? "partial" : "populated",
    rules_version: COVERAGE_RULES_VERSION,
    unavailable_cohorts: unavailable,
    cohorts: out,
  };
}

// ---- 3. licences ---------------------------------------------------------------

// The #195 register is not built. These are the fields the console would read
// from it; each is null until it exists, and is shown as not recorded.
export const REGISTER_FIELDS = Object.freeze(["terms_ref", "permitted_uses", "attribution", "review_date", "owner", "reviewed_by"]);

/** Fields missing before a source could be enabled for public output (#241 section 3). Read-only: this states, it enforces nothing. */
export function publicOutputMissing(source, { registerBuilt = false } = {}) {
  const missing = [];
  if (!source.licence_id) missing.push("licence_id");
  if (!registerBuilt) missing.push("licence_register_entry");
  return missing;
}

export async function licencesSection(db) {
  const rows = (await db.prepare(
    "SELECT id, name, kind, owner_class, licence_id, status FROM providers ORDER BY id",
  ).all()).results || [];
  return {
    status: rows.length ? "populated" : "empty",
    register: { status: "not_built", issue: "#195", entries: null },
    sources: rows.map((r) => ({
      source_id: r.id, name: r.name, kind: r.kind, owner_class: r.owner_class, status: r.status,
      licence_id: r.licence_id ?? null,
      basis: Object.fromEntries(REGISTER_FIELDS.map((f) => [f, null])),
      public_output_missing: publicOutputMissing(r),
    })),
  };
}

// ---- 4. freshness --------------------------------------------------------------

export async function freshnessSection(env, now) {
  const byJob = await publicDataAsOf(env);
  const asOf = {}, asOfSource = {};
  for (const [d, b] of Object.entries(DATASETS)) {
    const job = Object.hasOwn(JOB_CATALOG, b.owner_job) ? b.owner_job : null;
    asOf[d] = job && byJob ? byJob[job] : null;
    asOfSource[d] = job ? (byJob ? `job_runs:${job}` : "job_runs_unreadable") : "not_recorded";
  }
  const rows = freshnessReport(asOf, now).map((r) => ({
    ...r,
    owner_job: DATASETS[r.dataset].owner_job,
    owner_issue: DATASETS[r.dataset].owner_issue,
    as_of_source: asOfSource[r.dataset],
    backlog: null, oldest_item_at: null, quarantined_inputs: null,
  }));
  return { status: byJob ? "populated" : "partial", registry_version: FRESHNESS_REGISTRY_VERSION, evaluated_at: new Date(now).toISOString(), rows };
}

// ---- read model and handler ----------------------------------------------------

export async function universeReadModel(env, { now = Date.now() } = {}) {
  const db = env.HEALTH_DB;
  return {
    success: true,
    contract_version: ADMIN_UNIVERSE_CONTRACT,
    read_only: true,
    generated_at: new Date(now).toISOString(),
    sections: {
      universe: await section(() => universeSection(db, now)),
      coverage: await section(() => coverageSection(db)),
      licences: await section(() => licencesSection(db)),
      freshness: await section(() => freshnessSection(env, now)),
    },
  };
}

export async function handleAdminUniverseRead(request, env, { now = Date.now() } = {}) {
  const gate = await readOnlyGate(request, env, READ_ACTION);
  if (gate) return gate;
  return json(await universeReadModel(env, { now }));
}
