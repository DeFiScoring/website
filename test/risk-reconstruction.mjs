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
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
