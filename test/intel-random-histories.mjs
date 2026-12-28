/* Random histories against the intelligence stores (#1166, #1085, #1090, #1091).
 *
 * The other intel suites use chosen examples. This one draws histories from
 * fixed seeds and checks what must hold after every step:
 *   crosswalk  the JSON log alone replays to the same store; a refusal changes
 *              nothing; an ambiguous name has a question to decide, or an
 *              unsupported merge whose split asks it again; when every live
 *              merge is split, each identity is itself again
 *   rights     nothing is permitted without a record; a merge never permits
 *              what was not permitted; a revoked use stays off for every name
 *   processor  with store faults, lost answers and duplicate deliveries, one
 *              batch ends as one evidence row with the right bytes, or as a
 *              dead letter; never as two rows, and never as nothing
 *
 * Synthetic data and a key made here. No network.
 *   node --no-warnings --import ./test/lib/net-guard.mjs test/intel-random-histories.mjs
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import * as X from "../tools/intel/lib/crosswalk.js";
import * as R from "../tools/intel/lib/rights.js";
import { MemoryR2 } from "../tools/intel/lib/backup.js";
import { processorRole } from "../tools/intel/lib/pipeline.mjs";
import { ingestRole } from "../tools/intel/lib/ingest-role.mjs";
import { buildRecords } from "../tools/intel/ci/emit.mjs";
import { buildIngestBatches, signIngestRequest } from "../tools/intel/lib/collector.mjs";
import { generateSigningKeyPair } from "../tools/intel/lib/signature.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS  " : "FAIL  "}${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 600)}`}`);
}
const generator = (seed) => { let s = seed; return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x80000000); };
const digest = (s) => "sha256:" + X.sha256Hex(s), EVIDENCE = [digest("evidence")], allowed = { authorize: () => true };
let clock = Date.parse("2026-01-01T00:00:00Z");
const later = () => new Date(clock += 1000).toISOString();
const observe = (s, agent, ref, uri, content) => X.ingest(s, { kind: "knowledge", agent_id: agent, agent_ref: ref, source: { system: "s", uri }, source_revision: "1", content_digest: digest(content), observed_at: later() });

// ---------------------------------------------------------------- crosswalk
{
  const rnd = generator(1), pick = (a) => a[Math.floor(rnd() * a.length)];
  const whole = (s) => JSON.stringify([X.snapshot(s), [...s.sources], [...s.merge_candidates], [...s.split_merges], [...s.observations], s.log]);
  const fromLog = (s) => X.replay(JSON.parse(JSON.stringify(s.log)));
  const bad = { replay: [], refusal: [], question: [], undo: [] }, count = { merge: 0, split: 0, alias: 0, distinct: 0 };
  let withoutQuestion = 0;
  for (let run = 0; run < 150; run++) {
    const s = X.createStore(), names = new Map();
    for (let i = 0; i < 40; i++) {
      const candidates = [...s.candidates.values()];
      if (rnd() < 0.45 || !candidates.length) {
        const agent = pick(["a1", "a2"]), ref = `r${Math.floor(rnd() * 6)}`;
        names.set(agent + ref, { agent_id: agent, agent_ref: ref });
        observe(s, agent, ref, `u${Math.floor(rnd() * 6)}`, `c${Math.floor(rnd() * 4)}`);
      } else {
        const c = pick(candidates), decision = c.status === "pending" ? pick(["merge", "merge", "merge", "alias", "distinct"]) : "split", before = whole(s);
        const r = X.decide(s, { candidate_id: c.candidate_id, decision, reviewer: pick(["rev1", "rev2", "rev3"]), reason: "x", at: later(), survivor: pick([c.a, c.b]), alias: c.alias, evidence: EVIDENCE }, allowed);
        if (r.ok) count[decision]++; else if (whole(s) !== before) bad.refusal.push([run, i, r.rejection.code]);
      }
      if (whole(fromLog(s)) !== whole(s)) bad.replay.push([run, i]);
      for (const n of names.values()) {
        const r = X.resolve(s, n);
        if (r.status !== "pending" || r.candidates.length) continue;
        // Rare: the question was answered by a merge that a split has since left unsupported.
        // open() lists that merge, and splitting it must ask again.
        withoutQuestion++;
        const copy = fromLog(s);
        for (const id of X.unsupportedMerges(copy)) X.decide(copy, { candidate_id: id, decision: "split", reviewer: "undo1", reason: "unsupported", at: later(), evidence: EVIDENCE }, allowed);
        const then = X.resolve(copy, n);
        if (then.status === "pending" && !then.candidates.length) bad.question.push([run, i, n]);
      }
    }
    for (let id; (id = [...s.merge_candidates.values()][0]);) {
      const reviewer = s.candidates.get(id).decision.reviewer === "undo1" ? "undo2" : "undo1";
      const r = X.decide(s, { candidate_id: id, decision: "split", reviewer, reason: "undo", at: later(), evidence: EVIDENCE }, allowed);
      if (!r.ok) { bad.undo.push([run, r.rejection.code]); break; }
    }
    if ([...s.canonicals.keys()].some((id) => X.resolve(s, id).canonical_id !== id) || whole(fromLog(s)) !== whole(s)) bad.undo.push([run]);
  }
  check(`crosswalk: the histories hold every kind of decision (${JSON.stringify(count)})`, Object.values(count).every((n) => n > 50), count);
  check("crosswalk: the log alone replays to the same store after every step", !bad.replay.length, bad.replay.slice(0, 3));
  check("crosswalk: a refused decision changes nothing", !bad.refusal.length, bad.refusal.slice(0, 3));
  check(`crosswalk: an ambiguous name has a question, or an unsupported merge whose split asks it (${withoutQuestion} steps)`, !bad.question.length, bad.question.slice(0, 3));
  check("crosswalk: every live merge can be split, and then each identity is itself again", !bad.undo.length, bad.undo.slice(0, 3));
}

// ---------------------------------------------------------------- rights
{
  const rnd = generator(9), pick = (a) => a[Math.floor(rnd() * a.length)], uses = R.USES.slice(0, 3);
  const bad = { none: 0, merge: [], revoke: [] };
  let merges = 0, revocations = 0, permitted = 0;
  for (let run = 0; run < 100; run++) {
    const s = X.createStore(), ledger = R.createLedger(), ids = Array.from({ length: 5 }, (_, i) => observe(s, "a", `r${i}`, `u${i}`, `same${i % 2}`).canonical_id);
    const now = () => { const at = new Date(clock + 1).toISOString(); return new Map(ids.flatMap((id) => R.USES.map((u) => [`${id} ${u}`, R.evaluate(ledger, s, id, u, at).permitted]))); };
    if ([...now().values()].some(Boolean)) bad.none++;
    for (let i = 0; i < 18; i++) {
      const x = rnd(), id = pick(ids), before = now();
      if (x < 0.5) R.recordRight(ledger, s, { subject: id, use: pick(uses), state: pick(["granted", "granted", "granted", "denied", "unresolved"]), source: "licence", licence_ref: `L${Math.floor(rnd() * 9)}`, grantor: "g", valid_from: later(), recorded_by: "st", recorded_at: later() }, allowed);
      else if (x < 0.6) {
        const use = pick(uses);
        if (!R.revoke(ledger, s, { subject: id, uses: [use], reason: "x", revoked_by: "st", at: later() }, allowed).ok) continue;
        revocations++;
        const after = now();
        if (X.namesOf(s, id).canonical_ids.some((m) => after.get(`${m} ${use}`))) bad.revoke.push([run, i, use]);
      } else {
        const c = pick([...s.candidates.values()]), decision = c.status === "pending" ? "merge" : "split";
        if (!X.decide(s, { candidate_id: c.candidate_id, decision, reviewer: pick(["r1", "r2"]), reason: "x", at: later(), survivor: c.a, evidence: EVIDENCE }, allowed).ok || decision !== "merge") continue;
        merges++;
        for (const [k, v] of now()) if (v && !before.get(k)) bad.merge.push([run, i, k]);
      }
      for (const v of now().values()) if (v) permitted++;
    }
  }
  check(`rights: the histories hold merges, revocations and permitted uses (${merges}, ${revocations}, ${permitted})`, merges > 50 && revocations > 50 && permitted > 50);
  check("rights: nothing is permitted without a record", bad.none === 0);
  check("rights: a merge never permits what was not permitted before", !bad.merge.length, bad.merge.slice(0, 3));
  check("rights: a revoked use is off for every name of the item at once", !bad.revoke.length, bad.revoke.slice(0, 3));
}

// ---------------------------------------------------------------- processor
{
  const rnd = generator(5), start = Date.now(), isoS = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";
  let now = start;
  /** Fails before the store acts, or after it: then only the answer is lost. */
  const unsure = async (rate, fn) => { if (rnd() < rate) throw new Error("fault"); const r = await fn(); if (rnd() < rate) throw new Error("answer lost"); return r; };
  class Bucket extends MemoryR2 {
    rate = 0;
    put(key, bytes, opts = {}) { return unsure(this.rate, async () => { if (opts.onlyIf && this.map.has(key)) return null; const r = await super.put(key, bytes, opts); this.map.get(key).uploaded = new Date(now); return r; }); }
    get(key) { return unsure(this.rate, async () => { const o = await super.get(key); return o && { ...o, uploaded: this.map.get(key).uploaded, text: async () => new TextDecoder().decode(await o.arrayBuffer()) }; }); }
    delete(keys) { return unsure(this.rate, async () => { for (const k of [keys].flat()) this.map.delete(k); }); }
    async list({ prefix = "", startAfter = "", limit = 1000 } = {}) {
      const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix) && k > startAfter).sort().slice(0, limit);
      return { objects: keys.map((key) => ({ key, size: this.map.get(key).bytes.length, uploaded: this.map.get(key).uploaded })), truncated: false };
    }
  }
  const faulty = (db, state) => {
    const statement = (s) => ({ raw: s, bind: (...a) => statement(s.bind(...a)), ...Object.fromEntries(["first", "all", "run"].map((m) => [m, (...a) => unsure(state.rate, () => s[m](...a))])) });
    return { prepare: (sql) => statement(db.prepare(sql)), batch: (list) => unsure(state.rate, () => db.batch(list.map((s) => s.raw))) };
  };
  const key = await generateSigningKeyPair(), KEYS = JSON.stringify({ c1: { identity: "collector", public_key: key.public_key, not_before: isoS(start - 86400e3), not_after: isoS(start + 80 * 86400e3), status: "active" } });
  const ends = { staged: 0, dead: 0 }, bad = [];
  for (let run = 1; run <= 40; run++) {
    const db = new D1(path.join(root, "tools/intel/infra/migrations")), quarantine = new Bucket("q"), evidence = new Bucket("e"), state = { rate: 0 };
    let messages = [], most = 0;
    const queue = { send: async (body) => { messages.push({ body, deliveries: 0 }); }, metrics: async () => ({ backlogCount: 0 }) }, T0 = start - 3600e3;
    const text = buildRecords({ results: [{ name: "test/a.mjs", code: 1, signal: null, status: "failed", passed: 1, total: 2, ms: 5, startedAt: T0, timedOut: false, firstFailure: "x", assertions: [{ name: "ok", outcome: "passed" }, { name: `bad ${run}`, outcome: "failed" }] }], startedAt: T0, finishedAt: T0 + 1000, exitCode: 1,
      provenance: { repository: "o/r", commit: "a".repeat(40), ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: String(run), run_attempt: 1, job: "j", workflow: "Tests", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: isoS(T0) } }).map((r) => JSON.stringify(r) + "\n").join("");
    const built = buildIngestBatches({ state: "accepted", envelope: { trust: "trusted", artifact: { name: "n" }, provenance: { repo: "o/r", head_sha: "a".repeat(40), run_id: run, run_attempt: 1, workflow_path: ".github/workflows/tests.yml" } }, entries: [{ name: "a.jsonl", data: Buffer.from(text) }] }, { batch_id: `b${run}`, created_at: isoS(start) });
    const ingest = ingestRole({ INTEL_QUARANTINE: quarantine, INTEL_PROCESSING: queue }, { sink: () => {} });
    const env = { INTEL_QUARANTINE: quarantine, INTEL_PROCESSING: queue, INTEL_ENVIRONMENT: "intel-local", INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled", INTEL_COLLECTOR_VERIFY_KEYS: KEYS };
    // The collector signs and sends again until it is accepted, and sometimes once more.
    quarantine.rate = 0.05;
    for (let i = 0; i < 40; i++) {
      const r = await signIngestRequest({ body: built.batches[0].body, privateKey: key.privateKey, key_id: "c1" });
      const a = await ingest.fetch(new Request("https://ingest.invalid" + r.path, { method: "POST", headers: r.headers, body: r.body }), env).catch(() => null);
      if (a?.ok && rnd() < 0.7) break;
    }
    const role = processorRole({ INTEL_DB: faulty(db, state), INTEL_QUARANTINE: quarantine, INTEL_EVIDENCE: evidence, INTEL_PROCESSING: queue, INTEL_COLLECTOR_VERIFY_KEYS: KEYS }, { now: () => now });
    state.rate = 0.03; evidence.rate = 0.05;
    for (let i = 0; i < 40; i++) {
      if (i === 30) state.rate = quarantine.rate = evidence.rate = 0;
      if (messages.length && rnd() < 0.3) messages.push({ ...messages[0] });
      const batch = messages.splice(0, 1 + Math.floor(rnd() * 3)), again = (m) => { if (m.deliveries < 4) messages.push(m); };
      await Promise.all(batch.map((m) => { m.deliveries++; return role.processBatch({ messages: [{ id: `p${i}`, body: structuredClone(m.body), attempts: m.deliveries, ack() {}, retry() { again(m); } }] }).catch(() => again(m)); }));
      now += 400e3;
      if (i % 8 === 7) { now += 3 * 3600e3; for (const step of ["repairDeadLetters", "resendStranded", "sweep"]) await role[step]().catch(() => {}); }
      most = Math.max(most, db.db.prepare("SELECT count(*) AS n FROM ei_evidence").get().n);
    }
    now = start; messages = [];
    const row = db.db.prepare("SELECT artifact_digest FROM ei_evidence").get(), effect = db.db.prepare("SELECT state FROM ei_queue_effects").get(), letters = db.db.prepare("SELECT count(*) AS n FROM ei_queue_dead_letters").get().n;
    const right = row && new TextDecoder().decode(evidence.map.get(`sha256/${row.artifact_digest}`)?.bytes) === text;
    if (most <= 1 && effect?.state === "done" && right) ends.staged++;
    else if (most <= 1 && effect?.state === "dead" && letters && (!row || right)) ends.dead++;
    else bad.push({ run, most, effect: effect?.state ?? null, letters, right });
  }
  check(`processor: faults are frequent enough to matter, and most batches still arrive (${ends.staged} staged, ${ends.dead} dead letters)`, ends.staged > 10 && ends.dead > 0, ends);
  check("processor: one evidence row with the artifact's bytes, or a dead letter; never two rows and never nothing", !bad.length, bad.slice(0, 3));
}

console.log(`\nsuite-result ${JSON.stringify({ suite: "intel-random-histories", passed, failed, total: passed + failed })}`);
process.exit(failed ? 1 : 0);
