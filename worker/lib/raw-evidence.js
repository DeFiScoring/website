// Where ingestion stores a source's raw response before any row cites it
// (#162, #196).
//
// The evidence store of evidence-runtime.js is { bucket, manifest }. Writing
// through it checks the body for credentials, records a manifest row and
// verifies bytes that are already there. A plain { put(key, text) } is accepted
// for recorded fixtures only: it does none of that.
import { putObject, OBJECT_STATE } from "./evidence-store.js";
import { licenceClassOf } from "./licence-class.js";

const isStore = (e) => typeof e?.bucket?.put === "function" && typeof e?.manifest?.insertIfAbsent === "function";

export const evidenceUsable = (e) => isStore(e) || typeof e?.put === "function";

/** The store refused this body for good (a credential, an expired hash): reading storage again cannot help. */
export class EvidenceRefused extends Error {
  constructor(reason) { super(`raw evidence refused: ${reason}`); this.name = "EvidenceRefused"; this.refused = `evidence_${reason}`; }
}

/**
 * Store one response of `src`. res: { text, hash, locator } from callSource().
 * Returns the object key for the row's evidence_locator. Throws EvidenceRefused,
 * or an Error when storage failed (the caller retries the page).
 */
export async function storeRawResponse(evidence, src, { sub_kind, res, now }) {
  if (!isStore(evidence)) {
    const key = `market/${src.source_id}/${res.hash}.json`;
    await evidence.put(key, res.text);
    return key;
  }
  // The locator is already credential-free: "GET host/path?query".
  const [method, rest] = [res.locator.slice(0, res.locator.indexOf(" ")), res.locator.slice(res.locator.indexOf(" ") + 1)];
  const r = await putObject(evidence, {
    cls: "evidence", body: res.text, request: { method, url: `https://${rest}` }, response_status: 200,
    envelope: { evidence_type: "market_feed", sub_kind, source_id: src.source_id, licence_id: src.licence_id || "unregistered", licence_class: licenceClassOf(src.licence_class) },
  }, { now });
  if (r.state === OBJECT_STATE.REJECTED) throw new EvidenceRefused(r.reason);
  if (r.state !== OBJECT_STATE.STORED && r.state !== OBJECT_STATE.DUPLICATE) throw new Error(`raw evidence not stored: ${r.reason}`);
  if (r.ref !== `sha256:${res.hash}`) throw new Error("raw evidence not stored: hash_differs");
  return r.key;
}

const CITING = Object.freeze({ price_observations: "evidence_hash", supply_observations: "evidence_hash" });

/**
 * The release check of #196: how many market rows cite evidence that has a
 * manifest row. { [table]: { rows, without_manifest } }, and ok only when every
 * row has one. An empty table is reported as 0 rows, not as covered.
 */
export async function evidenceCoverage(db) {
  const tables = {};
  for (const [t, col] of Object.entries(CITING)) {
    const r = await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(m.ref IS NULL), 0) AS missing FROM ${t} o LEFT JOIN evidence_objects m ON m.ref = 'sha256:' || o.${col}`).first();
    tables[t] = { rows: Number(r.n), without_manifest: Number(r.missing) };
  }
  const all = Object.values(tables), rows = all.reduce((n, x) => n + x.rows, 0);
  return { state: rows === 0 ? "no_rows" : all.every((x) => x.without_manifest === 0) ? "complete" : "incomplete", rows, tables };
}
