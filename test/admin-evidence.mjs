/* Admin evidence hash lookup (#196 scope 5): worker/handlers/admin/evidence.js
 * called directly (the route line in worker/index.js is an S03 request).
 * Real migrations (test/d1.mjs), the D1 manifest adapter and a fake R2
 * bucket. Checks: admin-only, metadata never bytes (open or licence
 * restricted), verify states, replay-manifest verification, read-only.
 * Synthetic data; offline.
 */
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import { findOrCreateUser, createSession, signSessionToken, buildSessionCookie } from "../worker/lib/auth.js";
import { handleAdminEvidence, evidenceRefFromUrl } from "../worker/handlers/admin/evidence.js";
import { putObject, expire, freezeReplayManifest } from "../worker/lib/evidence-store.js";
import { evidenceStoreFromEnv, EVIDENCE_BUCKET_BINDING } from "../worker/lib/evidence-runtime.js";
import { archiveSnapshot } from "../worker/lib/snapshot-archive.js";
import { buildSnapshot } from "../worker/lib/rank-snapshot.js";
import { createFakeR2 } from "./lib/fake-r2.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NOW = "2026-11-30T12:00:00Z";
const ENV = {
  evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed",
  licence_id: "synthetic-v1", licence_class: "synthetic", observed_at: "2026-11-30T11:59:00Z",
};
const OPEN_BODY = '{"asset":"synthetic-usd","price_usd":"1.0002","marker":"OPEN-BYTES-MARKER"}';
const RESTRICTED_BODY = '{"asset":"synthetic-usd","price_usd":"1.0002","marker":"RESTRICTED-BYTES-MARKER"}';

const db = new D1("./migrations");
const r2 = createFakeR2();
const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", [EVIDENCE_BUCKET_BINDING]: r2 };
const store = evidenceStoreFromEnv(env);

const open = await putObject(store, { body: OPEN_BODY, request: { url: "https://feed.synthetic.invalid/v1/price?asset=synthetic-usd", method: "GET" }, response_status: 200, envelope: ENV }, { now: NOW });
const restricted = await putObject(store, { body: RESTRICTED_BODY, envelope: { ...ENV, licence_class: "vendor_terms_restricted", licence_id: "vendor-x" } }, { now: NOW });
const gone = await putObject(store, { body: OPEN_BODY + " ", envelope: ENV }, { now: NOW });
await expire(store, gone.ref, { rule: "evidence_raw:retention", reason: "past retention (#193)", now: "2027-12-01T00:00:00Z" });
const replay = await freezeReplayManifest(store, { id: "admin-lookup-replay", evidence_refs: [open.ref, restricted.ref] }, { now: NOW });
// The immutable copy of a rank snapshot (#165), one pending asset.
const snapInput = { cohort_id: "fungible", snapshot_at: "2026-11-30T00:00:00.000Z", max_observation_age_s: 86400, policies: { inclusion: "test-1", source: "test-1", netting: "test-1" },
  crawl: { complete: true }, members: [{ subject_type: "asset", subject_id: "SNAPSHOT-BYTES-MARKER", decision: "pending" }] };
const snap = await archiveSnapshot(store, snapInput, await buildSnapshot(snapInput), { now: NOW });

