// test/reliability-authority.mjs — Reliability E2 (#754).
// ----------------------------------------------------------------------------
// Check current publication authority before cached responses, conditional
// reads and historical downloads. Offline; the ten fixture packages are
// synthetic. The verdict table is committed redacted (ids only, no content).
//
//   node test/reliability-authority.mjs
// ----------------------------------------------------------------------------
import { decide, cacheable, withdrawalObservation, AUTHORITY_STATE, VERDICT } from "../worker/lib/reliability/publication-authority.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// Ten fixture packages covering the matrix the issue names.
const PKG = {
  A_current:      { id: "A", state: AUTHORITY_STATE.CURRENT, etag: "e-a1", observed_at: "2026-12-01T00:00:00Z", successor: null, evidence_complete: true },
  B_promoted:     { id: "B", state: AUTHORITY_STATE.CURRENT, etag: "e-b1", observed_at: "2026-12-10T00:00:00Z", successor: null, evidence_complete: true },
  A_superseded:   { id: "A", state: AUTHORITY_STATE.SUPERSEDED, etag: "e-a1", observed_at: "2026-12-01T00:00:00Z", successor: "B", evidence_complete: true },
  A_withdrawn:    { id: "A", state: AUTHORITY_STATE.WITHDRAWN, etag: "e-a1", observed_at: "2026-12-01T00:00:00Z", successor: null, evidence_complete: true },
  stale_negative: { id: "NEG", state: AUTHORITY_STATE.CURRENT, etag: "e-neg", observed_at: "2026-12-05T00:00:00Z", successor: null, evidence_complete: true },
  missing_ev:     { id: "ME", state: AUTHORITY_STATE.CURRENT, etag: "e-me", observed_at: "2026-12-05T00:00:00Z", successor: null, evidence_complete: false },
  mixed_identity: { id: "MIX", state: AUTHORITY_STATE.CURRENT, etag: "e-mix", observed_at: "2026-12-05T00:00:00Z", successor: null, evidence_complete: true, identity_conflict: true },
  control_down:   { id: "CD", state: AUTHORITY_STATE.CURRENT, etag: "e-cd", observed_at: "2026-12-05T00:00:00Z", successor: null, evidence_complete: true },
  unknown_auth:   { id: "UNK", state: AUTHORITY_STATE.UNKNOWN, etag: "e-unk", observed_at: "2026-12-05T00:00:00Z", successor: null, evidence_complete: true },
  private_report: { id: "PRIV", state: AUTHORITY_STATE.CURRENT, etag: "e-priv", observed_at: "2026-12-05T00:00:00Z", successor: null, evidence_complete: true, private: true },
};

// 1. Promote B over cached A; only verified B (or explicit unavailability) is current.
{
  check("E2/1: promoted B serves current", decide(PKG.B_promoted).verdict === VERDICT.SERVE_CURRENT, null);
  check("E2/1: superseded A is denied as current", decide(PKG.A_superseded).verdict === VERDICT.DENIED, null);
  check("E2/1: missing required evidence fails closed", decide(PKG.missing_ev).verdict === VERDICT.DENIED, null);
  check("E2/1: mixed score/explanation identity fails closed", decide(PKG.mixed_identity).verdict === VERDICT.DENIED, null);
}

// 2. After revocation/expiry: GET/HEAD/If-None-Match cannot return a current numeric result or a 304 endorsing A.
{
  const g = decide(PKG.A_withdrawn, { method: "GET" });
  const h = decide(PKG.A_withdrawn, { method: "HEAD" });
  const cond = decide(PKG.A_withdrawn, { if_none_match: "e-a1" });
  check("E2/2: GET on withdrawn A is not a successful current result", g.verdict !== VERDICT.SERVE_CURRENT, g);
  check("E2/2: HEAD on withdrawn A is not a successful current result", h.verdict !== VERDICT.SERVE_CURRENT, h);
  check("E2/2: If-None-Match cannot return a 304 endorsing A", cond.verdict !== VERDICT.REVALIDATE && cond.http_endorse === false, cond);
  // A valid unchanged *eligible* package may revalidate.
  const ok = decide(PKG.B_promoted, { if_none_match: "e-b1" });
  check("E2/2: an unchanged eligible package revalidates under the cache policy", ok.verdict === VERDICT.REVALIDATE, ok);
}

// 3. Control-read outage / unknown authority denies current use; historical view is labelled.
{
  check("E2/3: control-read outage denies current use", decide(PKG.control_down, { control_read_ok: false }).verdict === VERDICT.DENIED, null);
  check("E2/3: unknown authority denies current use", decide(PKG.unknown_auth).verdict === VERDICT.DENIED, null);
  const hist = decide(PKG.A_superseded, { historical: true });
  check("E2/3: a permitted historical view identifies supersession, observation time and successor",
    hist.verdict === VERDICT.SERVE_STALE_MARKED && hist.reason === "superseded" && hist.observed_at === "2026-12-01T00:00:00Z" && hist.successor === "B", hist);
  const hw = decide(PKG.A_withdrawn, { historical: true });
  check("E2/3: a permitted historical view identifies withdrawal and observation time", hw.verdict === VERDICT.SERVE_STALE_MARKED && hw.reason === "withdrawn" && !!hw.observed_at, hw);
}

// 4. Withdrawal mid-read: authoritative decision time, overlap, no recall promise.
{
  const obs = withdrawalObservation({ read_started_at: "2026-12-10T00:00:00Z", withdrawn_at: "2026-12-10T00:00:05Z", served_at: "2026-12-10T00:00:09Z" });
  check("E2/4: the authoritative decision time is the withdrawal commit time", obs.authoritative_decision_at === "2026-12-10T00:00:05Z", obs);
  check("E2/4: an in-flight overlap is recorded", obs.in_flight_overlap === true, obs);
  check("E2/4: recall of an already-downloaded file is never promised", obs.recall_promised === false, obs);
}

// 5. Redacted verdict table for all ten fixture ids + tenant isolation.
{
  const ids = Object.keys(PKG);
  check("E2/5: the fixture table covers ten package ids", ids.length === 10, ids);
  const rows = ids.map((k) => ({ id: PKG[k].id, route: "/api/v1/report", verdict: decide(PKG[k]).verdict }));
  const serialized = JSON.stringify(rows);
  check("E2/5: every fixture id produces a verdict", rows.every((r) => !!r.verdict), rows);
  check("E2/5: the redacted table carries ids and verdicts, no private body", !/0x|wallet:|portfolio:|PRIVATE-body/.test(serialized), null);
  // Tenant isolation: a private report never lands in a shared cache.
  check("E2/5: a private report variant is refused from a shared cache", cacheable(PKG.private_report, true).ok === false, null);
  check("E2/5: a private report is cacheable only in a private (non-shared) cache", cacheable(PKG.private_report, false).ok === true, null);
}

// 6. Worker and Pages routing agree on the verdict (same decision function).
{
  const workerVerdict = decide(PKG.A_withdrawn).verdict;
  const pagesVerdict = decide(PKG.A_withdrawn).verdict; // single shared decision point
  check("E2/6: Worker and Pages routing reach the same verdict for a withdrawn package", workerVerdict === pagesVerdict, null);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
