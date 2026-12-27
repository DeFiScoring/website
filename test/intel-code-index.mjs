/* Incremental code index and revision-aware invalidation (INT-035, #1103).
 * Synthetic fixtures and throwaway git repositories under the OS temp dir;
 * offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-code-index.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extract, structuralExtractor } from "../tools/intel/code/extract.mjs";
import { blobId, memorySnapshot, gitSnapshot, gitChangedPaths, makeScope } from "../tools/intel/code/snapshot.mjs";
import { build, update, canonical, digest, findSymbol, chunks, dependents, dependencies, candidates, validateIndex, SCHEMA } from "../tools/intel/code/index.mjs";
import { openStore } from "../tools/intel/code/store.mjs";
import { main as cli } from "../tools/intel/code/cli.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-code-index-"));
const throws = (f, msg) => { try { f(); return false; } catch (e) { return msg ? String(e.message).startsWith(msg) : true; } };

// ---------------- extractor (the INT-032 parsers) ----------------
{
  const src = [
    'import a from "./a.js";',
    "import { b,",
    "  c } from '../lib/b.mjs';",
    'import "./side.js";',
    'export * from "./re.js";',
    'export { x as y } from "./re2.js";',
    "// import z from './commented.js';",
    "/* import q from './block.js'; */",
    "const t = `",
    "import fake from './in-template.js';",
    "`;",
    'const d = await import("./dyn.js");',
    'const r = require("./req.cjs");',
    "export async function alpha() {",
    "  function nested() {} return 1;",
    "}",
    "",
    "class Beta {}",
    "export const GAMMA = 3;",
    "function delta() {}",
    "export { delta };",
    "  function indented() {}",
  ].join("\n");
  const x = extract("src/m.js", src);
  check("extract: static, multi-line, side-effect, re-export, dynamic and require imports", eq(x.imports.map((i) => [i.specifier, i.line, i.kind]), [["./a.js", 1, "static"], ["../lib/b.mjs", 2, "static"], ["./side.js", 4, "static"], ["./re.js", 5, "reexport"], ["./re2.js", 6, "reexport"], ["./dyn.js", 12, "dynamic"], ["./req.cjs", 13, "require"]]), x.imports);
  check("extract: imports inside comments and template literals are ignored", !x.imports.some((i) => /commented|block|in-template/.test(i.specifier)));
  check("extract: top-level symbols with kind, lines and export flag", eq(x.symbols.map((s) => [s.name, s.kind, s.line, s.end_line, s.exported]), [["t", "const", 9, 11], ["d", "const", 12, 12, false], ["r", "const", 13, 13, false], ["alpha", "function", 14, 16, true], ["Beta", "class", 18, 18, false], ["GAMMA", "const", 19, 19, true], ["delta", "function", 20, 20, true], ["indented", "function", 22, 22, false]].map((r, i) => i === 0 ? ["t", "const", 9, 11, false] : r)), x.symbols);
  check("extract: a declaration inside a function is not a top-level symbol", !x.symbols.some((s) => s.name === "nested"));
  check("extract: a regular expression with quotes and slashes hides nothing after it", eq(extract("a.js", "const q = /['\"`]\\/\\//;\nexport const after = 1;\nimport './x.js';\n").symbols.map((s) => s.name), ["q", "after"]));
  const md = extract("docs/a.md", "# Title\n\ntext\n\n```\n# not a heading\n```\n## Second ##\n");
  check("extract: markdown headings, none inside fences", eq(md.symbols.map((s) => [s.name, s.line, s.end_line]), [["Title", 1, 7], ["Second", 8, 8]]), md.symbols);
  check("extract: json and text have no symbols", eq(extract("a.json", '{"a":1}').symbols, []) && extract("a.txt", "x").language === "text");
  const sql = extract("migrations/0001_a.sql", "-- CREATE TABLE commented (x);\nCREATE TABLE IF NOT EXISTS Prices (\n  id TEXT -- ; not the end\n);\nINSERT INTO prices VALUES ('CREATE TABLE quoted (x);');\nCREATE UNIQUE INDEX idx_p ON prices(id);\nCREATE TRIGGER trg AFTER INSERT ON prices BEGIN\n  SELECT 1;\nEND;\nCREATE VIEW v AS SELECT 1;\n");
  check("extract: a migration's tables, indexes, triggers and views with the lines of each statement", sql.language === "sql" && eq(sql.symbols.map((s) => [s.name, s.kind, s.line, s.end_line]), [["prices", "table", 2, 4], ["idx_p", "unique-index", 6, 6], ["trg", "trigger", 7, 9], ["v", "view", 10, 10]]), sql.symbols);
  check("extract: a page depends on its layout and includes", eq(extract("p.html", "---\nlayout: base\n---\n{% include nav.html %}\n{% include {{ x }} %}\n").imports, [{ specifier: "/_layouts/base.html", line: 2, kind: "layout" }, { specifier: "/_includes/nav.html", line: 4, kind: "include" }]));
  check("extract is deterministic", eq(extract("src/m.js", src), extract("src/m.js", src)));
}

