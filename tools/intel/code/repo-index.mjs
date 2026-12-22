#!/usr/bin/env node
// Commit-pinned repository indexing (INT-031, #1099).
//
// Lists every tracked entry of ONE commit from git's object database
// (`ls-tree`, `cat-file`), applies a versioned exclusion policy
// (tools/intel/contracts/repo-index-policy.v1.json) and produces:
//   - a snapshot with the interface the INT-035 code index consumes
//     (commit, paths(), blob(path), read(path)): build(pinnedSnapshot(...))
//     works unchanged; and
//   - a manifest, intel.repo-index.v1: every indexed file with its blob id,
//     SHA-256 and size, every excluded path with the rule that excluded it,
//     the policy digest, and a digest of the whole manifest.
//
// The working tree, the index (staging area) and untracked files are never
// read: two runs at the same commit give the same bytes whatever is checked
// out. Nothing from the commit is executed; content is only hashed and, for
// the content screen, matched against credential detectors. An excluded
// file's content never leaves this module: read() refuses it and the
// manifest records only its path and rule.
//
//   node tools/intel/code/repo-index.mjs --rev <commit-ish> [--repo DIR] [--out FILE] [--json]
//   node tools/intel/code/repo-index.mjs --verify FILE [--repo DIR]
//
// --out must be outside the repository (an index never indexes itself).
// Exit 0 ok, 1 verification failed or refused, 2 usage.

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canonical, sha256 } from "./index.mjs";
import { resolveCommit } from "./snapshot.mjs";
import { DETECTORS } from "../lib/redaction.js";

export const SCHEMA = "intel.repo-index.v1";
export const INDEXER = Object.freeze({ name: "intel-repo-index", version: "1" });
const here = path.dirname(fileURLToPath(import.meta.url));
export const POLICY_FILE = path.join(here, "..", "contracts", "repo-index-policy.v1.json");
export const DEFAULT_POLICY = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));

// The same safe-path rule as tools/intel/code/snapshot.mjs makeScope().
const SAFE_PATH = /^[A-Za-z0-9_.@+\-][A-Za-z0-9_.@+\-\/ ]*$/;
export const isSafePath = (p) => typeof p === "string" && SAFE_PATH.test(p) && !p.split("/").some((s) => s === "" || s === "." || s === "..");

/** Compiles a policy document; refuses an unknown schema or detector. */
export function compilePolicy(doc = DEFAULT_POLICY) {
  if (!doc || doc.schema !== "intel.repo-index-policy.v1") throw new Error("bad_policy_schema");
  if (!(Number.isInteger(doc.max_bytes) && doc.max_bytes > 0)) throw new Error("bad_policy_max_bytes");
  const byId = new Map(DETECTORS.map((d) => [d.id, d]));
  const detectors = (doc.content?.detectors ?? []).map((id) => {
    const d = byId.get(id);
    if (!d) throw new Error(`unknown_detector:${id}`);
    return { id, re: new RegExp(d.re.source, d.re.flags.replace("g", "")), allow: d.allow };
  });
  const pathRules = (doc.paths ?? []).map((r) => ({ rule: r.rule, cls: r.class, res: r.patterns.map((p) => new RegExp(p)) }));
  const waivers = new Set((doc.content?.waivers ?? []).map((w) => {
    if (!isSafePath(w.path) || !byId.has(w.detector) || !/^[0-9a-f]{40}$/.test(w.blob ?? "") || !w.reason || !w.reviewed_by) throw new Error("bad_waiver");
    return `${w.path}\0${w.detector}\0${w.blob}`;
  }));
  return {
    doc, maxBytes: doc.max_bytes, pathRules, detectors, waivers,
    prefix: doc.content?.rule_prefix ?? "content:",
    ref: { id: doc.id, version: doc.version, sha256: sha256(canonical(doc)) },
  };
}

const git = (repo, args, input) => execFileSync("git", ["-C", repo, ...args], { input, maxBuffer: 1 << 30, encoding: "buffer", stdio: ["pipe", "pipe", "pipe"] });

