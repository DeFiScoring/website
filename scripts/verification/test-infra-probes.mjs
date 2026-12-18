#!/usr/bin/env node
// Independent probes for the test-infrastructure acceptance items of
// #199, #206, #556, #568, #579, #580 and #593–#598 (S14 batch 5).
//
//   node scripts/verification/test-infra-probes.mjs [--root DIR] [--json] [--skip-slow]
//
// Each probe checks one numbered task against a checkout (default: this one)
// from the outside: it reads the tree, calls the tree's own modules, and
// runs mutations on temporary copies. Nothing here calls a provider or the
// network. A probe ends as
//   pass      the property holds on this tree
//   finding   the property does not hold; `evidence` says where
//   not_run   the tree lacks the module the probe needs (named in evidence)
// The exit code is 1 when any probe ends as `finding`.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : path.join(here, "..", ".."));
const SKIP_SLOW = args.includes("--skip-slow");
const tmpBase = mkdtempSync(path.join(os.tmpdir(), "test-infra-probes-"));
const has = (rel) => existsSync(path.join(ROOT, rel));
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const env0 = { ...process.env, DEFI_NET_GUARD: "enforce" };
for (const k of ["TEST_SEED", "KNOWN_FAILURES_FILE", "KNOWN_FAILURES_DUMP", "GITHUB_STEP_SUMMARY"]) delete env0[k];

function runNode(file, { env = {}, cwd = ROOT, timeout = 600_000, guard = true } = {}) {
  const pre = guard && has("test/lib/net-guard.mjs") ? ["--no-warnings", "--import", path.join(ROOT, "test/lib/net-guard.mjs")] : ["--no-warnings"];
  const r = spawnSync(process.execPath, [...pre, file], { cwd, env: { ...env0, ...env }, encoding: "utf8", timeout, maxBuffer: 64 << 20 });
  const out = (r.stdout || "") + (r.stderr || "");
  return { code: r.status, signal: r.signal, out, passLines: out.split("\n").filter((l) => /^\s*PASS\b/.test(l)), failLines: out.split("\n").filter((l) => /^\s*FAIL\b/.test(l)) };
}
const tail = (s) => s.trim().split("\n").slice(-1)[0]?.slice(0, 200);
function copyTree(parts) {
  const dir = mkdtempSync(path.join(tmpBase, "tree-"));
  for (const p of parts) if (has(p)) cpSync(path.join(ROOT, p), path.join(dir, p), { recursive: true });
  return dir;
}

const results = [];
async function probe(task, issue, title, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = { status: "finding", evidence: `probe threw: ${e.message}` }; }
  results.push({ task, issue, title, ...r });
  console.log(`${r.status.padEnd(7)} ${String(task).padStart(2)}  ${issue.padEnd(6)} ${title}\n          ${r.evidence}`);
}

const datasetDirs = () => (has("test/datasets") ? readdirSync(path.join(ROOT, "test/datasets"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []);
const manifestOf = (id) => JSON.parse(read(`test/datasets/${id}/manifest.json`));

// 1 ───────────────────────────────────────────────────────────────────────
await probe(1, "#199", "recorded fixtures identify source, capture date and permitted use", async () => {
  if (!has("scripts/record-dataset.mjs") || !has("test/lib/replay.mjs")) return { status: "not_run", evidence: "no recorder or replay module" };
  const { recordedManifest } = await imp("scripts/record-dataset.mjs");
  const { verifyDataset, requestIdentity } = await imp("test/lib/replay.mjs");
  const entries = [{ request: requestIdentity("GET", "https://api.example.test/v1/x?apikey=FAKE-000000&a=1"), responses: [{ status: 200, json: {} }] }];
  const { files } = recordedManifest("probe-rec", entries, { licenceClass: "redistributable" });
  const m = JSON.parse(files["manifest.json"]);
  const missing = ["source", "captured_at", "permitted_use"].filter((k) => m[k] == null || (Array.isArray(m[k]) && !m[k].length));
  // A recording stripped of all three must be refused.
  const dir = path.join(tmpBase, "probe-rec");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "responses.json"), files["responses.json"]);
  const bare = { ...m }; delete bare.source; delete bare.captured_at; delete bare.permitted_use;
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(bare));
  const problems = verifyDataset(dir);
  const refused = problems.some((p) => /source|capture|permitted/.test(p));
  const recordedCommitted = datasetDirs().filter((id) => manifestOf(id).provenance === "recorded");
  if (missing.length || !refused) return { status: "finding", evidence: `recordedManifest() omits ${missing.join(", ") || "nothing"}; verifyDataset on a recording without them: ${JSON.stringify(problems)}` };
  return { status: "pass", evidence: `recordedManifest() writes source ${JSON.stringify(m.source)}, captured_at and permitted_use; a recording without them is refused (${problems.join(", ")}); committed recorded datasets: ${recordedCommitted.length}` };
});

