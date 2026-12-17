// Report renderers (#234): HTML, CSV, JSON and PDF from one stored record.
// Every format carries the record's id, content hash and citations, agrees
// field by field with the record, regenerates byte for byte, and keeps
// unpriced, unavailable and withheld values as they are. Synthetic records
// only; every id, subject and value is invented.
import { buildReportRecord, reportStatus, canonicalJson } from "../worker/lib/report-record.js";
import {
  FORMATS, RENDER_VERSION, renderReport, verifyArtifact, parseRendered, formatParity, flatten, headerOf,
} from "../worker/lib/report-render.js";
import { suiteResult } from "./lib/suite-result.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 400)));
}

let seed = 0;
const rand = () => { seed++; const b = new Uint8Array(16); for (let i = 0; i < 16; i++) b[i] = (seed * 97 + i * 13 + 5) & 255; return b; };
const CREATED = "2026-12-01T10:00:00.000Z";
const snapshot = {
  schema_version: "exposure-report/1", status: "partial", generated_at: CREATED,
  subject: { kind: "portfolio", id: "prt_fixture" },
  model_version: "exposure-1",
  holdings: {
    total_usd: "1500", total_status: "partial", unpriced_count: 1, unknown_count: 1, withheld_count: 1,
    rows: [
      { asset: "SYN-A", value_usd: "1000", status: "observed", source: "fixture://prices/a" },
      { asset: "SYN-B, \"quoted\" <b>", value_usd: "500", status: "observed", source: "fixture://prices/b" },
      { asset: "SYN-C", value_usd: null, status: "unpriced", reason: "no_price" },
      { asset: "SYN-D", value_usd: null, status: "unknown_asset", reason: "not_in_directory" },
      { asset: "SYN-E", value_usd: null, status: "withheld", reason: "pending_review" },
      { asset: "Ünïcödé · 東京", value_usd: "0", status: "observed_zero", source: "fixture://prices/e" },
    ],
  },
  concentration: { denominator_usd: "1500", excluded: { unpriced: 1, unknown: 1, withheld: 1 }, rows: [] },
  notes: "line one\nline two, with a comma and a (parenthesis) and a back\\slash",
  long_text: "x".repeat(400),
};
const RECORD = buildReportRecord({
  type: "portfolio_exposure", subject: { type: "portfolio", id: "prt_fixture" }, requested_by: "u_owner", created_at: CREATED,
  inputs: { snapshot_ids: ["snap_b", "snap_a"], model_versions: ["exposure-1"], registry_version: "reg-1" }, snapshot,
}, { random: rand }).record;

/* ---------- every format, one record ---------- */
const out = Object.fromEntries(FORMATS.map((f) => [f, renderReport(RECORD, f)]));
check("four formats: json, csv, html, pdf", FORMATS.join() === "json,csv,html,pdf" && FORMATS.every((f) => out[f].ok), Object.values(out).map((r) => r.error));
check("media types and file names", out.json.media_type === "application/json" && out.pdf.media_type === "application/pdf" &&
  out.csv.filename === `${RECORD.id}.csv`);
for (const f of FORMATS) {
  const b = out[f].body;
  check(`${f}: carries the report id, content hash, render version and every citation`,
    b.includes(RECORD.id) && b.includes(RECORD.content_hash) && b.includes(RENDER_VERSION) &&
    ["snapshot_ids:snap_a", "snapshot_ids:snap_b"].every((c) => b.includes(c)), f);
  check(`${f}: the artifact hash is the sha256 of the bytes, and the content hash basis is the record's`,
    /^sha256:[0-9a-f]{64}$/.test(out[f].artifact_hash) && out[f].content_hash === RECORD.content_hash);
}
check("pdf: a PDF 1.4 file with an xref table and no creation date", out.pdf.body.startsWith("%PDF-1.4\n") &&
  /\nxref\n0 \d+\n/.test(out.pdf.body) && out.pdf.body.endsWith("%%EOF\n") && !/CreationDate|ModDate/.test(out.pdf.body));
