// Settle verdict (#548): a +5/+30 min settle check judges the release its deploy
// run published, not main's head at that moment. Fixtures only; no network.
//
// The false alarms this fixes (16 Dec 2026, settle +5 min, "production release
// is behind"): deploy run 49931893124 (415a3acc) skipped `upload` because main
// had moved on, still completed `success`, and its settle check compared
// production with main's newer head while the next deploy was still running.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { settleVerdict, githubCompare, exitCodeFor, summaryMarkdown, VERDICTS } from "../scripts/settle-verdict.mjs";
import { loadWorkflow, findStep, runStep, standIns, stepRuns } from "./lib/workflow-step.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const OLD = "1111111111111111111111111111111111111111";
const REL = "2222222222222222222222222222222222222222"; // the commit the run released
const NEW = "3333333333333333333333333333333333333333"; // a later commit on main
const SIDE = "4444444444444444444444444444444444444444"; // not a descendant
// Commit order on main: OLD < REL < NEW; SIDE diverged.
const order = { [OLD]: 0, [REL]: 1, [NEW]: 2 };
const relation = async (base, head) => {
  if (base === head) return "identical";
  if (!(base in order) || !(head in order)) return "diverged";
  return order[head] > order[base] ? "ahead" : "behind";
};
const broken = async () => "error";
const att = (state, sha, extra = {}) => ({ schema: 1, state, reason: `fixture ${state}`, worker: sha ? { sha } : { unknown: "x" }, site: sha ? { sha } : { unknown: "x" },
  observation: { offset_minutes: 5, after_run_id: "9", label: "+5 min check after run 9" }, ...extra });
const v = (o) => settleVerdict({ upload: "success", released: REL, relation, run: "9", ...o });

// ---- 1. a run that published nothing is not settled ---------------------------------------------
for (const upload of ["skipped", "failure", "cancelled", "not-run", "", null]) {
  const r = await settleVerdict({ upload, released: REL, attestation: att("behind", OLD), relation, run: "49931893124" });
  check(`upload ${JSON.stringify(upload)}: not-published, ok, exit 0, no attestation needed`,
    r.verdict === "not-published" && r.ok && exitCodeFor(r) === 0 && /published nothing/.test(r.reason), r);
}

// ---- 2. the 16 Dec false alarm: still serving the released commit while main moved on ----------
{
  const r = await v({ attestation: att("behind", REL) });
  check("production at the released commit, main moved on (attest: behind): settled, exit 0", r.verdict === "settled" && exitCodeFor(r) === 0 && /main has moved on/.test(r.reason), r);
  const m = await v({ attestation: att("match", REL) });
  check("production at the released commit, which is main's head: settled", m.verdict === "settled" && !/moved on/.test(m.reason), m);
}

// ---- 3. a later Actions release replaced it ------------------------------------------------------
{
  const r = await v({ attestation: att("match", NEW) });
  check("production at a later commit on main (match against main): superseded, exit 0", r.verdict === "superseded" && exitCodeFor(r) === 0 && r.production === NEW, r);
  const b = await v({ attestation: att("behind", NEW) });
  check("production at a later commit that main has since passed (behind): superseded", b.verdict === "superseded", b);
}

// ---- 4. displaced: older commit, unstamped build, foreign commit, mixed --------------------------
{
  const older = await v({ attestation: att("behind", OLD) });
  check("production at a commit older than the release: displaced, exit 1, names both commits",
    older.verdict === "displaced" && exitCodeFor(older) === 1 && older.reason.includes(OLD.slice(0, 12)) && older.reason.includes(REL.slice(0, 12)), older);
  const side = await v({ attestation: att("behind", SIDE) });
  check("production at a commit that does not descend from the release: displaced", side.verdict === "displaced", side);
  const unstamped = await v({ attestation: att("unknown-release", null) });
  check("an unstamped build (the Workers Builds case): displaced, exit 1", unstamped.verdict === "displaced" && exitCodeFor(unstamped) === 1 && /no release stamp/.test(unstamped.reason), unstamped);
  for (const s of ["ahead/unknown-commit", "mixed"]) {
    const r = await v({ attestation: att(s, SIDE) });
    check(`attestation ${s}: displaced`, r.verdict === "displaced" && exitCodeFor(r) === 1, r);
  }
}

// ---- 5. unknown is never clean and never displaced -----------------------------------------------
{
  const down = await v({ attestation: att("unreachable", null) });
  check("production unreachable: unknown, exit 0 with a warning (network is not a release finding)", down.verdict === "unknown" && exitCodeFor(down) === 0, down);
  const none = await v({ attestation: null });
  check("no attestation written: unknown", none.verdict === "unknown" && /no attestation/.test(none.reason), none);
  const unplaced = await settleVerdict({ upload: "success", released: REL, attestation: att("match", NEW), relation: broken });
  check("compare API failed: unknown, not superseded", unplaced.verdict === "unknown" && /did not answer/.test(unplaced.reason), unplaced);
  const odd = await v({ attestation: att("weird", REL) });
  check("an unrecognised attestation state: unknown", odd.verdict === "unknown", odd);
  let threw = false;
  try { await settleVerdict({ upload: "success", released: "abc", attestation: att("match", REL), relation }); } catch { threw = true; }
  check("a published run without a full released commit id is refused", threw);
  check("every verdict is in VERDICTS", ["not-published", "settled", "superseded", "displaced", "unknown"].every((x) => VERDICTS.includes(x)));
  check("the summary names the observation and verdict", /\+5 min check after run 9/.test(summaryMarkdown(await v({ attestation: att("behind", REL) }))));
}

