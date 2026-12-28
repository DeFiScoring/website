// Retrieval over signed, admitted knowledge at one revision (INT-036, #1104).
//
// The corpus is the live records of a release generation the INT-028 client
// holds and verifies (signature, expiry, every object digest), minus what the
// INT-029 notice applied now revokes, dependents included. Nothing here
// decides what is admitted, signed or revoked: it only asks those modules,
// again for every search.
//
// A record names a passage: text, path, commit, line_start, line_end. It is
// searched only when the lines at that place in the queried commit are the
// passage. So an edited, moved or deleted passage drops out by itself, and
// each hit cites file, lines, commit, blob and digest of the queried commit,
// which verifyCitation() checks like any other hit.

import { sha256 } from "./index.mjs";
import { createRetriever } from "./retrieve.mjs";
import { filterRecords } from "../lib/revocation.mjs";
import { citedLinesHoldAt } from "../lib/context.js";

const sameRelease = (a, b) => a.generation === b.generation && a.manifest_sha256 === b.manifest_sha256;

/** The record's passage as a chunk of the queried commit, or null when it does not hold there. */
function passageAt({ record, digest }, index, snapshot, holds) {
  const { text, path, line_start: from, line_end: to, eval_holdout } = record.data;
  if (typeof text !== "string" || typeof path !== "string" || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) return { excluded: "no_passage" };
  const file = Object.hasOwn(index.files, path) ? index.files[path] : null;
  const lines = file ? snapshot.read(path)?.split("\n") : null;
  if (!lines || to > lines.length || snapshot.blob(path) !== file.blob || !holds({ text, provenance: record.data })) return { excluded: "revision" };
  const body = lines.slice(from - 1, to).join("\n"); // the file's own bytes: line endings may differ from the record's
  return {
    chunk: {
      id: record.record_id, record_id: record.record_id, title: record.title, ref: digest, admission: { ...record.provenance },
      path, start_line: from, end_line: to, commit: index.commit, blob: file.blob, digest: sha256(body), text: body,
      symbol: file.symbols.find((s) => s.kind !== "heading" && s.line >= from && s.line <= to)?.name ?? null,
      ...(eval_holdout === undefined ? {} : { eval_holdout }),
    },
  };
}

/**
 * searchReleased(query, {
 *   client            the INT-028 sync client, created with revocationHooks
 *   index, snapshot   the code index and the pinned snapshot of the same commit
 *   rights            (record_id, "rag", at) -> { permitted }; default deny
 *   release           { generation, manifest_sha256 } to ask an earlier release the
 *                     client still holds; default: the active one
 *   commit, k, modes, at, embedder, heldout   as for createRetriever and search
 * })
 * -> { ok: true, ...result, release, excluded } or { ok: false, reason }.
 * The same query, commit and release give the same bytes later, except that a
 * record revoked since is gone. An expired release, or a stale notice, gives
 * no answer at all.
 */
export async function searchReleased(query, { client, index, snapshot, release = null, commit, k, modes, at, embedder, rights, heldout }) {
  if (snapshot.commit !== index.commit || commit !== index.commit) throw new Error("revision_mismatch");
  const no = (reason) => ({ ok: false, reason });
  const held = () => { const l = client.loadState(); return l.ok ? [l.state.active, ...l.state.retained].filter(Boolean) : []; };
  // Without an active release contextGeneration() below says why there is none.
  const ref = release ? held().find((g) => sameRelease(g, release)) : held()[0];
  if (release && !ref) return no("release_not_held");
  const gen = ref ? await client.openGeneration(ref) : null;
  // Asked after the release was read: it refuses a stale notice, an expired release or a changed
  // file, and lists every revocation applied by now. A generation revoked meanwhile is no longer held.
  const now = await client.contextGeneration();
  if (!now.ok) return no(now.reason);
  if (!gen?.ok) return no(gen?.reason ?? "release_not_held");
  if (!held().some((g) => sameRelease(g, ref))) return no("release_not_held");
  const refs = new Set(now.generation.revocations);
  const all = [...gen.records.values()], live = filterRecords(all, { ids: refs, digests: refs });

  const excluded = { no_passage: 0, revision: 0, revoked: all.length - live.length };
  const holds = citedLinesHoldAt(snapshot), corpus = [];
  for (const r of live.sort((a, b) => (a.record.record_id < b.record.record_id ? -1 : 1))) {
    const p = passageAt(r, index, snapshot, holds);
    if (p.chunk) corpus.push(p.chunk); else excluded[p.excluded]++;
  }
  const retriever = createRetriever({ index, corpus, rights, heldout, at, ...(embedder ? { embedder } : {}), revoked: (c) => refs.has(c.record_id) || refs.has(c.ref) });
  const found = retriever.search(query, { commit, k, ...(modes ? { modes } : {}), ...(at ? { at } : {}) });
  return { ok: true, ...found, release: { generation: ref.generation, manifest_sha256: ref.manifest_sha256 }, excluded: { ...excluded, rights: retriever.excluded.rights, heldout: retriever.excluded.heldout } };
}
