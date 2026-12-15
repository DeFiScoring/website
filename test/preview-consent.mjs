// Pages preview consent re-check after approval (#569): scripts/preview-consent.mjs.
// Every withdrawal code, offline: the rule on PR objects, then the CLI
// against a loopback stand-in for the REST API (pulls/<n>, commits/<ref>).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { consentProblem, readAndCheck, CODES } from "../scripts/preview-consent.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}

const REPO = "DeFiScoring/website", LABEL = "pages-preview";
const HEAD = "1".repeat(40), BASE = "2".repeat(40), NEWER = "3".repeat(40);
const OPTS = { repo: REPO, label: LABEL, headSha: HEAD, baseRef: "main", baseSha: BASE, baseTip: BASE };
const pr = (o = {}) => ({
  number: 467, state: "open", merged: false, merged_at: null,
  head: { sha: HEAD, ref: "feature", repo: { full_name: REPO } },
  base: { sha: BASE, ref: "main", repo: { full_name: REPO } },
  labels: [{ name: "docs" }, { name: LABEL }],
  ...o,
});
const code = (p, o = {}) => consentProblem(p, { ...OPTS, ...o })?.code ?? null;

// ---- the rule
// The PR object's own base.sha is never consulted (#569 review): it is the
// base tip when the head last changed and goes stale with each merge to main.
// What counts is the commit the build merged onto, passed as baseSha.
check("a PR whose event base.sha is stale, built onto the current tip: consent holds (base.sha is not read)",
  consentProblem(pr({ base: { sha: "4".repeat(40), ref: "main", repo: { full_name: REPO } } }), { ...OPTS, baseSha: NEWER, baseTip: NEWER }) === null);
check("…and passing that stale base.sha instead would wrongly read base-moved, which is why the workflow passes merged_onto",
  code(pr({ base: { sha: "4".repeat(40), ref: "main", repo: { full_name: REPO } } }), { baseSha: "4".repeat(40), baseTip: NEWER }) === "base-moved");
check("ok: open, same repository, labelled, same head, same base → consent holds (null)", consentProblem(pr(), OPTS) === null);
check("closed → closed", code(pr({ state: "closed" })) === "closed");
check("merged (merged flag) → merged", code(pr({ state: "closed", merged: true })) === "merged");
check("merged (merged_at only, as some payloads have) → merged", code(pr({ state: "closed", merged_at: "2026-12-14T10:00:00Z" })) === "merged");
check("fork head → fork", code(pr({ head: { sha: HEAD, repo: { full_name: "someone/website" } } })) === "fork");
check("deleted fork (head.repo null) → fork", code(pr({ head: { sha: HEAD, repo: null } })) === "fork");
check("label removed → label-removed, and the message names the label",
  code(pr({ labels: [{ name: "docs" }] })) === "label-removed" && /'pages-preview'/.test(consentProblem(pr({ labels: [] }), OPTS).message));
check("a similar label (Pages-Preview) is not consent → label-removed", code(pr({ labels: [{ name: "Pages-Preview" }] })) === "label-removed");
check("a label prefix (pages-preview-old) is not consent → label-removed", code(pr({ labels: [{ name: "pages-preview-old" }] })) === "label-removed");
check("head moved → head-moved", code(pr({ head: { sha: NEWER, repo: { full_name: REPO } } })) === "head-moved");
check("base retargeted → base-retargeted", code(pr({ base: { sha: BASE, ref: "release" } })) === "base-retargeted");
check("base branch moved (tip ≠ the base the build merged onto) → base-moved", code(pr(), { baseTip: NEWER }) === "base-moved");
check("unreadable: null, an array, a string, an error body", [null, [], "x", { message: "Not Found" }].every((p) => code(p) === "unreadable"));
check("unreadable: missing labels array", code(pr({ labels: undefined })) === "unreadable");
check("unreadable: a PR head that is not 40-hex", code(pr({ head: { sha: "null", repo: { full_name: REPO } } })) === "unreadable");
check("unreadable: a base tip that is not 40-hex (e.g. gh printed null)", code(pr(), { baseTip: "null" }) === "unreadable" && code(pr(), { baseTip: undefined }) === "unreadable");
check("closed outranks the other problems (a closed fork without label is `closed`)",
  code(pr({ state: "closed", head: { sha: NEWER, repo: null }, labels: [] })) === "closed");
check("fork outranks label and head", code(pr({ head: { sha: NEWER, repo: { full_name: "x/y" } }, labels: [] })) === "fork");
let threw = 0;
for (const bad of [{ headSha: "abc" }, { baseSha: "" }, { repo: "nope" }, { label: "" }]) { try { consentProblem(pr(), { ...OPTS, ...bad }); } catch { threw++; } }
check("bad options (non-hex head/base, repo without owner, no label) throw: a usage error, not a verdict", threw === 4, threw);
check("every code the rule can return is listed", ["unreadable", "closed", "merged", "fork", "label-removed", "head-moved", "base-retargeted", "base-moved"].every((c) => CODES.includes(c)) && CODES.length === 8);

// readAndCheck with an injected getter
const getter = (prObj, tip, fail) => async (p) => {
  if (fail) throw new Error(`HTTP 502 from https://api.example.invalid${p}`);
  if (/\/pulls\/467$/.test(p)) return prObj;
  if (/\/commits\/main$/.test(p)) return { sha: tip };
  throw new Error("HTTP 404");
};
const RC = { repo: REPO, number: "467", label: LABEL, headSha: HEAD, baseRef: "main", baseSha: BASE };
check("REST: ok", (await readAndCheck(RC, getter(pr(), BASE))) === null);
check("REST: base tip read from commits/<base-ref> drives base-moved", (await readAndCheck(RC, getter(pr(), NEWER)))?.code === "base-moved");
const un = await readAndCheck(RC, getter(pr(), BASE, true));
check("REST: a failed read is unreadable, and the message carries no URL", un?.code === "unreadable" && !/https?:/.test(un.message), un);

