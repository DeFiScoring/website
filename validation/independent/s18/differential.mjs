// Runs consumers A (test/consumers/reader-json.mjs), B (test/consumers/reader-csv.mjs)
// and the independent consumer C (./consumer-c.mjs) over the differential cases and
// returns expected versus observed for each. Pure: writes only to a temp directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as A from "../../../test/consumers/reader-json.mjs";
import * as B from "../../../test/consumers/reader-csv.mjs";
import * as C from "./consumer-c.mjs";
import { RECORD_CASES, VERSION_CASES, NOTE_CASES, toCsv, BASE_RECORD } from "./differential-cases.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, "../../reconstruction");

function tmpFile(name, body) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "s18-diff-"));
  const p = path.join(d, name);
  fs.writeFileSync(p, body);
  return p;
}
const envelope = (records, version = "1.2") => JSON.stringify({ schema: "review-interchange", version, records });
const safe = (fn) => { try { return { value: fn() }; } catch (e) { return { threw: String(e.message || e) } } };
// Strict structural equality: JSON.stringify would turn -Infinity and NaN into null.
const same = (a, b) => {
  if (typeof a === "number" || typeof b === "number") return Object.is(a, b);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
};

// ---- record cases -----------------------------------------------------------
function observeRecord(c) {
  const out = {};
  if (!c.csvOnly) {
    out.A = safe(() => {
      const r = A.readEnvelope(tmpFile("e.json", envelope([c.rec])));
      return { rec: r.records?.[0], flagged: r.result !== "ok" || !!r.records?.[0]?.amount_error || !!r.records?.[0]?.block_error };
    });
    out.C_json = safe(() => {
      const r = C.readEnvelope(envelope([c.rec]));
      return { rec: r.records?.[0], flagged: r.result !== "ok" };
    });
  }
  out.B = safe(() => {
    const rows = B.readCsv(tmpFile("r.csv", toCsv([c.rec], c.csvOptions)));
    const rec = rows[0];
    return { rec, flagged: !!(rec && (rec.amount_error || rec.block_error)) };
  });
  out.C_csv = safe(() => {
    const r = C.readCsv(toCsv([c.rec], c.csvOptions));
    return { rec: r.records?.[0], flagged: r.result !== "ok" };
  });
  return out;
}
function judgeRecord(c, obs) {
  if (obs.threw) return { pass: c.expect.flagged === true, observed: { threw: obs.threw } };
  const v = obs.value;
  const observed = {};
  let pass = true;
  for (const [k, want] of Object.entries(c.expect)) {
    const got = k === "flagged" ? v.flagged : v.rec?.[k] === undefined ? "<absent>" : v.rec[k];
    observed[k] = got;
    if (!same(got, want)) pass = false;
  }
  return { pass, observed };
}

// ---- version cases ----------------------------------------------------------
function observeVersion(c) {
  const body = envelope([BASE_RECORD], c.version);
  const a = safe(() => A.readEnvelope(tmpFile("e.json", body)).result);
  const b = safe(() => (B.majorOf(c.version) === 1 ? "ok" : "unsupported_version"));
  const cc = safe(() => { const r = C.readEnvelope(body).result; return r === "invalid" ? "ok" : r; });
  return { A: a, B: b, C_json: cc };
}

// ---- notification cases -----------------------------------------------------
function observeNotes(c) {
  const rec = { ...BASE_RECORD };
  const jsonl = c.notes.map((n) => JSON.stringify(n)).join("\n") + "\n";
  const a = safe(() => { const r = A.applyNotifications([rec], c.notes); return { current: r.current.x1, acks: r.acks }; });
  const b = safe(() => { const r = B.replayNotifications([rec], tmpFile("n.jsonl", jsonl)); return { current: r.current.x1, acks: r.acks }; });
  const cc = safe(() => {
    const r = C.applyNotifications([rec], C.parseNotifications(jsonl));
    return { current: r.records.x1?.current_revision ?? null, acks: r.acknowledged.map((k) => { const [x, v] = k.split("|"); return [x, Number(v)]; }), conflicts: r.conflicts ?? [] };
  });
  return { A: a, B: b, C: cc };
}
function judgeNotes(c, obs) {
  if (obs.threw) return { pass: false, observed: { threw: obs.threw } };
  const v = obs.value;
  if ("conflict_reported" in c.expect) {
    const reported = Array.isArray(v.conflicts) && v.conflicts.length > 0;
    return { pass: reported === c.expect.conflict_reported, observed: { conflict_reported: reported, current: v.current } };
  }
  const sortAcks = (x) => [...x].map((p) => p.join("|")).sort();
  const observed = { current: Number.isFinite(v.current) || v.current === null ? v.current : String(v.current), acks: v.acks };
  const pass = same(v.current, c.expect.current) && same(sortAcks(v.acks), sortAcks(c.expect.acks));
  return { pass, observed };
}

