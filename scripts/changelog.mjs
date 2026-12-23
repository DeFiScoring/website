#!/usr/bin/env node
// Per-PR changelog notes: TRIAL of option A in #598.
//
// A shared CHANGELOG.md is not committed: every pull request that edited it
// conflicted with every other one. Unreleased notes are one file each in
// _changelog/. Released history is docs/changelog/released.md, which a pull
// request does not edit. --print assembles the notes above that history on
// stdout. --release moves the notes into the released file and deletes them.
// --write still assembles a CHANGELOG.md when that file is the changelog
// under test; it refuses to create one once the released file is in use.
//
// A note:  _changelog/<issue-or-pr-number>-<slug>.md   (the file stem is the ID)
//   line 1   ## Unreleased — <title> (#N[, more refs])   N = the file's number
//   line 2+  the body (bullets, paragraphs); no other `#` or `##` heading
// One note per number. The `_` prefix keeps the directory out of both static
// builds (scripts/build-site.mjs ignored(); Jekyll skips `_` names that are
// not collections); test/changelog.mjs asserts it.
//
//   node scripts/changelog.mjs --check [--base <ref>] [--expect <N>]... [--require-current] [--json]
//       validate the notes and CHANGELOG.md; exit 1 on a problem.
//       --base <ref>        also fail on a lost entry: a note present at <ref>
//                           that is neither a note now nor a heading in
//                           CHANGELOG.md; and warn on a section added to
//                           CHANGELOG.md directly instead of as a note.
//       --expect <N>        fail if there is no note for #N (opt-in; whether
//                           every PR must carry a note is not decided).
//       --require-current   fail if the assembled region of CHANGELOG.md is
//                           not what --write would produce. The owner chose a
//                           committed file (#598): run this on main after the
//                           refresh, not on PRs, which add notes only.
//   node scripts/changelog.mjs --report [same options]
//       the same output, always exit 0 (a warning step, not a gate).
//   node scripts/changelog.mjs --print     the assembled CHANGELOG.md on stdout
//   node scripts/changelog.mjs --write     write it to CHANGELOG.md
//   node scripts/changelog.mjs --release   move the notes into CHANGELOG.md as
//       ordinary sections (above the existing ones) and delete the note files
//   --root <dir> (default: the repository), --dir <notes dir>, --changelog <file>
//   --order merge|number   merge (default, owner decision on #598): most recently
//       landed note first on the landing ref's first-parent history, notes not
//       yet landed there above them; number: highest number first. Outside a
//       Git work tree, merge falls back to number.
//   --landed-ref <ref>     the branch whose first-parent history says when each
//       note landed. Default: origin/main when that ref exists, else HEAD.
//       Not HEAD on a PR branch: there "Merge origin/main into …" brings every
//       note landed since the branch point in one commit, so those notes tie
//       and fall back to number order, and a branch that ran --write would
//       commit an order main does not have (reproduced on #598, 2026-12-18).
//
// Exit: 0 ok, 1 problems, 2 bad arguments or an unreadable --base.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const NOTES_DIR = "_changelog";
export const RELEASED = "docs/changelog/released.md";
export const START = "<!-- changelog-notes:start (assembled by scripts/changelog.mjs from _changelog/; edit the note files, not this block) -->";
export const END = "<!-- changelog-notes:end -->";
export const TITLE = "# Changelog";
const FILE = /^(\d+)-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
// "## Unreleased — <title> (#N)" or "(#N, #M)" or "(#N, slice 2)".
const HEADING = /^## Unreleased — (\S.*\S|\S) \(#(\d+)(?:, [^()]+)?\)$/;
const CONFLICT = /^(<{7}|={7}|>{7}|\|{7})(\s|$)/;

const byte = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const norm = (s) => s.replace(/^﻿/, "").replace(/\r\n?/g, "\n");

// ---------------------------------------------------------------- reading

// [{ file, text }] for every entry of dir, sorted by name. Directories and
// non-.md files are returned too (text null) so that validate() names them.
export function readNotes(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .map((e) => ({ file: e.name, text: e.isFile() ? fs.readFileSync(path.join(dir, e.name), "utf8") : null }))
    .sort((a, b) => byte(a.file, b.file));
}

