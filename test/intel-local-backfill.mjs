#!/usr/bin/env node
/* The historical backfill command, tools/intel/local/backfill.mjs, and its
 * record store (INT-012 #1080). A fake GitHub API over injected fetch, real
 * zip artifacts, files in a temporary directory. No network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { main } from "../tools/intel/local/backfill.mjs";
import { openPipeline, PipelineError } from "../tools/intel/local/pipeline.mjs";
import { openRecordStore } from "../tools/intel/local/records.mjs";
import { openWorkspace } from "../tools/intel/local/workspace.mjs";
import { createMemoryStore } from "../tools/intel/lib/backfill.mjs";
import { NOW, REPO, TOKEN, WF, dyingWorkspace, everything, github, records } from "./lib/intel-github.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), CLI = path.join(ROOT, "tools/intel/local/backfill.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "intel-backfill-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
let pass = 0, fail = 0, n = 0;
const check = (name, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(d ?? null)?.slice(0, 900)}`); };
const dir = (name) => path.join(TMP, `${++n}-${name}`);
const logs = [], realLog = console.log;
const FROM = "2026-12-01T00:00:00Z", TO = "2026-12-04T00:00:00Z", at = (s) => Date.parse(s);
const base = ["--repo", REPO, "--workflow", WF, "--artifact", "ci-intel-{attempt}", "--from", FROM, "--to", TO];
const run = async (gh, w, argv = [], deps = {}) => {
  console.log = (l) => logs.push(String(l));
  try { const r = await main([...base, "--workspace", w, ...argv], { fetchImpl: gh.fetchImpl, clock: () => NOW, sleep: async () => {}, env: { GH_TOKEN: TOKEN }, ...deps }); return { ...r, text: JSON.stringify(r.report) }; } finally { console.log = realLog; }
};
const workspace = () => { const w = dir("w"); openWorkspace(w, { create: true }).close(); return w; };
const rows = (w, sql, file = "intel.sqlite") => { const d = new DatabaseSync(path.join(w, file)); try { return d.prepare(sql).all(); } finally { d.close(); } };
const hashes = (w, delivered) => { const s = openRecordStore({ dir: w }, { delivered }); try { return JSON.stringify([s.hashes(), s.conflicts]); } finally { s.close(); } };
const staged = (w) => rows(w, "SELECT p.workflow_run_id AS run, p.run_attempt AS attempt FROM ei_evidence e JOIN ei_provenance p ON p.id = e.provenance_id ORDER BY 1, 2").map((x) => `${x.run}/${x.attempt}`).join();

const secret = "ghp_" + "A1b2C3d4".repeat(5);
const HISTORY = [
  { id: 101, created: at("2026-12-01T01:00:00Z") },
  { id: 102, created: at("2026-12-01T05:00:00Z"), attempts: 2 },
  { id: 103, created: at("2026-12-02T01:00:00Z"), artifacts: [] },
  { id: 104, created: at("2026-12-02T02:00:00Z"), artifacts: [{ name: "ci-intel-1", expired: true }] },
  { id: 105, created: at("2026-12-02T03:00:00Z"), event: "pull_request", head_branch: "feature", pull_requests: [{ number: 9 }] },
  { id: 106, created: at("2026-12-02T04:00:00Z"), artifacts: [{ name: "ci-intel-1", text: records({ run_id: 106, plant: `token ${secret}` }) }] },
  { id: 107, created: at("2026-12-02T05:00:00Z"), artifacts: [{ name: "ci-intel-1", text: records({ run_id: 107, plant: "someone" + "@" + "customer-mail.com" }) }] },
  { id: 108, created: at("2026-12-03T05:00:00Z") },
  { id: 109, created: at("2026-12-04T05:00:00Z") },
];
const EXPECT = "101/1,102/1,102/2,108/1";

console.log("a range, with and without delivery");
const ref = workspace(), gh = github(HISTORY), first = await run(gh, ref, ["--deliver"]);
{
  const r = first.report;
  check("the range is done, and only its trusted artifacts are staged evidence", first.code === 0 && r.state === "done" && r.done_until === TO && staged(ref) === EXPECT && r.evidence.staged === 4, r);
  check("what is missing is recorded and summed up", r.gaps.total === 4 && r.gaps.by_reason.absent === 1 && r.gaps.by_reason.expired === 1 && r.gaps.by_reason["not-ingested:held"] === 1 && r.gaps.by_reason["not-ingested:refused"] === 1 && r.gaps.listed.every((g) => Object.keys(g).join() === "scope,reason,cause") && r.gaps.listed.find((g) => g.reason === "not-ingested:refused").cause === "customer_data", r.gaps);
  check("a pull request's artifact has a receipt that says untrusted, and was not delivered", rows(ref, "SELECT record FROM records", "backfill-delivered.sqlite").map((x) => JSON.parse(x.record)).some((x) => x.kind === "ci.artifact-receipt" && x.run_id === 105 && x.trust === "untrusted") && !rows(ref, "SELECT run_id FROM ei_quarantine_provenance").some((x) => x.run_id === "105"));
  const reqs = gh.calls.length, again = await run(gh, ref, ["--deliver"]);
  check("the same command again: done, without a request", again.code === 0 && gh.calls.length === reqs, again.report);
  check("no token, credential or key in a report, file or log line", ![first.text, everything(fs, path, ref), logs.join()].some((t) => t.includes(TOKEN) || t.includes(secret) || t.includes("PRIVATE KEY")));
  check("the token goes to the API only", gh.calls.every((c) => (c.auth === `Bearer ${TOKEN}`) === (c.host === "api.github.com")));

  const w = workspace(), dry = await run(github(HISTORY), w);
  check("without --deliver nothing enters the pipeline", dry.code === 0 && staged(w) === "" && rows(w, "SELECT COUNT(*) AS n FROM objects", "quarantine.r2.sqlite")[0].n === 0 && dry.report.evidence === undefined, dry.report);
  const then = await run(github(HISTORY), w, ["--deliver"]);
  check("a delivery after a run without one passes over nothing", then.code === 0 && staged(w) === EXPECT, then.report);
  const other = await run(github(HISTORY), ref, ["--deliver", "--to", "2026-12-05T00:00:00Z"]);
  check("a longer range has its own checkpoint and adds only what is new", other.code === 0 && staged(ref) === `${EXPECT},109/1` && other.report.conflicts === 0 && other.report.evidence.staged === 1, other.report);
}
const REF = workspace(); await run(github(HISTORY), REF, ["--deliver"]);
const want = hashes(REF, true);

console.log("interrupted at any point, then run again");
{
  const lapseIn = (w) => async () => { const d = new DatabaseSync(path.join(w, "intel.sqlite")); d.prepare("UPDATE ei_queue_effects SET lease_until = lease_until - 600000 WHERE state = 'processing'").run(); d.close(); };
  const same = (w, r) => r.code === 0 && staged(w) === EXPECT && hashes(w, true) === want && rows(w, "SELECT state FROM ei_queue_effects").every((e) => e.state === "done");
  // The network goes away for good after k requests.
  const total = (() => { const g = github(HISTORY); return run(g, workspace(), ["--deliver"]).then(() => g.calls.length); })();
  let wrong = [], cuts = 0;
  for (let k = 0; k < await total; k += 3) {
    const w = workspace(), g = github(HISTORY);
    let used = 0;
    const cut = await run({ fetchImpl: (u, i) => { if (++used > k) throw new Error("gone"); return g.fetchImpl(u, i); } }, w, ["--deliver"]);
    if (cut.code === 1 && cut.report.state === "failed") cuts++;
    const r = await run(g, w, ["--deliver"]);
    if (!same(w, r)) wrong.push([k, cut.report, r.report]);
  }
  check(`the network lost after 0 to ${await total} requests: the next run ends with the reference records, evidence and no conflict`, wrong.length === 0 && cuts > 5, [cuts, ...wrong.slice(0, 1)]);
  // The process dies between two uses of the stores.
  const count = dyingWorkspace(openWorkspace, Infinity); await run(github(HISTORY), workspace(), ["--deliver"], { openWorkspace: count.open });
  wrong = []; cuts = 0;
  for (let k = 1; k < count.state.used; k += 7) {
    const w = workspace(), cut = await run(github(HISTORY), w, ["--deliver"], { openWorkspace: dyingWorkspace(openWorkspace, k).open });
    if (cut.code !== 0) cuts++;
    const r = await run(github(HISTORY), w, ["--deliver"], { sleep: lapseIn(w) });
    if (!same(w, r)) wrong.push([k, cut.report, r.report]);
  }
  check(`killed after 1 to ${count.state.used} uses of the stores: the same`, wrong.length === 0 && cuts > 5, [cuts, ...wrong.slice(0, 1)]);
  // The process dies after the evidence is staged, before its receipt is written.
  const w = workspace();
  const died = await run(github(HISTORY), w, ["--deliver"], { openPipeline: (ws, o) => { const p = openPipeline(ws, o); return { ...p, deliver: async (b) => { await p.deliver(b); throw new Error("killed at someones-choice"); } }; } });
  const before = staged(w), r = await run(github(HISTORY), w, ["--deliver"]);
  const closed = await run(github(HISTORY), workspace(), [], { openWorkspace: () => { throw new SyntaxError("someones-choice is not valid JSON"); } });
  check("an unexpected error is named, its message is not printed", died.report.state === "failed" && closed.report.detail === "SyntaxError" && !JSON.stringify([died.report, closed.report]).includes("someones-choice"), [died.report, closed.report]);
  check("killed between evidence and receipt: nothing twice", before === "102/1" && same(w, r), [before, r.report]);
}

console.log("rate limits and failures");
{
  let t = NOW;
  const w = workspace(), g = github(HISTORY, { faults: [{ match: /runs\/102\/artifacts/, times: 1, status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 1500) } }] });
  const p = await run(g, w, ["--deliver"], { clock: () => t });
  check("a long rate limit pauses, with the time to resume", p.code === 1 && p.report.state === "paused" && p.report.resume_after === "2026-12-19T12:25:00Z", p.report);
  const calls = g.calls.length, early = await run(g, w, ["--deliver"], { clock: () => t });
  check("before that time nothing is asked", early.code === 1 && early.report.state === "paused" && g.calls.length === calls);
  t = NOW + 1501e3;
  const on = await run(g, w, ["--deliver"], { clock: () => t });
  check("after it the range is finished", on.code === 0 && staged(w) === EXPECT, on.report);

  const w2 = workspace(), busy = await run(github(HISTORY), w2, ["--deliver"], { openPipeline: () => ({ deliver: async () => { throw new PipelineError("too_many_requests", { retry_after_s: 1200 }); }, close() {} }) });
  check("the pipeline's own quota stops it on that artifact and says when to go on; no gap is made of it", busy.code === 1 && busy.report.state === "failed" && busy.report.resume_after === "2026-12-19T12:20:00Z" && busy.report.gaps.total === 0, busy.report);
  check("and the next run delivers it", (await run(github(HISTORY), w2, ["--deliver"])).code === 0 && staged(w2) === EXPECT);

  const denied = await run(github(HISTORY, { faults: [{ match: /workflows\//, times: 9, status: 401 }] }), workspace());
  check("401 fails with the range where it was", denied.code === 1 && denied.report.state === "failed" && denied.report.done_until === FROM, denied.report);
  const w3 = workspace(); await run(github(HISTORY), w3);
  const d = new DatabaseSync(path.join(w3, "backfill.sqlite")); d.prepare("UPDATE checkpoints SET checkpoint = json_set(checkpoint, '$.repo', 'other/repo')").run(); d.close();
  const g3 = github(HISTORY), bent = await run(g3, w3);
  check("a changed checkpoint is refused without a request", bent.code === 1 && bent.report.state === "refused" && g3.calls.length === 0, bent.report);
}

console.log("the record store");
{
  const w = workspace(), a = openRecordStore({ dir: w }), m = createMemoryStore();
  const recs = [{ id: "b", kind: "k", v: 1, detail: "x" }, { id: "a", kind: "k", v: 1 }, { id: "b", detail: "y", v: 1, kind: "k" }, { id: "b", kind: "k", v: 2 }];
  const answers = (s) => recs.map((r) => s.put(r)).join();
  check("it answers as the library's memory store does", answers(a) === "added,added,duplicate,conflict" && answers(m) === "added,added,duplicate,conflict" && JSON.stringify(a.toJSON()) === JSON.stringify(m.toJSON()) && JSON.stringify(a.hashes()) === JSON.stringify(m.hashes()) && a.has("a") && !a.has("c") && a.get("c") === null && a.get("b").v === 1);
  a.put(recs[3]); a.close();
  const b = openRecordStore({ dir: w });
  check("records and conflicts are there after it is opened again, a repeated conflict once", b.records().length === 2 && b.conflicts.length === 1 && b.get("b").v === 1);
  check("a record without an id is refused", (() => { try { b.put({}); return false; } catch { return true; } })());
  b.close();
  check("its file is private to its owner", (fs.statSync(path.join(w, "backfill.sqlite")).mode & 0o077) === 0);
}

console.log("the command line");
{
  for (const [label, argv] of [["a range that ends today", ["--to", "2026-12-19T11:00:00Z"]], ["a range the wrong way round", ["--from", "2026-12-05T00:00:00Z"]], ["a workflow outside .github/workflows", ["--workflow", "tests.yml"]], ["an unknown option", ["--force"]]]) {
    const g = github(HISTORY), r = await run(g, dir("none"), argv);
    check(`usage: ${label}`, r.code === 2 && r.report.reason === "usage" && g.calls.length === 0, r.report);
  }
  check("a workspace that does not exist is an error", (await run(github(HISTORY), dir("none"))).report.reason === "no-workspace");
  check("no token: refused", (await run(github(HISTORY), workspace(), [], { env: {} })).report.reason === "no-token");
  const p = spawnSync(process.execPath, ["--no-warnings", CLI, ...base, "--workspace", workspace()], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  check("the program prints one JSON report and sets the exit code", p.status === 1 && JSON.parse(p.stdout).reason === "no-token", p);
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
