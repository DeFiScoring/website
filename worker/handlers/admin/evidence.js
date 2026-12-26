/* DeFiScoring – Admin: evidence hash lookup (read-only) (#196)
 *
 *   GET /api/admin/evidence/<ref>[?verify=1]      ref = sha256:<64 hex>
 *   GET /api/admin/evidence?ref=<ref>[&verify=1]
 *
 * Returns the evidence_objects manifest row for a content hash (source,
 * licence, times, size, state, tombstone) and its public availability.
 * With verify=1 and a bucket bound, the stored bytes are re-hashed and the
 * read state is reported (ok, tampered, missing, expired); for a replay/
 * manifest every member is re-verified too, and a rank snapshot's copy is
 * rebuilt from its own input. The response never contains the
 * stored bytes, whatever the licence class: licence-restricted raw data is
 * not redistributable, and an admin lookup is metadata only.
 *
 * Read-only: no write, expiry or audit mutation happens here. The route line
 * in worker/index.js is requested from S03 (#200); until then the handler is
 * exercised directly by test/admin-evidence.mjs.
 */

import { requirePermission } from "../../lib/admin.js";
import { readObject, publicReference, verifyReplayManifest } from "../../lib/evidence-store.js";
import { verifySnapshotArchive, SNAPSHOT_EVIDENCE_TYPE } from "../../lib/snapshot-archive.js";
import { createD1EvidenceManifest, evidenceStoreFromEnv } from "../../lib/evidence-runtime.js";

const REF_RE = /^sha256:[0-9a-f]{64}$/;
const ROW_FIELDS = [
  "ref", "key", "cls", "size", "state", "request_identity", "response_status",
  "evidence_type", "sub_kind", "source_id", "licence_id", "licence_class",
  "observed_at", "ingested_at", "tombstone_rule", "tombstone_reason", "expired_at",
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export function evidenceRefFromUrl(url) {
  const q = url.searchParams.get("ref");
  if (q) return q;
  const m = url.pathname.match(/^\/api\/admin\/evidence\/([^/]+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

export async function handleAdminEvidence(request, env, url) {
  if (request.method !== "GET") return json({ success: false, error: "method_not_allowed" }, 405);
  const auth = await requirePermission(request, env, "registry.read");
  if (auth instanceof Response) return auth;
  const ref = evidenceRefFromUrl(url);
  if (!ref || !REF_RE.test(ref)) return json({ success: false, error: "bad_ref", expected: "sha256:<64 lowercase hex>" }, 400);
  if (!env.HEALTH_DB) return json({ success: false, error: "manifest_unavailable" }, 503);

  const manifest = createD1EvidenceManifest(env.HEALTH_DB);
  const row = await manifest.get(ref);
  if (!row) return json({ success: false, error: "not_found", ref }, 404);
  const object = Object.fromEntries(ROW_FIELDS.map((f) => [f, row[f] ?? null]));
  const reference = await publicReference({ manifest }, ref);

  let verification = null;
  if (url.searchParams.get("verify") === "1") {
    const store = evidenceStoreFromEnv(env);
    if (!store) verification = { state: "unavailable", reason: "no_evidence_bucket" };
    else {
      const r = await readObject(store, ref);
      verification = { state: r.state }; // r.bytes is deliberately dropped
      if (r.state === "ok" && row.cls === "replay" && row.evidence_type === SNAPSHOT_EVIDENCE_TYPE) {
        // A rank snapshot's copy (#165): rebuilt from its own input and compared.
        const v = await verifySnapshotArchive(store, ref);
        verification.snapshot = { ok: v.ok, content_hash: v.content_hash ?? null, reason: v.reason ?? null };
      } else if (r.state === "ok" && row.cls === "replay") {
        const v = await verifyReplayManifest(store, ref);
        verification.replay = { ok: v.ok, state: v.state, id: v.id ?? null, count: v.count ?? null, objects_hash: v.objects_hash ?? null, problems: v.problems };
      }
    }
  }
  return json({ success: true, object, availability: reference.availability, verification });
}