// ---- 6. githubCompare maps GitHub's answers ------------------------------------------------------
{
  const calls = [];
  const fake = (status, body) => async (url) => { calls.push(url); return new Response(JSON.stringify(body ?? {}), { status }); };
  const c1 = await githubCompare({ repo: "o/n", fetchImpl: fake(200, { status: "ahead" }) })(REL, NEW);
  const c2 = await githubCompare({ repo: "o/n", fetchImpl: fake(404) })(REL, NEW);
  const c3 = await githubCompare({ repo: "o/n", fetchImpl: fake(200, { status: "odd" }) })(REL, NEW);
  const c4 = await githubCompare({ repo: "o/n", fetchImpl: async () => { throw new Error("net"); } })(REL, NEW);
  check("compare: ahead passes through; 404, an odd status and a network error are 'error'",
    c1 === "ahead" && c2 === "error" && c3 === "error" && c4 === "error" && calls[0] === `https://api.github.com/repos/o/n/compare/${REL}...${NEW}`, { c1, c2, c3, c4, calls });
}

// ---- 7. the CLI: exit codes and the written verdict ----------------------------------------------
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settle-verdict-"));
  const a = path.join(tmp, "attestation.json"), out = path.join(tmp, "settle.json");
  const cli = (args) => spawnSync(process.execPath, [path.join(root, "scripts/settle-verdict.mjs"), ...args], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  const r1 = cli(["--upload", "skipped", "--released", REL, "--attestation", path.join(tmp, "none.json"), "--json", out]);
  check("CLI: a skipped upload exits 0 and writes not-published", r1.status === 0 && JSON.parse(fs.readFileSync(out, "utf8")).verdict === "not-published", { status: r1.status, err: r1.stderr });
  fs.writeFileSync(a, JSON.stringify(att("behind", REL)));
  const r2 = cli(["--upload", "success", "--released", REL, "--attestation", a, "--json", out]);
  check("CLI: production at the released commit exits 0 (settled), no compare call needed", r2.status === 0 && JSON.parse(fs.readFileSync(out, "utf8")).verdict === "settled", { status: r2.status, out: r2.stdout });
  fs.writeFileSync(a, JSON.stringify(att("unknown-release", null)));
  const r3 = cli(["--upload", "success", "--released", REL, "--attestation", a, "--json", out]);
  check("CLI: an unstamped build exits 1 with ::error::", r3.status === 1 && /::error::release displaced/.test(r3.stdout), { status: r3.status, out: r3.stdout });
  const r4 = cli(["--released", REL]);
  check("CLI: --upload missing is a usage error (exit 2)", r4.status === 2, r4.status);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- 8. the settle job is wired to it ------------------------------------------------------------
{
  const wf = loadWorkflow("attest", root);
  const steps = wf.jobs.settle.steps;
  const pub = findStep(wf, "settle", "published"), at = findStep(wf, "settle", "attest"), sv = findStep(wf, "settle", "Settle verdict");
  check("settle job: the publish check comes before the wait, and the wait, head, attest and evidence steps need upload == success",
    steps.indexOf(pub) < steps.findIndex((s) => /^Wait until/.test(s.name || ""))
    && steps.filter((s) => /^(Wait until|main's head|Attest |Collect release|Release ledger|Settle evidence)/.test(s.name || "")).every((s) => /steps\.published\.outputs\.upload == 'success'/.test(s.if || "")),
    steps.map((s) => [s.name, s.if]));
  check("settle job: the attestation no longer decides the colour (continue-on-error); the settle verdict does, always",
    at["continue-on-error"] === true && sv.if === "always()" && /scripts\/settle-verdict\.mjs --upload "\$UPLOAD" --released "\$RELEASED"/.test(sv.run)
    && sv.env.RELEASED === "${{ github.event.workflow_run.head_sha }}" && sv.env.UPLOAD === "${{ steps.published.outputs.upload }}", sv);
  check("settle job: event fields reach the shell only through env", steps.every((s) => !/\$\{\{\s*github\.event/.test(String(s.run ?? ""))));
  check("settle job: settle.json is uploaded with the other evidence", /settle\.json/.test(steps.find((s) => /upload-artifact/.test(s.uses || ""))?.with?.path ?? ""));
  // The publish check, run as the runner runs it, with a stand-in gh that
  // prints what `--jq` would have selected.
  const t = standIns();
  for (const [given, want] of [["skipped", false], ["success", true], ["not-run", false]]) {
    const r = await runStep(pub.run, { ...t.env, FAKE_GH_TIP: given, AFTER_RUN: "49931893124", GITHUB_REPOSITORY: "o/n" }, { standIns: t });
    const later = stepRuns(findStep(wf, "settle", "Attest").if, { failed: false, lookup: (p) => (p === "steps.published.outputs.upload" ? r.outputs.upload : "") });
    check(`publish check: upload ${given} → output upload=${given}, attestation ${want ? "runs" : "skipped"}`, r.code === 0 && r.outputs.upload === given && later === want, { code: r.code, outputs: r.outputs, later });
  }
  const failing = await runStep(pub.run, { ...t.env, FAKE_GH_MODE: "fail", AFTER_RUN: "1", GITHUB_REPOSITORY: "o/n" }, { standIns: t });
  check("publish check: an unreadable job list fails the step (never read as 'published nothing')", failing.code !== 0, failing.code);
  check("publish check: it reads the triggering run's jobs", t.ghCalls().some((c) => /actions\/runs\/49931893124\/jobs/.test(c)), t.ghCalls());
  t.cleanup();
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
