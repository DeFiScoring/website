// PR-time deploy dry-run gate (#131): each way the deploy toolchain can break
// must fail on the PR with its own message, and a healthy run must pass.
//
//   node test/dryrun.mjs          recorded fixtures (test/fixtures/dryrun/*.txt)
//   node test/dryrun.mjs --live   also runs the lockfile wrangler against
//                                 negative config copies (needs npm ci and a
//                                 built _site/; the Tests workflow runs this
//                                 right after its own dry-run)
//
// Fixture logs are real wrangler 4.176.0 output (paths replaced by <repo> /
// <tmp>, environment variable rows left out), except fallback-3.90.0.txt, which is the #130 job log as quoted there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyzeDryRun, configFacts, parseJsonc, repoContext, summaryMarkdown } from "../scripts/check-dryrun.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = (n) => fs.readFileSync(path.join(root, "test/fixtures/dryrun", n), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ctx = repoContext();
// Replay immutable recordings against the lockfile version at capture time.
// The live gate below still reads the actual current package-lock.json. A
// dependency bump must not turn every historical negative into fail-version.
const recordedCli = "4.176.0";
const run = (log, exitCode, over = {}) => analyzeDryRun({ log, exitCode, ...ctx, lockCli: recordedCli, ...over });
const msgs = (r) => r.problems.map((p) => p.message).join(" | ");

// ---- the repository's own config ----
check("repo: wrangler.jsonc parses as JSONC (comments, URLs with // inside strings)",
  ctx.actual.main === "worker/index.js" && ctx.actual.bindings.length > 0, ctx.actual);
check("repo: scripts/dryrun-expected.json matches wrangler.jsonc",
  ["compatibility_date", "compatibility_flags", "crons", "bindings"].every((k) => JSON.stringify(ctx.actual[k]) === JSON.stringify(ctx.expected[k])),
  { actual: ctx.actual, expected: ctx.expected });
check("repo: four cron triggers pinned (the fourth, */30, is asset ingestion #144, off unless INGEST_ENABLED=1)", ctx.expected.crons.length === 4 && ctx.expected.crons.includes("*/30 * * * *"), ctx.expected.crons);
check("parseJsonc: block comments and trailing commas",
  JSON.stringify(parseJsonc('{ /* a */ "u": "https://x//y", "l": [1, 2,], // c\n }')) === '{"u":"https://x//y","l":[1,2]}');

// ---- positive fixture ----
let r = run(fx("pass.txt"), 0);
check("positive: recorded dry-run against its capture version passes", r.ok && r.state === "pass", r.problems);
check("positive: CLI version and bundle size read from the log",
  r.cli === "4.176.0" && r.size && /KiB/.test(r.size.total) && /KiB/.test(r.size.gzip), { cli: r.cli, size: r.size });
const current = analyzeDryRun({ log: fx("pass.txt"), exitCode: 0, ...ctx });
check("version: recorded CLI is accepted by the current lock only when versions match",
  !!ctx.lockCli && (ctx.lockCli === recordedCli ? current.ok : !current.ok && current.state === "fail-version" && msgs(current).includes(`package-lock.json has ${ctx.lockCli}`)), current.problems);
const mismatch = run(fx("pass.txt"), 0, { lockCli: "9.99.99" });
check("version: a successful recording with a different required version still fails",
  !mismatch.ok && mismatch.state === "fail-version" && msgs(mismatch).includes(`ran wrangler ${recordedCli}, package-lock.json has 9.99.99`), mismatch.problems);

// ---- the three negative fixtures #131 names, each with its own message ----
const unknown = run(fx("unknown.txt"), 0);
check("negative: unknown assets field fails although wrangler exits 0",
  unknown.state === "fail-config" && /Unexpected fields found in assets field: "bogus_field"/.test(msgs(unknown)), unknown.problems);
const nomain = run(fx("nomain.txt"), 1, { actual: { ...ctx.actual, main: null } });
check("negative: `main` removed fails with an entry-point message",
  nomain.state === "fail-config" && /entry point not resolved/.test(msgs(nomain)), nomain.problems);