// ---------------- snapshots and scope ----------------
{
  const text = "hello\nworld\n";
  const f = path.join(tmp, "h.txt"); fs.writeFileSync(f, text);
  check("blobId equals git hash-object", blobId(text) === execFileSync("git", ["hash-object", f]).toString().trim());
  const sc = makeScope({ include: ["src/"] });
  check("scope: include prefix", sc.accepts("src/a.js") && !sc.accepts("other/a.js") && !sc.accepts("srcx/a.js"));
  check("scope: held-out evaluation directories are never indexed", !sc.accepts("src/heldout/q.js") && !sc.accepts("src/x/held-out/a.md") && !sc.accepts("src/eval-answers/a.json"));
  { const all = makeScope(); check("scope: replay data and answer-key files are never indexed, ordinary files with similar names are", ["tools/intel/replay/data/cases.json", "validation/explanation/answer-key.json", "x/Answer-Keys.v2.jsonl"].every((p) => !all.accepts(p)) && ["tools/intel/replay/evaluate.mjs", "test/answer-key-format.mjs", "docs/answers.md"].every((p) => all.accepts(p))); }
  check("scope: traversal, absolute, empty segments and node_modules refused", ["src/../x.js", "/src/a.js", "src//a.js", "src/./a.js", "src/node_modules/p/i.js", "src/a\u0000.js"].every((p) => !sc.accepts(p)));
  const ms = memorySnapshot("syn-1", { "src/a.js": "x", "src/bin.dat": "a\u0000b", "src/heldout/ans.md": "secret answer", "lib/z.js": "y" }, sc);
  check("memorySnapshot: binary, held-out and out-of-scope files dropped", eq(ms.paths(), ["src/a.js"]));
}

