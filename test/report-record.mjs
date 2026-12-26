// Reproducible report records (#234): canonical JSON, content hash,
// regenerate-and-verify, status and public verification.
//
// Snapshots follow #120's rwa-report/1 shape (docs/rwa-report-snapshot.md on
// PR #272), written out here as synthetic fixtures. Nothing in this suite
// imports or changes that module. All wallets, ids and values are invented.
import {
  RECORD_SCHEMA, canonicalJson, contentHash, buildReportRecord, newReportId,
  verifyStored, verifyRegeneration, reportStatus, publicVerify,
} from "../worker/lib/report-record.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };

let seed = 0;
const rand = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 131 + i * 29) & 255; return b; };

const CREATED = "2026-12-01T10:00:00.000Z";
// A deterministic stand-in for "render the typed snapshot from stored
// identifiers": same identifiers in, same snapshot out.
function regenerate(inputs, createdAt, { drift = false } = {}) {
  return {
    schema_version: "rwa-report/1", status_version: "1", generated_at: createdAt, status: "partial",
    subject: { kind: "wallet", wallet: "0x0000000000000000000000000000000000000001", label: "0x0000…0001" },
    currency: "USD", watermark: null,
    holdings: {
      status: "observed", as_of: "2026-12-01", source: "wallet-scan", reason: null,
      total_usd: 1500, total_status: "partial", priced_count: 2, unpriced_count: 1,
      rows: [
        { asset: "SYN-A", issuer: "Issuer One", value_usd: drift ? 1001 : 1000, share_pct: 66.67, status: "observed", as_of: "2026-12-01", source: "wallet-scan", reason: null },
        { asset: "SYN-B", issuer: "Issuer One", value_usd: 500, share_pct: 33.33, status: "observed", as_of: "2026-12-01", source: "wallet-scan", reason: null },
        { asset: "SYN-C", issuer: null, value_usd: null, share_pct: null, status: "unpriced", as_of: "2026-12-01", source: "wallet-scan", reason: "no_price" },
      ],
    },
    modules: {
      custodyPor: { key: "custodyPor", label: "Module 4", status: "observed", value: 742, unit: "score_300_850",
        as_of: "2026-11-30", source: "curated-dossier", model_version: inputs.model_versions?.[0] ?? null, coverage: 1, reason: null },
      legalCompliance: { key: "legalCompliance", label: "Module 3", status: "insufficient", value: null, unit: "score_300_850",
        as_of: null, source: null, model_version: null, coverage: null, reason: "withheld_thin_evidence" },
    },
    composite: { status: "partial", value: 742, grade: "A-", tier: "Moderate Risk", included: 1, of: 2,
      included_modules: ["custodyPor"], rule: "mean of modules with status observed", model_version: "rwa-composite-1", reason: null },
    methodology: "Synthetic fixture.",
  };
}
const INPUTS = { snapshot_ids: ["snap_b", "snap_a", "snap_a"], model_versions: ["custody-1"], registry_version: "reg-1" };
const request = (extra = {}) => ({
  type: "portfolio_exposure", subject: { type: "wallet", id: "w_fixture" }, requested_by: "u_1",
  created_at: CREATED, inputs: INPUTS, snapshot: regenerate(INPUTS, CREATED), ...extra,
});

/* ---------- canonical JSON ---------- */
check("canonical JSON: key order does not matter, no whitespace",
  canonicalJson({ b: 1, a: { d: [1, "x"], c: null } }) === canonicalJson({ a: { c: null, d: [1, "x"] }, b: 1 }) &&
  canonicalJson({ b: 1, a: 2 }) === '{"a":2,"b":1}');
check("canonical JSON: numbers in shortest form, unicode kept", canonicalJson([1.5, 1e21, -0, "é"]) === '[1.5,1e+21,0,"é"]');
check("canonical JSON refuses NaN, Infinity, undefined in arrays and BigInt",
  throws(() => canonicalJson({ a: NaN })) && throws(() => canonicalJson([Infinity])) &&
  throws(() => canonicalJson([undefined])) && throws(() => canonicalJson({ a: 1n })));