const ORIGIN = "https://defiscoring.com";
const cookieFor = async (addr, admin) => {
  const user = await findOrCreateUser(env, addr);
  if (admin) await db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(user.id).run();
  const s = await createSession(env, { userId: user.id, walletAddress: addr });
  return buildSessionCookie(signSessionToken(s.id, env.SESSION_HMAC_KEY)).split(";")[0];
};
const call = async (cookie, path, { method = "GET", e = env } = {}) => {
  const url = new URL(ORIGIN + path);
  const res = await handleAdminEvidence(new Request(url, { method, headers: cookie ? { cookie } : {} }), e, url);
  const text = await res.text();
  return { status: res.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
const adminCookie = await cookieFor("0x" + "cd".repeat(20), true);
const userCookie = await cookieFor("0x" + "ab".repeat(20), false);
const countRows = async () => (await db.prepare("SELECT COUNT(*) AS n FROM evidence_objects").first()).n;
const rowsBefore = await countRows();
const putsBefore = [...r2.putCount.values()].reduce((a, b) => a + b, 0);

/* ---------- auth ---------- */
const anon = await call(null, `/api/admin/evidence/${open.ref}`);
check("signed out → 401", anon.status === 401, anon.status);
const user = await call(userCookie, `/api/admin/evidence/${open.ref}`);
check("signed in, not admin → 403 with no evidence metadata", user.status === 403 && !user.text.includes(open.ref) && !user.text.includes("synthetic_feed"), user);
check("non-GET → 405", (await call(adminCookie, `/api/admin/evidence/${open.ref}`, { method: "POST" })).status === 405);

/* ---------- lookup ---------- */
const a = await call(adminCookie, `/api/admin/evidence/${open.ref}`);
check("admin lookup by path → 200 with the manifest row metadata",
  a.status === 200 && a.body.object.ref === open.ref && a.body.object.source_id === "synthetic_feed" && a.body.object.cls === "evidence" &&
  a.body.object.size === OPEN_BODY.length && a.body.object.response_status === 200 && a.body.object.ingested_at === NOW && a.body.availability === "available", a.body);
const q = await call(adminCookie, `/api/admin/evidence?ref=${encodeURIComponent(open.ref)}`);
check("admin lookup by ?ref= gives the same answer", q.status === 200 && JSON.stringify(q.body) === JSON.stringify(a.body));
check("evidenceRefFromUrl decodes an encoded path segment", evidenceRefFromUrl(new URL(ORIGIN + "/api/admin/evidence/" + encodeURIComponent(open.ref))) === open.ref);
check("open-licence lookup never returns the stored bytes", !a.text.includes("OPEN-BYTES-MARKER") && !("bytes" in a.body));
const r = await call(adminCookie, `/api/admin/evidence/${restricted.ref}?verify=1`);
check("licence-restricted lookup: restricted_by_licence, metadata only, never the bytes (even with verify=1)",
  r.status === 200 && r.body.availability === "restricted_by_licence" && r.body.object.licence_class === "vendor_terms_restricted" &&
  r.body.verification.state === "ok" && !r.text.includes("RESTRICTED-BYTES-MARKER") && !r.text.includes("price_usd"), r.text);
const t = await call(adminCookie, `/api/admin/evidence/${gone.ref}?verify=1`);
check("expired object: tombstone rule, reason and time, availability expired, verify expired",
  t.status === 200 && t.body.object.state === "expired" && t.body.object.tombstone_rule === "evidence_raw:retention" &&
  t.body.object.tombstone_reason === "past retention (#193)" && t.body.object.expired_at === "2027-12-01T00:00:00Z" &&
  t.body.availability === "expired" && t.body.verification.state === "expired", t.body);
check("unknown ref → 404", (await call(adminCookie, `/api/admin/evidence/sha256:${"0".repeat(64)}`)).status === 404);
for (const bad of ["md5:abc", "sha256:" + "A".repeat(64), "sha256:" + "0".repeat(63)]) {
  check(`malformed ref ${bad.slice(0, 12)}… → 400`, (await call(adminCookie, `/api/admin/evidence?ref=${encodeURIComponent(bad)}`)).status === 400);
}
{
  let nodb;
  try { nodb = await call(adminCookie, `/api/admin/evidence/${open.ref}`, { e: { ...env, HEALTH_DB: undefined } }); } catch (e) { nodb = { status: "threw", text: String(e) }; }
  check("no D1 binding → refused (no session can be checked), nothing about the object leaked",
    nodb.status !== 200 && !String(nodb.text).includes("synthetic_feed"), nodb);
}

/* ---------- verification ---------- */
const v = await call(adminCookie, `/api/admin/evidence/${open.ref}?verify=1`);
check("verify=1 on intact bytes → ok", v.body.verification.state === "ok", v.body.verification);
const noBucket = await call(adminCookie, `/api/admin/evidence/${open.ref}?verify=1`, { e: { ...env, [EVIDENCE_BUCKET_BINDING]: undefined } });
check("verify=1 without a bucket binding → metadata still served, verification unavailable",
  noBucket.status === 200 && noBucket.body.verification.state === "unavailable" && noBucket.body.verification.reason === "no_evidence_bucket", noBucket.body);
const sv = await call(adminCookie, `/api/admin/evidence/${snap.ref}?verify=1`);
check("verify=1 on a rank snapshot's copy rebuilds it and names its content hash, never its rows",
  snap.ok && sv.body.verification.state === "ok" && sv.body.verification.snapshot.ok === true && sv.body.verification.snapshot.content_hash === sv.body.object.sub_kind
  && sv.body.verification.replay === undefined && sv.body.availability === "restricted_by_licence" && !sv.text.includes("SNAPSHOT-BYTES-MARKER"), [snap, sv.body]);
const rp = await call(adminCookie, `/api/admin/evidence/${replay.ref}?verify=1`);
check("replay manifest lookup: cls replay, member verification ok with id, count and objects_hash",
  rp.status === 200 && rp.body.object.cls === "replay" && rp.body.verification.replay.ok === true && rp.body.verification.replay.count === 2 &&
  rp.body.verification.replay.id === "admin-lookup-replay" && rp.body.verification.replay.objects_hash === replay.objects_hash, rp.body);
r2.tamper(open.key, (b) => { b[2] ^= 1; return b; });
const tv = await call(adminCookie, `/api/admin/evidence/${open.ref}?verify=1`);
check("verify=1 on altered bytes → tampered, and the altered bytes are not returned", tv.body.verification.state === "tampered" && !tv.text.includes("marker"), tv.body);
const rp2 = await call(adminCookie, `/api/admin/evidence/${replay.ref}?verify=1`);
check("replay manifest lookup reports the tampered member", rp2.body.verification.replay.ok === false && rp2.body.verification.replay.problems.some((p) => p.ref === open.ref && p.state === "tampered"), rp2.body);

/* ---------- read-only ---------- */
check("lookups wrote nothing: manifest row count and bucket put count unchanged",
  (await countRows()) === rowsBefore && [...r2.putCount.values()].reduce((x, y) => x + y, 0) === putsBefore);
{
  const src = fs.readFileSync(new URL("../worker/handlers/admin/evidence.js", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  check("handler source has no write path (no SQL write verb, putObject, expire, freeze or audited mutation)",
    !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/.test(src) && !/putObject|expire\(|freezeReplayManifest|recordAudited|\.put\(|\.delete\(/.test(src));
  check("handler authorizes the declared read action registry.read", /requirePermission\(request, env, "registry\.read"\)/.test(src));
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
