#!/usr/bin/env node
// Local code index command (INT-035, #1103). Reads a local clone with git
// plumbing only; writes only under --store, which must be outside the clone.
//
//   node tools/intel/code/cli.mjs index --store DIR [--repo .] [--rev HEAD]
//        [--include tools/intel/,worker/] [--verify-clean]
//   node tools/intel/code/cli.mjs show  --store DIR [--commit C]
//   node tools/intel/code/cli.mjs symbol --store DIR NAME
//
// `index` updates incrementally from the store's CURRENT revision when there
// is one (a full build otherwise) and publishes the result atomically.
// --verify-clean also builds from scratch and fails unless the digests match.

import fs from "node:fs";
import path from "node:path";
import { gitSnapshot, makeScope, gitChangedPaths } from "./snapshot.mjs";
import { build, update, digest, findSymbol } from "./index.mjs";
import { openStore } from "./store.mjs";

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
    const scope = makeScope({ include: String(o.include || "").split(",").filter(Boolean).length ? String(o.include).split(",").filter(Boolean) : [""] });
    const snap = gitSnapshot(repo, o.rev || "HEAD", scope);
    const prev = store.load();
    const idx = prev ? update(prev, snap) : build(snap);
    const res = { commit: idx.commit, digest: digest(idx), files: Object.keys(idx.files).length, edges: idx.edges.length, mode: prev ? (idx.delta.full_rebuild ? "full_rebuild" : "incremental") : "build" };
    if (prev) {
      const d = idx.delta;
      Object.assign(res, { parent: prev.commit, added: d.added.length, changed: d.changed.length, deleted: d.deleted.length, reresolved: d.reresolved.length, affected: d.affected.length });
      if (prev.commit !== idx.commit) {
        const g = gitChangedPaths(repo, prev.commit, idx.commit);
        const inScope = (l) => l.filter((p) => scope.accepts(p));
        res.git_agrees = eqList(inScope(g.added).filter((p) => idx.files[p]), d.added) && eqList(inScope(g.deleted).filter((p) => prev.files[p]), d.deleted) && eqList(inScope(g.modified).filter((p) => idx.files[p] && prev.files[p]), d.changed);
      }
    }
    if (o["verify-clean"]) { res.clean_digest = digest(build(snap)); res.equal_to_clean = res.clean_digest === res.digest; }
    store.publish(idx);
    out(JSON.stringify(res));
    return res.equal_to_clean === false || res.git_agrees === false ? 1 : 0;
  }
  if (cmd === "show") { const idx = store.load(o.commit || null); out(JSON.stringify(idx ? { commit: idx.commit, digest: digest(idx), files: Object.keys(idx.files).length, edges: idx.edges.length, extractor: idx.extractor } : null)); return idx ? 0 : 1; }
  if (cmd === "symbol") { const idx = store.load(); out(JSON.stringify(idx ? findSymbol(idx, o._[1]).map(({ path, name, kind, line, end_line, commit }) => ({ path, name, kind, line, end_line, commit })) : [])); return 0; }
  throw new Error("unknown command");
}
const eqList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error("code-index: " + e.message); process.exit(2); }
}