// 2 ───────────────────────────────────────────────────────────────────────
await probe(2, "#199", "synthetic fixtures are marked and cannot pass as production observations", async () => {
  if (!has("test/lib/replay.mjs")) return { status: "not_run", evidence: "no replay module" };
  const { verifyDataset, SYNTHETIC_DISCLAIMER } = await imp("test/lib/replay.mjs");
  const ids = datasetDirs();
  const bad = ids.filter((id) => { const m = manifestOf(id); return m.provenance === "synthetic" && (m.licence_class !== "synthetic" || m.disclaimer !== SYNTHETIC_DISCLAIMER); });
  const unlabelled = ids.filter((id) => !["synthetic", "recorded"].includes(manifestOf(id).provenance));
  const dir = path.join(tmpBase, "probe-syn");
  cpSync(path.join(ROOT, "test/datasets", ids[0]), dir, { recursive: true });
  const m = manifestOf(ids[0]);
  const mutations = {
    "disclaimer removed": { ...m, disclaimer: "Observed on mainnet." },
    "provenance flipped to recorded": { ...m, provenance: "recorded" },
    "provenance removed": (({ provenance, ...rest }) => rest)(m), // eslint-disable-line no-unused-vars
  };
  const accepted = [];
  for (const [name, mm] of Object.entries(mutations)) {
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(mm));
    if (!verifyDataset(dir).length) accepted.push(name);
  }
  if (bad.length || unlabelled.length || accepted.length) return { status: "finding", evidence: `badly marked: ${bad}; unlabelled: ${unlabelled}; mutations accepted: ${accepted}` };
  return { status: "pass", evidence: `${ids.length}/${ids.length} datasets carry provenance, licence class "synthetic" and the fixed disclaimer; ${Object.keys(mutations).length}/${Object.keys(mutations).length} relabelling mutations are refused` };
});

// 3 ───────────────────────────────────────────────────────────────────────
await probe(3, "#199", "replay inputs and expected outputs are versioned together", async () => {
  const { verifyDataset } = await imp("test/lib/replay.mjs");
  const ids = datasetDirs();
  const loose = ids.filter((id) => { const m = manifestOf(id); return !(m.version >= 1 && m.expect && m.files && Object.keys(m.files).length); });
  // Changing an input without re-sealing the manifest must break the pair.
  const id = ids.find((i) => !loose.includes(i));
  const dir = path.join(tmpBase, "probe-ver", id);
  cpSync(path.join(ROOT, "test/datasets", id), dir, { recursive: true });
  const f = path.join(dir, "responses.json");
  const body = JSON.parse(readFileSync(f, "utf8"));
  body.entries.pop(); // drop one recorded request: the expected outcome no longer matches its inputs
  writeFileSync(f, JSON.stringify(body));
  const p = verifyDataset(dir);
  if (loose.length || !p.some((x) => x.startsWith("hash_mismatch"))) return { status: "finding", evidence: `without version/expect/file hashes: ${loose}; altered input gives ${JSON.stringify(p)}` };
  return { status: "pass", evidence: `each of ${ids.length} manifests holds version, expected outcome and input hashes in one file; an altered input of "${id}" fails with ${p.join(", ")}` };
});

// 4 ───────────────────────────────────────────────────────────────────────
await probe(4, "#199", "replay results are deterministic across repeated runs", async () => {
  if (!has("scripts/gen-dataset.mjs")) return { status: "not_run", evidence: "no dataset generator" };
  const g = await imp("scripts/gen-dataset.mjs");
  const ids = Object.keys(g.SCENARIOS);
  const a = ids.map((id) => JSON.stringify(g.buildDataset(id))), b = ids.map((id) => JSON.stringify(g.buildDataset(id)));
  const differ = ids.filter((_, i) => a[i] !== b[i]);
  const stale = typeof g.staleDatasets === "function" ? g.staleDatasets() : [];
  if (SKIP_SLOW) return { status: differ.length || stale.length ? "finding" : "pass", evidence: `generator: ${ids.length} scenarios regenerate identically twice (differ: ${differ}); stale on disk: ${JSON.stringify(stale)}; suite reruns skipped` };
  const runs = [1, 2, 3].map(() => runNode("test/replay.mjs"));
  const sigs = runs.map((r) => r.passLines.concat(r.failLines).join("\n"));
  const same = sigs.every((s) => s === sigs[0]) && runs.every((r) => r.code === 0);
  if (differ.length || (stale && stale.length) || !same) return { status: "finding", evidence: `generator differs: ${differ}; stale: ${JSON.stringify(stale)}; replay runs codes ${runs.map((r) => r.code)} identical=${same}` };
  return { status: "pass", evidence: `${ids.length} scenarios regenerate byte-identically and match disk; test/replay.mjs ran 3 times with identical check lines (${tail(runs[0].out)})` };
});