// ---------------- synthetic repository ----------------
const BASE = {
  "src/a.js": 'import { b } from "./b.js";\nimport "./missing.js";\nexport function a() { return b(); }\n',
  "src/b.js": 'import { c } from "./c.js";\nexport function b() { return c(); }\nexport function removedLater() { return 0; }\n',
  "src/c.js": "export function c() { return 1; }\n",
  "src/d.js": 'import { a } from "./a.js";\nexport const d = () => a();\n',
  "src/e.js": "export const e = 5;\n",
  "src/u.js": 'import x from "./ghost";\nexport const u = 1;\n',
  "docs/b.md": "# B\n\nAbout b.\n",
};
const scope = makeScope({ include: ["src/", "docs/"] });
const snap = (commit, files) => memorySnapshot(commit, files, scope);
{
  const i0 = build(snap("syn-0", BASE));
  check("build: valid index document", validateIndex(i0).length === 0 && i0.schema === SCHEMA, validateIndex(i0));
  check("build: edges resolved by path set, unresolved targets stay null", eq(i0.edges, [["src/a.js", "src/b.js"], ["src/b.js", "src/c.js"], ["src/d.js", "src/a.js"]]) && i0.files["src/a.js"].imports[1].resolved === null, i0.edges);
  check("candidates: \"..\" and \".\" name the index file of a directory, also at the root", candidates("a/x.js", "..").includes("index.js") && candidates("a/b/x.js", "..").includes("a/index.js") && candidates("a/x.js", ".").includes("a/index.js") && eq(candidates("x.js", ".."), []));
  check("candidates: package specifiers never resolve; traversal above root refused", eq(candidates("src/a.js", "lodash"), []) && eq(candidates("a.js", "../x"), []));
  check("dependencies: transitive forward closure", eq(dependencies(i0, "src/d.js"), ["src/a.js", "src/b.js", "src/c.js"]));
  check("dependents: transitive reverse closure", eq(dependents(i0.edges, ["src/c.js"]), ["src/a.js", "src/b.js", "src/c.js", "src/d.js"]));
  check("chunks carry path, lines, commit, blob and a digest of their text", chunks(i0).every((c) => c.path && c.start_line >= 1 && c.end_line >= c.start_line && c.commit === "syn-0" && /^[0-9a-f]{40}$/.test(c.blob) && /^[0-9a-f]{64}$/.test(c.digest)));
  check("findSymbol returns file, lines and commit", eq(findSymbol(i0, "removedLater").map((s) => [s.path, s.line, s.commit]), [["src/b.js", 3, "syn-0"]]));

  // Known delta: edit c, delete e, add ghost.js (flips u's resolution), rename b.md.
  const next = { ...BASE, "src/c.js": "export function c() { return 2; }\n", "src/ghost.js": "export default 1;\n", "docs/b2.md": BASE["docs/b.md"] };
  delete next["src/e.js"]; delete next["docs/b.md"];
  const i1 = update(i0, snap("syn-1", next), { base: "syn-0" });
  const d = i1.delta;
  check("delta: added, changed and deleted by blob id (rename = delete + add)", eq([d.added, d.changed, d.deleted], [["docs/b2.md", "src/ghost.js"], ["src/c.js"], ["docs/b.md", "src/e.js"]]), d);
  check("delta: an unchanged file whose import target appeared is re-resolved", eq(d.reresolved, ["docs/b2.md", "src/c.js", "src/ghost.js", "src/u.js"]) && i1.files["src/u.js"].imports[0].resolved === "src/ghost.js", d.reresolved);
  check("delta: affected = changes plus transitive dependents", eq(d.affected, ["docs/b.md", "docs/b2.md", "src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js", "src/ghost.js", "src/u.js"]), d.affected);
  check("update equals clean rebuild (known delta)", digest(i1) === digest(build(snap("syn-1", next))));
  check("unchanged files reuse the previous extract", eq(i1.files["src/a.js"].chunks, i0.files["src/a.js"].chunks));

  // Deleting a symbol: gone from the new revision.
  const next2 = { ...next, "src/b.js": 'import { c } from "./c.js";\nexport function b() { return c(); }\n' };
  delete next2["src/ghost.js"];
  const i2 = update(i1, snap("syn-2", next2));
  check("deleted symbol cannot be found in the new revision", findSymbol(i2, "removedLater").length === 0 && findSymbol(i1, "removedLater").length === 1);
  check("deleted symbol's text is in no chunk of the new revision", !chunks(i2).some((c) => c.text.includes("removedLater")));
  check("deleting a target un-resolves its importer", i2.files["src/u.js"].imports[0].resolved === null && i2.delta.reresolved.includes("src/u.js"));
  check("update equals clean rebuild (after deletions)", digest(i2) === digest(build(snap("syn-2", next2))));

  check("update refuses a stale base", throws(() => update(i1, snap("syn-3", next2), { base: "syn-0" }), "stale_base"));
  check("update refuses something that is not an index", throws(() => update({ files: {} }, snap("x", next2)), "bad_previous_index"));
  const other = { name: "other-extractor", version: "2", extract: structuralExtractor.extract };
  const i3 = update(i2, snap("syn-3", next2), { extractor: other });
  {
    const f = update(i0, snap("syn-f", next), { extractor: other }).delta;
    check("delta after a full rebuild still says what was added, changed and deleted", eq(f.added, ["docs/b2.md", "src/ghost.js"]) && f.changed.includes("src/c.js") && !f.changed.includes("src/ghost.js") && eq(f.deleted, ["docs/b.md", "src/e.js"]) && f.deleted.every((p) => f.affected.includes(p)), f);
  }
  check("a different extractor forces a full rebuild", i3.delta.full_rebuild === true && i3.extractor.name === "other-extractor" && digest(i3) === digest(build(snap("syn-3", next2), { extractor: other })));
  check("no-op update: empty delta, same content digest apart from commit", eq([i2.delta.added, i2.delta.changed].map((x) => x.length), [0, 1]) && update(i2, snap("syn-2", next2)).delta.affected.length === 0);
}

