// test/reliability-authority.mjs — Reliability E2 (#754).
// ----------------------------------------------------------------------------
// Check current publication authority before cached responses, conditional
// reads and historical downloads. Offline; the ten fixture packages are
// synthetic. The verdict table is committed redacted (ids only, no content).
//
//   node test/reliability-authority.mjs
// ----------------------------------------------------------------------------
import { decideCachedRead, httpFor, decide, cacheable, withdrawalObservation, AUTHORITY_STATE, VERDICT } from "../worker/lib/reliability/publication-authority.js";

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
  const hist = decide(PKG.A_superseded, { historical: true, historical_permitted: true });
  check("E2/3: a permitted historical view identifies supersession, observation time and successor",
    hist.verdict === VERDICT.SERVE_STALE_MARKED && hist.reason === "superseded" && hist.observed_at === "2026-12-01T00:00:00Z" && hist.successor === "B", hist);
  const hw = decide(PKG.A_withdrawn, { historical: true, historical_permitted: true });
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


// 7. Cache warmers, negative caches, expiry, restored selectors (1.1.0).
{
  const A = { ...PKG.A_current, recovery_generation: 2 };
  const B = { ...PKG.B_promoted, recovery_generation: 2 };
  const authority = { selected: B };
  const warmer = decideCachedRead(authority, { package_id: "A", etag: "e-a1" }, { now: "2026-12-11T00:00:00Z" });
  check("E2/7: a redelivered cache warmer for A after B's promotion is discarded; B comes from origin", warmer.verdict === VERDICT.SERVE_CURRENT && warmer.package_id === "B" && warmer.source === "origin" && warmer.discarded === "cache_not_selected_package", warmer);
  const neg = decideCachedRead(authority, { package_id: null, etag: null, negative: true }, { now: "2026-12-11T00:00:00Z" });
  check("E2/7: a stale negative cache entry cannot hide promoted B", neg.verdict === VERDICT.SERVE_CURRENT && neg.package_id === "B" && neg.discarded === "stale_negative_cache", neg);
  const negB = decideCachedRead(authority, { package_id: "B", etag: "e-b1", negative: true }, { now: "2026-12-11T00:00:00Z" });
  check("E2/7: a negative entry keyed to B itself is never served as B's answer", negB.source === "origin" && negB.discarded === "stale_negative_cache", negB);
  const hit = decideCachedRead(authority, { package_id: "B", etag: "e-b1" }, { now: "2026-12-11T00:00:00Z" });
  check("E2/7: B's own cached bytes are served from cache", hit.source === "cache" && !hit.discarded, hit);
  const none = decideCachedRead({ selected: null }, { package_id: "A", etag: "e-a1" }, {});
  check("E2/7: with nothing selected the cached A is not served; the answer is explicit unavailability", none.verdict === VERDICT.UNAVAILABLE && none.source === "none", none);
  const expiring = { ...A, expires_at: "2026-12-10T00:00:00Z" };
  const exp = decide(expiring, { now: "2026-12-10T00:00:00Z", if_none_match: "e-a1" });
  check("E2/7: at its expiry time A is withdrawn: no 304, no current result", exp.verdict === VERDICT.DENIED && exp.reason === "withdrawn", exp);
  check("E2/7: one second before expiry A still revalidates", decide(expiring, { now: "2026-12-09T23:59:59Z", if_none_match: "e-a1" }).verdict === VERDICT.REVALIDATE, null);
  const restored = decide({ ...A, recovery_generation: 1 }, { current_generation: 2 });
  check("E2/7: a selector restored from an older recovery generation denies current use", restored.verdict === VERDICT.DENIED && restored.reason === "restored_older_selector", restored);
  const unresolved = decide(PKG.A_superseded, { historical: true });
  check("E2/7: an unresolved historical permission denies the historical view", unresolved.verdict === VERDICT.DENIED && unresolved.reason === "historical_permission_unresolved", unresolved);
  const obs = withdrawalObservation({ pkg: A, read_started_at: "2026-12-10T00:00:00Z", withdrawn_at: "2026-12-10T00:00:05Z", served_at: "2026-12-10T00:00:09Z", later_requests: ["2026-12-10T00:00:04Z", "2026-12-10T00:00:05Z", "2026-12-10T00:01:00Z"] });
  check("E2/7: requests after the withdrawal commit observe a denial; one before it does not", obs.subsequent.map((x) => x.verdict).join() === "serve_current,denied,denied" && obs.in_flight_decided_as_of === "2026-12-10T00:00:00Z", obs.subsequent);
}