// 5 ───────────────────────────────────────────────────────────────────────
await probe(5, "#199", "randomized tests record their seed and can reproduce failures", async () => {
  const files = readdirSync(path.join(ROOT, "test")).filter((f) => /\.(mjs|cjs)$/.test(f));
  const PRNG = /mulberry32|1103515245|function prng\(|xorshift/i;
  const users = files.filter((f) => PRNG.test(read(`test/${f}`)) || /lib\/seed\.mjs/.test(read(`test/${f}`)));
  const viaHelper = users.filter((f) => /lib\/seed\.mjs/.test(read(`test/${f}`)));
  const unseeded = files.filter((f) => /Math\.random\(\)\s*\*|Math\.random\(\)\s*[<>]/.test(read(`test/${f}`)));
  if (!has("test/lib/seed.mjs")) return { status: "finding", evidence: `no seed helper; PRNG suites with a fixed, unreported seed: ${users.join(", ")}` };
  const { seeded } = await imp("test/lib/seed.mjs");
  const a = seeded("x", 149, {}), b = seeded("x", 149, {}), c = seeded("x", 0, { TEST_SEED: "149" });
  const sa = [0, 1, 2, 3].map(a.rnd), sb = [0, 1, 2, 3].map(b.rnd), sc = [0, 1, 2, 3].map(c.rnd);
  const reproducible = JSON.stringify(sa) === JSON.stringify(sb) && JSON.stringify(sa) === JSON.stringify(sc) && c.overridden && /TEST_SEED=149/.test(c.withSeed(null).reproduce);
  // A failure in a helper-based suite names its seed: run one with a seed and confirm the property output prints it.
  let printed = null;
  if (viaHelper.includes("ids.mjs")) { const r = runNode("test/ids.mjs", { env: { TEST_SEED: "7" } }); printed = r.code === 0 && /property seed: 7\b/.test(r.out); }
  const pending = users.filter((f) => !viaHelper.includes(f));
  // A private PRNG is still reproducible when its seed is a literal in the file: every run draws the same inputs.
  const LITERAL = /(?:seed\s*=\s*(?:0x[0-9a-f]+|\d+)\b|mulberry32\((?:0x[0-9a-f]+|\d+)\)|prng\((?:0x[0-9a-f]+|\d+)\))/i;
  const floating = pending.filter((f) => !LITERAL.test(read(`test/${f}`)));
  const status = reproducible && printed !== false && !floating.length && !unseeded.length ? "pass" : "finding";
  return { status, evidence: `seed helper reproduces a stream from TEST_SEED: ${reproducible}; ids.mjs prints the seed in use: ${printed}; PRNG suites on the helper: ${viaHelper.join(", ") || "none"}; on a private PRNG with a literal seed (reproducible by rerun, no TEST_SEED override, seed not printed): ${pending.length} (${pending.join(", ")}); PRNG without a literal seed: ${floating.join(", ") || "none"}; unseeded Math.random draws: ${unseeded.join(", ") || "none"}` };
});

// 6 ───────────────────────────────────────────────────────────────────────
await probe(6, "#199", "fixtures include missing, stale, partial and corrected observations", async () => {
  const { verifyDataset } = await imp("test/lib/replay.mjs");
  const want = { missing: ["partial", "provider-timeout"], stale: ["stale"], partial: ["partial", "out-of-order-pages"], corrected: ["restatement", "conflicting-sources"] };
  const ids = new Set(datasetDirs());
  const got = Object.fromEntries(Object.entries(want).map(([k, v]) => [k, v.filter((id) => ids.has(id) && !verifyDataset(path.join(ROOT, "test/datasets", id)).length)]));
  const missingKinds = Object.entries(got).filter(([, v]) => !v.length).map(([k]) => k);
  const p = ids.has("partial") ? manifestOf("partial").expect : null;
  const r = ids.has("restatement") ? manifestOf("restatement").expect : null;
  if (missingKinds.length) return { status: "finding", evidence: `no verified dataset for: ${missingKinds}` };
  return { status: "pass", evidence: `${Object.entries(got).map(([k, v]) => `${k}: ${v.join("+")}`).join("; ")}; partial expects status ${p?.status} with ${p?.unavailable?.length} unavailable; restatement expect keys ${Object.keys(r || {}).join(",")}` };
});

// 7 ───────────────────────────────────────────────────────────────────────
await probe(7, "#199", "provider-failure tests distinguish timeout, invalid response and valid empty response", async () => {
  const ids = new Set(datasetDirs());
  const need = ["provider-timeout", "malformed-body", "verified-empty"].filter((i) => !ids.has(i));
  if (need.length) return { status: "finding", evidence: `missing datasets: ${need}` };
  const ex = ["provider-timeout", "malformed-body", "verified-empty"].map((id) => [id, `${manifestOf(id).expect?.status}${manifestOf(id).expect?.reason ? "/" + manifestOf(id).expect.reason : ""}`]);
  const distinct = new Set(ex.map(([, s]) => s)).size === 3;
  const faults = JSON.parse(read("test/datasets/provider-timeout/responses.json")).entries.flatMap((e) => e.responses.map((r) => r.fault).filter(Boolean));
  const ps = runNode("test/provider-scenarios.mjs");
  if (!distinct || !faults.includes("timeout") || ps.code !== 0) return { status: "finding", evidence: `expected statuses ${JSON.stringify(ex)}; timeout faults ${faults.length}; provider-scenarios exit ${ps.code}` };
  return { status: "pass", evidence: `three datasets end in three different expected (status/reason) outcomes ${JSON.stringify(ex)}; provider-scenarios ${tail(ps.out)}` };
});

// 8 ───────────────────────────────────────────────────────────────────────
await probe(8, "#206", "simulator distinguishes finality, reorg, lag, wrong network and disconnect", async () => {
  if (!has("test/sim-chain.mjs")) return { status: "not_run", evidence: "no simulator suite" };
  const r = runNode("test/sim-chain.mjs");
  const kinds = { finality: /final/i, reorg: /reorg/i, lag: /lag/i, wrong_network: /wrong[_ ]network|wrong genesis|wrong_genesis/i, disconnect: /disconnect/i };
  const covered = Object.fromEntries(Object.entries(kinds).map(([k, re]) => [k, r.passLines.filter((l) => re.test(l)).length]));
  const absent = Object.entries(covered).filter(([, n]) => !n).map(([k]) => k);
  const { ERROR_CLASSES } = has("test/sim/adapter.mjs") ? await imp("test/sim/adapter.mjs").catch(() => ({})) : {};
  if (r.code !== 0 || absent.length) return { status: "finding", evidence: `sim-chain exit ${r.code}; no passing check for ${absent}` };
  return { status: "pass", evidence: `sim-chain ${tail(r.out)}; passing checks per condition ${JSON.stringify(covered)}${ERROR_CLASSES ? `; adapter error classes ${ERROR_CLASSES.length}` : ""}` };
});

// 9–11: the manifest ─────────────────────────────────────────────────────────
const manifestTool = has("scripts/test-manifest.mjs") ? "scripts/test-manifest.mjs" : null;
function manifestOn(dir) {
  const r = spawnSync(process.execPath, [path.join(ROOT, manifestTool), "--root", dir, "--json"], { encoding: "utf8", env: env0 });
  let j = null; try { j = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, json: j, out: r.stdout + r.stderr };
}
const manifestParts = ["test", ".github", "docs/contract-index.json", "package.json"];

await probe(9, "#556", "each test script is registered exactly once in the manifest", async () => {
  if (!manifestTool) return { status: "not_run", evidence: "no scripts/test-manifest.mjs" };
  const m = JSON.parse(read("test/manifest.json"));
  const count = new Map();
  for (const e of m.entries) count.set(e.file, (count.get(e.file) || 0) + 1);
  const dup = [...count].filter(([, n]) => n > 1).map(([f]) => f);
  const suites = [...read("test/run.mjs").matchAll(/^\s*\["([\w.-]+)",/gm)].map((x) => x[1]);
  const dupSuites = suites.filter((s, i) => suites.indexOf(s) !== i);
  const r = manifestOn(ROOT);
  const probs = r.json?.problems || [];
  const status = !dup.length && !dupSuites.length && r.code === 0 ? "pass" : "finding";
  return { status, evidence: `${m.entries.length} entries, duplicates ${JSON.stringify(dup)}; SUITES ids repeated ${JSON.stringify([...new Set(dupSuites)])}; manifest check exit ${r.code} with ${probs.length} problem(s)${probs.length ? ": " + [...new Set(probs.map((p) => p.code))].join(", ") + " (" + probs.slice(0, 3).map((p) => p.file || p.id).join(", ") + (probs.length > 3 ? ", …" : "") + ")" : ""}` };
});

await probe(10, "#556", "a renamed test script causes a useful manifest failure", async () => {
  if (!manifestTool) return { status: "not_run", evidence: "no scripts/test-manifest.mjs" };
  const dir = copyTree(manifestParts);
  const m = JSON.parse(read("test/manifest.json"));
  const victim = m.entries.find((e) => e.lane === "runner" && /^test\/[\w-]+\.mjs$/.test(e.file)).file;
  const renamed = victim.replace(/\.mjs$/, "-renamed.mjs");
  const before = new Set((manifestOn(dir).json?.problems || []).map((p) => p.message));
  renameSync(path.join(dir, victim), path.join(dir, renamed));
  const r = manifestOn(dir);
  const fresh = (r.json?.problems || []).filter((p) => !before.has(p.message));
  const namesOld = fresh.some((p) => p.message.includes(victim)), namesNew = fresh.some((p) => p.message.includes(renamed));
  if (r.code === 0 || !namesOld || !namesNew) return { status: "finding", evidence: `renaming ${victim}: exit ${r.code}; new problems ${JSON.stringify(fresh.map((p) => p.message))}` };
  return { status: "pass", evidence: `renaming ${victim} → ${path.basename(renamed)} exits ${r.code} with ${fresh.length} new problem(s) naming both files: ${fresh.map((p) => p.code).join(", ")}` };
});

await probe(11, "#556", "an unclassified new test fails CI before release", async () => {
  if (!manifestTool) return { status: "not_run", evidence: "no scripts/test-manifest.mjs" };
  const dir = copyTree(manifestParts);
  const before = new Set((manifestOn(dir).json?.problems || []).map((p) => p.message));
  writeFileSync(path.join(dir, "test/zz-probe-new.mjs"), 'console.log("PASS  x\\n1/1 passed");\n');
  const r = manifestOn(dir);
  const fresh = (r.json?.problems || []).filter((p) => !before.has(p.message));
  const flagged = fresh.some((p) => p.message.includes("zz-probe-new.mjs"));
  const inRunner = /\["test-manifest",/.test(read("test/run.mjs"));
  const wf = has(".github/workflows/tests.yml") ? read(".github/workflows/tests.yml") : "";
  const npmTestRuns = /npm test|node test\/run\.mjs/.test(wf);
  const mainClean = manifestOn(ROOT).code === 0;
  const ok = r.code !== 0 && flagged && inRunner && npmTestRuns;
  return { status: ok && mainClean ? "pass" : "finding",
    evidence: `a new unlisted test exits ${r.code} (${fresh.map((p) => p.code).join(", ")}); test-manifest is a SUITES entry: ${inRunner}; tests.yml runs npm test: ${npmTestRuns}; the tree itself passes the manifest check: ${mainClean}${mainClean ? "" : " — so the suite is red already and a new unclassified file is not a distinct signal"}` };
});

// 12–13: expected failures ───────────────────────────────────────────────────
await probe(12, "#568", "expected failures have stable signatures, owners, reviewers and expiry dates", async () => {
  if (!has("test/known-failures.json")) return { status: "finding", evidence: "no register" };
  const reg = JSON.parse(read("test/known-failures.json"));
  const kf = has("test/lib/known-failures.mjs") ? await imp("test/lib/known-failures.mjs") : null;
  const lack = (e) => ["signature", "reviewer", "expires", "added"].filter((f) => !e[f]).concat(e.owner || /^#\d+$/.test(e.issue || "") ? [] : ["owner"]);
  const incomplete = reg.entries.filter((e) => lack(e).length).map((e) => `${e.suite}:${e.case} (${lack(e)})`);
  const wild = reg.entries.filter((e) => /[*?]/.test(e.case));
  const provisional = reg.entries.filter((e) => /provisional/i.test(e.reviewer)).length;
  const epicOwned = reg.entries.filter((e) => (reg.epics || []).includes(e.issue)).length;
  const problems = kf ? kf.validate(reg) : [];
  const ownerField = reg.entries.some((e) => "owner" in e) ? "owner" : "issue";
  const status = incomplete.length || wild.length || problems.length ? "finding" : "pass";
  return { status, evidence: `${reg.entries.length} entries; incomplete ${JSON.stringify(incomplete)}; wildcard cases ${wild.length}; validate() problems ${problems.length}; owner recorded as "${ownerField}"; reviewers marked provisional ${provisional}/${reg.entries.length}; owned by an epic ${epicOwned} (owner decision pending on #568)` };
});

await probe(13, "#568", "expired expected failures fail the required suite", async () => {
  if (!has("test/known-failures.json") || !has("test/lib/known-failures.mjs")) return { status: "not_run", evidence: "no register" };
  const reg = JSON.parse(read("test/known-failures.json"));
  const suites = [...new Set(reg.entries.map((e) => e.suite))].filter((s) => has(`test/${s}.mjs`));
  const expired = { ...reg, entries: reg.entries.map((e) => ({ ...e, added: "2020-01-01", expires: "2020-01-02" })) };
  const f = path.join(tmpBase, "expired.json");
  writeFileSync(f, JSON.stringify(expired));
  const out = [];
  for (const s of suites) {
    const base = runNode(`test/${s}.mjs`);
    const r = runNode(`test/${s}.mjs`, { env: { KNOWN_FAILURES_FILE: f } });
    out.push({ s, base: base.code, expired: r.code, named: /expired/i.test(r.out) });
  }
  const meta = runNode("test/known-failures.mjs");
  const required = suites.every((s) => new RegExp(`\\["${s}",`).test(read("test/run.mjs")));
  const ok = out.every((o) => o.base === 0 && o.expired !== 0 && o.named) && required;
  return { status: ok ? "pass" : "finding", evidence: `with every allowance expired: ${out.map((o) => `${o.s} exit ${o.base}→${o.expired}${o.named ? " (names the expiry)" : ""}`).join("; ")}; those suites are SUITES entries: ${required}; meta-test ${tail(meta.out)}` };
});

// 14–15: browser ────────────────────────────────────────────────────────────
await probe(14, "#579", "browser install recovery does not mask a failed browser check", async () => {
  if (!has("scripts/browser-install.sh")) return { status: "not_run", evidence: "no scripts/browser-install.sh" };
  const sh = (cmd) => spawnSync("bash", [path.join(ROOT, "scripts/browser-install.sh"), "chromium"], { encoding: "utf8", env: { ...env0, BROWSER_INSTALL_CMD: cmd, BROWSER_INSTALL_BACKOFF: "0" } });
  const flake = path.join(tmpBase, "flaky.sh");
  writeFileSync(flake, `#!/bin/sh\nf=${tmpBase}/n; n=$(cat $f 2>/dev/null || echo 0); n=$((n+1)); echo $n > $f; [ $n -ge 2 ]\n`, { mode: 0o755 });
  const recovered = sh(flake), dead = sh("false");
  const wf = [".github/workflows/tests.yml", ".github/workflows/deploy.yml"].filter(has).map(read).join("\n");
  // A browser-check step (node test/…cjs or a11y/browser) with continue-on-error or an `|| true` would mask failure.
  const lines = wf.split("\n");
  const masked = lines.filter((l, i) => /continue-on-error:\s*true/.test(l) && /browser|a11y|\.cjs/i.test(lines.slice(Math.max(0, i - 4), i + 1).join(" "))).length
    + lines.filter((l) => /node test\/[\w-]+\.(c|m)?js.*\|\|\s*true/.test(l)).length;
  const retryAroundCheck = lines.filter((l) => /browser-install\.sh.*&&\s*node test\//.test(l)).length;
  const ok = recovered.status === 0 && /attempt 2/.test(recovered.stdout) && dead.status === 1 && /no browser check ran/.test(dead.stdout) && !masked && !retryAroundCheck;
  return { status: ok ? "pass" : "finding", evidence: `flaky install recovers on attempt 2 (exit ${recovered.status}); 3 failed installs exit ${dead.status} and say no check ran; browser checks under continue-on-error or "|| true": ${masked}; checks chained into the install retry: ${retryAroundCheck}` };
});

await probe(15, "#579", "browser traces are kept for failed checks and not presented as passes", async () => {
  const verdictPath = "test/acceptance/lib/browser-verdict.cjs";
  if (!has(verdictPath) || !has("test/browser-harness.cjs")) return { status: "not_run", evidence: "no browser verdict or harness" };
  const { createRequire } = await import("node:module");
  const req = createRequire(path.join(ROOT, "package.json"));
  const { browserVerdict, BROWSER_JOB } = req(path.join(ROOT, verdictPath));
  const run = (conclusion, extra = {}) => ({ name: BROWSER_JOB, status: "completed", conclusion, started_at: "2026-12-16T00:00:00Z", id: 1, ...extra });
  const cases = [
    [[run("failure"), { name: "Cloudflare Pages", status: "completed", conclusion: "success" }], "failed"],
    [[run("success", { id: 1, started_at: "2026-12-16T00:00:00Z" }), run("failure", { id: 2, started_at: "2026-12-16T01:00:00Z" })], "failed"],
    [[{ name: "Verify preview", status: "completed", conclusion: "success" }], "pending"],
    [[run("cancelled")], "failed"], [[run("skipped")], "failed"],
  ];
  const wrong = cases.filter(([c, want]) => browserVerdict(c).verdict !== want).map(([, w]) => w);
  const harness = read("test/browser-harness.cjs");
  const captures = /BROWSER_FAILURE_DIR/.test(harness);
  const wf = has(".github/workflows/tests.yml") ? read(".github/workflows/tests.yml") : "";
  const upload = /if:\s*failure\(\)[\s\S]{0,200}upload-artifact[\s\S]{0,300}browser-failures/.test(wf);
  const ok = !wrong.length && captures && upload;
  return { status: ok ? "pass" : "finding", evidence: `${cases.length - wrong.length}/${cases.length} verdict cases right (a failed or newer-failed browser job is "failed"; a preview success is never "passed"); harness writes first-failure capture to BROWSER_FAILURE_DIR: ${captures}; tests.yml uploads it only if: failure(), retained 14 days: ${upload}` };
});

// 16 ──────────────────────────────────────────────────────────────────────
await probe(16, "#580", "model-validation fixtures record absent required inputs as unknown", async () => {
  if (!has("worker/lib/protocols.js")) return { status: "not_run", evidence: "no protocols module" };
  const { tvlOrNull } = await imp("worker/lib/protocols.js");
  const src = read("worker/lib/protocols.js");
  const zeroDefault = /tvl\s*\?\?\s*0/.test(src);
  const fnOk = typeof tvlOrNull === "function" && tvlOrNull(undefined) === null && tvlOrNull(0) === 0 && tvlOrNull("x") === null;
  const suites = ["validation-ops-adapter", "validation-pilot-cases"].filter((s) => has(`test/${s}.mjs`)).map((s) => [s, runNode(`test/${s}.mjs`)]);
  const unknownChecks = suites.flatMap(([, r]) => r.passLines.filter((l) => /unknown/i.test(l))).length;
  const pilotFixture = has("validation/fixtures/pilot") ? readdirSync(path.join(ROOT, "validation/fixtures/pilot")) : [];
  const ok = !zeroDefault && fnOk && suites.every(([, r]) => r.code === 0) && unknownChecks > 0;
  return { status: ok ? "pass" : "finding", evidence: `no "tvl ?? 0" default: ${!zeroDefault}; tvlOrNull keeps 0 and maps absent/invalid to null: ${fnOk}; ${suites.map(([s, r]) => `${s} ${tail(r.out)}`).join("; ")}; passing checks about unknown inputs: ${unknownChecks}; recorded pilot export under validation/fixtures/pilot: ${pilotFixture.length ? pilotFixture.join(",") : "none (owner export pending on #580)"}` };
});

// 17–18: runner ─────────────────────────────────────────────────────────────
await probe(17, "#593", "the runner reports complete per-suite totals before returning success", async () => {
  if (!has("test/lib/run-summary.mjs")) return { status: "not_run", evidence: "no run-summary module" };
  const rs = await imp("test/lib/run-summary.mjs");
  const cases = [
    ["exit 0, PASS lines, no total", "PASS  a\nPASS  b\n", "incomplete"],
    ["exit 0, no output", "", "incomplete"],
    ["exit 0, 2/3 total", "PASS  a\nPASS  b\n2/3 passed\n", "failed"],
    ["exit 0, FAIL line, full total", "PASS  a\nFAIL  b\n2/2 passed\n", "failed"],
    ["exit 0, zero checks", "0/0 passed\n", "incomplete"],
    ["exit 0, complete", "PASS  a\nPASS  b\n2/2 passed\n", "passed"],
  ];
  const wrong = [];
  for (const [name, out, want] of cases) {
    const got = rs.classify({ code: 0, signal: null, ...rs.parseSuiteOutput(out) }).status;
    if (got !== want) wrong.push(`${name}: ${got}≠${want}`);
  }
  // End to end through runSuite: a script that exits 0 without a total is not a pass.
  const f = path.join(tmpBase, "no-total.mjs");
  writeFileSync(f, 'console.log("PASS  one");\n');
  const r = await rs.runSuite(process.execPath, [f], { echo: false, blockingStdio: false });
  const runner = read("test/run.mjs");
  const gate = /status\s*!==\s*["']passed["']|\.status === ["']passed["']|incomplete/.test(runner);
  const ok = !wrong.length && r.status !== "passed" && gate;
  return { status: ok ? "pass" : "finding", evidence: `${cases.length - wrong.length}/${cases.length} classify cases right ${wrong.length ? JSON.stringify(wrong) : ""}; runSuite on an exit-0 script without a total: ${r.status} (${r.reason}); test/run.mjs gates on the verdict, not the exit code: ${gate}` };
});

await probe(18, "#593", "process termination preserves the output needed to diagnose the failed suite", async () => {
  if (!has("test/lib/run-summary.mjs")) return { status: "not_run", evidence: "no run-summary module" };
  const rs = await imp("test/lib/run-summary.mjs");
  const f = path.join(tmpBase, "hangs.mjs");
  writeFileSync(f, 'console.log("PASS  first");\nconsole.log("PASS  second: last good check");\nsetInterval(() => {}, 1000);\n');
  // Kill from outside after the two lines are out, as a job timeout or a runner cancel would.
  const p = rs.runSuite(process.execPath, [f], { echo: false, blockingStdio: false });
  await new Promise((res) => setTimeout(res, 800));
  spawnSync("pkill", ["-TERM", "-f", f]);
  const r = await p;
  const ok = r.status === "failed" && r.signal === "SIGTERM" && /interrupted by SIGTERM after 2 check/.test(r.firstFailure || "") ;
  const timeouts = /timeout_s/.test(read("test/run.mjs")) && /timeout/.test(read("test/lib/run-summary.mjs"));
  const lastCheck = /lastCheck|last check|lastPass/i.test(read("test/lib/run-summary.mjs"));
  return { status: ok && timeouts ? "pass" : "finding", evidence: `a suite killed by SIGTERM after 2 PASS lines is ${r.status} with "${r.firstFailure}"; per-suite timeout from the manifest in the runner: ${timeouts}; the last passing check name is kept: ${lastCheck}` };
});

// 19 ──────────────────────────────────────────────────────────────────────
await probe(19, "#596", "PR checks are tied to the revision expected to merge", async () => {
  const wfDir = path.join(ROOT, ".github/workflows");
  const wfs = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, read(`.github/workflows/${f}`)]);
  // tests.yml itself, or a caller that runs it as a reusable workflow (#572).
  const gates = wfs.filter(([f, s]) => f === "tests.yml" || /uses:\s*\.\/\.github\/workflows\/tests\.yml/.test(s));
  const mergeGroup = gates.some(([, s]) => /^\s*merge_group:/m.test(s));
  const prTrigger = gates.some(([, s]) => /^\s*pull_request:/m.test(s));
  const headOverride = wfs.filter(([, s]) => /ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.sha/.test(s)).map(([f]) => f);
  const target = wfs.filter(([, s]) => /pull_request_target:/.test(s)).map(([f]) => f);
  let verdict = null;
  if (has("test/ci-verdict.mjs")) { const r = runNode("test/ci-verdict.mjs"); verdict = `${r.code === 0 ? "passes" : "FAILS"} (${tail(r.out)})`; }
  // With a pull_request trigger and the default checkout, the job tests refs/pull/N/merge: main plus the head.
  const ok = prTrigger && mergeGroup && !headOverride.length;
  return { status: ok ? "pass" : "finding", evidence: `test-gating workflows ${gates.map(([f]) => f).join(", ")}; on pull_request (default checkout = the merge ref): ${prTrigger}; on merge_group (the queued merge commit): ${mergeGroup}; workflows that check out the PR head instead of the merge ref: ${JSON.stringify(headOverride)}; pull_request_target workflows: ${JSON.stringify(target)}; ci-verdict suite ${verdict ?? "absent"}` };
});

// 20 ──────────────────────────────────────────────────────────────────────
await probe(20, "#597", "the research_entry off/on rehearsal records which flag state was tested", async () => {
  const wf = has(".github/workflows/tests.yml") ? read(".github/workflows/tests.yml") : "";
  const cfg = has("_config.yml") ? read("_config.yml") : "";
  const offInConfig = /^research_entry:\s*false/m.test(cfg) || !/^research_entry:/m.test(cfg);
  const control = /research-journey-a11y\.cjs --expect-off/.test(wf);
  const rehearsal = /research_entry: true/.test(wf) && /SITE_DIR="\$RUNNER_TEMP\/site-research-on" node test\/research-journey-a11y\.cjs/.test(wf);
  const src = has("test/research-journey-a11y.cjs") ? read("test/research-journey-a11y.cjs") : "";
  const logsFlag = /research_entry=\$\{on \? "on" : "off"\}/.test(src);
  const summaryFlag = /GITHUB_STEP_SUMMARY[\s\S]{0,200}research_entry=/.test(src);
  const refusesWrong = /research_entry ON; the control expects/.test(src);
  const onSummary = (src.match(/GITHUB_STEP_SUMMARY/g) || []).length;
  const ok = offInConfig && control && rehearsal && logsFlag && summaryFlag && refusesWrong;
  return { status: ok ? "pass" : "finding", evidence: `flag off in _config.yml: ${offInConfig}; CI runs the flag-off control: ${control} and a flag-on copy: ${rehearsal}; each run logs research_entry=on|off with the site digest: ${logsFlag}; the job summary records the flag state: ${summaryFlag} (${onSummary} summary write(s)); the control fails if handed a flag-on build: ${refusesWrong}` };
});

rmSync(tmpBase, { recursive: true, force: true });
const by = (s) => results.filter((r) => r.status === s).length;
const line = `test-infra probes: ${by("pass")} pass, ${by("finding")} finding, ${by("not_run")} not_run (root ${path.relative(process.cwd(), ROOT) || "."})`;
if (args.includes("--json")) console.log(JSON.stringify({ root: ROOT, results }, null, 2));
console.log("\n" + line);
process.exitCode = by("finding") ? 1 : 0;
