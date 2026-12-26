#!/usr/bin/env node
// Local code index command (INT-035, #1103). Lists the commit with INT-031's
// pinnedSnapshot, so its exclusion policy (secrets, held-out, generated files)
// applies, and parses with INT-032's structuralExtractor. Reads a local clone
// with git plumbing only; writes only under --store, which must be outside the clone.
//
//   node tools/intel/code/cli.mjs index --store DIR [--repo .] [--rev HEAD]
//        [--include tools/intel/,worker/] [--verify-clean]
//   node tools/intel/code/cli.mjs show  --store DIR [--commit C]
//   node tools/intel/code/cli.mjs symbol --store DIR NAME
//   node tools/intel/code/cli.mjs map --store DIR --artifact ci-intel.jsonl
//        [--repo .] [--include test/,worker/] [--suites none] [--out map.json]
//
// `index` updates incrementally from the store's CURRENT revision when there
// is one (a full build otherwise) and publishes the result atomically.
// --verify-clean also builds from scratch and fails unless the digests match.

import fs from "node:fs";
import path from "node:path";
import { git, gitChangedPaths } from "./snapshot.mjs";
import { compilePolicy, DEFAULT_POLICY, pinnedSnapshot } from "./repo-index.mjs";
import { structuralExtractor } from "./graph.mjs";
import { build, update, digest, findSymbol } from "./index.mjs";
import { openStore } from "./store.mjs";
import { validateArtifact } from "../ci/schema.mjs";
import { mapTests, suiteMetaFromRepo, requirementsFromInterfaces } from "./test-map.mjs";

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith("--")) { const k = a.slice(2); o[k] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true; } else o._.push(a); }
  return o;
}

export function main(argv, { out = (s) => process.stdout.write(s + "\n") } = {}) {
  const o = args(argv);
  const cmd = o._[0];
  if (!o.store) throw new Error("--store is required");
  const repo = path.resolve(o.repo || ".");
  const storeDir = path.resolve(o.store);
  if ((storeDir + path.sep).startsWith(repo + path.sep)) throw new Error("store_inside_repository");
  const store = openStore(storeDir);
  if (cmd === "index") {
    const snap = pinnedSnapshot(repo, o.rev || "HEAD", { include: includes(o.include) });
    const prev = usable(() => store.load());
    const idx = prev ? update(prev, snap, opt) : build(snap, opt);
    const res = { commit: idx.commit, digest: digest(idx), files: Object.keys(idx.files).length, edges: idx.edges.length, mode: prev ? (idx.delta.full_rebuild ? "full_rebuild" : "incremental") : "build" };
    if (prev) {
      const d = idx.delta;
      Object.assign(res, { parent: prev.commit, added: d.added.length, changed: d.changed.length, deleted: d.deleted.length, reresolved: d.reresolved.length, affected: d.affected.length });
      // After a full rebuild the scope or policy may differ too, so git's list is no check.
      if (prev.commit !== idx.commit && !d.full_rebuild) {
        // An edited file can enter or leave the index (binary, oversize, a
        // credential format), so the sets of paths are compared, not the lists.
        const g = gitChangedPaths(repo, prev.commit, idx.commit);
        const indexed = (p) => Object.hasOwn(idx.files, p) || Object.hasOwn(prev.files, p);
        res.git_agrees = eqList([...g.added, ...g.modified, ...g.deleted].filter(indexed).sort(), [...d.added, ...d.changed, ...d.deleted].sort());
      }
    }
    if (o["verify-clean"]) { res.clean_digest = digest(build(snap, opt)); res.equal_to_clean = res.clean_digest === res.digest; }
    store.publish(idx);
    out(JSON.stringify(res));
    return res.equal_to_clean === false || res.git_agrees === false ? 1 : 0;
  }
  if (cmd === "show") { const idx = store.load(o.commit || null); out(JSON.stringify(idx ? { commit: idx.commit, digest: digest(idx), files: Object.keys(idx.files).length, edges: idx.edges.length, extractor: idx.extractor } : null)); return idx ? 0 : 1; }
  if (cmd === "symbol") { const idx = usable(() => store.load()); if (!idx && store.current()) throw new Error("index_policy_outdated"); out(JSON.stringify(idx ? findSymbol(idx, o._[1]).map(({ path, name, kind, line, end_line, commit }) => ({ path, name, kind, line, end_line, commit })) : [])); return 0; }
  if (cmd === "map") {
    // INT-034 (#1102): map an INT-007 artifact's assertions at its own commit.
    const text = fs.readFileSync(path.resolve(o.artifact), "utf8");
    const v = validateArtifact(text);
    if (!v.ok) throw new Error("invalid_artifact");
    const records = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const commit = records.find((r) => r.schema.startsWith("ci-intel/provenance/"))?.commit;
    let index = usable(() => store.load(commit));
    if (!index) { index = build(pinnedSnapshot(repo, commit, { include: includes(o.include, "test/,worker/,tools/") }), opt); store.publish(index); }
    const show = (p) => { try { return git(repo, ["show", `${commit}:${p}`]).toString("utf8"); } catch { return null; } };
    let suites = {};
    if (o.suites !== "none") { const run = show("test/run.mjs"), man = show("test/manifest.json"); if (run && man) suites = suiteMetaFromRepo({ runText: run, manifest: JSON.parse(man) }); }
    const ifc = show("tools/intel/contracts/interfaces.v1.json");
    const requirements = ifc ? requirementsFromInterfaces(JSON.parse(ifc)) : { ids: null, aliases: {} };
    const map = mapTests({ index, records, suites, requirements });
    if (o.out) fs.writeFileSync(path.resolve(o.out), JSON.stringify(map, null, 1) + "\n");
    out(JSON.stringify({ commit: map.commit, coverage: map.coverage, summary: map.summary }));
    return 0;
  }
  throw new Error("unknown command");
}
// An index chosen under another exclusion policy may hold a file that is excluded
// now, so it is built again and never served. One that no longer validates for
// the same reason (a path held out since) counts as absent; damage still fails.
const current = (idx) => idx.policy_sha256 === compilePolicy(DEFAULT_POLICY).ref.sha256;
const usable = (load) => {
  let idx;
  try { idx = load(); } catch (e) { if (/^invalid_index:(?:policy$|heldout:)/.test(e.message)) return null; throw e; }
  return idx && current(idx) ? idx : null;
};
const opt = { extractor: structuralExtractor };
const includes = (list, fallback = "") => { const l = String(list || fallback).split(",").filter(Boolean); return l.length ? l : [""]; };
const eqList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error("code-index: " + e.message); process.exit(2); }
}
