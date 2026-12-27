/* Commit-pinned repository indexing (INT-031, #1099).
 * Synthetic git repositories under the OS temp dir, plus a read-only run over
 * this checkout's HEAD; offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-repo-index.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  pinnedSnapshot, indexCommit, manifestOf, verifyManifest, validateManifest, compilePolicy, isSafePath,
  listCommit, main as cli, DEFAULT_POLICY, SCHEMA,
} from "../tools/intel/code/repo-index.mjs";
import { makeScope, gitChangedPaths, gitSnapshot } from "../tools/intel/code/snapshot.mjs";
import { build, update, digest, digest as codeDigest, findSymbol, validateIndex, canonical, sha256 } from "../tools/intel/code/index.mjs";
import { HELDOUT_PATHS, isHeldoutPath } from "../tools/intel/lib/heldout-policy.js";
import { DETECTORS } from "../tools/intel/lib/redaction.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (f) => { try { f(); return false; } catch { return true; } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-repo-index-"));
const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: tmp, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
const g = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { env: ENV, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

// Synthetic credentials, assembled at run time so this file holds none.
const CANARY_AWS = ["AK", "IA", "SYNTHETIC", "CANARY1"].join("");                 // AKIA + 16 [A-Z0-9]
const CANARY_KEY = ["-----BEGIN ", "PRIVATE KEY-----\nMIIsynthetic\n-----END ", "PRIVATE KEY-----"].join("");
const CANARY_URL = ["https://", "svc", ":", "hunter2canary", "@", "example.invalid/x"].join("");
const CANARIES = [CANARY_AWS, "MIIsynthetic", "hunter2canary"];

function mkRepo(name) {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  g(repo, "init", "-q", "-b", "main");
  return repo;
}
function write(repo, files) {
  for (const [p, c] of Object.entries(files)) {
    const abs = path.join(repo, p);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, c);
  }
}
function commit(repo, msg) { g(repo, "add", "-A"); g(repo, "commit", "-q", "--allow-empty", "-m", msg); return g(repo, "rev-parse", "HEAD"); }

// ---------------- revision A: every exclusion class next to ordinary source ----------------
const repo = mkRepo("r1");
const SOURCE = {
  "src/a.js": 'import { b } from "./b.mjs";\nexport const a = () => b + 1;\n',
  "src/b.mjs": "export const b = 41;\n",
  "README.md": "# Synthetic\n\nA fixture repository.\n",
  "docs/notes.txt": "plain text\n",
  "scripts/run.sh": "#!/bin/sh\necho ok\n",
};
const EXCLUDED_BY = {
  ".env": "secret-file",
  "deploy/.env.production": "secret-file",
  ".dev.vars": "secret-file",
  ".npmrc": "secret-file",
  "config/service-account.json": "secret-file",
  "config/prod-credentials.yaml": "secret-file",
  "keys/id_ed25519": "secret-file",
  "certs/server.pem": "secret-file",
  ...Object.fromEntries(["up/.ENV", "up/.Env.production", "up/.DEV.VARS", "up/.NPMRC", "up/ID_RSA", "up/Server.PEM", "up/server.KEY", "up/Credentials.json", "up/SECRETS.yaml",
    "more/.envrc", "more/prod.env", "more/env.production", "more/.git-credentials", "more/.aws/credentials", "more/credentials", "more/.pypirc", "more/.docker/config.json", "more/.vault-token",
    "more/id_rsa.bak", "more/deploy_id_rsa", "more/server.pem.bak", "more/secrets.json.old", "more/prod.tfvars", "more/secrets.properties", "more/terraform.tfstate"].map((p) => [p, "secret-file"])),
  "eval/heldout/answers.json": "restricted-heldout",
  "tools/intel/bench/task.json": "restricted-heldout",
  "dist/index.html": "generated",
  "package-lock.json": "generated",
  "assets/js/lib.min.js": "generated",
  "assets/js/app.js.map": "generated",
  "test/fixtures/v1-payloads/x.json": "generated",
  "assets/revolution/js/slider.js": "vendored",
  "src/config.js": "content:aws_access_key_id",
  "src/keys.js": "content:private_key",
  "docs/howto.md": "content:url_credentials",
  "img/pixel.png": "binary",
  "docs/latin1.txt": "not-utf8",
};
write(repo, SOURCE);
write(repo, {
  ...Object.fromEntries(Object.keys(EXCLUDED_BY).filter((p) => /^(up|more)\//.test(p)).map((p) => [p, "API_KEY=synthetic\n"])),
  ".env": "API_KEY=synthetic\n", "deploy/.env.production": "X=1\n", ".dev.vars": "X=1\n", ".npmrc": "registry=https://registry.example.invalid/\n",
  "config/service-account.json": "{}\n", "config/prod-credentials.yaml": "a: b\n", "keys/id_ed25519": "not a real key\n", "certs/server.pem": "not a real cert\n",
  "eval/heldout/answers.json": '{"answer": 42}\n', "tools/intel/bench/task.json": '{"q": 1}\n',
  "dist/index.html": "<p>built</p>\n", "package-lock.json": "{}\n", "assets/js/lib.min.js": "var a=1;\n", "assets/js/app.js.map": "{}\n",
  "test/fixtures/v1-payloads/x.json": "{}\n", "assets/revolution/js/slider.js": "var vendor = 1;\n",
  "src/config.js": `export const cfg = { region: "x", key: "${CANARY_AWS}" };\n`,
  "src/keys.js": `export const k = \`${CANARY_KEY}\`;\n`,
  "docs/howto.md": `Point the client at ${CANARY_URL}.\n`,
});
fs.mkdirSync(path.join(repo, "img"), { recursive: true });
fs.writeFileSync(path.join(repo, "img/pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
fs.writeFileSync(path.join(repo, "docs/latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
fs.symlinkSync("../../../etc/passwd", path.join(repo, "src/link.js"));
fs.writeFileSync(path.join(repo, "src/bad\nname.js"), "export const x = 1;\n");
// A filter that would run a command if git applied it while reading blobs.
const MARKER = path.join(tmp, "filter-ran");
fs.writeFileSync(path.join(repo, ".gitattributes"), "*.js filter=evil\n");
g(repo, "add", "-A");
g(repo, "update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},vendor/sub`);
g(repo, "commit", "-q", "-m", "A");
const A = g(repo, "rev-parse", "HEAD");
g(repo, "config", "filter.evil.smudge", `touch ${MARKER}; cat`);
g(repo, "config", "filter.evil.clean", `touch ${MARKER}; cat`);
g(repo, "config", "filter.evil.textconv", `touch ${MARKER}; cat`);
EXCLUDED_BY["src/link.js"] = "symlink";
EXCLUDED_BY["vendor/sub"] = "submodule";
EXCLUDED_BY['"src/bad\\nname.js"'] = "unsafe-path";

{
  const snap = pinnedSnapshot(repo, A);
  const m = snap.manifest();
  check("manifest: schema, provisional candidate, pinned 40-hex commit and tree", m.schema === SCHEMA && m.status === "provisional" && m.admission === "candidate" && m.commit === A && /^[0-9a-f]{40}$/.test(m.tree), m);
  check("manifest: structurally valid", validateManifest(m).length === 0, validateManifest(m));
  const ex = Object.fromEntries(m.excluded.map((x) => [x.path, x.rule]));
  const wrong = Object.entries(EXCLUDED_BY).filter(([p, r]) => ex[p] !== r).map(([p, r]) => ({ path: p, want: r, got: ex[p] ?? "indexed" }));
  check(`exclusion: every one of ${Object.keys(EXCLUDED_BY).length} planted paths is excluded under its own rule`, wrong.length === 0, wrong);
  const indexed = m.files.map((f) => f.path);
  check("exclusion: the ordinary source is indexed, and nothing else", eq(indexed, [".gitattributes", ...Object.keys(SOURCE)].sort()), indexed);
  check("exclusion: no excluded path is in the manifest's files, in snapshot.paths() or readable", Object.keys(EXCLUDED_BY).every((p) => !indexed.includes(p) && !snap.paths().includes(p) && snap.read(p) === undefined && snap.blob(p) === undefined));
  const serial = JSON.stringify(m);
  check("exclusion: no synthetic credential appears anywhere in the manifest", CANARIES.every((c) => !serial.includes(c)));
  check("exclusion: no excluded file's content (the .env value, the held-out answer) is in the manifest", !serial.includes("API_KEY") && !serial.includes('"answer"'));
  const idx = build(snap);
  const iser = JSON.stringify(idx);
  check("INT-035 integration: build(pinnedSnapshot) is a valid code index of exactly the indexed files", validateIndex(idx).length === 0 && eq(Object.keys(idx.files), snap.paths()) && idx.commit === A, validateIndex(idx));
  check("INT-035 integration: the code index holds no credential and no excluded content", CANARIES.every((c) => !iser.includes(c)) && !iser.includes("API_KEY") && !iser.includes('"answer"'));
  check("INT-035 integration: the index resolves src/a.js -> src/b.mjs from pinned blobs", idx.edges.some(([x, y]) => x === "src/a.js" && y === "src/b.mjs"), idx.edges);
  check("blob ids are git's own and file sha256 is over the exact bytes", m.files.every((f) => { const b = execFileSync("git", ["-C", repo, "cat-file", "blob", f.blob]); return f.blob === g(repo, "rev-parse", `${A}:${f.path}`) && f.sha256 === sha256(b) && f.bytes === b.length; }));
  check("counts: by_rule adds up to excluded, files to the list length", m.counts.files === m.files.length && Object.values(m.counts.by_rule).reduce((a, b) => a + b, 0) === m.counts.excluded && m.counts.excluded === m.excluded.length, m.counts);
  check("adversarial: a .gitattributes filter/textconv configured in the repository never runs", !fs.existsSync(MARKER));
}

// ---------------- reproducibility and pinning ----------------
{
  const m1 = JSON.stringify(pinnedSnapshot(repo, A).manifest());
  // Dirty the working tree, the staging area and add untracked files: none of it is read.
  fs.writeFileSync(path.join(repo, "src/a.js"), "export const a = 'dirty';\n");
  fs.writeFileSync(path.join(repo, "src/untracked.js"), "export const u = 1;\n");
  fs.writeFileSync(path.join(repo, "src/b.mjs"), "export const b = 'staged';\n");
  g(repo, "add", "src/b.mjs");
  const m2 = JSON.stringify(pinnedSnapshot(repo, A).manifest());
  check("reproducible: the same commit gives the same manifest bytes, with a dirty tree, a staged change and untracked files", m1 === m2);
  check("pinning: HEAD, a short id and the full id give the same manifest", eq(pinnedSnapshot(repo, "HEAD").manifest(), JSON.parse(m1)) && eq(pinnedSnapshot(repo, A.slice(0, 10)).manifest(), JSON.parse(m1)));
  g(repo, "checkout", "-q", "--", ".");
  g(repo, "reset", "-q", "--hard");
  fs.rmSync(path.join(repo, "src/untracked.js"));
  const tree = g(repo, "rev-parse", `${A}^{tree}`);
  check("pinning: an option-looking revision is refused", throws(() => pinnedSnapshot(repo, "--output=/tmp/x")));
  check("pinning: a revision that does not exist is refused", throws(() => pinnedSnapshot(repo, "f".repeat(40))));
  check("pinning: a tree id (not a commit) is refused", throws(() => pinnedSnapshot(repo, tree)));
  check("pinning: a non-string revision is refused", throws(() => pinnedSnapshot(repo, null)));
}

// ---------------- revision B: two revisions give distinct, exact indexes ----------------
let B;
{
  fs.writeFileSync(path.join(repo, "src/a.js"), 'import { b } from "./b.mjs";\nexport const a = () => b + 2;\n');
  fs.writeFileSync(path.join(repo, "src/c.js"), "export const c = 3;\n");
  fs.rmSync(path.join(repo, "README.md"));
  fs.writeFileSync(path.join(repo, ".env"), "API_KEY=changed\n");                 // an excluded file changes
  B = commit(repo, "B");
  const mA = pinnedSnapshot(repo, A).manifest(), mB = pinnedSnapshot(repo, B).manifest();
  check("two revisions: distinct commits, trees and index digests", mA.commit !== mB.commit && mA.tree !== mB.tree && mA.index_sha256 !== mB.index_sha256);
  const fa = new Map(mA.files.map((f) => [f.path, f.blob])), fb = new Map(mB.files.map((f) => [f.path, f.blob]));
  const diff = { added: [...fb.keys()].filter((p) => !fa.has(p)).sort(), modified: [...fb.keys()].filter((p) => fa.has(p) && fa.get(p) !== fb.get(p)).sort(), deleted: [...fa.keys()].filter((p) => !fb.has(p)).sort() };
  const gitDiff = gitChangedPaths(repo, A, B);
  const visible = (l) => l.filter((p) => fa.has(p) || fb.has(p));
  check("two revisions: the indexed difference is exactly git's own diff, restricted to indexed paths", eq(diff, { added: visible(gitDiff.added), modified: visible(gitDiff.modified), deleted: visible(gitDiff.deleted) }), { diff, gitDiff });
  check("two revisions: a change to an excluded file changes no indexed entry", !diff.modified.includes(".env") && mB.excluded.some((x) => x.path === ".env" && x.rule === "secret-file"));
  check("two revisions: re-indexing A after B exists still gives A's bytes", JSON.stringify(pinnedSnapshot(repo, A).manifest()) === JSON.stringify(mA));
  const iA = build(pinnedSnapshot(repo, A)), iB = build(pinnedSnapshot(repo, B));
  check("INT-035 integration: incremental update A→B over pinned snapshots equals a clean build of B", digest(update(iA, pinnedSnapshot(repo, B), { base: A })) === digest(iB) && digest(iA) !== digest(iB));
}

// ---------------- verification and tampering ----------------
{
  const m = pinnedSnapshot(repo, A).manifest();
  check("verify: an untouched manifest verifies against the repository", verifyManifest(repo, m).ok, verifyManifest(repo, m));
  const reseal = (x) => { const { index_sha256, ...body } = x; return { ...body, index_sha256: sha256(canonical(body)) }; };
  const t1 = structuredClone(m); t1.files[0].sha256 = "0".repeat(64);
  check("verify: an edited file digest is caught by the manifest digest", verifyManifest(repo, t1).problems.includes("index_sha256"));
  const t2 = reseal(t1);
  const r2 = verifyManifest(repo, t2);
  check("verify: an edited file digest that is re-sealed is caught by re-indexing, naming the file", !r2.ok && r2.problems.includes("index-mismatch") && r2.problems.includes("file:" + m.files[0].path), r2);
  const t3 = structuredClone(m); t3.excluded = t3.excluded.filter((x) => x.path !== ".env"); t3.files.push({ path: ".env", mode: "100644", blob: "1".repeat(40), sha256: "1".repeat(64), bytes: 1 });
  const r3 = verifyManifest(repo, reseal(t3));
  check("verify: a manifest claiming an excluded path was indexed does not verify", !r3.ok && r3.problems.includes("file:.env") && r3.problems.includes("excluded-differs"), r3);
  const t4 = reseal({ ...structuredClone(m), commit: B });
  check("verify: a manifest moved to another commit does not verify", !verifyManifest(repo, t4).ok);
  const t5 = reseal({ ...structuredClone(m), commit: "e".repeat(40) });
  check("verify: a commit the repository lacks is commit-unavailable", verifyManifest(repo, t5).problems.includes("commit-unavailable"));
  const loose = structuredClone(DEFAULT_POLICY); loose.paths = loose.paths.filter((r) => r.rule !== "secret-file");
  const r6 = verifyManifest(repo, m, { policy: loose });
  check("verify: a manifest made under another policy never verifies (policy-mismatch)", !r6.ok && r6.problems.includes("policy-mismatch"), r6);
  check("verify: a looser policy really would index .env (the policy digest is what stops it)", pinnedSnapshot(repo, A, { policy: loose }).paths().includes(".env"));
  check("validate: wrong schema, both indexed and excluded, bad blob are reported", validateManifest({ schema: "x" })[0] === "schema" &&
    validateManifest({ ...m, excluded: [...m.excluded, { path: "src/a.js", rule: "x" }] }).some((e) => e.startsWith("both-indexed-and-excluded")) &&
    validateManifest({ ...m, files: [{ ...m.files[0], blob: "zz" }] }).some((e) => e.startsWith("file-fields")));
}

// ---------------- policy ----------------
{
  const heldRule = DEFAULT_POLICY.paths.find((r) => r.rule === "restricted-heldout");
  check("policy: held-out patterns are exactly tools/intel/lib/heldout-policy.js HELDOUT_PATHS (INT-062)", eq(heldRule.patterns.map((p) => String(new RegExp(p, heldRule.ignore_case ? "i" : ""))).sort(), HELDOUT_PATHS.map((r) => (r.flags.includes("i") ? String(r) : String(new RegExp(r.source, "i")))).sort()), { policy: heldRule.patterns, heldout: HELDOUT_PATHS.map((r) => r.source) });
  const heldRe = compilePolicy().pathRules.find((r) => r.rule === "restricted-heldout").res;
  check("policy: held-out paths are excluded in any letter case", ["test/HeldOut/a.js", "test/Answer-Key.json", "tools/intel/bench/x.json"].every((p) => heldRe.some((r) => r.test(p))) && !heldRe.some((r) => r.test("test/a.js")));
  const ids = new Set(DETECTORS.filter((d) => d.class === "restricted").map((d) => d.id));
  check("policy: every content detector is a restricted-class detector of intel-redaction/1 (INT-015)", DEFAULT_POLICY.content.detectors.every((d) => ids.has(d)));
  check("policy: an unknown detector, a bad schema and a bad size are refused", throws(() => compilePolicy({ ...DEFAULT_POLICY, content: { detectors: ["nope"] } })) && throws(() => compilePolicy({ ...DEFAULT_POLICY, schema: "x" })) && throws(() => compilePolicy({ ...DEFAULT_POLICY, max_bytes: 0 })));
  check("policy: digest changes with any edit", compilePolicy().ref.sha256 !== compilePolicy({ ...DEFAULT_POLICY, version: DEFAULT_POLICY.version + ".1" }).ref.sha256);
  const small = { ...structuredClone(DEFAULT_POLICY), max_bytes: 30 };
  const ms = pinnedSnapshot(repo, A, { policy: small }).manifest();
  check("policy: max_bytes excludes larger files as oversize, before they are read", ms.excluded.some((x) => x.path === "src/a.js" && x.rule === "oversize") && !ms.files.some((f) => f.bytes > 30));
  const safeAgree = ["src/a.js", "a b/c.js", "../x", "/abs", "a//b", "-x", "x\ny", "a/./b", "ok@1.js"].every((p) => isSafePath(p) === makeScope({ include: [""] }).accepts(p));
  check("policy: the safe-path rule agrees with the INT-035 snapshot scope on edge cases", safeAgree);
  {
    const r2 = mkRepo("r-joined");
    write(r2, { "a.js": `const x = "PREFIX_${CANARY_AWS}";\n`, "b.js": `const y = "prod_${["gh", "p_"].join("")}${"a1B2".repeat(9)}";\n`, "bom.js": "\ufeffexport function alpha() { return 1; }\n" });
    const c = commit(r2, "x"), pinned = pinnedSnapshot(r2, c), plain = gitSnapshot(r2, c);
    check("content: a token joined to a name is seen", pinned.excluded().map((x) => `${x.path}=${x.rule}`).join() === "a.js=content:aws_access_key_id,b.js=content:github_token", pinned.excluded());
    const i1 = build(pinned), i2 = build({ ...plain, paths: () => ["bom.js"] });
    check("a byte order mark: both snapshots read the same text, and the first symbol is found", pinned.read("bom.js") === plain.read("bom.js") && codeDigest({ ...i1, policy_sha256: null, scope: null }) === codeDigest({ ...i2, policy_sha256: null }) && i1.policy_sha256 !== i2.policy_sha256 && findSymbol(i1, "alpha").length === 1);
  }
  // A reviewed waiver is pinned to one blob: it admits that exact file and nothing after a change.
  const blob = g(repo, "rev-parse", `${A}:docs/howto.md`);
  const waived = structuredClone(DEFAULT_POLICY);
  waived.content.waivers = [{ path: "docs/howto.md", detector: "url_credentials", blob, reason: "synthetic test waiver", reviewed_by: "reviewer-fixture" }];
  check("waiver: a blob-pinned waiver admits that exact file", pinnedSnapshot(repo, A, { policy: waived }).paths().includes("docs/howto.md"));
  fs.writeFileSync(path.join(repo, "docs/howto.md"), `Point the client at ${CANARY_URL} now.\n`);
  const W = commit(repo, "W");
  check("waiver: once the file changes, the same waiver no longer applies", pinnedSnapshot(repo, W, { policy: waived }).excluded().some((x) => x.path === "docs/howto.md" && x.rule === "content:url_credentials"));
  const noReviewer = structuredClone(waived); delete noReviewer.content.waivers[0].reviewed_by;
  check("waiver: a waiver without a reviewer is refused", throws(() => compilePolicy(noReviewer)));
}

// ---------------- CLI ----------------
{
  const logs = [], errs = [];
  const io = { log: (s) => logs.push(s), err: (s) => errs.push(s) };
  const out = path.join(tmp, "m.json");
  check("cli: index to a file outside the repository (exit 0)", cli(["--repo", repo, "--rev", A, "--out", out], io) === 0 && JSON.parse(fs.readFileSync(out, "utf8")).commit === A);
  check("cli: --verify of that file (exit 0)", cli(["--repo", repo, "--verify", out], io) === 0);
  const bad = JSON.parse(fs.readFileSync(out, "utf8")); bad.files[0].bytes += 1; fs.writeFileSync(out, JSON.stringify(bad));
  check("cli: --verify of an edited file (exit 1)", cli(["--repo", repo, "--verify", out], io) === 1);
  check("cli: --out inside the repository is refused (exit 1)", cli(["--repo", repo, "--rev", A, "--out", path.join(repo, "idx.json")], io) === 1 && !fs.existsSync(path.join(repo, "idx.json")));
  check("cli: no --rev is a usage error (exit 2), an unknown flag too", cli(["--repo", repo], io) === 2 && cli(["--bogus"], io) === 2);
  check("cli: an unknown revision is refused (exit 1) without a stack trace", cli(["--repo", repo, "--rev", "nope"], io) === 1 && errs.every((e) => !/\n\s+at /.test(e)));
}

// ---------------- this repository, read-only ----------------
{
  const t0 = Date.now();
  const snap = pinnedSnapshot(root, "HEAD");
  const m = snap.manifest();
  const ms = Date.now() - t0;
  check(`this repository: HEAD indexes (${m.counts.files} files, ${m.counts.excluded} excluded, ${ms} ms) and verifies`, m.counts.files > 500 && verifyManifest(root, m).ok);
  const tracked = new Set(listCommit(root, m.commit).map((e) => e.path));
  const bad = m.files.filter((f) => /(^|\/)(node_modules|dist|heldout|held-out|eval-answers)\//.test(f.path) || /^tools\/intel\/bench\//.test(f.path) || /\.min\.js$|(^|\/)\.env/.test(f.path));
  check("this repository: no dependency, build output, held-out or secret-named path is indexed", bad.length === 0, bad.slice(0, 5));
  // Not by path: the replay canary is written only in its answer key, so finding it in served text means the answers are served.
  const canary = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/replay/data/answer-key.json"), "utf8")).canary;
  const keys = [...tracked].filter((p) => /answer-key/i.test(path.posix.basename(p)));
  check(`this repository: no answer key is indexed (${keys.length} tracked), and the replay canary is in no indexed file`, keys.length >= 4 && keys.every((p) => m.excluded.some((x) => x.path === p && x.rule === "restricted-heldout")) && snap.paths().every((p) => !snap.read(p).includes(canary)), keys);
  check("this repository: the replay's held-out cases and fixing commits are not indexed", !snap.paths().some((p) => p.startsWith("tools/intel/replay/data/")) && snap.paths().includes("tools/intel/replay/retrieve.mjs"));
  check("this repository: .npmrc is excluded as a secret file, tracked files only", m.excluded.some((x) => x.path === ".npmrc" && x.rule === "secret-file") && m.files.every((f) => tracked.has(f.path)));
  check("this repository: this test file itself is indexed (it holds no credential-shaped text)", m.files.some((f) => f.path === "test/intel-repo-index.mjs") || !g(root, "ls-files", "test/intel-repo-index.mjs"));
}

{
  // Generators and copies of held-out material.
  const snap = pinnedSnapshot(root, "HEAD");
  check("this repository: the script that writes the explanation answer key is not indexed", listCommit(root, snap.commit).some((e) => e.path === "scripts/validation/build-explanation-corpus.mjs") && !snap.paths().includes("scripts/validation/build-explanation-corpus.mjs"));
  const repo = path.join(tmp, "copies"); fs.mkdirSync(path.join(repo, "eval/heldout"), { recursive: true }); fs.mkdirSync(path.join(repo, "docs"));
  g(repo, "init", "-q");
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), t); };
  w("eval/heldout/answers.json", '{"a":"COPY-CANARY"}'); w("docs/copy.json", '{"a":"COPY-CANARY"}'); w("Tools/Intel/Bench/a.json", "{}\n"); w("eval/heldout/empty", ""); w("eval/heldout/package.json", '{"type":"module"}'); w("package.json", '{"type":"module"}'); w("eval/heldout/LICENSE", "MIT\n"); w("LICENSE", "MIT\n"); w("src/empty.js", ""); w("src/a.js", "export const a = 1;\n");
  g(repo, "add", "-A"); g(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "x");
  const s = pinnedSnapshot(repo, "HEAD");
  check("an exact copy of a held-out file is excluded with it", s.excluded().some((x) => x.path === "docs/copy.json" && x.rule === "restricted-heldout") && s.paths().join() === "LICENSE,package.json,src/a.js,src/empty.js", [s.paths(), s.excluded()]);
  check("a manifest with copies excluded still verifies", verifyManifest(repo, s.manifest()).ok);
  check("held-out folders are recognised in any letter case", ["Tools/Intel/Bench/a.json", "tools/intel/Replay/data/x.json", "EVAL/HELDOUT/a"].every(isHeldoutPath));
}

// ---------------- contract and docs ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/repo-index.md"), "utf8");
  check("doc names every exclusion rule of the policy", [...DEFAULT_POLICY.structural.map((r) => r.rule), ...DEFAULT_POLICY.paths.map((r) => r.rule), "content:"].every((r) => doc.includes("`" + r)));
  check("doc states provisional status, candidate admission and the dependencies by issue", /provisional/i.test(doc) && /candidate/i.test(doc) && ["#1087", "#1095", "#1103"].every((n) => doc.includes(n)));
  check("doc records actual test commands", doc.includes("node --import ./test/lib/net-guard.mjs test/intel-repo-index.mjs"));
}

fs.rmSync(tmp, { recursive: true, force: true });
const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-repo-index checks passed`);
process.exit(nfail ? 1 : 0);
