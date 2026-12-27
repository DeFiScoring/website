// tools/intel/lib/register-crosswalk.mjs: Master Register rows -> crosswalk
// identities (INT-021 #1089, INT-022 #1090).
//
// Internal engineering-intelligence system only. The importer (register.mjs)
// reconciles rows by the id a person typed into a sheet. This module gives each
// imported row a canonical identity in the crosswalk, so that:
//   - the same row in a later export keeps its identity, and a change is a new revision;
//   - two rows with the same content under different ids become a candidate for
//     a reviewer. Nothing is merged here, and a merge can be split again;
//   - usage rights and admission can refer to a row by its canonical id.
//
// Register text is data. The "Rights / restrictions" column grants nothing: a
// row has no usage right until a rights steward records one (INT-023).
//
// Pure: works on a plan from planImport() and an in-memory crosswalk store.

import { ingest, pending, resolve, canonicalJson, sha256Hex } from "./crosswalk.js";

export const REGISTER_AGENT = "master-register";
export const rowUri = (registerId, sheet, id) => `register://${registerId}/${encodeURIComponent(sheet)}/${encodeURIComponent(id)}`;

/** The digest that finds copies: the row without its id and blank cells. A row with nothing else keeps its id, so empty rows are not copies of each other. `idHeader` is the id column's heading in this export, which may differ from the contract's in case or punctuation. */
export function rowDigest(spec, row, idHeader = spec.id_column) {
  const cells = Object.entries(row.data).map(([k, v]) => [k, v.trim()]).filter(([k, v]) => v && k !== idHeader);
  return "sha256:" + sha256Hex(canonicalJson(cells.length ? Object.fromEntries(cells) : { [spec.id_column]: row.id }));
}

/**
 * plan: planImport() result; manifest: the verified bundle's manifest; contract: master-register.v2.
 * Returns { ok: true, linked, results, not_linked, duplicates } or { ok: false, reason }.
 */
export function linkRegister(store, { plan, manifest, contract }) {
  if (!plan || !manifest || !contract?.crosswalk) return { ok: false, reason: "malformed-input" };
  if (plan.refused) return { ok: false, reason: "snapshot-refused" };
  const at = Date.parse(manifest.exported_at);
  if (manifest.register_id !== contract.register_id || !Number.isFinite(at)) return { ok: false, reason: "malformed-input" };
  const observed_at = new Date(at).toISOString();
  const results = {}, not_linked = [];
  let linked = 0;
  for (const s of plan.sheets) {
    const spec = Object.hasOwn(contract.sheets, s.name) ? contract.sheets[s.name] : null;
    const kind = spec && contract.crosswalk.kinds[s.name];
    if (s.status !== "imported" || !kind) { not_linked.push({ sheet: s.name, id: null, reason: "sheet-not-imported" }); continue; }
    for (const id of [...s.rejectedIds].sort()) not_linked.push({ sheet: s.name, id, reason: "row-rejected" });
    for (const row of s.accepted) {
      const content_digest = rowDigest(spec, row, s.idHeader);
      const r = ingest(store, { kind, agent_id: REGISTER_AGENT, agent_ref: refOf(s.name, row.id), source: { system: contract.register_id, uri: rowUri(contract.register_id, s.name, row.id) },
        source_revision: revisionOf(store, kind, contract.register_id, rowUri(contract.register_id, s.name, row.id), content_digest, observed_at), content_digest, observed_at });
      if (!r.ok) { not_linked.push({ sheet: s.name, id: row.id, reason: r.rejection.code }); continue; }
      linked++;
      results[r.result] = (results[r.result] ?? 0) + 1;
    }
  }
  return { ok: true, linked, results, not_linked, duplicates: registerDuplicates(store, contract.register_id) };
}

/**
 * The register has no revision per row. The content is the revision, so an unchanged row in a
 * later export adds nothing. A row that goes back to what it said earlier is a new revision,
 * named by its content and the export's time, or the crosswalk would still show the text before it.
 */
function revisionOf(store, kind, system, uri, digest, at) {
  const r = resolve(store, { kind, system, uri });
  const revisions = r.status === "resolved" ? store.canonicals.get(r.chain[0]).revisions : [];
  const known = revisions.findLast((x) => x.content_digest === digest);
  if (!known) return digest;
  const latest = revisions.reduce((a, b) => (Date.parse(b.observed_at) >= Date.parse(a.observed_at) ? b : a));
  return latest === known || Date.parse(at) <= Date.parse(latest.observed_at) ? known.source_revision : `${digest}@${at}`;
}

/** Names over 200 characters or with control characters are not valid agent refs, so those use a digest of the name. */
function refOf(sheet, id) {
  const ref = `${sheet}/${id}`;
  return ref.length <= 200 && !/[\u0000-\u001f]/.test(ref) ? ref : `row:${sha256Hex(ref)}`;
}

/** Pending questions that involve a register row, with the sheet and id a reviewer can look up. */
export function registerDuplicates(store, registerId) {
  const prefix = `register://${registerId}/`;
  const side = (id) => {
    const src = store.canonicals.get(id).source;
    if (src.system !== registerId || !src.uri.startsWith(prefix)) return { canonical_id: id, system: src.system, uri: src.uri };
    const [sheet, row] = src.uri.slice(prefix.length).split("/").map(decodeURIComponent);
    return { canonical_id: id, sheet, id: row };
  };
  return pending(store).filter((c) => [c.a, c.b].some((x) => store.canonicals.get(x)?.source.system === registerId))
    .map((c) => ({ candidate_id: c.candidate_id, reason: c.reason, a: side(c.a), b: side(c.b) }));
}

/** The canonical identity of one register row, following reviewed merges. */
export const rowIdentity = (store, contract, sheet, id) => resolve(store, { kind: contract.crosswalk.kinds[sheet], system: contract.register_id, uri: rowUri(contract.register_id, sheet, id) });