// ---- answer key and ordering invariance for C ------------------------------
function answerKeyForC() {
  const key = JSON.parse(fs.readFileSync(path.join(fixtures, "answer-key.json"), "utf8"));
  const env = C.readEnvelope(fs.readFileSync(path.join(fixtures, "envelope.json"), "utf8"));
  const csv = C.readCsv(fs.readFileSync(path.join(fixtures, "records.csv"), "utf8"));
  const v2 = C.readEnvelope(fs.readFileSync(path.join(fixtures, "envelope-v2.json"), "utf8"));
  const notes = C.parseNotifications(fs.readFileSync(path.join(fixtures, "notifications.jsonl"), "utf8"));
  const applied = C.applyNotifications(env.records, notes);
  const snaps = JSON.parse(fs.readFileSync(path.join(fixtures, "snapshots.json"), "utf8"));
  const rows = [];
  const row = (item, expected, observed) => rows.push({ item, expected, observed, pass: same(expected, observed) });
  for (const [rec, fields] of Object.entries(key.records)) {
    for (const [k, v] of Object.entries(fields)) {
      row(`json ${rec}.${k}`, v, env.records.find((r) => r.record === rec)?.[k]);
      row(`csv ${rec}.${k}`, v, csv.records.find((r) => r.record === rec)?.[k]);
    }
  }
  row("v2 envelope", key.v2, v2.result);
  row("optional field preserved", key.optional_field, Object.keys(env.records[0].extra ?? {})[0]);
  row("acks (set)", key.acks.map((p) => p.join("|")).sort(), applied.acknowledged);
  for (const [rec, v] of Object.entries(key.current_revision)) row(`current ${rec}`, v, applied.records[rec].current_revision);
  for (const [rec, v] of Object.entries(key.history)) {
    const seen = new Set([env.records.find((r) => r.record === rec).revision]);
    for (const h of applied.records[rec].history) seen.add(Number(h.split(":r")[1]));
    row(`history ${rec}`, v, [...seen].sort((x, y) => x - y));
  }
  for (const s of snaps) row(`snapshot ${s.case}`, key.snapshots[s.case], C.classifySnapshot(s));
  // JSON and CSV must agree record by record (extra fields aside).
  for (const r of env.records) {
    const { extra, ...j } = r;
    row(`json = csv for ${r.record}`, true, same(j, csv.records.find((x) => x.record === r.record)));
  }
  // Every delivery order of the fixture notifications gives the same state.
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  const ref = JSON.stringify(applied);
  const orders = perms(notes);
  const stable = orders.every((o) => JSON.stringify(C.applyNotifications(env.records, o)) === ref);
  row(`same state in all ${orders.length} delivery orders`, true, stable);
  return rows;
}

export function runDifferential() {
  const cases = [];
  for (const c of RECORD_CASES) {
    const obs = observeRecord(c);
    const per = {};
    for (const [who, o] of Object.entries(obs)) per[who] = judgeRecord(c, o);
    cases.push({ id: c.id, title: c.title, basis: c.basis, expected: c.expect, consumers: per });
  }
  for (const c of VERSION_CASES) {
    const obs = observeVersion(c);
    const per = {};
    for (const [who, o] of Object.entries(obs)) per[who] = { pass: o.value === c.expect, observed: o.threw ? { threw: o.threw } : o.value };
    cases.push({ id: c.id, title: `envelope version "${c.version}"`, basis: c.basis, expected: c.expect, consumers: per });
  }
  for (const c of NOTE_CASES) {
    const obs = observeNotes(c);
    const per = {};
    for (const [who, o] of Object.entries(obs)) per[who] = judgeNotes(c, o);
    cases.push({ id: c.id, title: c.title, basis: c.basis, expected: c.expect, consumers: per });
  }
  return { answer_key_c: answerKeyForC(), cases };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = runDifferential();
  if (process.argv.includes("--json")) { console.log(JSON.stringify(r, null, 1)); process.exit(0); }
  const akFail = r.answer_key_c.filter((x) => !x.pass);
  console.log(`answer key vs C: ${r.answer_key_c.length - akFail.length}/${r.answer_key_c.length}`);
  for (const f of akFail) console.log("  MISMATCH", JSON.stringify(f));
  for (const c of r.cases) {
    const cells = Object.entries(c.consumers).map(([w, v]) => `${w}:${v.pass ? "ok" : "FAIL " + JSON.stringify(v.observed)}`);
    console.log(`${c.id} [${c.basis}] ${c.title}\n    ${cells.join("\n    ")}`);
  }
}