const nocron = run(fx("pass.txt"), 0, { actual: { ...ctx.actual, crons: ctx.actual.crons.filter((c) => c !== "17 3 * * *") } });
check("negative: a cron removed fails naming the missing cron",
  nocron.state === "fail-config" && /cron triggers changed \(missing \["17 3 \* \* \*"\]/.test(msgs(nocron)), nocron.problems);
check("negative: the three messages are distinct",
  new Set([msgs(unknown), msgs(nomain), msgs(nocron)]).size === 3);

// ---- the other states ----
r = run(fx("fallback-3.90.0.txt"), 1);
check("fail-version: the #130 fallback (wrangler 3.90.0, Missing entry-point) is reported as a version mismatch first",
  r.state === "fail-version" && /ran wrangler 3\.90\.0, package-lock.json has 4\.176\.0/.test(msgs(r)) && /entry point/.test(msgs(r)), r.problems);
r = run(fx("sitebuild.txt"), 1);
check("fail-site-build: a failing build.command is a site-build failure, not a missing assets directory",
  r.state === "fail-site-build" && /static site build .* failed with exit 3/.test(msgs(r)) && !/assets/.test(msgs(r)), r.problems);
r = run(fx("badimport.txt"), 1);
check("fail-bundle: an unresolvable import names the import",
  r.state === "fail-bundle" && /Could not resolve "\.\/does-not-exist\.js"/.test(msgs(r)), r.problems);
r = run(fx("pass.txt").replace(/^env\.HEALTH_DB .*$/m, ""), 0);
check("fail-config: a binding missing from the bindings table", r.state === "fail-config" && /binding HEALTH_DB/.test(msgs(r)), r.problems);
r = run(fx("pass.txt"), 0, { actual: { ...ctx.actual, compatibility_date: "2026-12-01" } });
check("fail-config: a compatibility_date change not reflected in dryrun-expected.json",
  r.state === "fail-config" && /compatibility_date/.test(msgs(r)), r.problems);
r = run("something unexpected\n", 2);
check("fail-unknown: non-zero exit with nothing recognised still fails", !r.ok && r.state !== "pass", r.problems);

// ---- summary ----
const md = summaryMarkdown(run(fx("pass.txt"), 0));
check("summary: CLI, Node, bundle size and output digest rows", /wrangler \| `4\.176\.0`/.test(md) && /\| Node \|/.test(md) && /Bundle/.test(md) && /Output digest/.test(md), md);

// ---- the workflow: one credential-free job that builds once and dry-runs ----
const tests = fs.readFileSync(path.join(root, ".github/workflows/tests.yml"), "utf8");
// Every pull request reaches tests.yml through ci.yml (#572): ordinary, fork
// and Dependabot pull requests alike, with no secret on the path (#131).
const ciYml = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
const code = (t) => t.replace(/^\s*#.*$/gm, "");
check("tests.yml: runs on every pull_request (called from ci.yml, whose pull_request trigger has no branch or path filter)",
  /^on:\s*\n(?:\s+#[^\n]*\n)*\s+workflow_call:/m.test(tests) && /^on:\n  pull_request:\n  merge_group:/m.test(ciYml) &&
  /^  tests:\n    name: Tests\n    uses: \.\/\.github\/workflows\/tests\.yml\n/m.test(ciYml) && !/^\s+(branches|branches-ignore|paths|paths-ignore):/m.test(ciYml.split(/^permissions:/m)[0]));
check("tests.yml: references no secrets", !/secrets\./.test(tests));
check("ci.yml: passes no secrets to the called workflows and never runs on pull_request_target", !/secrets/.test(code(ciYml)) && !/pull_request_target/.test(code(ciYml)));
// No condition that would skip the gate for a fork or a Dependabot pull
// request: those runs have no secrets, and none are needed.
const forkOrBot = /github\.actor|dependabot|head\.repo|\.fork\b|github\.triggering_actor/i;
check("tests.yml and ci.yml: no job or step is conditioned on the actor, Dependabot or a fork", !forkOrBot.test(code(tests)) && !forkOrBot.test(code(ciYml)));
{
  const pages = fs.readFileSync(path.join(root, ".github/workflows/pages.yml"), "utf8");
  const job = (id) => (pages.split(/^jobs:\s*$/m)[1] || "").split(/^  (?=[a-z-]+:\s*$)/m).find((x) => x.startsWith(id + ":")) || "";
  const build = job("build");
  // A closed pull request is withdrawn and builds nothing (#569). That is the
  // only condition on the secretless build. Forks and open
  // pull requests still build, with no secret and no environment.
  const closedSkip = /^    if: github\.event\.action != 'closed'\s*$/m;
  check("pages.yml: the Pages bundle (dist/_worker.js) build and suites run on every open pull_request, forks included, with no secret or environment; a closed PR skips the build",
    /^on:\n  pull_request:/m.test(pages) && build &&
    closedSkip.test(code(build)) && !/secrets\.|^    environment:/m.test(code(build)) && !forkOrBot.test(code(build)) &&
    /npm run build/.test(build), { build: build.slice(0, 120) });
}
check("tests.yml: dry-run gate present", /node scripts\/check-dryrun\.mjs --run/.test(tests));
const iPre = tests.indexOf("scripts/toolchain-check.mjs"), iDry = tests.indexOf("scripts/check-dryrun.mjs --run"), iA11y = tests.indexOf("test/onboarding-a11y.cjs");
check("tests.yml: toolchain preflight → dry-run (builds _site) → browser test, in that order",
  iPre > 0 && iDry > iPre && iA11y > iDry, { iPre, iDry, iA11y });
// Built once: the dry-run's build.command writes _site/, and nothing else
// may build the default site. The guard reads every run: body, block form
// (`run: |`) included — the single-line pattern this replaces missed the
// rehearsal step's block. Jekyll is gone altogether (#79); the only other
// build allowed is the #597 flag-on rehearsal copy: the Node build with a
// config overlay, into its own directory.
const runBodies = (yml) => {
  const out = [], lines = yml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:-\s+)?run:\s*(.*)$/);
    if (!m) continue;
    if (!/^[|>][-+]?\s*$/.test(m[2])) { out.push(m[2]); continue; }
    const body = [];
    for (let j = i + 1; j < lines.length && (lines[j].trim() === "" || lines[j].match(/^\s*/)[0].length > m[1].length); j++) body.push(lines[j].trim());
    out.push(body.join("\n"));
  }
  return out;
};
export function siteBuildProblems(yml) {
  const problems = [];
  for (const body of runBodies(yml)) {
    if (/\bjekyll\s+(build|serve)\b|\bbundle\s+exec\b/.test(body)) problems.push(`runs Jekyll/Bundler: ${body.split("\n").find((l) => /jekyll|bundle/.test(l))}`);
    if (/\bnpm\s+run\s+build\b/.test(body)) problems.push("runs `npm run build` (a second default build)");
    for (const line of body.split("\n").filter((l) => /scripts\/build-site\.mjs/.test(l))) {
      const out = (line.match(/(?:SITE_OUT=|--out[ =])("?)([^"\s]+)\1/) || [])[2];
      const overlay = /(?:SITE_CONFIG=|--config[ =])"?_config\.yml,/.test(line);
      const pages = /--target pages\b/.test(line);   // the comparison copy (#572)
      if (!out || /^(_site|dist)(\/|$)/.test(out) || !(overlay || pages)) problems.push(`builds the site outside the dry-run: ${line}`);
    }
  }
  return problems;
}
{
  const block = (cmd) => `      - name: x\n        run: |\n          printf 'research_entry: true\\n' > f.yml\n          ${cmd}\n      - name: y\n        run: echo ok\n`;
  check("guard: a Jekyll build in a `run: |` block is caught", siteBuildProblems(block('bundle exec jekyll build --config _config.yml,f.yml --destination "$RUNNER_TEMP/x"')).length === 1);
  check("guard: a one-line Jekyll build is caught", siteBuildProblems("      - run: bundle exec jekyll build\n").length === 1);
  check("guard: `npm run build` (a second default build) is caught", siteBuildProblems("      - run: npm run build\n").length === 1);
  check("guard: a Node build into _site or without an overlay is caught",
    siteBuildProblems(block("SITE_OUT=_site SITE_CONFIG=_config.yml,f.yml node scripts/build-site.mjs")).length === 1 &&
      siteBuildProblems(block('SITE_OUT="$RUNNER_TEMP/x" node scripts/build-site.mjs')).length === 1);
  check("guard: the Pages comparison copy (#572) is allowed in its own directory, and caught in dist/, _site/ or with no directory",
    siteBuildProblems(block('RELEASE_SHA=x node scripts/build-site.mjs --target pages --out "$RUNNER_TEMP/pages-dist"')).length === 0 &&
      ["--out dist", "--out _site", ""].every((o) => siteBuildProblems(block(`node scripts/build-site.mjs --target pages ${o}`)).length === 1));
  check("guard: the flag-on rehearsal copy (overlay, own directory) is allowed",
    siteBuildProblems(block('SITE_OUT="$RUNNER_TEMP/site-research-on" SITE_CONFIG=_config.yml,"$RUNNER_TEMP/flag-on.yml" node scripts/build-site.mjs --target worker')).length === 0);
}
check("tests.yml: the static site is built once, by the dry-run (no Jekyll, no second default build)",
  siteBuildProblems(tests).length === 0, siteBuildProblems(tests));