/** Every tracked entry of a commit: {path, mode, type, oid, size}. */
export function listCommit(repo, commit) {
  const out = git(repo, ["ls-tree", "-r", "-z", "--full-tree", "--long", commit]).toString("utf8");
  const entries = [];
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [mode, type, oid, size] = rec.slice(0, tab).split(/\s+/);
    entries.push({ path: rec.slice(tab + 1), mode, type, oid, size: size === "-" ? null : Number(size) });
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Reads blobs by id in one `git cat-file --batch`; returns Map oid -> Buffer. */
export function readBlobs(repo, oids) {
  const uniq = [...new Set(oids)];
  const out = new Map();
  if (!uniq.length) return out;
  const r = spawnSync("git", ["-C", repo, "cat-file", "--batch"], { input: uniq.join("\n") + "\n", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error("cat_file_failed");
  const buf = r.stdout;
  let i = 0;
  for (const oid of uniq) {
    const nl = buf.indexOf(10, i);
    const header = buf.subarray(i, nl).toString("utf8").split(" ");
    if (header[0] !== oid || header[1] !== "blob") throw new Error("cat_file_mismatch");
    const n = Number(header[2]);
    out.set(oid, buf.subarray(nl + 1, nl + 1 + n));
    i = nl + 1 + n + 1;
  }
  return out;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const decode = (b) => { try { return utf8.decode(b); } catch { return null; } };

function pathRule(p, policy) {
  for (const r of policy.pathRules) if (r.res.some((re) => re.test(p))) return r.rule;
  return null;
}

function contentRule(text, policy, p, blob) {
  for (const d of policy.detectors) {
    const m = d.re.exec(text);
    if (m && !(d.allow && d.allow(m[0])) && !policy.waivers.has(`${p}\0${d.id}\0${blob}`)) return policy.prefix + d.id;
  }
  return null;
}

/**
 * Indexes one commit. Returns { commit, tree, files: Map path -> {mode, blob,
 * sha256, bytes, text}, excluded: [{path, rule}], policy }.
 */
export function indexCommit(repo, rev, { policy: policyDoc = DEFAULT_POLICY } = {}) {
  const policy = compilePolicy(policyDoc);
  const commit = resolveCommit(repo, rev);
  const tree = git(repo, ["rev-parse", "--verify", "--end-of-options", commit + "^{tree}"]).toString().trim();
  const entries = listCommit(repo, commit);
  const excluded = [];
  const candidates = [];
  for (const e of entries) {
    const rule =
      !isSafePath(e.path) ? "unsafe-path"
      : e.mode === "120000" ? "symlink"
      : e.mode === "160000" || e.type === "commit" ? "submodule"
      : e.type !== "blob" || !/^100(644|755)$/.test(e.mode) ? "not-regular"
      : pathRule(e.path, policy)
      ?? (e.size > policy.maxBytes ? "oversize" : null);
    if (rule) excluded.push({ path: isSafePath(e.path) ? e.path : JSON.stringify(e.path), rule });
    else candidates.push(e);
  }
  const blobs = readBlobs(repo, candidates.map((e) => e.oid));
  const files = new Map();
  for (const e of candidates) {
    const b = blobs.get(e.oid);
    const text = b.includes(0) ? null : decode(b);
    const rule = b.includes(0) ? "binary" : text === null ? "not-utf8" : contentRule(text, policy, e.path, e.oid);
    if (rule) { excluded.push({ path: e.path, rule }); continue; }
    files.set(e.path, { mode: e.mode, blob: e.oid, sha256: sha256(b), bytes: b.length, text });
  }
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { commit, tree, files, excluded, policy };
}

/** The intel.repo-index.v1 manifest of an indexCommit() result. */
export function manifestOf(ix, { repository = null } = {}) {
  const byRule = {};
  for (const x of ix.excluded) byRule[x.rule] = (byRule[x.rule] || 0) + 1;
  const body = {
    schema: SCHEMA,
    status: "provisional",
    admission: "candidate",
    repository,
    commit: ix.commit,
    tree: ix.tree,
    indexer: { ...INDEXER },
    policy: { ...ix.policy.ref },
    files: [...ix.files.entries()].map(([p, f]) => ({ path: p, mode: f.mode, blob: f.blob, sha256: f.sha256, bytes: f.bytes })),
    excluded: ix.excluded.map((x) => ({ path: x.path, rule: x.rule })),
    counts: { files: ix.files.size, excluded: ix.excluded.length, by_rule: Object.fromEntries(Object.entries(byRule).sort()) },
  };
  return { ...body, index_sha256: sha256(canonical(body)) };
}

/**
 * A snapshot for the INT-035 code index (tools/intel/code/index.mjs build()).
 * include: optional path prefixes ("dir/") or exact paths narrowing paths();
 * the manifest always covers the whole commit.
 */
export function pinnedSnapshot(repo, rev, { policy = DEFAULT_POLICY, include = [""], repository = null } = {}) {
  const ix = indexCommit(repo, rev, { policy });
  const inScope = (p) => include.some((i) => i === "" || p === i || (i.endsWith("/") && p.startsWith(i)));
  const paths = [...ix.files.keys()].filter(inScope);
  const visible = new Set(paths);
  let manifest = null;
  return {
    commit: ix.commit,
    tree: ix.tree,
    paths: () => paths,
    blob: (p) => (visible.has(p) ? ix.files.get(p).blob : undefined),
    // An excluded or out-of-scope path is refused, never read.
    read: (p) => (visible.has(p) ? ix.files.get(p).text : undefined),
    // Indexed at this commit, whether or not it is in scope.
    inCommit: (p) => ix.files.has(p),
    excluded: () => ix.excluded.map((x) => ({ ...x })),
    manifest: () => (manifest ??= manifestOf(ix, { repository })),
  };
}

/** Structural check of a manifest document. Returns a list of problem codes. */
export function validateManifest(m) {
  const errs = [];
  if (!m || m.schema !== SCHEMA) return ["schema"];
  if (!/^[0-9a-f]{40}$/.test(m.commit ?? "")) errs.push("commit");
  if (!/^[0-9a-f]{40}$/.test(m.tree ?? "")) errs.push("tree");
  if (!Array.isArray(m.files) || !Array.isArray(m.excluded)) return [...errs, "lists"];
  const seen = new Set();
  for (const f of m.files) {
    if (!isSafePath(f.path) || seen.has(f.path)) errs.push("file-path:" + f.path);
    seen.add(f.path);
    if (!/^[0-9a-f]{40}$/.test(f.blob) || !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isInteger(f.bytes)) errs.push("file-fields:" + f.path);
  }
  for (const x of m.excluded) if (seen.has(x.path)) errs.push("both-indexed-and-excluded:" + x.path);
  const { index_sha256, ...body } = m;
  if (sha256(canonical(body)) !== index_sha256) errs.push("index_sha256");
  return errs;
}

/**
 * Re-indexes the manifest's commit with the given policy and compares.
 * { ok, problems: [codes] }. A manifest made under another policy, edited
 * after it was made, or naming a commit the repository lacks never verifies.
 */
export function verifyManifest(repo, m, { policy = DEFAULT_POLICY } = {}) {
  const problems = validateManifest(m);
  if (problems.includes("schema")) return { ok: false, problems };
  const ref = compilePolicy(policy).ref;
  if (m.policy?.sha256 !== ref.sha256) problems.push("policy-mismatch");
  if (m.indexer?.name !== INDEXER.name || m.indexer?.version !== INDEXER.version) problems.push("indexer-mismatch");
  let fresh;
  try {
    if (!/^[0-9a-f]{40}$/.test(m.commit ?? "")) throw new Error("x");
    fresh = manifestOf(indexCommit(repo, m.commit, { policy }), { repository: m.repository ?? null });
  } catch { problems.push("commit-unavailable"); return { ok: false, problems }; }
  if (fresh.index_sha256 !== m.index_sha256) {
    problems.push("index-mismatch");
    const a = new Map(m.files.map((f) => [f.path, canonical(f)]));
    const b = new Map(fresh.files.map((f) => [f.path, canonical(f)]));
    for (const p of new Set([...a.keys(), ...b.keys()])) if (a.get(p) !== b.get(p)) problems.push("file:" + p);
    if (canonical(m.excluded) !== canonical(fresh.excluded)) problems.push("excluded-differs");
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

// ------------------------------------------------------------------ CLI

export function outsideRepo(repo, file) {
  const top = fs.realpathSync(git(repo, ["rev-parse", "--show-toplevel"]).toString().trim());
  const dir = fs.realpathSync(path.dirname(path.resolve(file)));
  const rel = path.relative(top, dir);
  return rel.startsWith("..") || path.isAbsolute(rel);
}

export function main(argv = process.argv.slice(2), { log = console.log, err = console.error } = {}) {
  const opt = { repo: ".", rev: null, out: null, verify: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opt.json = true;
    else if (["--repo", "--rev", "--out", "--verify"].includes(a) && argv[i + 1] !== undefined) opt[a.slice(2)] = argv[++i];
    else { err("usage: repo-index.mjs --rev <commit-ish> [--repo DIR] [--out FILE] [--json] | --verify FILE [--repo DIR]"); return 2; }
  }
  try {
    if (opt.verify) {
      const m = JSON.parse(fs.readFileSync(opt.verify, "utf8"));
      const r = verifyManifest(opt.repo, m);
      if (opt.json) log(JSON.stringify(r)); else log(r.ok ? `verified: ${m.commit} (${m.counts?.files} files, index ${m.index_sha256})` : `NOT verified: ${r.problems.slice(0, 20).join(", ")}`);
      return r.ok ? 0 : 1;
    }
    if (!opt.rev) { err("--rev is required: name the commit to index"); return 2; }
    const m = pinnedSnapshot(opt.repo, opt.rev).manifest();
    const text = JSON.stringify(m, null, 1) + "\n";
    if (opt.out) {
      if (!outsideRepo(opt.repo, opt.out)) { err("refused: --out must be outside the repository"); return 1; }
      fs.writeFileSync(opt.out, text);
    }
    if (opt.json && !opt.out) log(text.trimEnd());
    else log(`indexed ${m.commit}: ${m.counts.files} files, ${m.counts.excluded} excluded ${JSON.stringify(m.counts.by_rule)}, index ${m.index_sha256}`);
    return 0;
  } catch (e) {
    err(`refused: ${String(e.message).split("\n")[0]}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