// ---------------- property test: incremental == clean rebuild ----------------
{
  let seed = 0x1103;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map((n) => `src/${n}.js`).concat(["src/sub/k.js", "src/sub/index.js", "docs/n.md"]);
  const body = (p, files) => {
    if (p.endsWith(".md")) return `# Note ${Math.floor(rnd() * 5)}\n\ntext\n`;
    const imports = [];
    for (let k = 0; k < 3; k++) if (rnd() < 0.6) { const t = pick(names.filter((x) => x.endsWith(".js") && x !== p)); const rel = path.posix.relative(path.posix.dirname(p), t).replace(/\.js$/, rnd() < 0.5 ? ".js" : ""); imports.push(`import "${rel.startsWith(".") ? rel : "./" + rel}";`); }
    if (rnd() < 0.2) imports.push('import "./sub";');
    const fns = []; for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) fns.push(`export function f${Math.floor(rnd() * 6)}_${path.posix.basename(p, ".js")}() { return ${Math.floor(rnd() * 3)}; }`);
    return imports.join("\n") + "\n" + fns.join("\n") + "\n";
  };
  let files = {}, mismatches = 0, steps = 0, ghostHits = 0, extraOk = 0, checkedSyms = 0, deletedSyms = 0;
  let idx = build(snap("syn-p0", files));
  for (let step = 1; step <= 300; step++) {
    const ops = 1 + Math.floor(rnd() * 4);
    for (let k = 0; k < ops; k++) {
      const r = rnd(), p = pick(names);
      if (r < 0.45) files[p] = body(p, files);          // add or edit
      else if (r < 0.75) delete files[p];               // delete
      else if (files[p]) { const q = pick(names.filter((x) => x.endsWith(p.slice(-3)))); files[q] = files[p]; delete files[p]; } // rename
    }
    const s = snap("syn-p" + step, files);
    const inc = update(idx, s, { base: idx.commit });
    const clean = build(s);
    steps++;
    if (digest(inc) !== digest(clean)) mismatches++;
    // Every symbol in the previous revision but not in this snapshot's text is unretrievable.
    // Oracle, independent of the extractor: a function is present when some
    // .js file declares it at line start; a heading when some .md file has it.
    const present = (sym) => sym.kind === "heading"
      ? Object.entries(files).some(([q, t]) => q.endsWith(".md") && t.split("\n").includes("# " + sym.name))
      : Object.entries(files).some(([q, t]) => q.endsWith(".js") && new RegExp("^export function " + sym.name + "\\b", "m").test(t));
    for (const f of Object.values(idx.files)) for (const sym of f.symbols) { checkedSyms++; if (!present(sym) && findSymbol(inc, sym.name).length) ghostHits++; if (!present(sym)) deletedSyms++; }
    // The affected set contains every file whose index entry differs.
    const diff = new Set([...Object.keys(idx.files), ...Object.keys(inc.files)].filter((p) => JSON.stringify(idx.files[p]) !== JSON.stringify(inc.files[p])));
    if ([...diff].every((p) => inc.delta.affected.includes(p))) extraOk++;
    idx = inc;
  }
  check(`property: incremental index equals clean rebuild at every step (${steps} seeded steps)`, mismatches === 0, { mismatches });
  check(`property: no deleted symbol is retrievable from the next revision (${deletedSyms} deletions)`, ghostHits === 0 && deletedSyms > 50, { ghostHits, deletedSyms, checkedSyms });
  check("property: every file whose entry changed is in delta.affected", extraOk === steps, { extraOk, steps });
}

