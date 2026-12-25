// Repository facts for the comprehension specialist (INT-055, #1123).
//
// Turns the INT-032 code graph of one pinned snapshot into the records that
// comprehendRepository() reads: where a symbol is defined, which files import a
// path directly, and which files a component imports from outside itself. Each
// record quotes the source lines that show the fact, at the snapshot's commit.
//
// Records are candidates. This module admits nothing: INT-025 admission and an
// INT-027 release decide what a specialist may read. JavaScript only; computed
// imports and other languages give no fact, so a missing dependent is not
// proof that there is none.

import { buildGraph, validateGraph } from "./graph.mjs";
import { sha256 } from "./index.mjs";
import { isHeldoutPath } from "../lib/heldout-policy.js";

export const FACTS_VERSION = "intel-repository-facts/1";
const COMMIT = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * snapshot     an INT-031 pinned snapshot (or one with the same interface)
 * repository   "owner/name"
 * components   { [component id]: path prefix ending in "/" }
 * max_lines    longest excerpt; a longer definition is quoted from its first line
 */
export function repositoryFacts(snapshot, { repository, graph = buildGraph(snapshot), components = {}, max_lines = 24 } = {}) {
  if (typeof repository !== "string" || !REPOSITORY.test(repository)) throw new Error("bad_repository");
  if (!COMMIT.test(snapshot.commit)) throw new Error("bad_commit");
  if (validateGraph(graph).length || graph.commit !== snapshot.commit) throw new Error("bad_graph");
  if (!Number.isSafeInteger(max_lines) || max_lines < 1) throw new Error("bad_max_lines");
  if (Object.values(components).some((prefix) => typeof prefix !== "string" || !prefix.endsWith("/"))) throw new Error("bad_component");

  const records = new Map();
  const lines = new Map();
  const add = (kind, subject, relation, target_path, path, from, to) => {
    if (!lines.has(path)) lines.set(path, snapshot.read(path).split(/\r?\n/));
    const line_end = Math.min(to, from + max_lines - 1);
    const text = lines.get(path).slice(from - 1, line_end).join("\n");
    const fact = { kind, subject, relation, target_path };
    const record_id = `fact:${sha256(JSON.stringify([repository, snapshot.commit, fact, path, from])).slice(0, 32)}`;
    records.set(record_id, {
      record_id, digest: `sha256:${sha256(text)}`, text, class: "ci-internal", state: "candidate",
      provenance: { repository, commit: snapshot.commit, path, line_start: from, line_end },
      repository_fact: fact,
    });
  };

  for (const [path, file] of Object.entries(graph.files)) {
    if (file.language !== "js" || isHeldoutPath(path)) continue;
    for (const s of file.symbols) add("symbol", s.name, "definition", path, path, s.start.line, s.end.line);
    const seen = new Set();
    for (const i of file.imports) {
      if (i.target.status !== "file" || seen.has(i.target.path)) continue;
      const to = i.target.path;
      if (to === path || isHeldoutPath(to)) continue;
      seen.add(to);
      add("change-impact", to, "direct-dependent", path, path, i.start.line, i.end.line);
      for (const [id, prefix] of Object.entries(components)) {
        if (path.startsWith(prefix) && !to.startsWith(prefix)) add("architecture", id, "dependency", to, path, i.start.line, i.end.line);
      }
    }
  }
  return {
    version: FACTS_VERSION, admission: "candidate", repository, commit: snapshot.commit, graph_sha256: graph.graph_sha256,
    records: [...records.values()].sort((a, b) => cmp(a.record_id, b.record_id)),
  };
}
