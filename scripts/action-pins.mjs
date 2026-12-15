#!/usr/bin/env node
// Whole-tree action pin validation (#574). security-quality.yml checks only
// the `uses:` lines a pull request adds; this checks every reference in every
// workflow and local action, as it stands:
//   - a remote action is pinned to a full 40-hex commit SHA;
//   - the pin carries a precise version comment: `# vX.Y.Z`;
//   - one action at one SHA has one version comment everywhere, and one
//     action at one version has one SHA everywhere;
//   - a docker:// reference is pinned by @sha256 digest; a local ./ action is fine.
// Mixed majors of one action (checkout v4 here, v7 there) are reported, not
// failed: each major update is its own change (#574).
//
//   node scripts/action-pins.mjs                  check this checkout (offline), exit 1 on a problem
//   node scripts/action-pins.mjs --verify-remote  also check each comment against the tag at that SHA
//                                                 (git ls-remote against github.com; read-only)
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^v\d+\.\d+\.\d+$/;

// Every `uses:` in a YAML text, with its line, ref and trailing comment.
export function parseUses(text, file = "") {
  const out = [];
  text.split("\n").forEach((raw, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*["']?([^\s"'#]+)["']?\s*(?:#\s*(.*?))?\s*$/.exec(raw);
    if (!m) return;
    out.push({ file, line: i + 1, ref: m[1], comment: m[2] ? m[2].trim() : null });
  });
  return out;
}

export function classify(u) {
  if (u.ref.startsWith("./")) return { kind: "local" };
  if (u.ref.startsWith("docker://")) {
    const d = /@sha256:([0-9a-f]{64})$/.exec(u.ref);
    return { kind: "docker", pinned: !!d };
  }
  const at = u.ref.lastIndexOf("@");
  if (at < 1) return { kind: "action", action: u.ref, rev: null, pinned: false };
  const action = u.ref.slice(0, at), rev = u.ref.slice(at + 1);
  return { kind: "action", action, rev, pinned: SHA.test(rev), repo: action.split("/").slice(0, 2).join("/") };
}

export function checkPins(uses) {
  const problems = [], notes = [];
  const add = (code, u, message) => problems.push({ code, file: u.file, line: u.line, ref: u.ref, message: `${u.file}:${u.line}: ${message}` });
  const bySha = new Map(), byVersion = new Map(), majors = new Map();
  for (const u of uses) {
    const c = classify(u);
    if (c.kind === "local") continue;
    if (c.kind === "docker") { if (!c.pinned) add("docker-unpinned", u, `${u.ref} is not pinned by @sha256 digest`); continue; }
    if (!c.pinned) { add("unpinned", u, `${u.ref} is not pinned to a full commit SHA`); continue; }
    if (!u.comment) { add("no-version", u, `${u.ref} has no version comment (# vX.Y.Z)`); continue; }
    if (!VERSION.test(u.comment)) { add("imprecise-version", u, `${c.action}@${c.rev.slice(0, 7)} is commented "${u.comment}"; write the exact release, # vX.Y.Z`); continue; }
    const k1 = `${c.action}@${c.rev}`;
    if (bySha.has(k1) && bySha.get(k1).comment !== u.comment) add("sha-two-versions", u, `${c.action}@${c.rev.slice(0, 7)} is "${u.comment}" here and "${bySha.get(k1).comment}" at ${bySha.get(k1).file}:${bySha.get(k1).line}`);
    else bySha.set(k1, u);
    const k2 = `${c.action} ${u.comment}`;
    if (byVersion.has(k2) && byVersion.get(k2).rev !== c.rev) add("version-two-shas", u, `${c.action} ${u.comment} is ${c.rev.slice(0, 7)} here and ${byVersion.get(k2).rev.slice(0, 7)} at ${byVersion.get(k2).file}:${byVersion.get(k2).line}`);
    else byVersion.set(k2, { ...u, rev: c.rev });
    const major = u.comment.split(".")[0];
    if (!majors.has(c.action)) majors.set(c.action, new Map());
    const mm = majors.get(c.action);
    if (!mm.has(major)) mm.set(major, []);
    mm.get(major).push(`${u.file}:${u.line}`);
  }
  for (const [action, mm] of majors) if (mm.size > 1) notes.push({ code: "mixed-majors", action, majors: Object.fromEntries(mm), message: `${action} is used at ${[...mm.keys()].join(" and ")}: update each major on its own` });
  return { problems, notes };
}

export function readUses(root) {
  const files = [];
  const wf = path.join(root, ".github", "workflows");
  if (existsSync(wf)) for (const f of readdirSync(wf).sort()) if (/\.ya?ml$/.test(f)) files.push(path.join(".github", "workflows", f));
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) return;
    for (const f of readdirSync(abs).sort()) {
      const r = path.join(rel, f);
      if (statSync(path.join(root, r)).isDirectory()) walk(r);
      else if (/^action\.ya?ml$/.test(f)) files.push(r);
    }
  };
  walk(path.join(".github", "actions"));
  return files.flatMap((f) => parseUses(readFileSync(path.join(root, f), "utf8"), f.split(path.sep).join("/")));
}

// Read-only: the tags that point at each pinned SHA, from git ls-remote
// (annotated tags peeled to their commit).
export function remoteMismatches(uses, lsRemote = (repo) => execFileSync("git", ["ls-remote", "--tags", `https://github.com/${repo}`], { encoding: "utf8" })) {
  const cache = new Map(), out = [];
  for (const u of uses) {
    const c = classify(u);
    if (c.kind !== "action" || !c.pinned || !u.comment) continue;
    if (!cache.has(c.repo)) {
      // An annotated tag is listed twice: the tag object's own SHA, then the
      // commit it points at as `<tag>^{}`. A workflow pin must name the
      // commit, so for an annotated tag only the peeled line counts.
      const direct = new Map(), peeled = new Map();
      for (const l of lsRemote(c.repo).split("\n")) {
        const [sha, ref] = l.split("\t");
        if (!ref || !ref.startsWith("refs/tags/")) continue;
        const name = ref.slice("refs/tags/".length);
        if (name.endsWith("^{}")) peeled.set(name.slice(0, -3), sha.trim());
        else direct.set(name, sha.trim());
      }
      const tags = new Map();
      for (const [name, sha] of direct) {
        const commit = peeled.get(name) ?? sha;
        if (!tags.has(commit)) tags.set(commit, new Set());
        tags.get(commit).add(name);
      }
      cache.set(c.repo, tags);
    }
    const at = cache.get(c.repo).get(c.rev) || new Set();
    if (!at.has(u.comment)) out.push({ ...u, tags: [...at], message: `${u.file}:${u.line}: ${c.action}@${c.rev.slice(0, 7)} is commented ${u.comment}, but the tags at that commit are ${[...at].join(", ") || "none"}` });
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const uses = readUses(root);
  const { problems, notes } = checkPins(uses);
  const remote = process.argv.includes("--verify-remote") ? remoteMismatches(uses) : [];
  for (const p of [...problems, ...remote]) console.log(p.message);
  for (const n of notes) console.log(`note: ${n.message} (${Object.entries(n.majors).map(([m, at]) => `${m}: ${at.join(", ")}`).join("; ")})`);
  const n = problems.length + remote.length;
  console.log(n ? `\naction pins: ${n} problem(s) in ${uses.length} references` : `action pins: ${uses.length} references pinned with exact versions`);
  process.exitCode = n ? 1 : 0;
}