// ---- live: the lockfile CLI against negative config copies ----
if (process.argv.includes("--live")) {
  const cfg = parseJsonc(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dryrun-"));
  const base = () => {
    const c = structuredClone(cfg);
    delete c.$schema; delete c.build;              // _site already built by the job's own dry-run
    c.main = path.join(root, c.main);
    c.assets.directory = path.join(root, "_site");
    return c;
  };
  const live = (name, c) => {
    const file = path.join(tmp, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(c));
    const p = spawnSync(process.execPath, [path.join(root, "scripts/check-dryrun.mjs"), "--run", "--outdir", path.join(tmp, `out-${name}`), "--config", file],
      { cwd: root, encoding: "utf8", env: { ...process.env, CLOUDFLARE_API_TOKEN: "" } });
    return { code: p.status, out: p.stdout + p.stderr };
  };
  try {
    let p = live("positive", base());
    check("live: positive config copy passes", p.code === 0 && /dry-run \(no credentials\): pass/.test(p.out), p.out.slice(-600));
    let c = base(); c.assets.bogus_field = true;
    p = live("unknown", c);
    check("live: unknown assets field → fail-config", p.code === 1 && /`fail-config`/.test(p.out) && /bogus_field/.test(p.out), p.out.slice(-600));
    c = base(); delete c.main;
    p = live("nomain", c);
    check("live: `main` removed → fail-config (entry point)", p.code === 1 && /entry point not resolved/.test(p.out), p.out.slice(-600));
    c = base(); c.triggers.crons = c.triggers.crons.slice(1);
    p = live("nocron", c);
    check("live: cron removed → fail-config (cron)", p.code === 1 && /cron triggers changed/.test(p.out), p.out.slice(-600));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
