// Validation S3 (#803): two independent consumers reconstruct the same review and corrections.
// Consumer A (test/consumers/reader-json.mjs) and B (test/consumers/reader-csv.mjs) share no code;
// both are compared with a separate answer key (validation/reconstruction/answer-key.json).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as A from "./consumers/reader-json.mjs";
import * as B from "./consumers/reader-csv.mjs";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../validation/reconstruction");
const key = JSON.parse(fs.readFileSync(path.join(dir, "answer-key.json"), "utf8"));
const results = [], mismatches = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 300)));
}
const a = A.readEnvelope(path.join(dir, "envelope.json"));
const b = B.readCsv(path.join(dir, "records.csv"));
const FIELDS = ["record", "asset", "chain", "deployment", "scope", "snapshot", "block", "units", "amount", "observed_at", "method", "coverage", "state", "reason", "rights", "revision"];
const norm = (r) => Object.fromEntries(FIELDS.map((f) => [f, r[f] ?? null]));
{
  for (const r of a.records) {
    const rb = b.find((x) => x.record === r.record);
    const same = JSON.stringify(norm(r)) === JSON.stringify(norm(rb));
    if (!same) mismatches.push({ record: r.record, a: norm(r), b: norm(rb) });
    check(`record ${r.record}: both consumers recover every field identically`, same, { a: norm(r), b: norm(rb) });
    for (const [k, v] of Object.entries(key.records[r.record])) {
      check(`record ${r.record}.${k} matches the answer key in both`, r[k] === v && rb[k] === v, { k, v, a: r[k], b: rb[k] });
    }
  }
  check("exact decimal strings survive (18 decimal places)", a.records[0].amount === "12.500000000000000001" && b[0].amount === "12.500000000000000001");
  check("a withheld amount is null in both, never zero", a.records[3].amount === null && b[3].amount === null);
  check("an unknown major version stops with an explicit result", A.readEnvelope(path.join(dir, "envelope-v2.json")).result === key.v2 && Number.isNaN(B.majorOf("x")) === true && B.majorOf("2.0") !== 1);
  check("a compatible optional field is preserved (A) and documented as ignored", a.ignored.includes(key.optional_field) && a.records[0].extra.tier_hint === "optional-new-field");
}
{
  const lines = fs.readFileSync(path.join(dir, "notifications.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const na = A.applyNotifications(a.records, lines), nb = B.replayNotifications(b, path.join(dir, "notifications.jsonl"));
  check("duplicate events: each consumer acknowledges the same successors once", JSON.stringify(na.acks) === JSON.stringify(key.acks) && JSON.stringify(nb.acks) === JSON.stringify(key.acks), { na: na.acks, nb: nb.acks });
  check("an older revision after a correction is history, not current", na.current.r5 === 2 && nb.current.r5 === 2 && na.history.r5.includes(1));
  check("a withdrawn revision restores the previous one and history is preserved", na.current.r2 === key.current_revision.r2 && nb.current.r2 === key.current_revision.r2 && JSON.stringify(na.history.r2) === JSON.stringify(key.history.r2) && JSON.stringify(nb.history.r2) === JSON.stringify(key.history.r2));
  // #803 residual: delivery order must not change the reconstruction.
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "recon-"));
  let differ = 0, orders = 0;
  const perm = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perm([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  for (const order of perm(lines)) {
    orders++;
    const f = path.join(tmp, "n.jsonl");
    fs.writeFileSync(f, order.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const oa = A.applyNotifications(a.records, order), ob = B.replayNotifications(b, f);
    if (JSON.stringify(oa.current) !== JSON.stringify(na.current) || JSON.stringify(ob.current) !== JSON.stringify(na.current)) differ++;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  check(`both consumers reconstruct the same current revisions in every delivery order (${orders} orders, #803 residual)`, differ === 0 && na.current.r2 === key.current_revision.r2, { differ });
}
{
  const snaps = JSON.parse(fs.readFileSync(path.join(dir, "snapshots.json"), "utf8"));
  for (const s of snaps) check(`snapshot ${s.case}: ${key.snapshots[s.case]} in both consumers (never advertised as full replay unless all inputs retained)`, A.classifySnapshot(s) === key.snapshots[s.case] && B.snapshotClass(s) === key.snapshots[s.case]);
}
{
  const srcA = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "consumers/reader-json.mjs"), "utf8");
  const srcB = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "consumers/reader-csv.mjs"), "utf8");
  check("the consumers import nothing from each other or from worker/", !/reader-csv|worker\//.test(srcA.replace(/^\/\/.*$/gm, "")) && !/reader-json|worker\//.test(srcB.replace(/^\/\/.*$/gm, "")));
  const cmp = { compared: a.records.length, mismatches, critical: mismatches.length };
  check("machine-readable comparison has zero critical mismatches", cmp.critical === 0, cmp);
}
{
  // S18-F01: a notification kind outside correction/withdrawal is reported, never applied.
  const os = await import("node:os");
  const rec = { ...a.records[0], record: "x1", revision: 1 };
  const odd = [{ event: "e1", record: "x1", revision: 2, kind: "retraction", at: "2026-12-11T00:00:00Z" }];
  const na = A.applyNotifications([rec], odd);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s18-f01-"));
  fs.writeFileSync(path.join(tmp, "n.jsonl"), odd.map((n) => JSON.stringify(n)).join("\n") + "\n");
  const nb = B.replayNotifications([rec], path.join(tmp, "n.jsonl"));
  check("an unknown notification kind changes no revision and is reported, in both consumers (S18-F01)",
    na.current.x1 === 1 && nb.current.x1 === 1 && na.acks.length === 0 && nb.acks.length === 0 && na.ignored.length === 1 && nb.ignored.length === 1, { na, nb });
  // S18-F02: a restricted or withheld record delivered with "0" is withheld and flagged, never zero.
  const bad = { ...a.records[3], amount: "0" };
  fs.writeFileSync(path.join(tmp, "e.json"), JSON.stringify({ schema: "review-interchange", version: "1.0", records: [bad] }));
  const ra = A.readEnvelope(path.join(tmp, "e.json")).records[0];
  const cols = FIELDS.join(",");
  fs.writeFileSync(path.join(tmp, "r.csv"), cols + "\n" + FIELDS.map((f) => bad[f] ?? "").join(",") + "\n");
  const rb = B.readCsv(path.join(tmp, "r.csv"))[0];
  check("a restricted record delivered with amount \"0\" is withheld and flagged in both consumers (S18-F02)",
    ra.amount === null && rb.amount === null && ra.amount_error === "restricted_amount_withheld" && rb.amount_error === "restricted_amount_withheld", { ra, rb });
}
{
  // S18-F03 and S18-F04 regression checks.
  const os = await import("node:os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s18-f03-"));
  const rec = { ...a.records[0], record: "x1", revision: 1, extra: undefined };
  const jl = (ns) => { const p = path.join(tmp, `n${Math.random()}.jsonl`); fs.writeFileSync(p, ns.map((n) => JSON.stringify(n)).join("\n") + "\n"); return p; };
  const allGone = [{ event: "e1", record: "x1", revision: 1, kind: "withdrawal", at: "2026-12-11T00:00:00Z" }];
  const na = A.applyNotifications([rec], allGone), nb = B.replayNotifications([rec], jl(allGone));
  check("every revision withdrawn leaves current null in both consumers, never -Infinity (S18-F03)", na.current.x1 === null && nb.current.x1 === null, { a: na.current.x1, b: String(nb.current.x1) });
  const offsets = [
    { event: "e1", record: "x1", revision: 2, kind: "correction", at: "2026-12-11T10:00:00+02:00" },
    { event: "e2", record: "x1", revision: 3, kind: "correction", at: "2026-12-11T09:00:00Z" },
  ];
  const oa = A.applyNotifications([rec], offsets), ob = B.replayNotifications([rec], jl(offsets));
  check("ISO 8601 offsets are ordered by instant in both consumers: 08:00Z before 09:00Z, both acknowledged (S18-F04)",
    oa.current.x1 === 3 && ob.current.x1 === 3 && oa.acks.length === 2 && ob.acks.length === 2, { oa: oa.acks, ob: ob.acks });
  const bad = { ...a.records[0], amount: "1e3", block: "100.5" };
  delete bad.extra;
  fs.writeFileSync(path.join(tmp, "e.json"), JSON.stringify({ schema: "review-interchange", version: "1.0", records: [bad] }));
  const ra = A.readEnvelope(path.join(tmp, "e.json")).records[0];
  fs.writeFileSync(path.join(tmp, "r.csv"), FIELDS.join(",") + "\n" + FIELDS.map((f) => bad[f] ?? "").join(",") + "\n");
  const rb = B.readCsv(path.join(tmp, "r.csv"))[0];
  check("\"1e3\" is flagged as not an exact decimal in both consumers (S18-F04)", ra.amount_error === "not_decimal" && rb.amount_error === "not_decimal", { ra: ra.amount_error, rb: rb.amount_error });
  check("block \"100.5\" is flagged and withheld, never truncated to 100, in both consumers (S18-F04)",
    ra.block === null && rb.block === null && ra.block_error === "not_integer" && rb.block_error === "not_integer", { a: ra.block, b: rb.block });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