// ---- the CLI, against a loopback REST stand-in
let state = { pr: pr(), tip: BASE, status: 200 };
const seen = [];
const server = http.createServer((req, res) => {
  seen.push({ url: req.url, auth: req.headers.authorization || "" });
  if (state.status !== 200) { res.writeHead(state.status); return res.end("{}"); }
  const body = /\/repos\/DeFiScoring\/website\/pulls\/467$/.test(req.url) ? state.pr
    : /\/repos\/DeFiScoring\/website\/commits\/main$/.test(req.url) ? { sha: state.tip } : null;
  res.writeHead(body ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify(body ?? { message: "Not Found" }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const API = `http://127.0.0.1:${server.address().port}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "preview-consent-"));
const TOKEN = "ghs_fake-job-token-never-printed";
function cli(args, env = {}) {
  const sum = path.join(TMP, "summary"); fs.writeFileSync(sum, "");
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["scripts/preview-consent.mjs", ...args], {
      env: { PATH: process.env.PATH, GITHUB_API_URL: API, GH_TOKEN: TOKEN, GITHUB_STEP_SUMMARY: sum, ...env } });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.on("close", (c) => resolve({ code: c, out, summary: fs.readFileSync(sum, "utf8") }));
  });
}
const ARGS = ["--repo", REPO, "--number", "467", "--label", LABEL, "--head", HEAD, "--base-ref", "main", "--base-sha", BASE];
let r = await cli(ARGS);
check("CLI ok: exit 0, 'consent current' in the log and the summary", r.code === 0 && /consent current/.test(r.out) && /consent current/.test(r.summary), r);
check("CLI reads pulls/<n> then commits/<base-ref>, with the job token as Bearer",
  seen.length === 2 && /pulls\/467$/.test(seen[0].url) && /commits\/main$/.test(seen[1].url) && seen.every((s) => s.auth === `Bearer ${TOKEN}`), seen);
const cases = [
  ["closed", { pr: pr({ state: "closed" }) }],
  ["merged", { pr: pr({ state: "closed", merged: true }) }],
  ["fork", { pr: pr({ head: { sha: HEAD, repo: { full_name: "x/website" } } }) }],
  ["label-removed", { pr: pr({ labels: [] }) }],
  ["head-moved", { pr: pr({ head: { sha: NEWER, repo: { full_name: REPO } } }) }],
  ["base-retargeted", { pr: pr({ base: { sha: BASE, ref: "release" } }) }],
  ["base-moved", { tip: NEWER }],
  ["unreadable", { status: 502 }],
  ["unreadable", { pr: { message: "Not Found" } }],
];
for (const [want, s] of cases) {
  state = { pr: pr(), tip: BASE, status: 200, ...s };
  r = await cli(ARGS);
  check(`CLI ${want}${s.status ? ` (HTTP ${s.status})` : ""}: exit 1, '::error title=pre-upload::consent withdrawn (${want})', "nothing was sent"`,
    r.code === 1 && r.out.includes(`::error title=pre-upload::consent withdrawn (${want})`) && /nothing was sent/.test(r.out) && /consent withdrawn/.test(r.summary), r);
}
check("CLI label-removed names pages-preview", (state = { pr: pr({ labels: [] }), tip: BASE, status: 200 }, /'pages-preview'/.test((await cli(ARGS)).out)));
state = { pr: pr(), tip: BASE, status: 200 };
state = { pr: pr(), tip: BASE, status: 502 };
const all = [await cli(ARGS), (state.status = 200, await cli(ARGS))];
check("CLI never prints the token or a URL (ok and unreadable)", all.every((x) => !x.out.includes(TOKEN) && !x.summary.includes(TOKEN) && !/https?:\/\//.test(x.out)), all);

// --pr <file> mode
const prFile = path.join(TMP, "pr.json");
fs.writeFileSync(prFile, JSON.stringify(pr()));
const FILE = ["--repo", REPO, "--pr", prFile, "--base-tip", BASE, "--label", LABEL, "--head", HEAD, "--base-ref", "main", "--base-sha", BASE];
r = await cli(FILE, { GITHUB_API_URL: "http://127.0.0.1:1" });
check("CLI --pr file: ok without any request", r.code === 0, r);
fs.writeFileSync(prFile, "{\"state\":\"op");
r = await cli(FILE);
check("CLI --pr file: malformed JSON → exit 1, unreadable", r.code === 1 && /consent withdrawn \(unreadable\)/.test(r.out), r);

// usage
const usage = [
  ["no repo", ARGS.filter((_, i) => i > 1)],
  ["non-hex head", ARGS.map((a) => (a === HEAD ? "abc123" : a))],
  ["non-hex base sha", ARGS.map((a) => (a === BASE ? "null" : a))],
  ["non-numeric PR number", ARGS.map((a) => (a === "467" ? "467;x" : a))],
  ["--pr without --base-tip", FILE.filter((a, i) => !(a === "--base-tip" || FILE[i - 1] === "--base-tip"))],
  ["no label", ARGS.filter((a, i) => !(a === "--label" || ARGS[i - 1] === "--label"))],
];
for (const [what, args] of usage) {
  r = await cli(args);
  check(`CLI usage: ${what} → exit 2`, r.code === 2 && /usage:/.test(r.out), r);
}

server.close();
fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
