/* Dependabot version-update config (.github/dependabot.yml) checked against the repository.
 * Standalone, no network, no dependencies: `node test/dependabot-config.mjs`.
 *
 *  - version 2; npm, github-actions and (transitionally) bundler, each at "/", weekly,
 *    at most 3 open PRs, with a cooldown whose major delay is at least the default;
 *  - each ecosystem's manifests exist (package.json + package-lock.json, workflow `uses:`,
 *    Gemfile + Gemfile.lock);
 *  - Wrangler and Playwright are never grouped, no group admits majors, and no group sets
 *    `applies-to` (security updates stay ungrouped);
 *  - no updater workflow exists, and no workflow a PR can trigger reads a secret or uses
 *    pull_request_target (bot and fork PRs run with a read-only token);
 *  - the bundler entry exists exactly while Bundler still has a consumer (bundlerVerdict).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/**
 * Parse the YAML subset this config uses: block mappings, block lists of mappings,
 * flow lists of quoted strings, quoted strings, integers. Anything else throws, so the
 * file cannot drift into syntax this test does not read.
 */
export function parseSubset(text) {
  const lines = text.split("\n").map((raw, i) => ({ i: i + 1, raw: raw.replace(/\s+#.*$/, "").replace(/^\s*#.*$/, "") }))
    .filter((l) => l.raw.trim() !== "").map((l) => ({ ...l, ind: l.raw.match(/^ */)[0].length, s: l.raw.trim() }));
  const scalar = (v, n) => {
    if (/^"[^"]*"$/.test(v)) return v.slice(1, -1);
    if (/^-?\d+$/.test(v)) return Number(v);
    if (/^\[.*\]$/.test(v)) { const inner = v.slice(1, -1).trim(); return inner ? inner.split(",").map((x) => scalar(x.trim(), n)) : []; }
    if (/^[A-Za-z0-9_.\/-]+$/.test(v) && !/^(true|false|yes|no|on|off|null|~)$/i.test(v)) return v;
    throw new Error(`line ${n}: unsupported value ${v}`);
  };
  let p = 0;
  function block(ind) {
    if (lines[p].s.startsWith("- ")) {
      const out = [];
      while (p < lines.length && lines[p].ind === ind && lines[p].s.startsWith("- ")) {
        const l = lines[p];
        lines[p] = { ...l, ind: ind + 2, s: l.s.slice(2) };            // "- key: v" → mapping at ind+2
        out.push(map(ind + 2));
      }
      return out;
    }
    return map(ind);
  }
  function map(ind) {
    const out = {};
    while (p < lines.length && lines[p].ind === ind && !lines[p].s.startsWith("- ")) {
      const { s, i } = lines[p];
      const m = s.match(/^([A-Za-z0-9_-]+):(?:\s+(.*))?$/);
      if (!m) throw new Error(`line ${i}: unsupported syntax ${s}`);
      if (m[1] in out) throw new Error(`line ${i}: duplicate key ${m[1]}`);
      p++;
      if (m[2] !== undefined) out[m[1]] = scalar(m[2], i);
      else if (p < lines.length && lines[p].ind > ind) out[m[1]] = block(lines[p].ind);
      else throw new Error(`line ${i}: empty value for ${m[1]}`);
    }
    if (p < lines.length && lines[p].ind > ind) throw new Error(`line ${lines[p].i}: unexpected indentation`);
    return out;
  }
  const doc = map(0);
  if (p !== lines.length) throw new Error(`line ${lines[p].i}: unparsed`);
  return doc;
}

/**
 * Who still runs Bundler, and what the config must therefore say. `files` maps a
 * repository path to its text (only the paths that matter). Consumers: a workflow that
 * sets up Ruby or runs `bundle`/`jekyll`, and a wrangler build.command that runs them
 * (the Jekyll baseline for scripts/parity.mjs is such a workflow step).
 *   keep              consumers remain: Gemfile, Gemfile.lock and the bundler entry stay
 *   remove            no consumer: remove the bundler entry, Gemfile and Gemfile.lock together
 *   done              no consumer, no Gemfile, no entry
 *   inconsistent      anything else (entry without Gemfile, Gemfile without lockfile, …)
 */
export function bundlerVerdict(files, config) {
  const RUNS = /ruby\/setup-ruby|\bbundle\s+(exec|install)\b|\bjekyll\s+(build|serve)\b/;
  const consumers = Object.entries(files).filter(([p, t]) =>
    (/^\.github\/workflows\/.+\.ya?ml$/.test(p) && RUNS.test(t))
    || (p === "wrangler.jsonc" && RUNS.test((t.match(/"command"\s*:\s*"([^"]*)"/) || [])[1] || ""))).map(([p]) => p).sort();
  const gem = "Gemfile" in files, lock = "Gemfile.lock" in files;
  const entry = (config.updates || []).some((u) => u["package-ecosystem"] === "bundler");
  let verdict;
  if (consumers.length) verdict = gem && lock && entry ? "keep" : "inconsistent";
  else if (!gem && !lock && !entry) verdict = "done";
  else verdict = gem && lock && entry ? "remove" : "inconsistent";
  return { verdict, consumers, gemfile: gem, lockfile: lock, entry };
}

const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const exists = (p) => fs.existsSync(path.join(root, p));
/** Synthetic workflow paths are built from this constant, never written out in full, so the
 *  repository-wide reference scan (test/toolchain.mjs, "every .github/workflows/*.yml a file
 *  names exists") reads no fixture here as a claim that a workflow exists. */
const WF = [".github", "workflows"].join("/");
const synth = (name) => `${WF}/${name}.yml`;
/** The reference scan's rule, applied to one text: literal workflow paths that do not exist. */
export function missingWorkflowRefs(text, exists) {
  return [...text.matchAll(/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml/g)].map((m) => m[0]).filter((p) => !exists(p));
}
const workflows = fs.readdirSync(path.join(root, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`);

// ── 1. shape ─────────────────────────────────────────────────────────────────
check("exactly one supported config path exists (.github/dependabot.yml, no .yaml twin)", exists(".github/dependabot.yml") && !exists(".github/dependabot.yaml"));
const cfg = parseSubset(read(".github/dependabot.yml"));
check("version 2", cfg.version === 2, cfg.version);
const by = Object.fromEntries((cfg.updates || []).map((u) => [u["package-ecosystem"], u]));
const ECOS = Object.keys(by);
/** Ecosystems whose cooldown accepts semver-major/minor/patch-days. */
const SEMVER_COOLDOWN = ["npm", "bundler"];
check("ecosystems are npm and github-actions, plus bundler while it is transitional; none repeated",
  ECOS.length === (cfg.updates || []).length && ["npm", "github-actions"].every((e) => ECOS.includes(e)) && ECOS.every((e) => ["npm", "github-actions", "bundler"].includes(e)), ECOS);
for (const [eco, u] of Object.entries(by)) {
  check(`${eco}: directory "/", weekly, at most 3 open PRs`, u.directory === "/" && u.schedule?.interval === "weekly" && Number.isInteger(u["open-pull-requests-limit"]) && u["open-pull-requests-limit"] >= 1 && u["open-pull-requests-limit"] <= 3, u);
  const c = u.cooldown || {};
  if (SEMVER_COOLDOWN.includes(eco)) {
    check(`${eco}: cooldown set, majors wait at least as long as other updates`, Number.isInteger(c["default-days"]) && c["default-days"] >= 1 && Number.isInteger(c["semver-major-days"]) && c["semver-major-days"] >= c["default-days"], c);
  } else {
    // Dependabot's own validator rejects semver-*-days for github-actions (#466 @ 9d2093b, check run 149127935592).
    check(`${eco}: cooldown default only; no semver-*-days keys, which this ecosystem does not support`, Number.isInteger(c["default-days"]) && c["default-days"] >= 1 && !Object.keys(c).some((k) => k.startsWith("semver-")), c);
  }
  for (const [g, def] of Object.entries(u.groups || {})) {
    check(`${eco}/${g}: groups minor and patch only, never majors, and not security updates`,
      Array.isArray(def["update-types"]) && def["update-types"].length && def["update-types"].every((t) => t === "minor" || t === "patch") && !("applies-to" in def), def);
  }
}

// ── 2. manifests behind each ecosystem ───────────────────────────────────────
const pkg = JSON.parse(read("package.json"));
check("npm: package.json and package-lock.json at /", exists("package.json") && exists("package-lock.json"));
check("github-actions: at least one workflow step uses an action", workflows.some((w) => /^\s*-?\s*uses:\s*\S+@\S+/m.test(read(w))));

// ── 3. Wrangler and Playwright stay separate ─────────────────────────────────
const npmGroups = Object.values(by.npm?.groups || {});
for (const name of ["wrangler", "playwright"]) {
  check(`${name} is a dev dependency (the exclusion names a real package)`, !!pkg.devDependencies?.[name], pkg.devDependencies);
  const glob = (pat) => new RegExp("^" + pat.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
  const caught = npmGroups.filter((g) => (g.patterns || []).some((p) => glob(p).test(name)) && !(g["exclude-patterns"] || []).some((p) => glob(p).test(name)));
  check(`${name}: no npm group takes it, so each of its updates is its own PR`, caught.length === 0, caught);
}
check("playwright stays an exact pin (it fixes the Chromium of the browser checks)", /^\d+\.\d+\.\d+$/.test(pkg.devDependencies?.playwright || ""), pkg.devDependencies?.playwright);

// ── 4. managed updater only; PR-triggered CI is bot- and fork-safe ───────────
const wf = Object.fromEntries(workflows.map((w) => [w, read(w)]));
check("no updater workflow: no workflow named for or running Dependabot/Renovate", !workflows.some((w) => /dependabot|renovate/i.test(path.basename(w)))
  && !Object.values(wf).some((t) => /dependabot\/fetch-metadata|renovatebot\/|dependabot-core/.test(t)));
/** Jobs of a workflow as { name: text }, split at two-space keys under `jobs:`. */
export function jobsOf(t) {
  const body = t.split(/^jobs:\s*$/m)[1] || "";
  const parts = body.split(/^  (?=[A-Za-z0-9_-]+:\s*$)/m).filter((x) => x.trim());
  return Object.fromEntries(parts.map((x) => [x.match(/^([A-Za-z0-9_-]+):/)?.[1], x]));
}
/** A PR-triggered workflow is bot- and fork-safe when it never uses pull_request_target, its
 *  default token is read-only, and any job that reads a secret is both conditional (`if:`) and
 *  behind a deployment environment (whose reviewers gate it). Dependabot PR runs get no
 *  Actions secrets at all, so such a job can only fail closed. */
export function prSafety(t) {
  const problems = [];
  if (/pull_request_target/.test(t)) problems.push("pull_request_target");
  if (!/^permissions:\s*\n\s+contents:\s*read\s*$/m.test(t)) problems.push("default token not contents: read");
  for (const [name, job] of Object.entries(jobsOf(t))) {
    if (!/\$\{\{\s*secrets\./.test(job)) continue;
    // The completion heartbeat has no deployment access and cannot run on
    // PRs. Keep this exception limited to its one schedule-only secret step.
    // Its job gate is `!= 'pull_request'`, or (S03 patch, #548) a list of
    // `github.event_name == '<event>'` equalities none of which is a PR event.
    // The same gate is also accepted when it is only that list (the S02 patch
    // narrowed it to schedule || workflow_dispatch, #548).
    const gate = (job.match(/^    if: (.*?)\s*$/m) || [])[1] || "";
    const offPr = gate === "github.event_name != 'pull_request'" || (gate !== "" && gate.split(/\s*\|\|\s*/).every((c) => {
      const m = /^github\.event_name == '([a-z_]+)'$/.exec(c);
      return m && !m[1].startsWith("pull_request");
    }));
    const events = [...gate.matchAll(/github\.event_name == '([a-z_]+)'/g)].map((m) => m[1]);
    const gated = gate === "github.event_name != 'pull_request'"
      || (/^github\.event_name == '[a-z_]+'(?: \|\| github\.event_name == '[a-z_]+')*$/.test(gate) && !events.some((e) => e.startsWith("pull_request")));
    const heartbeat = (offPr || gated)
      && [...job.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]).join() === "ATTEST_HEARTBEAT_URL"
      && /      - name: External attestation heartbeat\n        if: .*github\.event_name == 'schedule'.*\n        env:\n          ATTEST_HEARTBEAT_URL: \$\{\{ secrets\.ATTEST_HEARTBEAT_URL \}\}/.test(job);
    if (heartbeat) continue;
    if (!/^    if:\s*\S/m.test(job) || !/^    environment:\s*\S/m.test(job)) problems.push(`job ${name} reads a secret without if: and environment:`);
  }
  return problems;
}
// Workflows reached on a pull request through a reusable call (ci.yml calls
// tests.yml and security-quality.yml, #572) run with the same bot and fork
// token, so they are held to the same rule.
const onPr = (t) => /^\s*pull_request(_target)?\s*:/m.test(t) || /^on:\s*\[?[^\n]*pull_request/m.test(t);
const calledOnPr = new Set();
for (const [w, t] of Object.entries(wf)) if (onPr(t)) for (const m of t.matchAll(/^\s+uses:\s*\.\/\.github\/workflows\/([A-Za-z0-9_.-]+\.ya?ml)\s*$/gm)) calledOnPr.add(m[1]);
check("reusable workflows called on pull requests are found (tests.yml, security-quality.yml via ci.yml)",
  ["tests.yml", "security-quality.yml"].every((f) => calledOnPr.has(f)), [...calledOnPr]);
for (const [w, t] of Object.entries(wf)) {
  if (!onPr(t) && !calledOnPr.has(path.basename(w))) continue;
  const problems = prSafety(t);
  check(`${path.basename(w)} (runs on PRs): pull_request only, read-only token, secrets only in gated environment jobs`, problems.length === 0, problems);
}
{
  const base = "on:\n  pull_request:\npermissions:\n  contents: read\njobs:\n";
  check("PR safety: a secret in an ungated PR job is refused", prSafety(base + "  build:\n    runs-on: x\n    env:\n      T: ${{ secrets.T }}\n").length === 1);
  check("PR safety: a secret in a conditional job behind an environment is allowed",
    prSafety(base + "  build:\n    runs-on: x\n  preview:\n    if: needs.intent.outputs.mode == 'requested'\n    environment: pages-preview\n    env:\n      T: ${{ secrets.T }}\n").length === 0);
  check("PR safety: an environment without a condition is not enough", prSafety(base + "  preview:\n    environment: e\n    env:\n      T: ${{ secrets.T }}\n").length === 1);
  const heartbeat = jobsOf(read(".github/workflows/attest.yml")).attest;
  check("PR safety: schedule-only non-deploy heartbeat secret is allowed", prSafety(base + "  " + heartbeat).length === 0);
  check("PR safety: heartbeat exception refuses a deploy secret or PR-accessible job",
    prSafety(base + "  " + heartbeat.replaceAll("ATTEST_HEARTBEAT_URL", "CLOUDFLARE_API_TOKEN")).length === 1
    && prSafety(base + "  " + heartbeat.replace(/^    if: .*$/m, "    if: github.event_name == 'pull_request'")).length === 1
    && prSafety(base + "  " + heartbeat.replace(/^    if: .*$/m, "    if: github.event_name == 'schedule' || github.event_name == 'pull_request'")).length === 1
    && prSafety(base + "  " + heartbeat.replace(/^    if: .*$/m, "    if: always()")).length === 1);
  check("PR safety: pull_request_target or a write-default token is refused",
    prSafety(base.replace("pull_request:", "pull_request_target:")).length === 1 && prSafety(base.replace("contents: read", "contents: write")).length === 1);
}

// ── 5. Bundler: kept exactly while something runs it ─────────────────────────
const tree = Object.fromEntries([...workflows, "wrangler.jsonc", "Gemfile", "Gemfile.lock"].filter(exists).map((p) => [p, read(p)]));
const bv = bundlerVerdict(tree, cfg);
check(`bundler: ${bv.verdict} (consumers: ${bv.consumers.join(", ") || "none"})`, bv.verdict === "keep" || bv.verdict === "done", bv);
// The removal condition itself, on synthetic trees.
{
  const ent = { updates: [{ "package-ecosystem": "bundler" }] }, none = { updates: [] };
  const gems = { Gemfile: "", "Gemfile.lock": "" };
  const v = (files, c) => bundlerVerdict(files, c).verdict;
  check("removal condition: a Jekyll build in wrangler build.command keeps Bundler", v({ ...gems, "wrangler.jsonc": '"build": { "command": "bundle exec jekyll build" }' }, ent) === "keep");
  check("removal condition: a workflow Jekyll baseline for parity keeps Bundler", v({ ...gems, [synth("pages")]: "- run: bundle exec jekyll build\n- run: node scripts/parity.mjs" }, ent) === "keep");
  check("removal condition: with the last consumer gone, the entry and both Gem files must go (remove)",
    v({ ...gems, "wrangler.jsonc": '"build": { "command": "node scripts/build-site.mjs" }', ".github/workflows/tests.yml": "- run: npm ci" }, ent) === "remove");
  check("removal condition: removing only the entry, or only the Gem files, is inconsistent",
    v({ ...gems, [synth("x")]: "" }, none) === "inconsistent" && v({ [synth("x")]: "" }, ent) === "inconsistent");
  check("removal condition: no consumer, no Gem files, no entry is done", v({ [synth("x")]: "- run: npm ci" }, none) === "done");
  check("removal condition: a consumer left after the entry was removed is inconsistent", v({ ...gems, [synth("x")]: "uses: ruby/setup-ruby@v1" }, none) === "inconsistent");
}

// ── 6. the parser refuses what it does not read ──────────────────────────────
for (const [what, text] of [["anchors", "a: &x 1\n"], ["booleans", "a: yes\n"], ["tabs or odd indent", "a:\n   b: 1\n  c: 2\n"], ["duplicate keys", "a: 1\na: 2\n"]]) {
  let err = null; try { parseSubset(text); } catch (e) { err = e; }
  check(`parser rejects ${what}`, !!err);
}

// ── 7. fixtures make no workflow claims; the reference rule still bites ──────
{
  const self = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const real = (p) => exists(p);
  check("this file names no missing workflow literally (its fixtures are built with synth())", missingWorkflowRefs(self, real).length === 0, missingWorkflowRefs(self, real));
  check("reference rule: a real workflow path is accepted", missingWorkflowRefs(`see ${WF}/tests.yml`, real).length === 0);
  check("reference rule: a misspelled real workflow path is rejected (tests.yml → test.yml, .yml → .yaml)",
    missingWorkflowRefs(`see ${WF}/test.yml and ${WF}/tests.yaml`, real).join() === `${WF}/test.yml,${WF}/tests.yaml`);
  check("Pages transition: a pages workflow running the Jekyll parity baseline counts as a Bundler consumer whether or not pages.yml is on main",
    bundlerVerdict({ Gemfile: "", "Gemfile.lock": "", [synth("pages")]: "- run: bundle exec jekyll build" }, { updates: [{ "package-ecosystem": "bundler" }] }).consumers.join() === synth("pages")
    && bundlerVerdict({ Gemfile: "", "Gemfile.lock": "", [WF + "/pages.yaml"]: "- uses: ruby/setup-ruby@v1" }, { updates: [{ "package-ecosystem": "bundler" }] }).verdict === "keep");
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