// ---------------- store: atomic publish ----------------
{
  const dir = path.join(tmp, "store");
  const st = openStore(dir);
  const i0 = build(snap("syn-0", BASE));
  const r0 = st.publish(i0);
  check("store: publish then load CURRENT", st.current().commit === "syn-0" && digest(st.load()) === r0.digest);
  const next = { ...BASE }; delete next["src/b.js"];
  const i1 = update(i0, snap("syn-1", next));
  // Fault: the CURRENT rename fails. Readers keep the old revision; nothing partial is visible.
  let n = 0;
  const faulty = { ...fs, renameSync(a, b) { if (b.endsWith("CURRENT") && n++ === 0) throw new Error("injected"); return fs.renameSync(a, b); } };
  check("store: a failed CURRENT switch leaves the previous revision published", throws(() => openStore(dir, { io: faulty }).publish(i1), "injected") && st.current().commit === "syn-0" && findSymbol(st.load(), "removedLater").length === 1);
  check("store: no temporary files are left behind by the failed write", !fs.readdirSync(dir).some((f) => f.includes(".tmp-")));
  // A reader that reads CURRENT during publish sees old or new, never a mix.
  const seen = [];
  const spy = { ...fs, renameSync(a, b) { seen.push(st.current()?.commit); return fs.renameSync(a, b); } };
  openStore(dir, { io: spy }).publish(i1);
  check("store: readers during publish see only complete revisions", seen.every((c) => c === "syn-0") && st.current().commit === "syn-1");
  check("store: deleted file's symbols cannot be retrieved from CURRENT", findSymbol(st.load(), "removedLater").length === 0);
  check("store: an older revision is still loadable by explicit commit (revision-aware)", findSymbol(st.load("syn-0"), "removedLater").length === 1);
  // Tampering.
  const obj = path.join(dir, "objects", r0.digest + ".json");
  const orig = fs.readFileSync(obj, "utf8");
  fs.writeFileSync(obj, orig.replace("removedLater", "removedLatex"));
  check("store: a tampered object is refused on load", throws(() => st.load("syn-0"), "object_digest_mismatch"));
  fs.writeFileSync(obj, orig);
  fs.writeFileSync(path.join(dir, "revisions", "syn-9"), r0.digest + "\n");
  check("store: a revision pointer naming another commit's object is refused", throws(() => st.load("syn-9"), "revision_commit_mismatch"));
  fs.unlinkSync(path.join(dir, "revisions", "syn-9"));
  check("store: path-like commit ids refused", throws(() => st.load("../CURRENT"), "bad_commit") && throws(() => st.publish({ ...i1, commit: "../x" }), "bad_commit"));
  check("store: an invalid index is never published", throws(() => st.publish({ ...i1, files: { "a.js": { blob: "x", chunks: [], imports: [] } } }), "invalid_index"));
  check("store: a chunk whose text does not match its digest is invalid", validateIndex({ ...i1, files: { ...i1.files, "src/a.js": { ...i1.files["src/a.js"], chunks: [{ ...i1.files["src/a.js"].chunks[0], text: "changed" }] } } }).length > 0);
  check("store: CURRENT cannot be dropped", throws(() => st.drop("syn-1"), "cannot_drop_current"));
  st.drop("syn-0");
  const removed = st.gc();
  check("store: gc removes objects of dropped revisions only", removed.length === 1 && st.load("syn-0") === null && st.load().commit === "syn-1", removed);
}