check("pdf: ASCII only, so its bytes are its characters", /^[\x00-\x7f]*$/.test(out.pdf.body));
{
  // xref offsets point at the objects they name.
  const b = out.pdf.body, start = Number(/startxref\n(\d+)\n/.exec(b)[1]);
  const offs = [...b.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  check("pdf: every xref offset points at its object", offs.length > 4 && offs.every((o, i) => b.startsWith(`${i + 1} 0 obj\n`, o)), offs.slice(0, 5));
  check("pdf: long values wrap over several printed lines and read back whole",
    (b.match(/\(> x+\) Tj/g) || []).length >= 3);
}

/* ---------- field-by-field parity ---------- */
{
  const p = formatParity(RECORD);
  check("HTML, CSV, JSON and PDF agree with the record on every identity field and every value", p.agree, p.mismatches);
  const want = flatten(RECORD.snapshot);
  for (const f of FORMATS) {
    const got = parseRendered(f, out[f].body);
    check(`${f}: ${want.length} fields read back, in order, with identical values`, canonicalJson(got.fields) === canonicalJson(want), got.fields.length);
  }
  const by = (f, path) => parseRendered(f, out[f].body).fields.find(([p]) => p === path)?.[1];
  check("unpriced, unknown and withheld rows stay null with their status in every format (never 0, never blank)",
    FORMATS.every((f) => [2, 3, 4].every((i) => by(f, `/holdings/rows/${i}/value_usd`) === null) &&
      by(f, "/holdings/rows/2/status") === "unpriced" && by(f, "/holdings/rows/3/status") === "unknown_asset" && by(f, "/holdings/rows/4/status") === "withheld"));
  check("excluded counts are rendered beside the total in every format",
    FORMATS.every((f) => by(f, "/concentration/excluded/unpriced") === 1 && by(f, "/holdings/total_usd") === "1500"));
  check("observed zero stays the string \"0\", distinct from null", FORMATS.every((f) => by(f, "/holdings/rows/5/value_usd") === "0"));
  check("non-ASCII, quotes, commas, newlines and markup survive every format",
    FORMATS.every((f) => by(f, "/holdings/rows/5/asset") === "Ünïcödé · 東京" && by(f, "/holdings/rows/1/asset") === 'SYN-B, "quoted" <b>' && by(f, "/notes") === snapshot.notes));
  check("html: markup in values is escaped, not interpreted", !out.html.body.includes("<b>") && out.html.body.includes("&lt;b&gt;"));
  check("html: the value table has a header row and row headers", /<th scope="col">Field<\/th>/.test(out.html.body) && /<th scope="row"/.test(out.html.body));
  check("json: the snapshot is the stored snapshot, unchanged",
    canonicalJson(JSON.parse(out.json.body).snapshot) === canonicalJson(RECORD.snapshot));
  const h = headerOf(RECORD);
  check("identity block: model versions, sorted citations, inputs, created_at as the as-of",
    canonicalJson(h.model_versions) === '["exposure-1"]' && h.citations.join() === "snapshot_ids:snap_a,snapshot_ids:snap_b" &&
    h.created_at === CREATED && h.status === "current" && h.banner === null);
}

/* ---------- regenerate and verify, per format ---------- */
{
  const again = Object.fromEntries(FORMATS.map((f) => [f, renderReport(structuredClone(RECORD), f)]));
  check("regenerating each format from the stored record gives the same bytes (run twice)",
    FORMATS.every((f) => again[f].body === out[f].body && again[f].artifact_hash === out[f].artifact_hash));
  check("verifyArtifact: each stored artifact matches its regeneration", FORMATS.every((f) => verifyArtifact(RECORD, f, out[f].body).matches));
  const altered = out.csv.body.replace('"""1000"""', '"""1001"""');
  const v = verifyArtifact(RECORD, "csv", altered);
  check("altered artifact: matches false, hashes differ, the first differing line is named",
    altered !== out.csv.body && !v.matches && v.artifact_hash !== v.regenerated_hash && v.first_difference?.artifact.includes("1001") &&
    v.first_difference.regenerated.includes("1000"), v);
  const pdfAltered = out.pdf.body.replace('"1000"', '"9000"');
  check("altered PDF text: verification fails", !verifyArtifact(RECORD, "pdf", pdfAltered).matches);
}

/* ---------- the content hash is the basis ---------- */
{
  const tampered = structuredClone(RECORD);
  tampered.snapshot.holdings.total_usd = "9999";
  check("a record that no longer matches its content hash is never rendered (500)",
    FORMATS.every((f) => { const r = renderReport(tampered, f); return !r.ok && r.http === 500 && r.error === "integrity_check_failed" && !("body" in r); }));
  check("verifyArtifact on a tampered record reports no match", !verifyArtifact(tampered, "json", out.json.body).matches);
  const tomb = { id: RECORD.id, record_schema: RECORD.record_schema, type: RECORD.type, requested_by: "u_owner", created_at: CREATED, deleted_at: "2026-12-02T00:00:00.000Z" };
  check("a deleted record (tombstone) renders nothing: 410", renderReport(tomb, "html").http === 410);
  const demo = { ...structuredClone(RECORD), snapshot: { ...snapshot, status: "demo", watermark: "SAMPLE" } };
  check("a demo snapshot is never rendered as a report", renderReport(demo, "pdf").error === "demo_not_rendered");
  check("an unknown format is 400", renderReport(RECORD, "docx").http === 400);
}

/* ---------- superseded: cover section, values unchanged ---------- */
{
  const status = reportStatus(RECORD, { changes: [{ snapshot_id: "snap_a", kind: "superseded", at: "2026-12-05T00:00:00.000Z", changelog_url: "/research/changelog/#c-1" }] });
  const sup = Object.fromEntries(FORMATS.map((f) => [f, renderReport(RECORD, f, { status })]));
  check("superseded: every format shows the notice with the date and changelog link",
    FORMATS.every((f) => sup[f].body.includes("superseded") && sup[f].body.includes("2026-12-05") && sup[f].body.includes("/research/changelog/#c-1")));
  check("superseded: html shows it as a visible note", /<p role="note" data-banner="superseded">/.test(sup.html.body));
  check("superseded: the values are unchanged in every format", formatParity(RECORD, { status }).agree &&
    FORMATS.every((f) => canonicalJson(parseRendered(f, sup[f].body).fields) === canonicalJson(parseRendered(f, out[f].body).fields)));
  check("superseded: the status reads back as superseded and the content hash is the same",
    FORMATS.every((f) => parseRendered(f, sup[f].body).report.status === "superseded" && parseRendered(f, sup[f].body).report.content_hash === RECORD.content_hash));
  check("superseded: the cover changes the artifact bytes, so an artifact is verified with the status it was made with",
    sup.csv.body !== out.csv.body && verifyArtifact(RECORD, "csv", sup.csv.body, { status }).matches && !verifyArtifact(RECORD, "csv", sup.csv.body).matches);
}

/* ---------- other report types ---------- */
{
  const scen = buildReportRecord({ type: "scenario_run", subject: { type: "portfolio", id: "prt_fixture" }, requested_by: "u_owner", created_at: CREATED,
    inputs: { run_id: "scn_1", template_id: "peg_loss", template_version: 1, parameters: { discount: "0.05" }, snapshot_ids: ["snap_a"], registry_version: "reg-1" },
    snapshot: { schema_version: "scenario-run/1", kind: "scenario", results: [{ metric: "value_change", value: "-50", low: "-100", high: "-20", range_basis: "stated range" }],
      disclaimer: "This is a what-if under the listed assumptions, not a forecast or a probability." } }, { random: rand }).record;
  const h = headerOf(scen);
  check("scenario report: model version is the template id and version; the run is cited", h.model_versions[0] === "peg_loss@1" &&
    h.citations.includes("run_id:scn_1") && formatParity(scen).agree);
  const inc = buildReportRecord({ type: "incident", subject: { type: "asset", id: "ast_fixture" }, requested_by: "u_rev", created_at: CREATED,
    inputs: { incident_id: "inc_fixture", snapshot_ids: ["snap_0", "snap_1"], model_versions: ["m1", "m2"] },
    snapshot: { schema_version: "incident-report/1", attribution: { status: "unavailable", reason: "before snapshot has no recorded lineage", total_delta: null } } }, { random: rand }).record;
  check("incident report: the incident is cited, and 'cannot attribute' stays null in every format",
    headerOf(inc).citations.includes("incident_id:inc_fixture") && formatParity(inc).agree &&
    FORMATS.every((f) => parseRendered(f, renderReport(inc, f).body).fields.find(([p]) => p === "/attribution/total_delta")[1] === null));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
suiteResult(results.length - failed, failed);