/* ---------- build ---------- */
const built = buildReportRecord(request(), { random: rand });
const rec = built.record;
{
  check("record built with schema, inputs, snapshot schema and content hash",
    built.ok && rec.record_schema === RECORD_SCHEMA && rec.snapshot_schema === "rwa-report/1" &&
    /^rpt_[0-9a-hjkmnp-tv-z]{26}$/.test(rec.id) && /^sha256:[0-9a-f]{64}$/.test(rec.content_hash), built);
  check("snapshot ids are de-duplicated and sorted in the stored inputs", eq(rec.inputs.snapshot_ids, ["snap_a", "snap_b"]));
  const other = buildReportRecord(request({ requested_by: "u_2" }), { random: rand }).record;
  check("the hash covers content only: another requester gets the same hash and a different id",
    other.content_hash === rec.content_hash && other.id !== rec.id);
  const ids = Array.from({ length: 50 }, () => newReportId()).sort();
  check("report ids are random (128 bits) and do not collide in a sample", new Set(ids).size === 50);
  const snap = request().snapshot;
  const r2 = buildReportRecord({ ...request(), snapshot: snap }, { random: rand }).record;
  snap.holdings.rows[0].value_usd = 999999;
  check("the stored snapshot is a canonical copy: later changes to the caller's object do not alter it",
    r2.snapshot.holdings.rows[0].value_usd === 1000 && verifyStored(r2).matches);
  check("unpriced, withheld and partial statuses are kept as they are in the stored snapshot",
    rec.snapshot.holdings.rows[2].status === "unpriced" && rec.snapshot.holdings.unpriced_count === 1 &&
    rec.snapshot.modules.legalCompliance.status === "insufficient" && rec.snapshot.composite.included === 1);
}
{
  const demo = buildReportRecord(request({ snapshot: { ...regenerate(INPUTS, CREATED), status: "demo",
    subject: { kind: "demo", wallet: null, label: "Sample portfolio (demo)" }, watermark: "SAMPLE DATA" } }));
  check("demo snapshots are never recorded as real reports", !demo.ok && demo.error === "demo_not_recorded", demo);
  check("unknown report type: 400", buildReportRecord(request({ type: "brochure" })).http === 400);
  const missing = buildReportRecord(request({ type: "scenario_run" }));
  check("missing inputs for the type: 422 listing them",
    missing.http === 422 && eq(missing.missing, ["run_id", "template_id", "template_version", "parameters"]), missing);
  check("an input not defined for the type is refused",
    buildReportRecord(request({ inputs: { ...INPUTS, price_snapshot_id: "x" } })).error === "invalid_request");
  check("a snapshot without a schema_version is refused",
    buildReportRecord(request({ snapshot: { holdings: {} } })).error === "invalid_request");
  check("a snapshot holding NaN is refused, not hashed as null",
    buildReportRecord(request({ snapshot: { ...regenerate(INPUTS, CREATED), composite: { value: NaN } } })).error === "invalid_snapshot");
  const scen = buildReportRecord({ type: "scenario_run", subject: { type: "portfolio", id: "pf_1" }, created_at: CREATED,
    inputs: { run_id: "scn_0123", template_id: "peg_loss", template_version: 1, parameters: { discount: { value: "0.05" } },
      snapshot_ids: ["snap_a"], registry_version: "reg-1" },
    snapshot: { schema_version: "scenario-run/1", run_id: "scn_0123" } }, { random: rand });
  const lkt = buildReportRecord({ type: "lookthrough", subject: { type: "portfolio", id: "pf_1" }, created_at: CREATED,
    inputs: { lookthrough_id: "lkt_0123", registry_version: "reg-1", price_snapshot_id: "snap_a" },
    snapshot: { schema_version: "lookthrough/1" } }, { random: rand });
  const lktInputs = { lookthrough_id: "lkt_0123", registry_version: "reg-1", price_snapshot_id: "snap_a" };
  const made = (type, inputs) => buildReportRecord({ type, subject: { type: "portfolio", id: "pf_1" }, created_at: CREATED, inputs, snapshot: { schema_version: "x/1" } }, { random: rand });
  check("a look-through may also name its stored run; no other extra input is taken", made("lookthrough", { ...lktInputs, run_id: "ltr_1" }).ok
    && made("lookthrough", { ...lktInputs, extra: "x" }).error === "invalid_request" && made("asset", { ...INPUTS, run_id: "ltr_1" }).error === "invalid_request");
  check("scenario-run (#231 run_id, template, parameters) and look-through (#230 lookthrough_id) records build",
    scen.ok && lkt.ok && scen.record.inputs.template_version === 1, [scen, lkt]);
}