// One note's fields, or { problems } describing why it is malformed.
export function parseNote({ file, text }) {
  const problems = [];
  const bad = (code, message) => problems.push({ code, file, message });
  const m = FILE.exec(file);
  if (text === null) { bad("bad-name", `${file} is not a note file (a directory or other entry)`); return { file, problems }; }
  if (!m) bad("bad-name", `${file}: a note is named <issue-or-pr-number>-<slug>.md (lower-case slug)`);
  const body = norm(text).replace(/\s+$/, "");
  const lines = body.split("\n");
  const markers = lines.map((l, i) => [l, i + 1]).filter(([l]) => CONFLICT.test(l));
  for (const [, n] of markers) bad("conflict-marker", `${file}:${n}: merge conflict marker`);
  if (lines[0] === "---") bad("front-matter", `${file}: notes take no YAML front matter; line 1 is the "## Unreleased — <title> (#N)" heading`);
  else if (!lines[0].startsWith("## ")) bad("no-heading", `${file}: line 1 must be "## Unreleased — <title> (#N)", found ${JSON.stringify(lines[0].slice(0, 60))}`);
  const h = HEADING.exec(lines[0]);
  if (lines[0].startsWith("## ") && !h) bad("bad-heading", `${file}: heading does not match "## Unreleased — <title> (#N)": ${JSON.stringify(lines[0])}`);
  if (h && m && h[2] !== m[1]) bad("id-mismatch", `${file}: the heading's first reference is #${h[2]}, the file is #${m[1]}`);
  const rest = lines.slice(1);
  // Body checks only once line 1 is a heading: otherwise its lines are not a
  // body, and one malformed header is reported once.
  if (lines[0].startsWith("## ")) {
    if (!rest.some((l) => l.trim() !== "")) bad("empty-body", `${file}: no body under the heading`);
    rest.forEach((l, i) => { if (/^#{1,2} /.test(l)) bad("extra-section", `${file}:${i + 2}: a note holds one section; found another heading ${JSON.stringify(l)}`); });
  }
  if (body.includes(START) || body.includes(END)) bad("conflict-marker", `${file}: contains the assembly marker comments`);
  if (problems.length) return { file, problems };
  // Leading blank lines of the body are dropped; the section is emitted as
  // heading, one blank line, body.
  const content = rest.join("\n").replace(/^\n+/, "");
  return { file, id: Number(m[1]), slug: m[2], heading: lines[0], body: content, section: `${lines[0]}\n\n${content}`, problems };
}

// { notes, problems }: notes are the well-formed ones; duplicates of one ID
// or one heading are problems for every file involved.
export function validate(entries) {
  const problems = [];
  const notes = [];
  for (const e of entries) {
    const n = parseNote(e);
    if (n.problems.length) problems.push(...n.problems); else notes.push(n);
  }
  const group = (key) => {
    const m = new Map();
    for (const n of notes) m.set(key(n), [...(m.get(key(n)) || []), n.file]);
    return [...m].filter(([, files]) => files.length > 1);
  };
  for (const [id, files] of group((n) => n.id)) problems.push({ code: "duplicate-id", file: files.join(", "), message: `#${id} has ${files.length} notes: ${files.join(", ")}; one note per PR or issue` });
  for (const [h, files] of group((n) => n.heading)) problems.push({ code: "duplicate-heading", file: files.join(", "), message: `${files.join(", ")} share the heading ${JSON.stringify(h)}` });
  problems.sort((a, b) => byte(a.file, b.file) || byte(a.code, b.code) || byte(a.message, b.message));
  return { notes, problems };
}

// ------------------------------------------------------------- CHANGELOG.md

// Sections of a markdown text: [{ heading, body }] for every "## " line.
export function sections(text) {
  const out = [];
  let cur = null;
  for (const line of norm(text).split("\n")) {
    if (line.startsWith("## ")) { cur = { heading: line, lines: [] }; out.push(cur); continue; }
    if (line.startsWith("# ")) { cur = null; continue; }
    if (cur && !line.startsWith("<!-- changelog-notes:")) cur.lines.push(line);
  }
  return out.map((s) => ({ heading: s.heading, body: s.lines.join("\n").trim() }));
}

// Where the marker region is: { start, end } offsets (end is past END), null
// when there is none, or { error } when the markers are malformed.
export function region(text) {
  const s = text.indexOf(START), e = text.indexOf(END);
  if (s === -1 && e === -1) return null;
  if (s === -1 || e === -1 || e < s) return { error: "the two marker comments must both be present, start before end" };
  if (text.indexOf(START, s + 1) !== -1 || text.indexOf(END, e + 1) !== -1) return { error: "each marker comment may appear once" };
  return { start: s, end: e + END.length };
}

// The text with the marker region (and the blank line after it) removed:
// what --write must never change.
export function outside(text) {
  const r = region(text);
  if (!r || r.error) return text;
  return text.slice(0, r.start) + text.slice(r.end).replace(/^\n\n/, "");
}

export const order = (a, b) => (b.id - a.id) || byte(a.slug, b.slug);

// Merge order (owner decision on #598, 2026-12-16): the note whose file
// landed most recently on the first-parent history comes first. `landed` maps
// a note file name to its landing sequence (0 = newest landing). Notes not yet
// landed (still on a PR branch) come before every landed note, newest number
// first. Without a `landed` map this is the number order above.
export function mergeOrder(landed) {
  if (!landed) return order;
  const seq = (n) => (landed.has(n.file) ? landed.get(n.file) : -1);
  return (a, b) => {
    const sa = seq(a), sb = seq(b);
    if ((sa < 0) !== (sb < 0)) return sa < 0 ? -1 : 1;
    return (sa - sb) || order(a, b);
  };
}

// The ref whose first-parent history gives the landing order: the one asked
// for (it must name a commit), else origin/main when this clone has it, else
// HEAD. On main and in a pull_request checkout (HEAD is the merge commit,
// whose first parent is main) HEAD is right; on a PR branch it is not.
export const DEFAULT_LANDED_REFS = ["origin/main"];
export function resolveLandedRef(root, explicit = null) {
  const ok = (ref) => {
    try { execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root, stdio: "ignore" }); return true; }
    catch { return false; }
  };
  if (explicit) {
    if (!ok(explicit)) throw new Error(`--landed-ref ${explicit} does not name a commit in this repository`);
    return explicit;
  }
  return DEFAULT_LANDED_REFS.find(ok) ?? "HEAD";
}

// note file → landing sequence on the first-parent history of `ref`
// (0 = most recent). A squash or a merge commit counts where it lands; a
// file added, deleted and added again counts at its latest addition. Returns
// null when `root` is not a Git work tree, so callers fall back to numbers.
export function isShallow(root) {
  try { return execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true"; }
  catch { return false; }
}

export function landedOrder(root, ref = "HEAD", dir = NOTES_DIR) {
  let out;
  try {
    out = execFileSync("git", ["log", "--first-parent", "--diff-merges=first-parent", "--diff-filter=A", "--name-only", "--format=@@%H", ref, "--", `${dir}/`],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return null; }
  const landed = new Map();
  let seq = -1;
  for (const line of out.split("\n")) {
    if (line.startsWith("@@")) { seq++; continue; }
    const f = line.trim();
    if (!f.startsWith(`${dir}/`)) continue;
    const name = f.slice(dir.length + 1);
    if (!landed.has(name)) landed.set(name, seq);
  }
  return landed;
}

// The notes block, in merge order when `landed` is given, else newest number
// first (ties by slug). Output depends only on the set of notes and `landed`,
// never on the order the notes are given in.
export function block(notes, landed = null) {
  const sorted = [...notes].sort(mergeOrder(landed));
  return sorted.length ? `${START}\n\n${sorted.map((n) => n.section).join("\n\n")}\n\n${END}` : `${START}\n${END}`;
}

// CHANGELOG.md with the notes assembled into the marker region. Text outside
// the region is returned unchanged; with no markers the region goes right
// under the title, and with no notes and no markers nothing changes.
export function assemble(notes, existing, landed = null) {
  const r = region(existing);
  if (r?.error) throw new Error(`CHANGELOG.md: ${r.error}`);
  if (r) return existing.slice(0, r.start) + block(notes, landed) + existing.slice(r.end);
  if (!notes.length) return existing;
  const at = titleEnd(existing);
  return existing.slice(0, at) + block(notes, landed) + "\n\n" + existing.slice(at);
}

// Offset just past "# Changelog\n" and the blank line after it.
function titleEnd(text) {
  if (!text.startsWith(TITLE + "\n")) throw new Error(`CHANGELOG.md must start with "${TITLE}"`);
  let at = TITLE.length + 1;
  if (text[at] === "\n") at += 1;
  return at;
}

// Release: the notes become ordinary sections directly under the (now empty)
// marker region, above every existing section; the caller deletes the files.
export function release(notes, existing, landed = null) {
  const sorted = [...notes].sort(mergeOrder(landed));
  const emptied = assemble([], existing);
  if (!sorted.length) return emptied;
  const r = region(emptied);
  const at = r ? r.end + (emptied.slice(r.end).startsWith("\n\n") ? 2 : 0) : titleEnd(emptied);
  const lead = r && !emptied.slice(r.end).startsWith("\n\n") ? "\n\n" : "";
  return emptied.slice(0, at) + lead + sorted.map((n) => n.section).join("\n\n") + "\n\n" + emptied.slice(at);
}

// Problems in CHANGELOG.md itself and between it and the notes.
export function checkChangelog(notes, text, { requireCurrent = false, landed = null } = {}) {
  const problems = [];
  const t = norm(text);
  t.split("\n").forEach((l, i) => { if (CONFLICT.test(l)) problems.push({ code: "conflict-marker", file: "CHANGELOG.md", message: `CHANGELOG.md:${i + 1}: merge conflict marker` }); });
  const r = region(t);
  if (r?.error) problems.push({ code: "markers", file: "CHANGELOG.md", message: `CHANGELOG.md: ${r.error}` });
  if (!t.startsWith(TITLE + "\n")) problems.push({ code: "no-title", file: "CHANGELOG.md", message: `CHANGELOG.md must start with "${TITLE}"` });
  // A note whose heading is already a released section either repeats it
  // (same body) or contradicts it (different body).
  const released = new Map();
  for (const s of sections(outside(t))) released.set(s.heading, [...(released.get(s.heading) || []), s.body]);
  for (const n of [...notes].sort(order)) {
    const bodies = released.get(n.heading);
    if (!bodies) continue;
    if (bodies.includes(n.body.trim())) problems.push({ code: "duplicate-in-changelog", file: n.file, message: `${n.file}: CHANGELOG.md already has this section, word for word; delete the note` });
    else problems.push({ code: "conflicts-with-changelog", file: n.file, message: `${n.file}: CHANGELOG.md has a section with the heading ${JSON.stringify(n.heading)} and a different body` });
  }
  if (requireCurrent && !r?.error && !problems.some((p) => p.code === "no-title")) {
    const want = assemble(notes, t, landed);
    if (want !== t) problems.push({ code: "stale", file: "CHANGELOG.md", message: "CHANGELOG.md is not what `node scripts/changelog.mjs --write` produces" });
  }
  return problems;
}

// Lost entries: a note at the base that is not a note now (by heading, so a
// rename is fine, and so is a new number with the text kept) and whose heading is not in CHANGELOG.md either.
export function lostEntries(baseEntries, notes, text) {
  const now = new Set(notes.map((n) => n.heading));
  // A note moved to another number (the fix for duplicate-id) is not lost when
  // its title is unchanged and its whole text is still there.
  const title = (h) => HEADING.exec(h)[1];
  const renumbered = (b) => notes.some((n) => title(n.heading) === title(b.heading) && n.body.includes(b.body));
  const inLog = new Set(sections(norm(text)).map((s) => s.heading));
  const out = [];
  for (const b of validate(baseEntries).notes) {
    if (now.has(b.heading) || inLog.has(b.heading) || renumbered(b)) continue;
    out.push({ code: "lost-entry", file: b.file, message: `${b.file} exists at the base; it is neither a note now nor a section of CHANGELOG.md` });
  }
  return out;
}

// Warnings: sections added to CHANGELOG.md directly since the base, outside
// the marker region (the trial asks for a note instead).
export function directSections(baseText, text) {
  const before = new Set(sections(outside(norm(baseText))).map((s) => s.heading));
  return sections(outside(norm(text))).filter((s) => !before.has(s.heading))
    .map((s) => ({ code: "direct-section", file: "CHANGELOG.md", message: `CHANGELOG.md gained ${JSON.stringify(s.heading)} directly; in the trial this goes in ${NOTES_DIR}/<N>-<slug>.md` }));
}

export function expectNotes(notes, ids) {
  const have = new Set(notes.map((n) => n.id));
  return ids.filter((id) => !have.has(id)).map((id) => ({ code: "missing-note", file: `${NOTES_DIR}/`, message: `no note for #${id} (${NOTES_DIR}/${id}-<slug>.md)` }));
}

// Note files and CHANGELOG.md at a Git ref.
function lsTreeSafe(root, ref, dir) {
  try { return execFileSync("git", ["ls-tree", "--name-only", `${ref}:${dir}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean); }
  catch { return []; } // the directory does not exist at the ref
}

function showAt(git, ref, file) {
  return git("show", `${ref}:${file}`);
}

// The changelog text at a ref: the asked path, else the released history, else
// an empty changelog. A base that still has CHANGELOG.md keeps that text.
export function changelogAt(git, ref, changelog = "CHANGELOG.md") {
  try { return showAt(git, ref, changelog); }
  catch (e) {
    if (changelog !== "CHANGELOG.md") throw e;
    try { return showAt(git, ref, RELEASED); }
    catch { return TITLE + "\n"; }
  }
}

export function readRef(root, ref, dir = NOTES_DIR, changelog = "CHANGELOG.md") {
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  const entries = lsTreeSafe(root, ref, dir).sort(byte).map((f) => ({ file: f, text: git("show", `${ref}:${dir}/${f}`) }));
  return { entries, text: changelogAt(git, ref, changelog) };
}

// Where this checkout keeps its changelog. Once the released file exists, a
// committed CHANGELOG.md is the shared file that makes every pull request conflict.
export function locateChangelog(root, changelog = "CHANGELOG.md") {
  const asked = path.join(root, changelog);
  const released = path.join(root, RELEASED);
  if (changelog === "CHANGELOG.md" && fs.existsSync(asked) && fs.existsSync(released)) {
    return { path: asked, text: fs.readFileSync(asked, "utf8"), substituted: false, assembledFile: true };
  }
  if (fs.existsSync(asked)) return { path: asked, text: fs.readFileSync(asked, "utf8"), substituted: false, assembledFile: false };
  if (changelog === "CHANGELOG.md" && fs.existsSync(released)) {
    return { path: released, text: fs.readFileSync(released, "utf8"), substituted: true, assembledFile: false };
  }
  if (changelog === "CHANGELOG.md") return { path: asked, text: TITLE + "\n", substituted: true, assembledFile: false };
  throw new Error(`cannot read ${changelog}`);
}

// ------------------------------------------------------------------- CLI

export function parseArgs(argv) {
  const o = { mode: null, base: null, expect: [], requireCurrent: false, json: false, root: null, dir: NOTES_DIR, changelog: "CHANGELOG.md", order: "merge", landedRef: null };
  const modes = { "--check": "check", "--report": "report", "--print": "print", "--write": "write", "--release": "release" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${a} needs a value`); return v; };
    if (modes[a]) { if (o.mode) throw new Error(`choose one of ${Object.keys(modes).join(", ")}`); o.mode = modes[a]; }
    else if (a === "--base") o.base = val();
    else if (a === "--expect") { const v = val(); if (!/^#?\d+$/.test(v)) throw new Error(`--expect takes an issue or PR number, not ${v}`); o.expect.push(Number(v.replace("#", ""))); }
    else if (a === "--require-current") o.requireCurrent = true;
    else if (a === "--json") o.json = true;
    else if (a === "--root") o.root = val();
    else if (a === "--dir") o.dir = val();
    else if (a === "--changelog") o.changelog = val();
    else if (a === "--landed-ref") o.landedRef = val();
    else if (a === "--order") { const v = val(); if (!["merge", "number"].includes(v)) throw new Error(`--order takes merge or number, not ${v}`); o.order = v; }
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.mode) throw new Error(`choose one of ${Object.keys(modes).join(", ")}`);
  if (o.landedRef && o.order !== "merge") throw new Error("--landed-ref applies to --order merge only");
  return o;
}

// The whole check as data: { notes, problems, warnings }.
export function run(o) {
  const root = o.root;
  const located = locateChangelog(root, o.changelog);
  const text = located.text;
  const { notes, problems } = validate(readNotes(path.join(root, o.dir)));
  if (located.assembledFile) problems.push({ code: "assembled-file", file: "CHANGELOG.md", message: "CHANGELOG.md must not be committed beside docs/changelog/released.md; unreleased notes are files in _changelog/" });
  // Outside a Git work tree there is no history: landedOrder() returns null
  // and the order falls back to numbers, as before.
  const landedRef = o.order === "merge" && isWorkTree(root) ? resolveLandedRef(root, o.landedRef) : null;
  if (o.landedRef && !landedRef) throw new Error(`--landed-ref ${o.landedRef} needs a Git work tree`);
  const landed = landedRef ? landedOrder(root, landedRef, o.dir) : null;
  const warnings = [];
  // A shallow clone cannot see when each note landed: every note looks added
  // by the oldest fetched commit. Assembling or verifying from it would
  // silently fall back to number order, so it is refused, not guessed.
  if (o.order === "merge" && landed && isShallow(root)) {
    const p = { code: "shallow-history", file: o.dir, message: "merge order needs the full first-parent history (fetch-depth: 0); this clone is shallow" };
    if (o.requireCurrent || ["print", "write", "release"].includes(o.mode)) problems.push(p); else warnings.push(p);
  }
  problems.push(...checkChangelog(notes, text, { requireCurrent: o.requireCurrent && !problems.some((p) => p.code === "shallow-history"), landed }));
  problems.push(...expectNotes(notes, o.expect));
  if (o.base) {
    const base = readRef(root, o.base, o.dir, o.changelog);
    problems.push(...lostEntries(base.entries, notes, text));
    warnings.push(...directSections(base.text, text));
  }
  return { notes, problems, warnings, text, landed, landedRef, changelogPath: located.path, substituted: located.substituted };
}

const orderText = (r) => (r.landedRef ? `merge order on ${r.landedRef}` : r.landed === null ? "number order" : "merge order");

function isWorkTree(root) {
  try { return execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true"; }
  catch { return false; }
}

function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(`changelog: ${e.message}`); process.exit(2); }
  o.root = path.resolve(o.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  let r;
  try { r = run(o); }
  catch (e) { console.error(`changelog: ${o.base ? `cannot read --base ${o.base} or ` : ""}${e.message.split("\n")[0]}`); process.exit(2); }
  const file = r.changelogPath;
  if (o.mode === "print" || o.mode === "write" || o.mode === "release") {
    if (r.problems.length) { for (const p of r.problems) console.error(`${p.code}  ${p.message}`); process.exit(1); }
    if (o.mode === "write" && r.substituted) {
      console.error("changelog: refusing to create CHANGELOG.md. Add a note in _changelog/, or run --print to read the notes with the released history.");
      process.exit(1);
    }
    const out = o.mode === "release" ? release(r.notes, r.text, r.landed) : assemble(r.notes, r.text, r.landed);
    if (o.mode === "print") { process.stdout.write(out); return; }
    fs.writeFileSync(file, out);
    if (o.mode === "release") for (const n of r.notes) fs.rmSync(path.join(o.root, o.dir, n.file));
    console.log(`${o.changelog}: ${r.notes.length} note(s) ${o.mode === "release" ? "released; note files deleted" : "assembled"}, ${orderText(r)}`);
    return;
  }
  const summary = { notes: r.notes.map((n) => n.file), landed_ref: r.landedRef, problems: r.problems, warnings: r.warnings };
  if (o.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`changelog notes: ${r.notes.length} valid in ${o.dir}/, ${r.problems.length} problem(s), ${r.warnings.length} warning(s); ${orderText(r)}`);
    for (const p of r.problems) console.log(`  FAIL  ${p.code}  ${p.message}`);
    for (const w of r.warnings) console.log(`  WARN  ${w.code}  ${w.message}`);
  }
  process.exit(o.mode === "check" && r.problems.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
