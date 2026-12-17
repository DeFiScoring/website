#!/usr/bin/env node
// Action update compatibility (#574). scripts/action-pins.mjs checks that each
// `uses:` is pinned; this checks that each pinned release fits the way the
// workflows call it, and that a major update arrives on its own.
//
// Offline, against test/fixtures/action-manifests.json (the action.yml of every
// pinned commit, recorded once from github.com):
//   - every pinned action@SHA has a recorded manifest, at the version its comment names;
//   - every `with:` key on a step is an input that release declares, and no
//     input it requires (required, no default) is missing;
//   - the release runs on Node 24 (or is composite/docker); an older Node is
//     allowed only for the majors listed in PENDING_MAJORS, each waiting on
//     its own update PR. A listed major that is no longer used fails, so the
//     list only shrinks;
//   - upload-artifact and download-artifact in one workflow are on the same
//     artifact backend (both v4 or later), and every download names an
//     artifact the same workflow uploads, or downloads by artifact-ids.
// With --base <ref>: the change from <ref> to this checkout updates the major
// of at most one unit (an action, or the upload/download-artifact pair), and
// the output lists the compatibility evidence that unit's PR must show
// (install, runtime, cache, artifact round-trip: see PROBES and
// docs/action-updates.md).
//
//   node scripts/action-compat.mjs                    offline check of this checkout, exit 1 on a problem
//   node scripts/action-compat.mjs --base HEAD^1      also: one major update per change, and its checklist
//   node scripts/action-compat.mjs --record           fetch action.yml for pinned SHAs not yet recorded (network, read-only)
//   node scripts/action-compat.mjs --preview owner/action <40-hex> vX.Y.Z
//                                                     fetch that release's action.yml and check the
//                                                     workflows as if every pin of it moved there (network, read-only)
//   node scripts/action-compat.mjs --pending          latest upstream release per action vs the pinned majors (network, read-only)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseUses, classify, readUses } from "./action-pins.mjs";

export const MANIFESTS = "test/fixtures/action-manifests.json";

// One unit per independently updated action; the artifact pair is one unit,
// because download-artifact must read what upload-artifact wrote.
export const UNITS = {
  "actions/checkout": { unit: "checkout", probes: ["install", "runtime"] },
  "actions/setup-node": { unit: "setup-node", probes: ["install", "runtime", "cache"] },
  "ruby/setup-ruby": { unit: "setup-ruby", probes: ["install", "runtime", "cache"] },
  "actions/upload-artifact": { unit: "artifact", probes: ["runtime", "artifact"] },
  "actions/download-artifact": { unit: "artifact", probes: ["runtime", "artifact"] },
  "actions/dependency-review-action": { unit: "dependency-review", probes: ["runtime"] },
};
export const unitOf = (action) => UNITS[action]?.unit ?? action;
export const probesOf = (unit) => [...new Set(Object.values(UNITS).filter((u) => u.unit === unit).flatMap((u) => u.probes))].sort();

// What each probe means for a major-update PR. The offline part runs in npm
// test; the run part is read from that PR's own workflow runs.
export const PROBES = {
  install: "Install: `npm ci` from a clean checkout passes in Tests (Install dependencies) and the site build's `bundle install` passes, on the update PR's own run.",
  runtime: "Runtime: the recorded runs.using is node24 (test/action-compat.mjs), and the update PR's job logs carry no \"Node.js 20 is deprecated\" warning.",
  cache: "Cache: one run of the update PR with the npm and Bundler caches missed (no cache on that branch yet, or the cache key changed) passes, and the next run restores the cache.",
  artifact: "Artifact round-trip: the Pages build, parity and verify jobs download the exact artifact the build job uploaded; offline: test/pages-pipeline.mjs (a changed byte stops pre-upload) and test/release-record.mjs (deploy.yml downloads by artifact-ids with digest-mismatch: error).",
};

// Majors still on a Node 20 runtime in this tree. Each is updated by its own
// PR (Dependabot or by hand, one unit at a time); remove the entry in that PR.
export const PENDING_MAJORS = {
  "actions/checkout v4": "#574: checkout v4 -> v7 in attest.yml, deploy.yml (verify job) and pages.yml",
  "actions/upload-artifact v4": "#574: upload-artifact v4 -> v7 in pages.yml, the pair of download-artifact v8 there",
  "actions/dependency-review-action v4": "#574/#469: dependency-review-action v4 -> v5 in security-quality.yml",
};

