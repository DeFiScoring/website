#!/usr/bin/env node
/* The trusted collector command, tools/intel/local/collect.mjs, and the local
 * pipeline it delivers into (INT-011 #1079, INT-013 #1081, INT-017 #1085).
 * A fake GitHub API and a fake ingest endpoint over injected fetch; files in a
 * temporary directory; keys made for the run. No network.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { MAX_SENDS, MAX_WAIT_S, SIGNING_KEY_ENV, expectedNames, main } from "../tools/intel/local/collect.mjs";
import { openPipeline } from "../tools/intel/local/pipeline.mjs";
import { openWorkspace } from "../tools/intel/local/workspace.mjs";
import * as backup from "../tools/intel/local/backup.mjs";
import { memoryNonceStore, toBase64Url, verifyRequest } from "../tools/intel/lib/signature.js";
import { NOW, REPO, TOKEN, dyingWorkspace, everything, github, records, zip } from "./lib/intel-github.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), CLI = path.join(ROOT, "tools/intel/local/collect.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "intel-collect-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
let pass = 0, fail = 0, n = 0;
const check = (name, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(d ?? null)?.slice(0, 900)}`); };
const dir = (name) => path.join(TMP, `${++n}-${name}`);
const logs = [], realLog = console.log;

const names = ["--artifact", "ci-intel-{attempt}"];
const run = async (gh, argv, { env = {}, ...deps } = {}) => {
  const sleeps = [];
  console.log = (l) => logs.push(String(l));
  try {
    const r = await main(["--repo", REPO, "--run", "7001", ...names, ...argv], { fetchImpl: gh.fetchImpl, clock: () => NOW, sleep: async (ms) => { sleeps.push(ms / 1000); }, env: { GH_TOKEN: TOKEN, ...env }, ...deps });
    return { ...r, sleeps, text: JSON.stringify(r.report) };
  } finally { console.log = realLog; }
};
const workspace = () => { const w = dir("w"); openWorkspace(w, { create: true }).close(); return w; };
const rows = (w, sql, file = "intel.sqlite") => { const d = new DatabaseSync(path.join(w, file)); try { return d.prepare(sql).all(); } finally { d.close(); } };
const evidence = (w) => rows(w, "SELECT * FROM ei_evidence");
const effects = (w) => rows(w, "SELECT * FROM ei_queue_effects ORDER BY rowid");

console.log("a run to staged evidence in a workspace");
{
  const w = workspace(), gh = github([{ id: 7001 }]);
  const r = await run(gh, ["--workspace", w]);
  const [a] = r.report.artifacts, ev = evidence(w);
  check("the artifact ends as one staged evidence row, admitted by nobody", r.code === 0 && r.report.state === "done" && a.state === "staged" && a.trust === "trusted" && ev.length === 1 && ev[0].id === a.evidence_id && ev[0].state === "staged" && ev[0].decided_at === null, r);
  check("the evidence object is the artifact's own records", rows(w, "SELECT bytes FROM objects", "evidence.r2.sqlite").map((x) => Buffer.from(x.bytes).toString()).join("") === records({ run_id: 7001 }));
  check("the token goes to the API only", gh.calls.length > 3 && gh.calls.every((c) => (c.auth === `Bearer ${TOKEN}`) === (c.host === "api.github.com")));
  const keyRows = rows(w, "SELECT * FROM keys", "ingest-keys.sqlite");
  check("only the public half of the run's key is kept, and it is the one the evidence names", keyRows.length === 1 && Object.keys(JSON.parse(keyRows[0].entry)).sort().join() === "identity,not_after,not_before,public_key,status" && rows(w, "SELECT collector FROM ei_quarantine_provenance")[0].collector === keyRows[0].key_id, keyRows);
  check("no receipt is left waiting", rows(w, "SELECT key FROM objects WHERE key LIKE 'inbox/%'", "quarantine.r2.sqlite").length === 0);
  check("the files beside the database are private to their owner", ["ingest-keys.sqlite", "intel.sqlite"].every((f) => (fs.statSync(path.join(w, f)).mode & 0o077) === 0));
  const again = await run(github([{ id: 7001 }]), ["--workspace", w]);
  check("the same run again converges: the same evidence, no second row or effect", again.code === 0 && again.report.artifacts[0].evidence_id === a.evidence_id && evidence(w).length === 1 && effects(w).length === 1 && rows(w, "SELECT * FROM keys", "ingest-keys.sqlite").length === 1, again.report);
  const third = await run(github([{ id: 7001 }]), ["--workspace", w]);
  check("and a third time", third.code === 0 && effects(w).length === 1);
  check("no token, key or record text in a report, a file or a log line", ![r.text, again.text, everything(fs, path, w), logs.join("\n")].some((t) => t.includes(TOKEN) || /PRIVATE KEY/.test(t)) && !/bad boom/.test(r.text + logs.join()));

  const b = dir("bundle"), w2 = dir("restored");
  const made = await backup.main(["create", "--workspace", w, "--out", b]);
  const back = await backup.main(["restore", "--from", b, "--pin", made.report.manifest_sha256 ?? "0".repeat(64), "--workspace", w2]);
  check("a workspace with delivered runs can be backed up and restored", made.code === 0 && back.code === 0 && evidence(w2).length === 1, { made, back });
}

console.log("retried runs, split artifacts, what is absent");
{
  const w = workspace(), gh = () => github([{ id: 7001, attempts: 3, artifacts: [{ name: "ci-intel-1", attempt: 1 }, { name: "ci-intel-3", attempt: 3, text: records({ run_id: 7001, attempt: 3, tests: 700 }) }] }]);
  const r = await run(gh(), ["--workspace", w]);
  check("every attempt is collected as its own; the one that uploaded nothing is named, and the exit code says so", r.code === 1 && r.report.state === "incomplete" && r.report.artifacts.map((a) => `${a.attempt}:${a.state}`).join() === "1:staged,2:absent,3:staged", r.report);
  check("an artifact over one batch is joined to one evidence row", r.report.artifacts[2].batches > 1 && evidence(w).length === 2 && effects(w).filter((e) => JSON.parse(e.result_json).state === "waiting").length === r.report.artifacts[2].batches - 1, r.report);
  check("the evidence is bound to its attempt", rows(w, "SELECT run_attempt FROM ei_provenance ORDER BY run_attempt").map((x) => x.run_attempt).join() === "1,3");
  const one = await run(gh(), ["--workspace", workspace(), "--attempt", "1"]);
  check("--attempt takes that attempt alone", one.code === 0 && one.report.artifacts.length === 1 && one.report.artifacts[0].attempt === 1, one.report);
  const live = await run(github([{ id: 7001, attempts: 2, status: "in_progress" }]), ["--workspace", workspace(), "--attempt", "1"]);
  check("a finished attempt is collected although a new one is running", live.code === 0, live.report);
  const busy = await run(github([{ id: 7001, status: "in_progress" }]), ["--workspace", workspace()]);
  check("a run that is not finished is refused", busy.code === 1 && busy.report.artifacts[0].reason === "run-not-completed", busy.report);
  const early = await run(github([{ id: 7001, attempts: 2, artifacts: [{ name: "ci-intel-2", attempt: 1 }] }]), ["--workspace", workspace(), "--attempt", "2"]);
  check("an artifact made before the attempt it names is refused", early.code === 1 && early.report.artifacts[0].reason === "mismatched", early.report);
  const beyond = await run(gh(), ["--workspace", workspace(), "--attempt", "4"]);
  check("an attempt the run does not have is an error", beyond.code === 1 && beyond.report.reason === "not-found", beyond.report);
  const wf = "--artifact";
  const named = async (v) => { const g = github([{ id: 7001 }]); return main(["--repo", REPO, "--run", "7001", wf, v, "--out", dir("o")], { fetchImpl: g.fetchImpl, clock: () => NOW, sleep: async () => {}, env: { GH_TOKEN: TOKEN } }); };
  check("a name for another workflow is not expected from this one", (await named("tests.yml=ci-intel-{attempt},other.yml=x")).report.artifacts.length === 1);
  check("a run from which nothing is expected fails", (await named("other.yml=x")).report.reason === "nothing-expected");
  check("names are read with and without a workflow", JSON.stringify(expectedNames(["a", "tests.yml=b,c"])) === JSON.stringify([{ workflow: null, name: "a" }, { workflow: "tests.yml", name: "b" }, { workflow: null, name: "c" }]));
}

console.log("untrusted, tampered and secret content");
const secret = "ghp_" + "A1b2C3d4".repeat(5);
{
  const untrusted = [["a fork's run on a branch called main", { head_repository: { full_name: "forker/example-repo" } }], ["a pull request", { event: "pull_request", head_branch: "feature" }], ["a main run attached to a pull request", { pull_requests: [{ number: 9 }] }], ["another branch", { head_branch: "topic" }]];
  for (const [label, over] of untrusted) {
    let delivered = 0;
    const w = workspace(), r = await run(github([{ id: 7001, ...over }]), ["--workspace", w], { openPipeline: (ws, o) => { const p = openPipeline(ws, o); return { ...p, deliver: (b) => { delivered++; return p.deliver(b); } }; } });
    check(`never delivered: ${label}`, r.code === 1 && delivered === 0 && r.report.artifacts[0].reason === "untrusted" && r.report.artifacts[0].trust === "untrusted" && rows(w, "SELECT COUNT(*) AS n FROM objects", "quarantine.r2.sqlite")[0].n === 0, r.report);
  }
  const other = github([{ id: 7001, path: ".github/workflows/evil.yml" }]), o = await run(other, ["--workspace", workspace()]);
  check("a workflow that is not listed: nothing is downloaded", o.code === 1 && o.report.artifacts[0].reason === "untrusted-workflow" && !other.calls.some((c) => /zip/.test(c.url)), o.report);
  const good = zip([["ci-intel.jsonl", records({ run_id: 7001 })]]), bad = Buffer.from(good); bad[60] ^= 1;
  const t = await run(github([{ id: 7001, artifacts: [{ name: "ci-intel-1", bytes: good, serve: bad }] }]), ["--workspace", workspace()]);
  check("bytes that are not the listed ones are refused", t.report.artifacts[0].reason === "tampered", t.report);
  const wrong = await run(github([{ id: 7001, artifacts: [{ name: "ci-intel-1", text: records({ run_id: 7002 }) }] }]), ["--workspace", workspace()]);
  check("records about another run are refused", wrong.report.artifacts[0].reason === "records-mismatch", wrong.report);

  // Names that whoever made the run or the artifact chose: a branch, an entry, a field.
  const chosen = "someones-choice", ours = records({ run_id: 7001 }), at = (text, name = "ci-intel.jsonl") => ({ artifacts: [{ name: "ci-intel-1", bytes: zip([[name, text]]) }] });
  for (const [label, reason, over] of [
    ["the branch", "untrusted", { head_branch: chosen }],
    ["an entry with an unsafe name", "traversal", at(ours, `../${chosen}.jsonl`)],
    ["an entry whose records are refused", "records-mismatch", at(records({ run_id: 7002 }), `${chosen}.jsonl`)],
    ["an unknown field", "invalid-records", at(ours.replace("{", `{"${chosen}":1,`))],
  ]) for (const mode of ["--workspace", "--out"]) {
    const r = await run(github([{ id: 7001, ...over }]), [mode, mode === "--out" ? dir("o") : workspace()]);
    check(`the report gives the reason and not the name: ${label}, ${mode}`, r.code === 1 && r.report.artifacts[0].reason === reason && !r.text.includes(chosen), r.report);
  }
  const odd = await run(github([{ id: 7001 }]), ["--out", dir("o")], { clock: () => { throw new SyntaxError(`${chosen} is not valid JSON`); } });
  check("an unexpected error is named, its message is not printed", odd.code === 1 && odd.report.reason === "internal" && odd.report.detail === "SyntaxError", odd.report);

  const leak = () => github([{ id: 7001, artifacts: [{ name: "ci-intel-1", text: records({ run_id: 7001, plant: `token ${secret}` }) }] }]);
  const w = workspace(), r = await run(leak(), ["--workspace", w]);
  check("a credential in a record: held, never evidence, and in no file, report or log", r.code === 1 && r.report.artifacts[0].state === "held" && r.report.artifacts[0].reason === "restricted" && evidence(w).length === 0 && ![everything(fs, path, w), r.text, logs.join()].some((x) => x.includes(secret)), r.report);
  const out = dir("o"), f = await run(leak(), ["--out", out]);
  check("a dry run writes no batch that holds one", f.code === 1 && f.report.artifacts[0].reason === "restricted-content" && fs.readdirSync(out).length === 1 && !everything(fs, path, out).includes(secret), f.report);
  const mail = await run(github([{ id: 7001, artifacts: [{ name: "ci-intel-1", text: records({ run_id: 7001, plant: "someone" + "@" + "customer-mail.com" }) }] }]), ["--workspace", workspace()]);
  check("customer data in a record: refused by ingest, for good", mail.code === 1 && mail.report.artifacts[0].reason === "customer_data", mail.report);
}

console.log("a dry run to files");
{
  const out = dir("o"), r = await run(github([{ id: 7001 }]), ["--out", out]), files = fs.readdirSync(out).sort();
  const id = r.report.artifacts[0]?.artifact_id;
  check("one receipt and one unsigned batch", r.code === 0 && r.report.artifacts[0].state === "written" && files.join() === `artifact-${id}.receipt.json,collect-7001-1-${id}.ndjson`, [r.report, files]);
  check("neither holds a signature or the token", !/x-intel-|signature/.test(everything(fs, path, out)) && !everything(fs, path, out).includes(TOKEN));
  check("a directory with files in it is refused before any request", await (async () => { const g = github([{ id: 7001 }]), x = await run(g, ["--out", out]); return x.code === 1 && x.report.reason === "not-empty" && g.calls.length === 0; })());
  const u = dir("o"), un = await run(github([{ id: 7001, event: "pull_request" }]), ["--out", u]);
  check("an untrusted run leaves its receipt and no batch", un.code === 1 && fs.readdirSync(u).length === 1 && JSON.parse(fs.readFileSync(path.join(u, fs.readdirSync(u)[0]))).trust === "untrusted");
  const repo = dir("repo"); fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  check("a directory inside a git checkout is refused", (await run(github([{ id: 7001 }]), ["--out", path.join(repo, "x")])).report.reason === "inside-git" && (await run(github([{ id: 7001 }]), ["--workspace", path.join(repo, "x")])).report.reason === "inside-git");
  check("a workspace that does not exist is an error, not a new one", (await run(github([{ id: 7001 }]), ["--workspace", dir("none")])).report.reason === "no-workspace");
}

console.log("killed at any point, then run again");
{
  // Every cut for a small artifact, every fourth for a split one, which takes longer.
  for (const [label, tests, step] of [["one batch", 1, 1], ["a split artifact", 500, 4]]) {
    const text = records({ run_id: 7001, tests }), gh = () => github([{ id: 7001, artifacts: [{ name: "ci-intel-1", text }] }]);
    const count = dyingWorkspace(openWorkspace, Infinity), ok = await run(gh(), ["--workspace", workspace()], { openWorkspace: count.open }), total = count.state.used;
    const batches = ok.report.artifacts[0].batches, wrong = [], states = new Set();
    let interrupted = 0;
    for (let k = 0; k < total; k += step) {
      const w = workspace(), cut = await run(gh(), ["--workspace", w], { openWorkspace: dyingWorkspace(openWorkspace, k).open });
      if (cut.code !== 0) interrupted++;
      effects(w).forEach((e) => states.add(e.state));
      // The next run waits for a lease the dead one still holds. The Workers use the real clock, so here the lease is moved instead.
      const lapse = async () => { const d = new DatabaseSync(path.join(w, "intel.sqlite")); d.prepare("UPDATE ei_queue_effects SET lease_until = lease_until - 600000 WHERE state = 'processing'").run(); d.close(); };
      const r = await run(gh(), ["--workspace", w], { sleep: lapse });
      if (r.code !== 0 || evidence(w).length !== 1 || effects(w).length !== batches || effects(w).some((e) => e.state !== "done") || evidence(w)[0].id !== ok.report.artifacts[0].evidence_id) wrong.push([k, cut.report, r.report]);
    }
    check(`${label}, killed after 0 to ${total} uses of the stores: the next run always ends in the one evidence row, with no dead letter`, ok.code === 0 && total > 25 && wrong.length === 0, [total, ...wrong.slice(0, 2)]);
    check(`${label}: the cuts fell before, inside and after processing`, interrupted > total / step / 2 && states.has("processing") && states.has("done"), [interrupted, total, [...states]]);
  }

  const w = workspace(), died = await run(github([{ id: 7001 }]), ["--workspace", w], { openPipeline: (ws, o) => openPipeline(ws, { ...o, engine: { queue: async () => { throw new Error("killed between ingest and processing"); } } }) });
  check("a run killed between ingest and processing leaves a signed receipt and no evidence", died.code === 1 && evidence(w).length === 0 && rows(w, "SELECT key FROM objects WHERE key LIKE 'inbox/%'", "quarantine.r2.sqlite").length === 1, died.report);
  const next = await run(github([{ id: 7001 }]), ["--workspace", w]);
  check("the next run, with another key, still verifies that receipt", next.code === 0 && evidence(w).length === 1 && rows(w, "SELECT collector FROM ei_quarantine_provenance").length === 1, next.report);

  const stuck = await run(github([{ id: 7001 }]), ["--workspace", workspace()], { openPipeline: (ws, o) => openPipeline(ws, { ...o, engine: { queue: async (b) => { for (const m of b.messages) m.retry({ delaySeconds: 5 }); } } }) });
  check("a message that is never settled ends after the platform's four deliveries, as a failure", stuck.code === 1 && stuck.report.detail === "unsettled" && stuck.sleeps.join() === "5,5,5", stuck);

  const old = workspace(); await run(github([{ id: 7001 }]), ["--workspace", old]);
  const second = () => run(github([{ id: 7001, attempts: 2 }]), ["--workspace", old]);
  const d = new DatabaseSync(path.join(old, "ingest-keys.sqlite")); d.prepare("UPDATE keys SET not_after = 1").run(); d.close();
  await second();
  check("an expired key is dropped once no receipt waits", rows(old, "SELECT * FROM keys", "ingest-keys.sqlite").length === 1);
}

console.log("the hosted form");
const URL_ = "https://intel-ingest.example.invalid/ingest", KEY_ID = "collector-2026-12";
const pair = crypto.generateKeyPairSync("ed25519"), pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }), b64 = pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const keyring = { [KEY_ID]: { identity: "collector", public_key: toBase64Url(pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32)), not_before: "2026-12-01T00:00:00Z", not_after: "2027-01-01T00:00:00Z", status: "active" } };
const ACTIONS = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_run", GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: REPO, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/intel-collector.yml@refs/heads/main`, [SIGNING_KEY_ENV]: pem };
/** answers: one per request, a function (request) → Response | throws. The last one repeats. */
function endpoint(gh, answers) {
  const sent = [], nonces = memoryNonceStore();
  return { sent, fetchImpl: async (url, init) => {
    if (new URL(url).host !== "intel-ingest.example.invalid") return gh.fetchImpl(url, init);
    const u = new URL(url), batch_id = JSON.parse(new TextDecoder().decode(init.body).split("\n")[0]).batch_id;
    const v = await verifyRequest({ method: init.method, path: u.pathname, query: u.search, headers: init.headers, body: init.body, audience: "intel-ingest", keyring, nonces, now: Math.floor(NOW / 1000) });
    const one = { url, init, batch_id, ok: v.ok, body: Buffer.from(init.body).toString("hex"), nonce: init.headers["x-intel-nonce"] };
    sent.push(one);
    return answers[Math.min(sent.length, answers.length) - 1](one);
  } };
}
const answer = (status, body = {}, headers = {}) => () => new Response(JSON.stringify(body), { status, headers });
const stored = (r) => new Response(JSON.stringify({ batch_id: r.batch_id, exact: true }), { status: 202 });
const lost = () => { throw new Error("socket hang up"); };
const host = async (answers, { gh = github([{ id: 7001 }]), env = {}, argv = ["--ingest-url", URL_, "--key-id", KEY_ID] } = {}) => {
  const e = endpoint(gh, answers), r = await run({ fetchImpl: e.fetchImpl }, argv, { env: { ...ACTIONS, ...env } });
  return { ...r, sent: e.sent, calls: gh.calls };
};
{
  const r = await host([stored]);
  check("a signed batch the verifier accepts, sent once to the exact endpoint, with redirects off", r.code === 0 && r.report.artifacts[0].state === "delivered" && r.sent.length === 1 && r.sent[0].ok && r.sent[0].url === URL_ && r.sent[0].init.redirect === "manual", r);
  check("the GitHub token never goes to the endpoint", !JSON.stringify(r.sent[0].init.headers).includes(TOKEN));
  check("the key may be bare base64 too", (await host([stored], { env: { [SIGNING_KEY_ENV]: b64 } })).sent[0]?.ok === true);
  check("no token or key in the report", ![r.text].some((t) => t.includes(TOKEN) || t.includes(b64.slice(-40))));

  const retry = await host([answer(503, { error: { code: "store_unavailable" } }), lost, answer(429, { error: { code: "too_many_requests" } }, { "retry-after": "17" }), stored]);
  check("503, no answer and 429 are tried again: the same batch and bytes, a fresh nonce each time, the server's wait respected", retry.code === 0 && retry.sent.length === 4 && new Set(retry.sent.map((s) => s.batch_id + s.body)).size === 1 && new Set(retry.sent.map((s) => s.nonce)).size === 4 && retry.sent.every((s) => s.ok) && retry.sleeps.at(-1) === 17, [retry.report, retry.sleeps]);
  const down = await host([answer(500)]);
  check(`an endpoint that stays down is given up after ${MAX_SENDS} tries`, down.code === 1 && down.sent.length === MAX_SENDS && down.report.reason === "endpoint-unavailable", down.report);
  const long = await host([answer(503, {}, { "retry-after": String(MAX_WAIT_S + 30) })]);
  check("a longer wait than the bound is reported, not slept through", long.code === 1 && long.sent.length === 1 && long.sleeps.length === 0 && long.report.retry_after_s === MAX_WAIT_S + 30, long.report);
  const wait = answer(429, {}, { "retry-after": "60" }), sum = await host([wait, wait, wait, stored, wait], { gh: github([{ id: 7001, artifacts: [{ name: "ci-intel-1", text: records({ run_id: 7001, tests: 500 }) }] }]) });
  check("and so is one that would pass the bound for the whole run", sum.code === 1 && sum.sent.length === 6 && sum.sleeps.join() === "60,60,60,60", [sum.report, sum.sleeps]);
  const torn = await host([() => new Response("{", { status: 202 }), stored]);
  check("an answer that cannot be read is no confirmation: sent again", torn.code === 0 && torn.sent.length === 2, torn.report);
  for (const status of [400, 401, 403, 404, 409, 411, 413, 415, 422]) {
    const x = await host([answer(status, { error: { code: "some_code", secret: "zzz" } })]);
    check(`${status} is final: one request, and the code is reported`, x.code === 1 && x.sent.length === 1 && x.text.includes("some_code") && !x.text.includes("zzz"), x.report);
  }
  for (const status of [301, 302, 307, 308]) {
    const x = await host([answer(status, {}, { location: "https://elsewhere.example.invalid/ingest" }), stored]);
    check(`${status}: not followed and not tried again`, x.code === 1 && x.sent.length === 1 && x.report.reason === "redirected", x.report);
  }
  check("an answer about another batch is not success", (await host([answer(202, { batch_id: "other", exact: true })])).report.reason === "unexpected-answer");
  const cut = await host([(q) => new Response(JSON.stringify({ batch_id: q.batch_id, exact: false }), { status: 202 })]);
  check("a batch from which ingest removed a credential is reported as held", cut.code === 1 && cut.report.artifacts[0].state === "held", cut.report);
  const un = await host([stored], { gh: github([{ id: 7001, head_repository: { full_name: "forker/example-repo" } }]) });
  check("an untrusted run is never sent", un.code === 1 && un.sent.length === 0, un.report);
  const parts = await host([stored], { gh: github([{ id: 7001, artifacts: [{ name: "ci-intel-1", text: records({ run_id: 7001, tests: 500 }) }] }]) });
  check("each part of a split artifact is its own signed request", parts.code === 0 && parts.sent.length === 2 && parts.sent.every((s) => s.ok) && parts.sent[0].batch_id.endsWith(".1of2"), parts.report);

  for (const [label, env] of [["outside Actions", { GITHUB_ACTIONS: undefined }], ["another event", { GITHUB_EVENT_NAME: "pull_request_target" }], ["another ref", { GITHUB_REF: "refs/heads/topic" }], ["another workflow", { GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/other.yml@refs/heads/main` }], ["another repository", { GITHUB_REPOSITORY: "forker/example-repo" }]]) {
    const x = await host([stored], { env });
    check(`wrong context, ${label}: nothing is read or sent`, x.code === 1 && x.report.reason === "wrong-context" && x.sent.length === 0 && x.calls.length === 0, x.report);
  }
  const inside = github([{ id: 7001 }]), local = await run(inside, ["--out", dir("o")], { env: { ...ACTIONS, GITHUB_REF: "refs/heads/topic" } });
  check("in Actions the context is checked for a dry run too", local.report.reason === "wrong-context" && inside.calls.length === 0);
  for (const [label, value, reason] of [["no key", undefined, "no-signing-key"], ["something else as key", "not-a-key-zzz", "bad-signing-key"], ["a key of another kind", crypto.generateKeyPairSync("x25519").privateKey.export({ type: "pkcs8", format: "pem" }), "bad-signing-key"]]) {
    const x = await host([stored], { env: { [SIGNING_KEY_ENV]: value } });
    check(`${label}: refused before any request, without its text`, x.code === 1 && x.report.reason === reason && x.calls.length === 0 && !x.text.includes("zzz"), x.report);
  }
  for (const u of ["http://intel-ingest.example.invalid/ingest", "https://intel-ingest.example.invalid/ingest/", "https://intel-ingest.example.invalid/ingest?x=1", "https://intel-ingest.example.invalid/a/../ingest", "https://user:pw@intel-ingest.example.invalid/ingest", "https://intel-ingest.example.invalid", "ingest", ""]) {
    const x = await host([stored], { argv: ["--ingest-url", u, "--key-id", KEY_ID] });
    check(`wrong endpoint ${JSON.stringify(u)}: usage, nothing sent`, x.code === 2 && x.sent.length + x.calls.length === 0 && !x.text.includes("pw@"), x.report);
  }
}

console.log("GitHub's answers");
{
  const broken = (f) => run(github([{ id: 7001 }], { faults: [f] }), ["--out", dir("o")]);
  const flaky = await broken({ match: /\/runs\/7001$/, times: 2, status: 502 });
  check("a read that fails twice is tried again", flaky.code === 0 && flaky.sleeps.join() === "1,2", flaky);
  const cut = await broken({ match: /\/zips\//, times: 1, throws: true });
  check("a download that breaks off is tried again", cut.code === 0, cut.report);
  const no = await broken({ match: /\/runs\/7001$/, times: 9, status: 401 });
  check("401 is reported at once", no.code === 1 && no.report.reason === "permission-denied" && no.sleeps.length === 0, no.report);
  const limited = await broken({ match: /artifacts\?/, times: 9, status: 429, headers: { "retry-after": "1800" } });
  check("a long rate limit ends with the time to resume", limited.code === 1 && limited.report.reason === "rate-limited" && limited.report.resume_after === "2026-12-19T12:30:00Z" && limited.sleeps.length === 0, limited.report);
  const g = github([{ id: 7001 }]), lie = await run({ fetchImpl: async (u, i) => (/artifacts\?/.test(u) ? new Response(JSON.stringify({ total_count: 5, artifacts: [] })) : g.fetchImpl(u, i)) }, ["--out", dir("o")]);
  check("an artifact list that ends early is not worked on", lie.report.reason === "artifacts-incomplete", lie.report);
  const swapped = await run({ fetchImpl: async (u, i) => { const r = await g.fetchImpl(u, i); return /attempts\/1$/.test(u) ? new Response(JSON.stringify({ ...await r.json(), head_sha: "b".repeat(40) })) : r; } }, ["--out", dir("o")]);
  check("an attempt that is not of this run is refused", swapped.report.reason === "mismatched", swapped.report);
}

console.log("the command line");
{
  const bad = [["no destination", []], ["two destinations", ["--out", "a", "--workspace", "b"]], ["a key id without the endpoint", ["--out", "a", "--key-id", "k"]], ["the endpoint without a key id", ["--ingest-url", URL_]], ["an unknown option", ["--out", "a", "--force"]], ["a path as artifact name", ["--out", "a", "--artifact", "../x"]], ["attempt 0", ["--out", "a", "--attempt", "0"]]];
  for (const [label, argv] of bad) { const g = github([{ id: 7001 }]), r = await run(g, argv); check(`usage: ${label}`, r.code === 2 && g.calls.length === 0, r.report); }
  check("no token: refused", (await run(github([{ id: 7001 }]), ["--out", dir("o")], { env: { GH_TOKEN: "" } })).report.reason === "no-token");
  const env = { PATH: process.env.PATH, [SIGNING_KEY_ENV]: pem }, p = spawnSync(process.execPath, ["--no-warnings", CLI, "--repo", REPO, "--run", "1", ...names, "--ingest-url", URL_, "--key-id", KEY_ID], { env, encoding: "utf8" });
  check("the program prints one JSON report and sets the exit code", p.status === 1 && JSON.parse(p.stdout).reason === "wrong-context" && !(p.stdout + p.stderr).includes("PRIVATE"), p);
  const q = spawnSync(process.execPath, ["--no-warnings", CLI], { env, encoding: "utf8" });
  fs.cpSync(path.join(ROOT, "tools/intel"), path.join(TMP, "alone/tools/intel"), { recursive: true });
  const bare = spawnSync(process.execPath, ["--no-warnings", path.join(TMP, "alone/tools/intel/local/collect.mjs")], { env, encoding: "utf8" });
  check("it runs without any installed package, as in the collector job", bare.status === 2 && JSON.parse(bare.stdout || "{}").reason === "usage", bare);
  check("and 2 for wrong usage", q.status === 2 && JSON.parse(q.stdout).reason === "usage", q);
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