/* ---------- regenerate and verify ---------- */
{
  const a = regenerate(rec.inputs, rec.created_at), b = regenerate(rec.inputs, rec.created_at);
  const va = verifyRegeneration(rec, a), vb = verifyRegeneration(rec, b);
  check("regenerating from stored identifiers twice: byte-identical canonical JSON and the same hash",
    canonicalJson(a) === canonicalJson(b) && va.matches && vb.matches &&
    va.regenerated_hash === rec.content_hash && vb.regenerated_hash === rec.content_hash && va.differences.length === 0, va);
  check("stored copy verifies against its hash", verifyStored(rec).matches);

  const altered = JSON.parse(JSON.stringify(rec));
  altered.snapshot.holdings.rows[0].value_usd = 1200;
  check("altered stored artifact: verifyStored fails", !verifyStored(altered).matches);
  const vAlt = verifyRegeneration(altered, regenerate(rec.inputs, rec.created_at));
  check("altered stored artifact: matches false with the changed field listed",
    !vAlt.matches && vAlt.differences.some((d) => d.path === "/holdings/rows/0/value_usd" && d.stored === 1200 && d.regenerated === 1000), vAlt);

  const drifted = verifyRegeneration(rec, regenerate(rec.inputs, rec.created_at, { drift: true }));
  check("regeneration that differs (an input changed upstream): matches false, difference listed, hash differs",
    !drifted.matches && drifted.regenerated_hash !== rec.content_hash &&
    eq(drifted.differences, [{ path: "/holdings/rows/0/value_usd", stored: 1000, regenerated: 1001 }]), drifted);
  const schemaBump = verifyRegeneration(rec, { ...regenerate(rec.inputs, rec.created_at), schema_version: "rwa-report/2" });
  check("a different snapshot schema version is a listed difference",
    !schemaBump.matches && schemaBump.differences[0].path === "/snapshot_schema", schemaBump.differences);
  const removed = regenerate(rec.inputs, rec.created_at); delete removed.modules.legalCompliance;
  const vr = verifyRegeneration(rec, removed);
  check("a missing field is listed with regenerated null", vr.differences.some((d) => d.path === "/modules/legalCompliance" && d.regenerated === null), vr);
}

/* ---------- status ---------- */
{
  check("no later changes: current, can regenerate", eq(reportStatus(rec), { status: "current", banner: null, can_regenerate: true, regenerate_disabled_reason: null }));
  const sup = reportStatus(rec, { changes: [{ snapshot_id: "snap_a", kind: "superseded", at: "2026-12-05T00:00:00Z", changelog_url: "/changelog/#x" }] });
  check("superseded rating: status superseded with banner and link, stored values unchanged",
    sup.status === "superseded" && sup.banner.kind === "superseded" && sup.banner.changelog_url === "/changelog/#x" &&
    rec.snapshot.holdings.rows[0].value_usd === 1000 && verifyStored(rec).matches, sup);
  const both = reportStatus(rec, { changes: [
    { snapshot_id: "snap_a", kind: "superseded", at: "2026-12-05T00:00:00Z" },
    { snapshot_id: "snap_b", kind: "corrected", at: "2026-12-06T00:00:00Z" }] });
  check("a correction outranks a supersession", both.status === "corrected" && both.banner.kind === "corrected", both);
  check("changes before the report, or to other snapshots, do not count",
    reportStatus(rec, { changes: [{ snapshot_id: "snap_a", kind: "corrected", at: "2026-11-01T00:00:00Z" },
      { snapshot_id: "snap_z", kind: "corrected", at: "2026-12-06T00:00:00Z" }] }).status === "current");
  const pruned = reportStatus(rec, { retained: (id) => id !== "snap_b" });
  check("inputs pruned: inputs_not_retained, regenerate disabled with the reason",
    pruned.status === "inputs_not_retained" && !pruned.can_regenerate && pruned.regenerate_disabled_reason.includes("snap_b"), pruned);
}

/* ---------- public verification ---------- */
{
  const store = new Map([[rec.id, rec]]);
  const lookup = (id) => store.get(id) || null;
  const ok = publicVerify(lookup, rec.id, rec.content_hash);
  check("public verify: known with created_at and nothing else",
    eq(ok, { ok: true, known: true, created_at: CREATED }), ok);
  const wrongHash = publicVerify(lookup, rec.id, "sha256:" + "0".repeat(64));
  const unknownId = publicVerify(lookup, newReportId(rand), rec.content_hash);
  check("wrong hash and unknown id get the same answer shape (known false, no date)",
    eq(wrongHash, { ok: true, known: false, created_at: null }) && eq(unknownId, wrongHash), [wrongHash, unknownId]);
  check("both id and hash are required and well-formed",
    publicVerify(lookup, rec.id, undefined).http === 400 && publicVerify(lookup, "rpt_1", rec.content_hash).http === 400 &&
    publicVerify(lookup, rec.id, "md5:abc").http === 400);
  check("the public answer contains no report content", !JSON.stringify(ok).includes("holdings") && !JSON.stringify(ok).includes("0x0000"));
}

check("contentHash is stable for the same record", contentHash(rec) === rec.content_hash);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