// ---- action.yml (the subset needed: inputs, outputs, runs.using) ----
export function parseActionYml(text) {
  const lines = text.replace(/\r/g, "").split("\n");
  const top = (name) => lines.findIndex((l) => new RegExp(`^${name}:\\s*(#.*)?$`).test(l));
  const block = (name) => {
    const i = top(name);
    if (i < 0) return [];
    const out = [];
    for (let j = i + 1; j < lines.length && (!lines[j].trim() || /^\s/.test(lines[j]) || /^#/.test(lines[j])); j++) out.push(lines[j]);
    return out;
  };
  const keysOf = (body) => {
    const ind = body.find((l) => l.trim() && !l.trim().startsWith("#"))?.search(/\S/);
    if (ind == null) return [];
    const keys = [];
    body.forEach((l, k) => {
      const m = new RegExp(`^ {${ind}}([A-Za-z0-9_-]+):`).exec(l);
      if (!m) return;
      const own = [];
      for (let n = k + 1; n < body.length && (!body[n].trim() || body[n].search(/\S/) > ind); n++) own.push(body[n]);
      keys.push({ name: m[1], body: own.join("\n") });
    });
    return keys;
  };
  const inputs = keysOf(block("inputs"));
  const using = /^\s+using:\s*['"]?([A-Za-z0-9-]+)['"]?/m.exec(block("runs").join("\n"))?.[1] ?? null;
  return {
    using,
    inputs: inputs.map((k) => k.name).sort(),
    required: inputs.filter((k) => /^\s+required:\s*['"]?true['"]?\s*$/m.test(k.body) && !/^\s+default:/m.test(k.body)).map((k) => k.name).sort(),
    outputs: keysOf(block("outputs")).map((k) => k.name).sort(),
  };
}

// ---- workflow steps: each `uses:` with its `with:` keys ----
export function parseSteps(text, file = "") {
  const lines = text.split("\n");
  return parseUses(text, file).map((u) => {
    const l = lines[u.line - 1];
    const keyIndent = l.search(/uses:/);
    const withKeys = {};
    for (let j = u.line; j < lines.length; j++) {
      const s = lines[j];
      if (!s.trim() || /^\s*#/.test(s)) continue;
      const ind = s.search(/\S/);
      if (ind < keyIndent) break;
      if (ind === keyIndent && /^\s*with:\s*$/.test(s)) {
        let child = null;
        for (let k = j + 1; k < lines.length; k++) {
          const t = lines[k];
          if (!t.trim() || /^\s*#/.test(t)) continue;
          const ti = t.search(/\S/);
          if (ti <= keyIndent) break;
          child ??= ti;
          const m = ti === child && /^\s*([A-Za-z0-9_-]+):\s*(.*)$/.exec(t);
          if (m) withKeys[m[1]] = m[2].replace(/\s+#.*$/, "").replace(/^['"]|['"]$/g, "");
        }
      }
    }
    return { ...u, with: withKeys };
  });
}

const major = (v) => (v || "").split(".")[0];
const runtimeOk = (using) => !/^node\d+$/.test(using || "") || Number(using.slice(4)) >= 24;

export function checkCompat(steps, manifests, pending = PENDING_MAJORS) {
  const problems = [], notes = [];
  const add = (code, s, message) => problems.push({ code, file: s.file, line: s.line, message: `${s.file}:${s.line}: ${message}` });
  const pendingSeen = new Set();
  for (const s of steps) {
    const c = classify(s);
    if (c.kind !== "action" || !c.pinned) continue;
    const m = manifests[`${c.action}@${c.rev}`];
    if (!m) { add("unrecorded", s, `${c.action}@${c.rev.slice(0, 7)} has no recorded action.yml in ${MANIFESTS}; run: node scripts/action-compat.mjs --record`); continue; }
    if (s.comment && m.version !== s.comment) add("version-mismatch", s, `${c.action}@${c.rev.slice(0, 7)} is commented ${s.comment} but was recorded as ${m.version}`);
    for (const k of Object.keys(s.with)) if (!m.inputs.includes(k)) add("unknown-input", s, `${c.action} ${m.version} declares no input "${k}" (inputs: ${m.inputs.join(", ")})`);
    for (const k of m.required) if (!(k in s.with)) add("missing-input", s, `${c.action} ${m.version} requires input "${k}"`);
    if (!runtimeOk(m.using)) {
      const key = `${c.action} ${major(m.version)}`;
      if (pending[key]) { pendingSeen.add(key); notes.push({ code: "pending-major", key, message: `${s.file}:${s.line}: ${c.action} ${m.version} runs on ${m.using} (pending: ${pending[key]})` }); }
      else add("old-runtime", s, `${c.action} ${m.version} runs on ${m.using}; pin a release that runs on node24, or update the major in its own PR`);
    }
  }
  for (const key of Object.keys(pending)) if (!pendingSeen.has(key)) problems.push({ code: "stale-pending", file: "scripts/action-compat.mjs", line: 0, message: `PENDING_MAJORS lists "${key}", but no pinned step uses it on an old runtime any more: remove the entry` });

  // Artifact pairs, per workflow.
  const byFile = new Map();
  for (const s of steps) { if (!byFile.has(s.file)) byFile.set(s.file, []); byFile.get(s.file).push(s); }
  for (const [file, list] of byFile) {
    const up = [], down = [];
    for (const s of list) {
      const c = classify(s);
      if (c.action === "actions/upload-artifact") up.push({ s, maj: Number(major(s.comment).slice(1)) });
      if (c.action === "actions/download-artifact") down.push({ s, maj: Number(major(s.comment).slice(1)) });
    }
    if (!down.length) continue;
    for (const d of down) {
      for (const u of up) if ((u.maj >= 4) !== (d.maj >= 4)) add("artifact-backend", d.s, `download-artifact ${d.s.comment} cannot read what upload-artifact ${u.s.comment} (${file}:${u.s.line}) writes: v4 and later use a different artifact backend than v3`);
      const name = d.s.with.name, ids = d.s.with["artifact-ids"], pattern = d.s.with.pattern;
      // An upload name with an expression in it matches any text there.
      const names = up.map((u) => new RegExp("^" + String(u.s.with.name ?? "").split(/\$\{\{.*?\}\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$"));
      const glob = pattern && new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
      const upNames = up.map((u) => String(u.s.with.name ?? ""));
      if (!ids && !name && !pattern) add("artifact-unnamed", d.s, "download-artifact names no artifact (name:, pattern: or artifact-ids:), so it would download every artifact of the run");
      else if (!ids && name && !names.some((re) => re.test(name))) add("artifact-orphan", d.s, `download-artifact reads "${name}", which no upload-artifact step in ${file} writes`);
      else if (!ids && !name && pattern && !upNames.some((n) => glob.test(n.replace(/\$\{\{.*?\}\}/g, "x")))) add("artifact-orphan", d.s, `download-artifact pattern "${pattern}" matches no upload-artifact name in ${file}`);
    }
  }
  return { problems, notes };
}

// ---- one major update per change ----
export function majorsByUnit(uses) {
  const out = new Map();
  for (const u of uses) {
    const c = classify(u);
    if (c.kind !== "action" || !u.comment) continue;
    const unit = unitOf(c.action);
    if (!out.has(unit)) out.set(unit, new Set());
    out.get(unit).add(`${c.action} ${major(u.comment)}`);
  }
  return out;
}
export function isolation(baseUses, headUses) {
  const b = majorsByUnit(baseUses), h = majorsByUnit(headUses);
  const changed = [];
  for (const unit of new Set([...b.keys(), ...h.keys()])) {
    const was = [...(b.get(unit) || [])].sort(), now = [...(h.get(unit) || [])].sort();
    const added = now.filter((x) => !was.includes(x));
    if (added.length) changed.push({ unit, was, now, added, probes: probesOf(unit) });
  }
  return { changed, ok: changed.length <= 1 };
}

export function readUsesAt(ref, cwd) {
  const git = (...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  git("rev-parse", "--verify", `${ref}^{commit}`);
  let files = [];
  try { files = git("ls-tree", "-r", "--name-only", ref, "--", ".github/workflows", ".github/actions").split("\n").filter(Boolean); } catch { files = []; }
  files = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f) || /^\.github\/actions\/.*\/action\.ya?ml$/.test(f));
  return files.flatMap((f) => parseUses(git("show", `${ref}:${f}`), f));
}

export function readSteps(root) {
  const files = [...new Set(readUses(root).map((u) => u.file))];
  return files.flatMap((f) => parseSteps(readFileSync(path.join(root, f), "utf8"), f));
}
export function loadManifests(root) {
  const p = path.join(root, MANIFESTS);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")).actions : {};
}

// ---- networked helpers (read-only; never in npm test) ----
const curl = (url) => execFileSync("curl", ["-fsSL", "--retry", "3", url], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
export function fetchManifest(action, sha, version) {
  const repo = action.split("/").slice(0, 2).join("/"), sub = action.split("/").slice(2).join("/");
  for (const name of ["action.yml", "action.yaml"]) {
    const url = `https://raw.githubusercontent.com/${repo}/${sha}/${sub ? sub + "/" : ""}${name}`;
    try { return { version, ...parseActionYml(curl(url)), source: url }; } catch { /* try the other name */ }
  }
  throw new Error(`no action.yml for ${action}@${sha}`);
}
export function latestRelease(lsText) {
  const v = lsText.split("\n").map((l) => l.split("\t")[1]?.replace("refs/tags/", "")).filter((t) => /^v\d+\.\d+\.\d+$/.test(t || ""));
  return v.sort((a, b) => { const x = a.slice(1).split(".").map(Number), y = b.slice(1).split(".").map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; }).at(-1) ?? null;
}
export function pendingFromTags(uses, lsRemote) {
  const out = [], byAction = new Map();
  for (const u of uses) { const c = classify(u); if (c.kind === "action" && u.comment) { if (!byAction.has(c.action)) byAction.set(c.action, { repo: c.repo, majors: new Set() }); byAction.get(c.action).majors.add(major(u.comment)); } }
  for (const [action, { repo, majors }] of byAction) {
    const latest = latestRelease(lsRemote(repo));
    for (const m of majors) if (latest && major(latest) !== m) out.push({ action, pinned: m, latest, unit: unitOf(action) });
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] : null; };
  let steps = readSteps(root);
  const file = path.join(root, MANIFESTS);
  const doc = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { schema: 1, actions: {} };
  if (argv.includes("--record")) {
    let n = 0;
    for (const s of steps) {
      const c = classify(s);
      const key = `${c.action}@${c.rev}`;
      if (c.kind !== "action" || !c.pinned || doc.actions[key]) continue;
      doc.actions[key] = fetchManifest(c.action, c.rev, s.comment);
      n++;
    }
    doc.actions = Object.fromEntries(Object.entries(doc.actions).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(file, JSON.stringify(doc, null, 1) + "\n");
    console.log(`recorded ${n} action manifest(s) in ${MANIFESTS}`);
  }
  let manifests = doc.actions;
  if (argv.includes("--preview")) {
    const i = argv.indexOf("--preview"), [action, sha, version] = argv.slice(i + 1, i + 4);
    manifests = { ...manifests, [`${action}@${sha}`]: fetchManifest(action, sha, version) };
    steps = steps.map((s) => (classify(s).action === action ? { ...s, ref: `${action}@${sha}`, comment: version } : s));
    console.log(`preview: every ${action} pin moved to ${sha.slice(0, 7)} (${version}), runs.using ${manifests[`${action}@${sha}`].using}`);
  }
  const { problems, notes } = checkCompat(steps, manifests, argv.includes("--preview") ? Object.fromEntries(Object.entries(PENDING_MAJORS).filter(([k]) => !k.startsWith(argv[argv.indexOf("--preview") + 1] + " "))) : PENDING_MAJORS);
  for (const p of problems) console.log(p.message);
  const grouped = new Map();
  for (const n of notes) { const k = n.key || n.message; if (!grouped.has(k)) grouped.set(k, []); grouped.get(k).push(n.message.split(": ")[0]); }
  for (const [k, at] of grouped) console.log(`note: pending major ${k} on an old runtime at ${at.join(", ")} (${PENDING_MAJORS[k] ?? ""})`);
  let bad = problems.length;
  const base = arg("--base");
  if (base) {
    let iso;
    try { iso = isolation(readUsesAt(base, root), readUses(root)); } catch (e) { console.error(`action-compat: cannot read ${base} (${e.message.split("\n")[0]})`); process.exit(2); }
    for (const c of iso.changed) {
      console.log(`\nMajor update: ${c.unit}: ${c.was.join(", ") || "(none)"} -> ${c.now.join(", ")}`);
      console.log("Show on this PR's runs:");
      for (const p of c.probes) console.log(`  - ${PROBES[p]}`);
    }
    if (!iso.ok) { console.log(`::error title=action major updates::${iso.changed.length} units change major in one change (${iso.changed.map((c) => c.unit).join(", ")}); update each in its own PR (docs/action-updates.md)`); bad++; }
    else if (!iso.changed.length) console.log(`no action major changes against ${base}`);
  }
  if (argv.includes("--pending")) {
    const lsr = (repo) => execFileSync("git", ["ls-remote", "--tags", `https://github.com/${repo}`], { encoding: "utf8" });
    for (const p of pendingFromTags(readUses(root), lsr)) console.log(`pending major: ${p.action} ${p.pinned} -> ${p.latest} (unit ${p.unit})`);
  }
  console.log(bad ? `\naction compatibility: ${bad} problem(s)` : `action compatibility: ${steps.length} references fit their recorded releases`);
  process.exitCode = bad ? 1 : 0;
}