// ---------------- git: real commits in a throwaway repository ----------------
{
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a]).toString().trim();
  g("init", "-q", "-b", "main");
  const write = (files) => { for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.join(repo, path.dirname(p)), { recursive: true }); if (t === null) fs.rmSync(path.join(repo, p)); else fs.writeFileSync(path.join(repo, p), t); } };
  write(BASE); write({ "src/bin.dat": Buffer.from([0, 1, 2, 0]).toString("latin1"), "src/heldout/answers.md": "# Answer\n" });
  fs.symlinkSync("a.js", path.join(repo, "src/link.js"));
  g("add", "-A"); g("commit", "-q", "-m", "c0");
  const c0 = g("rev-parse", "HEAD");
  write({ "src/c.js": "export function c() { return 9; }\n", "src/e.js": null, "src/ghost.js": "export default 2;\n" });
  g("add", "-A"); g("commit", "-q", "-m", "c1");
  const c1 = g("rev-parse", "HEAD");
  const s0 = gitSnapshot(repo, c0, scope), s1 = gitSnapshot(repo, c1, scope);
  check("git: symlinks, binary files and held-out paths are not indexed", !s0.paths().includes("src/link.js") && !s0.paths().includes("src/bin.dat") && !s0.paths().some((p) => p.includes("heldout")), s0.paths());
  check("git: snapshot blob ids equal memory snapshot blob ids", s0.paths().every((p) => s0.blob(p) === blobId(BASE[p])));
  const i0 = build(s0), i1 = update(i0, s1, { base: c0 });
  check("git: incremental index of the next commit equals a clean build", digest(i1) === digest(build(s1)));
  const gd = gitChangedPaths(repo, c0, c1);
  check("git: index delta agrees with git diff --no-renames (in scope)", eq(gd.added.filter((p) => scope.accepts(p)), i1.delta.added) && eq(gd.deleted, i1.delta.deleted) && eq(gd.modified, i1.delta.changed), { gd, d: i1.delta });
  check("git: option-like revisions refused", throws(() => gitSnapshot(repo, "--output=/tmp/x", scope), "bad_revision"));
  check("git: the same digest from a memory snapshot and the git snapshot of the same tree", digest(build(memorySnapshot(c0, BASE, scope))) === digest(i0));
  const store = path.join(tmp, "cli-store");
  const lines = [];
  check("cli: index builds, then updates incrementally and verifies against a clean build", cli(["index", "--repo", repo, "--rev", c0, "--store", store, "--include", "src/,docs/"], { out: (s) => lines.push(s) }) === 0 && cli(["index", "--repo", repo, "--rev", c1, "--store", store, "--include", "src/,docs/", "--verify-clean"], { out: (s) => lines.push(s) }) === 0 && JSON.parse(lines[1]).equal_to_clean === true && JSON.parse(lines[1]).git_agrees === true && JSON.parse(lines[1]).mode === "incremental", lines);
  check("cli: refuses a store inside the repository", throws(() => cli(["index", "--repo", repo, "--store", path.join(repo, "idx")], { out: () => {} }), "store_inside_repository"));
}