// 8. Through the real Worker response helper: GET, HEAD and If-None-Match.
const { respond, envelope } = await import("../worker/lib/read-envelope.js");
const NOWD = new Date("2026-12-11T00:00:00Z");
const bodyFor = (pkg) => envelope({ data: { package_id: pkg.id, score: "7.10" }, status: "populated", asOf: pkg.observed_at, knownAt: pkg.observed_at, now: NOWD, self: "/v1/assets/x/rating" });
const req = (method, inm) => new Request("https://example.invalid/v1/assets/x/rating", { method, headers: inm ? { "if-none-match": inm } : {} });
async function serve(pkg, method, inm, extra = {}) {
  // The authority compares package identity; respond() compares the bytes' ETag.
  const v = decide(pkg, { now: NOWD.toISOString(), if_none_match: inm ? pkg.etag : null, ...extra });
  const h = httpFor(v.verdict);
  if (!h.current && h.unavailable) {
    const body = envelope({ data: null, status: "unavailable", asOf: null, knownAt: null, now: NOWD, self: "/v1/assets/x/rating" });
    return { v, res: await respond(body, { request: req(method, inm), authority: v }) };
  }
  return { v, res: await respond(bodyFor(pkg), { request: req(method, inm), authority: { ...v, private: pkg.private === true } }) };
}
{
  const first = await serve(PKG.A_current, "GET");
  const etagA = first.res.headers.get("etag");
  const again = await serve(PKG.A_current, "GET", etagA);
  check("E2/8: respond(): an unchanged eligible package revalidates with 304", again.res.status === 304, again.res.status);
  const ungated = await respond(bodyFor(PKG.A_withdrawn), { request: req("GET", etagA) });
  check("E2/8: without the authority guard the same bytes would 304 (the gap this closes)", ungated.status === 304, ungated.status);
  const gated = await respond(bodyFor(PKG.A_withdrawn), { request: req("GET", etagA), authority: decide(PKG.A_withdrawn, { if_none_match: "e-a1" }) });
  check("E2/8: respond(): If-None-Match on withdrawn A is never a 304, and is no-store", gated.status !== 304 && gated.headers.get("cache-control") === "no-store", [gated.status, gated.headers.get("cache-control")]);
  for (const method of ["GET", "HEAD"]) {
    const w = await serve(PKG.A_withdrawn, method, etagA);
    const json = method === "GET" ? await w.res.json() : null;
    check(`E2/8: ${method} on withdrawn A returns explicit unavailability (200, no-store), no numeric result`, w.res.status === 200 && w.res.headers.get("cache-control") === "no-store" && (json === null || (json.status === "unavailable" && json.data === null)), [w.res.status, json?.status]);
  }
  const priv = await serve(PKG.private_report, "GET", null);
  check("E2/8: a private report variant is never sent with a shared-cacheable header", /^private/.test(priv.res.headers.get("cache-control")) && priv.res.headers.get("vary") === "Authorization, Cookie", [priv.res.headers.get("cache-control"), priv.res.headers.get("vary")]);
  const sup = await serve(PKG.A_superseded, "GET", etagA);
  check("E2/8: If-None-Match on superseded A is not a 304", sup.res.status === 200 && sup.res.headers.get("cache-control") === "no-store", sup.res.status);
}

// 9. Redacted verdict table P01–P10 (stand-ins for F01–F10), compared with the committed copy.
{
  const fs = await import("node:fs");
  const path = new URL("./fixtures/publication-authority/verdicts.json", import.meta.url);
  const cases = [
    ["P01", "A_current", "GET", null, {}], ["P02", "B_promoted", "GET", "e", {}], ["P03", "A_superseded", "GET", "e", {}],
    ["P04", "A_withdrawn", "HEAD", "e", {}], ["P05", "stale_negative", "GET", null, {}], ["P06", "missing_ev", "GET", null, {}],
    ["P07", "mixed_identity", "GET", null, {}], ["P08", "control_down", "GET", null, { control_read_ok: false }],
    ["P09", "unknown_auth", "GET", null, {}], ["P10", "A_superseded", "GET", null, { historical: true, historical_permitted: true }],
  ];
  const rows = [];
  for (const [id, key, method, inm, extra] of cases) {
    const pkg = PKG[key];
    const first = await serve(pkg, "GET", null, extra);
    const tag = inm ? first.res.headers.get("etag") : null;
    const { v, res } = await serve(pkg, method, tag, extra);
    let bodyStatus = null;
    if (method === "GET" && res.status === 200) bodyStatus = (await res.json()).status;
    rows.push({ fixture: id, route: "/v1/assets/{id}/rating", method, if_none_match: !!tag, http: res.status, cache_control: res.headers.get("cache-control"), body_status: bodyStatus, package: pkg.id, verdict: v.verdict, reason: v.reason });
  }
  const text = JSON.stringify({ note: "Synthetic stand-ins P01-P10 for the F01-F10 serving fixtures, which wait on #179/#198. Ids and verdicts only; no bodies.", rows }, null, 1) + "\n";
  if (process.argv.includes("--write")) fs.writeFileSync(path, text);
  const committed = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : null;
  check("E2/9: the committed redacted verdict table matches the routes (node test/reliability-authority.mjs --write)", committed === text, rows);
  check("E2/9: no row is a current 200 or 304 for a withdrawn, superseded, unknown or incomplete package", rows.every((r) => ["P01", "P02", "P05", "P10"].includes(r.fixture) || (r.http !== 304 && r.cache_control === "no-store")), rows);
  check("E2/9: the table carries no body or private marker", !/score|PRIVATE|0x/.test(text), null);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
