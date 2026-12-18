/* scripts/changelog.mjs, the per-PR changelog-note trial (#598).
 *
 * Fixture cases (test/fixtures/changelog/<case>/: notes/, optional
 * CHANGELOG.md and base/, expect.json with the problem and warning codes)
 * for every failure the check names; determinism over shuffled input; the
 * text outside the marker region kept byte for byte (fixture and the real
 * CHANGELOG.md); the CLI on a temporary Git repository, including two
 * branches that each add a note (merge clean, both assembled) and a third
 * that reuses a file name (merge conflict on that file); and the publication
 * guards: the notes directory is in neither dist/ nor Jekyll's _site/.
 * Offline. Standalone: node test/changelog.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import {
  NOTES_DIR, START, END, readNotes, parseNote, validate, assemble, release, outside, region, sections,
  checkChangelog, lostEntries, directSections, expectNotes, parseArgs, mergeOrder, landedOrder, isShallow, block,
  resolveLandedRef,
} from "../scripts/changelog.mjs";
import { MANIFEST, checkPublishManifest } from "../scripts/publish-manifest.mjs";
import { isInternalPath } from "../worker/lib/internal-paths.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const FIX = path.join(here, "fixtures", "changelog");
const SCRIPT = path.join(root, "scripts", "changelog.mjs");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
// A check that could not run here. It is printed and counted as not run in
// the total line, never as a pass (#598: in a shallow CI checkout the
// merge-order check on the real tree used to vanish from a "n/n passed").
const notRun = [];
function skip(name, why) {
  notRun.push(name);
  console.log(`SKIP  ${name}  (not run: ${why})`);
}
const read = (p) => fs.readFileSync(p, "utf8");
const codes = (list) => list.map((p) => p.code).sort();

// ---------------------------------------------------------------- fixtures

const baseLog = read(path.join(FIX, "CHANGELOG.md"));
const cases = fs.readdirSync(FIX, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
check("fixture cases are present", cases.length >= 20, cases);
for (const c of cases) {
  const dir = path.join(FIX, c);
  const want = JSON.parse(read(path.join(dir, "expect.json")));
  const opt = want.options || {};
  const log = fs.existsSync(path.join(dir, "CHANGELOG.md")) ? read(path.join(dir, "CHANGELOG.md")) : baseLog;
  const { notes, problems } = validate(readNotes(path.join(dir, "notes")));
  problems.push(...checkChangelog(notes, log, { requireCurrent: !!opt.requireCurrent }));
  problems.push(...expectNotes(notes, opt.expect || []));
  const warnings = [];
  if (fs.existsSync(path.join(dir, "base"))) {
    const baseText = fs.existsSync(path.join(dir, "base", "CHANGELOG.md")) ? read(path.join(dir, "base", "CHANGELOG.md")) : log;
    problems.push(...lostEntries(readNotes(path.join(dir, "base", "notes")), notes, log));
    warnings.push(...directSections(baseText, log));
  }
  check(`fixture ${c}: problems ${JSON.stringify(want.problems)}`, JSON.stringify(codes(problems)) === JSON.stringify([...want.problems].sort()), problems);
  check(`fixture ${c}: warnings ${JSON.stringify(want.warnings || [])}`, JSON.stringify(codes(warnings)) === JSON.stringify([...(want.warnings || [])].sort()), warnings);
  check(`fixture ${c}: every problem names its file and says why`, problems.every((p) => p.file && p.message), problems);
}

// ---------------------------------------------------------------- assembly

const ok = validate(readNotes(path.join(FIX, "ok", "notes")));
const golden = read(path.join(FIX, "ok", "assembled.md"));
const assembled = assemble(ok.notes, baseLog);
check("assembly matches the golden file (newest number first, markers under the title)", assembled === golden, assembled);
check("assembly leaves the text outside the markers byte for byte", outside(assembled) === baseLog);
check("assembly is idempotent", assemble(ok.notes, assembled) === assembled);
check("with no notes and no markers CHANGELOG.md is returned unchanged", assemble([], baseLog) === baseLog);
check("with no notes an existing region is emptied, nothing else changes", outside(assemble([], assembled)) === baseLog && assemble([], assembled).includes(`${START}\n${END}`));

// Determinism: the same notes in any order, read from any directory order,
// give the same bytes. 200 seeded shuffles over a larger synthetic set.
let seed = 598;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const many = [];
for (const id of [5, 12, 12, 100, 7, 300, 2, 64]) {
  const slug = `s${many.length}`;
  many.push({ file: `${id}-${slug}.md`, text: `## Unreleased — Note ${slug} (#${id})\n\n- body ${slug}\n` });
}
// 12 appears twice: a duplicate number, so take one of them out for assembly.
const uniq = many.filter((e) => e.file !== "12-s2.md");
const ref = assemble(validate(uniq).notes, baseLog);
let same = true;
for (let i = 0; i < 200; i++) if (assemble(validate(shuffle(uniq)).notes, baseLog) !== ref) same = false;
check("200 shuffled inputs give byte-identical output", same);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "changelog-test-"));
for (const [n, order] of [["a", uniq], ["b", [...uniq].reverse()]]) {
  const d = path.join(tmpRoot, `order-${n}`); fs.mkdirSync(d);
  for (const e of order) fs.writeFileSync(path.join(d, e.file), e.text);
}
check("notes written to disk in opposite orders assemble identically",
  assemble(validate(readNotes(path.join(tmpRoot, "order-a"))).notes, baseLog) === assemble(validate(readNotes(path.join(tmpRoot, "order-b"))).notes, baseLog));
const ids = sections(ref).map((s) => Number(/\(#(\d+)/.exec(s.heading)?.[1])).slice(0, uniq.length);
check("order rule: highest number first", JSON.stringify(ids) === JSON.stringify([300, 100, 64, 12, 7, 5, 2]), ids);
check("duplicate numbers in the shuffled set are still found", validate(shuffle(many)).problems.some((p) => p.code === "duplicate-id"));
check("CRLF and a BOM in a note give the same section as LF",
  parseNote({ file: "9-x.md", text: "﻿## Unreleased — X (#9)\r\n\r\n- a\r\n" }).section === parseNote({ file: "9-x.md", text: "## Unreleased — X (#9)\n\n- a\n" }).section);

// Release: notes become ordinary sections above the existing ones.
const released = release(ok.notes, assembled);
check("release: the region is emptied and the notes sit directly under it",
  released.startsWith(`# Changelog\n\n${START}\n${END}\n\n## Unreleased — Second note (#31)`), released.slice(0, 300));
check("release: the old sections follow unchanged", released.endsWith(baseLog.slice("# Changelog\n\n".length)));
check("release: released notes are then 'duplicate-in-changelog' if kept, and not lost if deleted",
  checkChangelog(ok.notes, released).every((p) => p.code === "duplicate-in-changelog") && lostEntries(readNotes(path.join(FIX, "ok", "notes")), [], released).length === 0);

// The real CHANGELOG.md: unchanged by assembly outside the region, and the
// test that reads it still finds its sentence.
const realLog = read(path.join(root, "CHANGELOG.md"));
const realNotes = validate(readNotes(path.join(root, NOTES_DIR)));
check(`${NOTES_DIR}/ on this checkout validates`, realNotes.problems.length === 0, realNotes.problems);
const realAssembled = assemble(realNotes.notes, realLog);
check("real CHANGELOG.md: every existing section is byte for byte the same after assembly", outside(realAssembled) === outside(realLog));
check("real CHANGELOG.md: sentence read by test/api-legacy-shapes.mjs survives assembly", /legacy score endpoints are frozen/i.test(realAssembled));
check("real CHANGELOG.md: no conflict markers, markers well formed", checkChangelog(realNotes.notes, realLog).length === 0, checkChangelog(realNotes.notes, realLog));
// Owner decision on #598 (2026-12-16): merge order, assembled file committed.
// PRs add note files only and never rewrite the region (that would bring the
// conflict back); the region is refreshed on main. So on any checkout the
// committed region may lag behind new notes, but it may not hold a section
// that is no longer a note, and the sections it holds must be in merge order
// (checked with the full history; a shallow checkout cannot see landing order).
{
  const r = region(realLog);
  check("real CHANGELOG.md carries the assembled marker region (committed, owner decision)", r && !r.error, r);
  const have = sections(realLog.slice(r.start, r.end)).map((x) => x.heading);
  const noteHeads = new Set(realNotes.notes.map((n) => n.heading));
  check("real CHANGELOG.md region holds no section that is not a current note (a released or deleted note was not left behind)",
    have.every((h) => noteHeads.has(h)), have.filter((h) => !noteHeads.has(h)));
  const orderCheck = "real CHANGELOG.md region lists its sections in merge order (notes newer than the last refresh may be missing)";
  if (!isShallow(root)) {
    // The same landing ref the CLI uses by default (origin/main when present).
    const ref = resolveLandedRef(root);
    const ordered = sections(block(realNotes.notes, landedOrder(root, ref))).map((x) => x.heading).filter((h) => have.includes(h));
    check(`${orderCheck}, on ${ref}`, JSON.stringify(have) === JSON.stringify(ordered), { have, ordered });
  } else skip(orderCheck, "shallow clone; landing order needs the full first-parent history (fetch-depth: 0)");
}

// ---------------------------------------------------------------- CLI args

const argErr = (a) => { try { parseArgs(a); return null; } catch (e) { return e.message; } };
check("args: a mode is required", /choose one of/.test(argErr([])));
check("args: two modes are refused", /choose one of/.test(argErr(["--check", "--write"])));
check("args: --base needs a value", /needs a value/.test(argErr(["--check", "--base"])));
check("args: --expect takes a number", /issue or PR number/.test(argErr(["--check", "--expect", "abc"])));
check("args: --expect #12 and 13 parse", JSON.stringify(parseArgs(["--check", "--expect", "#12", "--expect", "13"]).expect) === "[12,13]");
check("args: an unknown flag is refused", /unknown argument/.test(argErr(["--check", "--fix"])));
check("args: --landed-ref takes a ref and applies to merge order only",
  parseArgs(["--write", "--landed-ref", "origin/main"]).landedRef === "origin/main" && parseArgs(["--write"]).landedRef === null
  && /needs a value/.test(argErr(["--write", "--landed-ref"])) && /--order merge only/.test(argErr(["--write", "--order", "number", "--landed-ref", "main"])));

// ------------------------------------------------------- Git: the trial merge

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const repo = path.join(tmpRoot, "repo");
fs.mkdirSync(repo);
git(repo, "init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "CHANGELOG.md"), baseLog);
fs.mkdirSync(path.join(repo, NOTES_DIR));
fs.writeFileSync(path.join(repo, NOTES_DIR, "70-existing.md"), "## Unreleased — Already on main (#70)\n\n- a\n");
git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "base");
const addNote = (branch, file, text) => {
  git(repo, "checkout", "-q", "-b", branch, "main");
  fs.writeFileSync(path.join(repo, NOTES_DIR, file), text);
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", branch);
};
addNote("pr-a", "71-alpha.md", "## Unreleased — Alpha (#71)\n\n- from branch a\n");
addNote("pr-b", "72-beta.md", "## Unreleased — Beta (#72)\n\n- from branch b\n");
addNote("pr-c", "71-alpha.md", "## Unreleased — Alpha, told differently (#71)\n\n- from branch c\n");
const mt = (a, b) => spawnSync("git", ["merge-tree", "--write-tree", "--name-only", a, b], { cwd: repo, encoding: "utf8" });
const ab = mt("pr-a", "pr-b");
check("two branches from the same main, each adding one note, merge without conflict", ab.status === 0, ab.stderr || ab.stdout);
git(repo, "checkout", "-q", "pr-a"); git(repo, "merge", "-q", "--no-edit", "pr-b");
const merged = validate(readNotes(path.join(repo, NOTES_DIR)));
const mergedLog = assemble(merged.notes, baseLog);
check("after the merge both notes are present and assembled in order",
  merged.problems.length === 0 && /Beta \(#72\)[\s\S]*Alpha \(#71\)[\s\S]*Already on main \(#70\)/.test(mergedLog), merged.problems);
const ac = mt("pr-a", "pr-c");
check("a third branch reusing the same file name conflicts on exactly that file (the duplicate-ID signal)",
  ac.status === 1 && ac.stdout.split("\n").includes(`${NOTES_DIR}/71-alpha.md`), ac.stdout);

const cli = (...a) => spawnSync(process.execPath, [SCRIPT, "--root", repo, ...a], { encoding: "utf8" });
let r = cli("--check", "--base", "main");
check("CLI --check --base: the merged branch passes (exit 0)", r.status === 0, r.stdout + r.stderr);
fs.rmSync(path.join(repo, NOTES_DIR, "70-existing.md"));
r = cli("--check", "--base", "main");
check("CLI --check --base: a note deleted without release is a lost entry (exit 1)", r.status === 1 && /lost-entry\s+70-existing\.md/.test(r.stdout), r.stdout);
r = cli("--report", "--base", "main");
check("CLI --report: same finding, exit 0 (warning step, not a gate)", r.status === 0 && /lost-entry/.test(r.stdout), r.stdout);
git(repo, "checkout", "-q", "--", ".");
r = cli("--check", "--base", "no-such-ref");
check("CLI --check --base with an unknown ref exits 2, never a silent pass", r.status === 2, r.stdout + r.stderr);
r = cli("--check", "--json", "--expect", "73");
check("CLI --check --expect: a missing note is reported in JSON (exit 1)", r.status === 1 && JSON.parse(r.stdout).problems.some((p) => p.code === "missing-note"), r.stdout);
r = cli("--print");
check("CLI --print equals assemble() and does not write", r.status === 0 && r.stdout === assemble(merged.notes, baseLog) && read(path.join(repo, "CHANGELOG.md")) === baseLog);
r = cli("--check", "--require-current");
check("CLI --require-current: an unassembled CHANGELOG.md is stale (exit 1)", r.status === 1 && /stale/.test(r.stdout), r.stdout);
r = cli("--write");
check("CLI --write: writes the assembly; --require-current then passes", r.status === 0 && cli("--check", "--require-current").status === 0, r.stdout + r.stderr);
r = cli("--release");
const afterRelease = read(path.join(repo, "CHANGELOG.md"));
check("CLI --release: notes deleted, sections kept, base notes not lost",
  r.status === 0 && readNotes(path.join(repo, NOTES_DIR)).length === 0 && /## Unreleased — Beta \(#72\)/.test(outside(afterRelease)) &&
    cli("--check", "--base", "main").status === 0, r.stdout + r.stderr);
fs.writeFileSync(path.join(repo, NOTES_DIR, "74-bad.md"), "no heading\n");
r = cli("--write");
check("CLI --write refuses to assemble while a note is malformed (exit 1, file untouched)", r.status === 1 && read(path.join(repo, "CHANGELOG.md")) === afterRelease, r.stderr);

// ------------------------------------------------------------ publication

// dist/ (scripts/build-site.mjs): ignored() skips every path segment that
// starts with "_" unless it is a configured collection; _site/ (Jekyll)
// does the same. The allowlist both builds enforce must refuse the
// directory, the worker must not serve it, and neither config may opt it in.
const config = yaml.load(read(path.join(root, "_config.yml")));
const name = NOTES_DIR.replace(/^_/, "");
check(`${NOTES_DIR} starts with "_" (skipped by Jekyll and build-site ignored())`, NOTES_DIR.startsWith("_"));
check(`_config.yml declares no "${name}" collection and does not include ${NOTES_DIR}`,
  !Object.keys(config.collections || {}).includes(name) && !(config.include || []).some((p) => String(p).replace(/\/$/, "") === NOTES_DIR));
const sample = [`${NOTES_DIR}/598-changelog-notes.md`, `${NOTES_DIR}/598-changelog-notes/index.html`, `${NOTES_DIR}/index.html`];
check("publish manifest refuses the notes directory for dist/ (target pages)", checkPublishManifest(sample, MANIFEST, "pages").length === sample.length);
check("publish manifest refuses the notes directory for _site/ (target worker)", checkPublishManifest(sample, MANIFEST, "worker").length === sample.length);
check("the Worker answers a note path with 404 (internal path)", isInternalPath(`/${NOTES_DIR}/598-changelog-notes.md`));
const buildSrc = read(path.join(root, "scripts", "build-site.mjs"));
check("build-site ignored() still skips _-prefixed segments", /parts\.some\(\(p\) => \/\^\[_\.#\]\/\.test\(p\)/.test(buildSrc));
const siteBuildSrc = read(path.join(root, "test", "site-build.mjs"));
check(`test/site-build.mjs lists ${NOTES_DIR} as never published`, new RegExp(`NEVER = \\[[^\\]]*"${NOTES_DIR}"`).test(siteBuildSrc));
// A Jekyll _site/ or Node dist/ from an earlier build in this checkout must
// not hold it either (CI's site job builds _site/ before its own checks).
for (const out of ["_site", "dist"]) {
  const p = path.join(root, out);
  if (fs.existsSync(p)) check(`${out}/ in this checkout holds no ${NOTES_DIR}`, !fs.existsSync(path.join(p, NOTES_DIR)) && !fs.existsSync(path.join(p, name)));
}

// ------------------------------------------- merge order (#598 decision)

{
  const N = (id, slug) => ({ id, slug, file: `${id}-${slug}.md`, section: `## Unreleased — ${slug} (#${id})\n\n- x`, heading: `## Unreleased — ${slug} (#${id})` });
  const ns = [N(90, "ninety"), N(80, "eighty"), N(70, "seventy"), N(85, "pending")];
  const landed = new Map([["80-eighty.md", 0], ["90-ninety.md", 1], ["70-seventy.md", 2]]);
  const got = [...ns].sort(mergeOrder(landed)).map((n) => n.id);
  check("mergeOrder: not-yet-landed notes first, then most recently landed", JSON.stringify(got) === "[85,80,90,70]", got);
  check("mergeOrder without history is the number order", JSON.stringify([...ns].sort(mergeOrder(null)).map((n) => n.id)) === "[90,85,80,70]");
  check("mergeOrder: same landing commit falls back to number order",
    JSON.stringify([N(5, "a"), N(9, "b")].sort(mergeOrder(new Map([["5-a.md", 0], ["9-b.md", 0]]))).map((n) => n.id)) === "[9,5]");
  check("block output does not depend on input order with a landed map", block(ns, landed) === block([...ns].reverse(), landed));
  check("args: --order takes merge or number", parseArgs(["--write", "--order", "number"]).order === "number"
    && parseArgs(["--write"]).order === "merge" && /merge or number/.test(argErr(["--write", "--order", "date"])));

  const repo2 = path.join(tmpRoot, "repo2");
  fs.mkdirSync(repo2);
  git(repo2, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo2, "CHANGELOG.md"), baseLog);
  fs.mkdirSync(path.join(repo2, NOTES_DIR));
  fs.writeFileSync(path.join(repo2, NOTES_DIR, "70-seventy.md"), "## Unreleased — Seventy (#70)\n\n- a\n");
  git(repo2, "add", "-A"); git(repo2, "commit", "-q", "-m", "base");
  const land = (branch, file, text) => {
    git(repo2, "checkout", "-q", "-b", branch, "main");
    fs.writeFileSync(path.join(repo2, NOTES_DIR, file), text);
    git(repo2, "add", "-A"); git(repo2, "commit", "-q", "-m", branch);
    git(repo2, "checkout", "-q", "main"); git(repo2, "merge", "-q", "--no-ff", "--no-edit", branch);
  };
  land("pr-90", "90-ninety.md", "## Unreleased — Ninety (#90)\n\n- landed first\n");
  land("pr-80", "80-eighty.md", "## Unreleased — Eighty (#80)\n\n- landed second\n");
  const lo = landedOrder(repo2);
  check("landedOrder reads first-parent merges: 80 landed last, then 90, then 70",
    lo && lo.get("80-eighty.md") === 0 && lo.get("90-ninety.md") === 1 && lo.get("70-seventy.md") === 2, lo && [...lo]);
  const cli2 = (...a) => spawnSync(process.execPath, [SCRIPT, "--root", repo2, ...a], { encoding: "utf8" });
  const heads = (out) => sections(out).map((s) => Number(/\(#(\d+)/.exec(s.heading)?.[1])).filter((n) => n >= 70);
  let p = cli2("--print");
  check("CLI --print: merge order (80 above 90 though 90 is the higher number)", p.status === 0 && JSON.stringify(heads(p.stdout)) === "[80,90,70]", p.stdout + p.stderr);
  p = cli2("--print", "--order", "number");
  check("CLI --print --order number: highest number first", p.status === 0 && JSON.stringify(heads(p.stdout)) === "[90,80,70]", p.stdout);
  fs.writeFileSync(path.join(repo2, NOTES_DIR, "75-pending.md"), "## Unreleased — Pending (#75)\n\n- on a branch\n");
  p = cli2("--print");
  check("CLI --print: a note not yet landed goes above every landed note", JSON.stringify(heads(p.stdout)) === "[75,80,90,70]", p.stdout);
  fs.rmSync(path.join(repo2, NOTES_DIR, "75-pending.md"));
  p = cli2("--write"); const w = cli2("--check", "--require-current");
  check("CLI --write then --check --require-current passes on the full history", p.status === 0 && w.status === 0, w.stdout + w.stderr);
  const shallow = path.join(tmpRoot, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${repo2}`, shallow], { stdio: "ignore" });
  const cs = (...a) => spawnSync(process.execPath, [SCRIPT, "--root", shallow, ...a], { encoding: "utf8" });
  p = cs("--write");
  check("CLI --write on a shallow clone is refused (exit 1, shallow-history), never a silent number order", p.status === 1 && /shallow-history/.test(p.stderr + p.stdout), p.stdout + p.stderr);
  p = cs("--check", "--require-current");
  check("CLI --check --require-current on a shallow clone fails on shallow-history", p.status === 1 && /shallow-history/.test(p.stdout), p.stdout);
  p = cs("--check");
  check("CLI --check without --require-current on a shallow clone only warns (exit 0)", p.status === 0 && /WARN\s+shallow-history/.test(p.stdout), p.stdout);
}

// ------------------------- landing ref: a PR branch that merged main (#598)
// Reproduction of the drift found on main 6e55342e: a PR branch merges main
// (one first-parent commit brings every note landed since it branched), then
// runs --write. On HEAD's history those notes tie and fall back to number
// order; the PR lands with that order and main's --require-current fails.
// Taking the order from origin/main makes the branch write exactly what main
// assembles once the PR lands.
{
  const up = path.join(tmpRoot, "upstream");
  fs.mkdirSync(up);
  git(up, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(up, "CHANGELOG.md"), baseLog);
  fs.mkdirSync(path.join(up, NOTES_DIR));
  fs.writeFileSync(path.join(up, NOTES_DIR, "70-seventy.md"), "## Unreleased — Seventy (#70)\n\n- a\n");
  git(up, "add", "-A"); git(up, "commit", "-q", "-m", "base");
  const baseSha = git(up, "rev-parse", "HEAD").trim();
  for (const [b, f, t] of [["pr-90", "90-ninety.md", "## Unreleased — Ninety (#90)\n\n- landed first\n"],
    ["pr-80", "80-eighty.md", "## Unreleased — Eighty (#80)\n\n- landed second\n"]]) {
    git(up, "checkout", "-q", "-b", b, "main");
    fs.writeFileSync(path.join(up, NOTES_DIR, f), t);
    git(up, "add", "-A"); git(up, "commit", "-q", "-m", b);
    git(up, "checkout", "-q", "main"); git(up, "merge", "-q", "--no-ff", "--no-edit", b);
  }
  // A contributor's clone: the PR branch starts before 90 and 80 landed.
  const pr = path.join(tmpRoot, "pr-clone");
  execFileSync("git", ["clone", "-q", `file://${up}`, pr], { stdio: "ignore" });
  git(pr, "checkout", "-q", "-b", "pr-60", baseSha);
  fs.writeFileSync(path.join(pr, NOTES_DIR, "60-sixty.md"), "## Unreleased — Sixty (#60)\n\n- this PR\n");
  git(pr, "add", "-A"); git(pr, "commit", "-q", "-m", "pr-60 note");
  git(pr, "merge", "-q", "--no-edit", "origin/main");
  const cliPr = (...a) => spawnSync(process.execPath, [SCRIPT, "--root", pr, ...a], { encoding: "utf8" });
  const ids = (out) => sections(out).map((s) => Number(/\(#(\d+)/.exec(s.heading)?.[1])).filter((n) => n >= 60);
  check("resolveLandedRef: origin/main when the clone has it, HEAD when it does not, an explicit ref as given",
    resolveLandedRef(pr) === "origin/main" && resolveLandedRef(up) === "HEAD" && resolveLandedRef(pr, "HEAD") === "HEAD");
  let p = cliPr("--print", "--landed-ref", "HEAD");
  check("reproduction: on the PR branch's own history, the notes its merge of main brought tie and fall back to number order (90 above 80)",
    p.status === 0 && JSON.stringify(ids(p.stdout)) === "[90,80,60,70]", p.stdout + p.stderr);
  p = cliPr("--print");
  check("default landing ref on a PR branch is origin/main: main's order (80 above 90), this PR's note above every landed note",
    p.status === 0 && JSON.stringify(ids(p.stdout)) === "[60,80,90,70]", p.stdout + p.stderr);
  p = cliPr("--check");
  check("--check names the landing ref it used", p.status === 0 && /merge order on origin\/main/.test(p.stdout), p.stdout);
  p = cliPr("--check", "--landed-ref", "nosuch");
  check("an unknown --landed-ref is a usage error (exit 2), never a silent fallback", p.status === 2 && /does not name a commit/.test(p.stderr), p.stdout + p.stderr);
  p = cliPr("--write");
  const written = read(path.join(pr, "CHANGELOG.md"));
  git(pr, "add", "-A"); git(pr, "commit", "-q", "-m", "refresh");
  git(pr, "push", "-q", "origin", "pr-60");
  git(up, "merge", "-q", "--no-ff", "--no-edit", "pr-60");
  const cliUp = (...a) => spawnSync(process.execPath, [SCRIPT, "--root", up, ...a], { encoding: "utf8" });
  p = cliUp("--check", "--require-current");
  check("after the PR lands, main's --check --require-current passes on the file the branch wrote",
    p.status === 0 && read(path.join(up, "CHANGELOG.md")) === written, p.stdout + p.stderr);
  check("main's own assembly after the merge is byte-identical to the branch's --write",
    cliUp("--print").stdout === written);
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
const nfail = results.filter((x) => !x.ok).length;
const nr = notRun.length ? `, ${notRun.length} not run: ${notRun.join("; ")}` : "";
console.log(`\n${results.length - nfail}/${results.length} passed${nr}`);
process.exit(nfail ? 1 : 0);