// ---------------- names, locale and clone settings that must not change an index ----------------
{
  const files = (o) => Object.defineProperty({ ...o }, "__proto__", { value: "export const p = 1;\n", enumerable: true, configurable: true, writable: true });
  const before = memorySnapshot("syn-n0", { "src/use.js": 'import "./constructor";\nimport "../__proto__";\n' }, makeScope());
  const after = memorySnapshot("syn-n1", files({ "src/use.js": 'import "./constructor";\nimport "../__proto__";\n', "src/constructor": "x\n", constructor: "y\n", toString: "z\n" }), makeScope());
  const i0 = build(before), i1 = update(i0, after);
  check("names: files called constructor, toString and __proto__ are added, not changed or lost", eq([...i1.delta.added].sort(), ["__proto__", "constructor", "src/constructor", "toString"]) && i1.delta.changed.length === 0, i1.delta);
  check("names: imports of such files resolve, and incremental equals clean", eq(i1.edges, [["src/use.js", "__proto__"], ["src/use.js", "src/constructor"]]) && digest(i1) === digest(build(after)), i1.edges);
  const back = update(i1, before);
  check("names: deleting them equals a clean build of the earlier tree", digest(back) === digest(i0) && back.delta.deleted.length === 4, back.delta);
  const dir = path.join(tmp, "names"); const st = openStore(dir); st.publish(i1);
  check("names: such an index survives the store", digest(st.load()) === digest(i1) && digest(update(st.load(), before)) === digest(i0));
  check("names: a stored index that resolves to an inherited name is dangling", validateIndex({ ...i0, files: { "src/use.js": { ...i0.files["src/use.js"], imports: [{ specifier: "x", line: 1, kind: "static", resolved: "constructor" }] } } }).includes("dangling:src/use.js"));

  const probe = `import { memorySnapshot } from ${JSON.stringify(path.join(root, "tools/intel/code/snapshot.mjs"))}; import { build, digest } from ${JSON.stringify(path.join(root, "tools/intel/code/index.mjs"))};
    const names = ["aa", "ab", "Z", "a", "a-b", "a_b", "B", "\u007a"]; const f = {}; for (const n of names) f["src/" + n + ".js"] = "export const x = 1;\\n";
    f["src/m.js"] = names.map((n) => 'import "./' + n + '.js";').join(" ") + "\\n"; console.log(new Intl.Collator().resolvedOptions().locale, digest(build(memorySnapshot("syn-l", f))));`;
  const inLocale = (l) => execFileSync(process.execPath, ["--input-type=module", "-e", probe], { env: { ...process.env, LC_ALL: l, LANG: l } }).toString().trim().split(" ");
  const en = inLocale("en_US.UTF-8"), da = inLocale("da_DK.UTF-8");
  {
    const site = (nav) => ({ "_includes/nav.html": nav, "_layouts/base.html": "{% include nav.html %}{{ content }}\n", "p.html": "---\nlayout: base\n---\nhi\n", "q.html": "---\ntitle: q\n---\nhi\n" });
    const u = update(build(memorySnapshot("syn-p0", site("a\n"))), memorySnapshot("syn-p1", site("b\n")));
    check("delta: an edited include affects its layout and every page on it, and no other page", eq(u.delta.affected, ["_includes/nav.html", "_layouts/base.html", "p.html"]), u.delta.affected);
  }
  check("locale: the digest is the same under a locale that sorts differently", en[0] !== da[0] && en[1] === da[1], { en, da });
}
{
  const repo = path.join(tmp, "settings");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  g("init", "-q", "-b", "main");
  const secret = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  fs.writeFileSync(path.join(repo, "src/a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repo, "src/s.js"), "export const s = 1;\n");
  g("add", "-A"); g("commit", "-q", "-m", "c0");
  const c0 = g("rev-parse", "HEAD"), want = digest(build(gitSnapshot(repo, c0)));
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.js binary\n");
  check("settings: an uncommitted .gitattributes does not change a pinned commit's index", digest(build(gitSnapshot(repo, c0))) === want);
  check("settings: a snapshot from a subdirectory of the clone lists the whole commit", eq(gitSnapshot(path.join(repo, "src"), c0).paths(), ["src/a.js", "src/s.js"]));
  fs.rmSync(path.join(repo, ".gitattributes"));
  fs.writeFileSync(path.join(repo, "src/a.js"), "export const a = 2;\n");
  fs.writeFileSync(path.join(repo, "src/s.js"), `export const s = "${secret}";\n`);
  g("add", "-A"); g("commit", "-q", "-m", "c1");
  const c1 = g("rev-parse", "HEAD");
  const lines = [], store = path.join(tmp, "settings-store"), run = (rev) => cli(["index", "--repo", repo, "--rev", rev, "--store", store, "--verify-clean"], { out: (s) => lines.push(s) });
  const codes = [run(c0), run(c1)], idx = openStore(store).load();
  check("cli: applies the INT-031 policy, so a file that gains a credential format leaves the index", eq(codes, [0, 0]) && !Object.keys(idx.files).includes("src/s.js") && !JSON.stringify(idx).includes(secret) && JSON.parse(lines[1]).deleted === 1 && JSON.parse(lines[1]).git_agrees === true, { codes, lines });
  check("the library and the command both parse with the INT-032 structural extractor", eq(idx.extractor, build(gitSnapshot(repo, c0)).extractor) && idx.extractor.version === structuralExtractor.version && idx.extractor.name === "intel-js-structure", idx.extractor);
  {
    const seen = [], sym = (...a) => { cli(["symbol", ...a, "--store", store], { out: (s) => seen.push(JSON.parse(s)) }); return seen.at(-1); };
    check("cli: symbol --commit answers for a stored older revision; a commit nobody indexed is refused", sym("s").length === 0 && sym("s", "--commit", c0)[0]?.commit === c0 && throws(() => sym("s", "--commit", "0".repeat(40)), "commit_not_indexed"), seen);
    const s2 = openStore(store), older = s2.load(c0);
    s2.publish(older, { current: false });
    check("store: a revision can be stored without becoming the published one", s2.current().commit === c1 && eq(digest(s2.load(c0)), digest(older)));
  }
  {
    const st = path.join(tmp, "scope-store"), said = [], ix = (rev, inc) => cli(["index", "--repo", repo, "--rev", rev, "--store", st, "--include", inc], { out: (s) => said.push(JSON.parse(s)) });
    const codes = [ix(c0, "src/a.js"), ix(c1, "src/")];
    check("cli: indexing with a wider --include is not reported as a disagreement with git, and the index records its scope", eq(codes, [0, 0]) && said[1].git_agrees === undefined && eq(openStore(st).load().scope, ["src/"]), said);
  }
  g("replace", c0, c1);
  check("settings: refs/replace does not substitute another commit's content", digest(build(gitSnapshot(repo, c0))) === want);
}

{
  // An index stored under an older exclusion policy.
  const old = build(memorySnapshot("0".repeat(39) + "1", { "src/a.js": "export const a = 1;\n" })), dir = path.join(tmp, "oldpolicy");
  const heldout = structuredClone(old); heldout.files["test/heldout/k.mjs"] = structuredClone(heldout.files["src/a.js"]);
  check("policy: an index that holds a held-out file is refused", validateIndex(heldout).includes("heldout:test/heldout/k.mjs") && throws(() => openStore(dir).publish(heldout), "invalid_index"));
  openStore(dir).publish(old); // no policy recorded
  const lines = [], run = (...a) => cli([...a, "--store", dir], { out: (x) => lines.push(JSON.parse(x)) });
  check("policy: symbols of an index made under another policy are not served", throws(() => run("symbol", "a"), "index_policy_outdated"));
  {
    // As an older version stored it: the object verifies against its digest, but holds a file that is held out now.
    const at = path.join(tmp, "oldheldout"), d = digest(heldout);
    openStore(at).publish(old); fs.writeFileSync(path.join(at, "objects", d + ".json"), canonical({ ...heldout, delta: undefined, parent: undefined }));
    fs.writeFileSync(path.join(at, "revisions", heldout.commit), d + "\n"); fs.writeFileSync(path.join(at, "CURRENT"), JSON.stringify({ commit: heldout.commit, digest: d }) + "\n");
    check("policy: a stored index with a file held out since is called outdated, not damaged", throws(() => cli(["symbol", "a", "--store", at], { out: () => {} }), "index_policy_outdated"));
  }
  const src = path.join(tmp, "policyrepo"); fs.mkdirSync(src); const g = (...a) => execFileSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { stdio: ["ignore", "pipe", "ignore"] });
  g("init", "-q"); fs.writeFileSync(path.join(src, "b.js"), "export const b = 1;\n"); g("add", "-A"); g("commit", "-qm", "x");
  run("index", "--repo", src);
  check("policy: indexing again starts from scratch and serves the new index", lines.at(-1).mode === "build" && run("symbol", "b") === 0 && lines.at(-1).length === 1, lines);
}

// ---------------- documentation ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/code-index.md"), "utf8");
  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/code-index.v1.json"), "utf8"));
  check("contract names the schema and the extractor", contract.schema === SCHEMA && contract.extractor.name === structuralExtractor.name && contract.extractor.version === structuralExtractor.version);
  const reasons = ["stale_base", "bad_previous_index", "object_digest_mismatch", "revision_commit_mismatch", "bad_commit", "invalid_index", "cannot_drop_current", "store_inside_repository", "bad_revision", "commit_not_indexed"];
  check("doc names every refusal reason", reasons.every((r) => doc.includes("`" + r + "`")), reasons.filter((r) => !doc.includes("`" + r + "`")));
  check("doc names every delta field", ["added", "changed", "deleted", "reresolved", "affected", "full_rebuild"].every((f) => doc.includes("`" + f + "`")));
  check("doc states that the extractor is INT-032's and names no stand-in", !/stand-in/i.test(doc) && doc.includes("#1100"));
}

fs.rmSync(tmp, { recursive: true, force: true });
const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-code-index checks passed`);
process.exit(nfail ? 1 : 0);
