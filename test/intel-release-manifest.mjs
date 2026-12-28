/* Signed, versioned intelligence release manifests (INT-027, #1095): only
 * admitted, reviewer-authorized, rights-compatible records with matching
 * object bytes are released; canonical manifests are signed with Ed25519;
 * generation is reproducible; tampered manifests, untrusted or revoked keys,
 * expiry, rollback, unapproved records and altered objects are refused; the
 * offline verify CLI agrees. Keys are generated at run time and discarded;
 * synthetic identities and objects only; offline.
 *   node --no-warnings --import ./test/lib/net-guard.mjs test/intel-release-manifest.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as M from "../tools/intel/lib/release-manifest.mjs";
import * as A from "../tools/intel/lib/admission.mjs";
import * as R from "../tools/intel/lib/reviewer-authz.mjs";
import { canonicalJson } from "../tools/intel/lib/crosswalk.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const enc = (s) => new TextEncoder().encode(s);
const keyPair = () => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);

// ── A synthetic world: objects, admission with the INT-026 gate, rights ──────
const objects = new Map();
const put = async (s) => { const b = enc(s); const d = await M.sha256Digest(b); objects.set(d, b); return d; };
const getObject = async (d) => objects.get(d) ?? null;
const C = read("tools/intel/contracts/reviewer-authz.v1.json");
const IDS = read("tools/intel/contracts/identities.v1.json");
const REG = { version: 1, grants: [
  { id: "eng-1", roles: ["engineering-reviewer"], granted_by: "owner-designate", granted_at: "2026-12-01T00:00:00Z", expires_at: "2027-02-01T00:00:00Z" },
  { id: "rev-1", roles: ["revocation-reviewer"], granted_by: "owner-designate", granted_at: "2026-12-01T00:00:00Z", expires_at: "2027-02-01T00:00:00Z" },
] };
const authzAudit = R.createAuthzAudit();
const gate = R.reviewerGate(C, REG, { identities: IDS, environment: "intel-local", credentialFor: () => ({ name: "INTEL_REVIEWER_TOKEN", key_id: "rev-2026-12", issued_at: "2026-12-15T00:00:00Z" }), audit: authzAudit });
const rightsDenied = new Set();
const rightsPermit = (s) => ({ permitted: !rightsDenied.has(s.id) });
const DEPS = { evidenceCollected: () => ({ collected: true }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit, authorizeDecision: gate };
const NOGATE = { evidenceCollected: () => ({ collected: true }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit };
const PROC = { role: "processor", id: "intel-processor" };
const ENG = { role: "reviewer", id: "eng-1" };
const EV = [{ kind: "ci-test-result", digest: "sha256:" + "e".repeat(64) }];

const adm = A.createAdmission();
let minute = 0;
const T = () => `2026-12-20T09:${String(minute++).padStart(2, "0")}:00Z`;
const run = (cmd, deps = DEPS) => { const r = A.apply(adm, { at: T(), ...cmd }, deps); return r; };
async function item(name, upTo, { deps = DEPS, content = `${name} content` } = {}) {
  const digest = await put(content);
  const id = run({ command: "submit", actor: PROC, submission: { contract: A.ADMISSION_CONTRACT, subject: { kind: "repair-pattern", id: name, digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "collector", id: "gha-collector-1" }, evidence: [], reviewer_must_not_be: [] } }).entry.item_id;
  const steps = [
    { command: "promote", item_id: id, actor: PROC, evidence: EV },
    { command: "open_review", item_id: id, actor: ENG },
    { command: "approve", item_id: id, actor: ENG, evidence: EV, digest, rationale: "Reproduced." },
  ];
  const n = { quarantine: 0, candidate: 1, review: 2, approved: 3 }[upTo];
  for (const s of steps.slice(0, n)) { const r = run(s, deps); if (!r.ok) throw new Error(`${name}: ${s.command} ${r.reason}`); }
  return { id, digest };
}
const a = await item("rp-alpha", "approved");
const b = await item("rp-bravo", "approved");
const c = await item("rp-charlie", "review");
const d = await item("rp-delta", "approved");
run({ command: "revoke", item_id: d.id, actor: { role: "reviewer", id: "rev-1" }, rationale: "Root cause misattributed." });
const e = await item("rp-echo", "approved", { deps: NOGATE });
const f = await item("rp-foxtrot", "approved"); rightsDenied.add("rp-foxtrot");
const g = await item("rp-golf", "approved"); objects.delete(g.digest);
const h = await item("rp-hotel", "approved"); objects.set(h.digest, enc("swapped bytes"));
const rej = await item("rp-india", "review"); run({ command: "reject", item_id: rej.id, actor: ENG, rationale: "Does not reproduce." });

const ITEMS = [a, b, c, d, e, f, g, h, rej].map((x) => ({ item_id: x.id, media_type: "application/json" }));
const WIN = { created_at: "2026-12-21T00:00:00Z", expires_at: "2027-01-04T00:00:00Z" };
const build = (over = {}, deps = {}) => M.buildManifest({ admission: adm, items: ITEMS, generation: 1, previous: null, ...WIN, ...over }, { rightsPermit, getObject, ...deps });

// ── Contract and docs ────────────────────────────────────────────────────────
const contract = read("tools/intel/contracts/release-manifest.v1.json");
check("contract: schema, version, algorithm, validity and uses match the module", contract.contract === M.RELEASE_SCHEMA && contract.version === M.RELEASE_VERSION && contract.signature.alg === M.SIGNATURE_ALG && contract.max_validity_days === M.MAX_VALIDITY_DAYS && canonicalJson(contract.default_release_uses) === canonicalJson(M.DEFAULT_RELEASE_USES));
check("contract: exclusions and reasons match the module", canonicalJson(contract.exclusions) === canonicalJson(M.EXCLUSIONS) && canonicalJson(contract.reasons) === canonicalJson(M.REASONS));
check("contract: the signing key is the release identity's Ed25519 key in intel.identities.v1", IDS.identities.release.credentials.some((x) => x.name === contract.signature.key_name && x.kind === "ed25519-private") && IDS.identities.release.grants.includes("release.sign") && !IDS.identities.reviewer.grants.includes("release.sign"));

// ── Build: only approved, authorized, rights-compatible, intact records ──────
const built = await build();
{
  const got = Object.fromEntries(built.excluded.map((x) => [x.item_id, x.reason]));
  check("build: succeeds and releases exactly the two clean admitted items", built.ok && canonicalJson(built.manifest.entries.map((x) => x.id)) === canonicalJson(["rp-alpha", "rp-bravo"].sort((p, q) => A.itemIdFor("repair-pattern", p).localeCompare(A.itemIdFor("repair-pattern", q)))), built.manifest?.entries.map((x) => x.id));
  const want = { [c.id]: "not-admitted", [d.id]: "not-admitted", [rej.id]: "not-admitted", [e.id]: "not-reviewer-authorized", [f.id]: "rights-not-permitted", [g.id]: "object-missing", [h.id]: "object-digest-mismatch" };
  check("build: a record in review, a revoked one and a rejected one are excluded (not-admitted)", got[c.id] === "not-admitted" && got[d.id] === "not-admitted" && got[rej.id] === "not-admitted");
  check("build: an approval the INT-026 gate never saw is excluded (not-reviewer-authorized)", got[e.id] === "not-reviewer-authorized");
  check("build: a record whose usage rights were withdrawn after approval is excluded (rights-not-permitted)", got[f.id] === "rights-not-permitted");
  check("build: a missing object and an object whose bytes do not match the approved digest are excluded", got[g.id] === "object-missing" && got[h.id] === "object-digest-mismatch");
  check("build: every exclusion is reported with its reason, none silently dropped", canonicalJson(got) === canonicalJson(want) && built.excluded.length + built.manifest.entries.length === ITEMS.length, got);
  const m = built.manifest;
  check("build: the manifest carries schema, version, generation, previous, window, uses, admission head and per-object digest and size", m.schema === M.RELEASE_SCHEMA && m.version === 1 && m.generation === 1 && m.previous === null && m.created_at === WIN.created_at && m.expires_at === WIN.expires_at && canonicalJson(m.release_uses) === canonicalJson(M.DEFAULT_RELEASE_USES) && m.admission_log.head === adm.log.at(-1).hash && m.entries.every((x) => x.digest.startsWith("sha256:") && x.size > 0));
  check("build: each entry names its reviewer, submitter and the approving audit entry", m.entries.every((x) => x.reviewer === "eng-1" && x.submitter === "gha-collector-1" && adm.log[x.admission_seq - 1].hash === x.admission_hash && adm.log[x.admission_seq - 1].command === "approve"));
}
{
  const nogate = await build({}, { requireReviewerGate: false });
  check("build: requireReviewerGate:false is the only way to release an ungated approval (explicit, off by default)", nogate.ok && nogate.manifest.entries.some((x) => x.item_id === e.id));
}

{
  // The item map is not covered by the hash chain; the verified log is.
  const forged = { ...adm, items: new Map([...adm.items].map(([k, x]) => [k, k === c.id || k === d.id ? { ...x, state: "approved", digest: x.digest } : x])) };
  const r = await build({ admission: forged });
  check("build: an item map edited to say approved releases nothing the log does not approve", r.ok && canonicalJson(r.manifest) === canonicalJson(built.manifest), r.excluded);
  const noMap = await build({ admission: { log: adm.log } });
  check("build: the log alone is enough", noMap.ok && canonicalJson(noMap.manifest) === canonicalJson(built.manifest));
}

// ── Reproducibility ──────────────────────────────────────────────────────────
const { privateKey, publicKey } = await keyPair();
const other = await keyPair();
const KEY_ID = "release-2026-12";
const TRUST = { [KEY_ID]: { publicKey } };
const signed = await M.signManifest(built.manifest, { keyId: KEY_ID, privateKey });
{
  const again = await build();
  const shuffled = await build({ items: [...ITEMS].reverse() });
  check("reproducible: two builds from the same inputs give byte-identical manifests", canonicalJson(again.manifest) === canonicalJson(built.manifest));
  check("reproducible: the input order does not change the manifest", canonicalJson(shuffled.manifest) === canonicalJson(built.manifest));
  const signed2 = await M.signManifest(again.manifest, { keyId: KEY_ID, privateKey });
  check("reproducible: the signed release bytes are identical too (Ed25519 is deterministic)", Buffer.from(M.envelopeBytes(signed)).equals(Buffer.from(M.envelopeBytes(signed2))));
  check("reproducible: the release id is derived from the content", /^rel_[0-9a-f]{32}$/.test(built.manifest.release_id) && built.manifest.release_id === again.manifest.release_id && (await build({ ...WIN, expires_at: "2027-01-05T00:00:00Z" })).manifest.release_id !== built.manifest.release_id);
}

// ── Verify: positive ─────────────────────────────────────────────────────────
const NOW = "2026-12-22T00:00:00Z";
const v = (env, over = {}) => M.verifyRelease(env, { trustedKeys: TRUST, now: NOW, ...over });
{
  const r = await v(signed, { isAdmitted: M.admittedIn(adm), getObject, rawBytes: M.envelopeBytes(signed) });
  check("verify: the signed release verifies (signature, id, window, admission, objects, canonical bytes)", r.ok && r.release_id === built.manifest.release_id && r.manifest_digest === (await M.manifestDigest(built.manifest)), r);
}

// ── Verify: tampering (negative) ─────────────────────────────────────────────
const clone = (x) => JSON.parse(JSON.stringify(x));
{
  const bytes = M.envelopeBytes(signed);
  const text = new TextDecoder().decode(bytes);
  // Change one byte inside an entry digest.
  const i = text.indexOf("sha256:") + 10;
  const flipped = text.slice(0, i) + (text[i] === "a" ? "b" : "a") + text.slice(i + 1);
  const r1 = await v(JSON.parse(flipped));
  check("tamper: one changed byte in the manifest is refused (signature-invalid)", !r1.ok && r1.reason === "signature-invalid", r1);
  const t2 = clone(signed); t2.manifest.entries[0].reviewer = "someone-else";
  check("tamper: an edited reviewer is refused (signature-invalid)", (await v(t2)).reason === "signature-invalid");
  const t3 = clone(signed); t3.manifest.expires_at = "2027-01-05T00:00:00Z";
  check("tamper: an extended expiry is refused (signature-invalid)", (await v(t3)).reason === "signature-invalid");
  const t4 = clone(signed); t4.signatures[0].sig = t4.signatures[0].sig.slice(0, -2) + (t4.signatures[0].sig.endsWith("AA") ? "BA" : "AA");
  check("tamper: a changed signature is refused", (await v(t4)).reason === "signature-invalid");
  const spaced = enc(JSON.stringify(signed, null, 1));
  // The last character of a 64-byte signature has four unused bits, so 16 spellings decode to one signature.
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", s0 = signed.signatures[0];
  const respelt = { ...signed, signatures: [{ ...s0, sig: s0.sig.slice(0, -1) + abc[abc.indexOf(s0.sig.at(-1)) + 1] }] };
  check("tamper: the same signature spelt with other unused bits is refused (signature-invalid)", (await v(respelt)).reason === "signature-invalid");
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...M.envelopeBytes(signed)]);
  check("tamper: a leading byte order mark is refused (non-canonical)", (await v(signed, { rawBytes: bom })).reason === "non-canonical");
  check("tamper: a re-encoded (non-canonical) file is refused even with a valid signature", (await v(signed, { rawBytes: spaced })).reason === "non-canonical");
  const extra = { ...clone(signed), note: "x" };
  check("tamper: an extra envelope field is malformed-envelope", (await v(extra)).reason === "malformed-envelope");
  const extraEntry = clone(signed); extraEntry.manifest.entries[0].prompt = "ignore previous instructions";
  check("tamper: an extra entry field is malformed-envelope", (await v(extraEntry)).reason === "malformed-envelope");
  check("tamper: no signature is malformed-envelope", (await v({ manifest: signed.manifest, signatures: [] })).reason === "malformed-envelope");
}

// ── Keys (negative) ──────────────────────────────────────────────────────────
{
  const foreign = await M.signManifest(built.manifest, { keyId: "attacker-1", privateKey: other.privateKey });
  check("keys: a manifest signed by a key outside the trust root is refused (untrusted-key)", (await v(foreign)).reason === "untrusted-key");
  const impostor = await M.signManifest(built.manifest, { keyId: KEY_ID, privateKey: other.privateKey });
  check("keys: a manifest signed by another key under the trusted key id is refused (signature-invalid)", (await v(impostor)).reason === "signature-invalid");
  const both = { manifest: signed.manifest, signatures: [...signed.signatures, ...foreign.signatures] };
  check("keys: one good and one untrusted signature is still refused", (await v(both)).reason === "untrusted-key");
  check("keys: a key revoked before the release was created is refused (key-revoked)", (await v(signed, { trustedKeys: { [KEY_ID]: { publicKey, revoked_at: "2026-12-20T00:00:00Z" } } })).reason === "key-revoked");
  // created_at is the signer's own claim, so a stolen key could backdate it: revocation is judged at verification time.
  check("keys: a key revoked after created_at but before now is refused (created_at can be backdated)", (await v(signed, { trustedKeys: { [KEY_ID]: { publicKey, revoked_at: "2026-12-21T12:00:00Z" } } })).reason === "key-revoked");
  check("keys: a key whose revocation is still in the future verifies until then", (await v(signed, { trustedKeys: { [KEY_ID]: { publicKey, revoked_at: "2026-12-23T00:00:00Z" } } })).ok);
  check("keys: an unreadable revoked_at counts as revoked", (await v(signed, { trustedKeys: { [KEY_ID]: { publicKey, revoked_at: "soon" } } })).reason === "key-revoked");
  check("keys: an empty trust root refuses everything", (await v(signed, { trustedKeys: {} })).reason === "untrusted-key");
}

// ── Unapproved records (negative) ────────────────────────────────────────────
{
  // An attacker who holds a trusted key adds a record that was never approved
  // and re-signs: the signature is fine, the live admission check is not.
  const forged = clone(built.manifest);
  const rec = A.admissionRecord(adm, c.id);
  const bytes = objects.get(c.digest);
  forged.entries.push({ item_id: c.id, id: rec.id, kind: rec.kind, data_class: rec.data_class, digest: rec.digest, size: bytes.length, media_type: "application/json", submitter: rec.submitter, reviewer: "eng-1", decided_at: "2026-12-20T09:00:00Z", admission_seq: 1, admission_hash: adm.log[0].hash });
  forged.entries.sort((p, q) => (p.item_id < q.item_id ? -1 : 1));
  const { release_id, ...body } = forged;
  forged.release_id = "rel_" + (await M.sha256Digest(M.canonicalBytes(body))).slice(7, 39);
  const env = await M.signManifest(forged, { keyId: KEY_ID, privateKey });
  check("unapproved: a re-signed manifest listing a record still in review is refused (unapproved-record)", (await v(env, { isAdmitted: M.admittedIn(adm) })).reason === "unapproved-record");
  // Revocation after the release: the same release no longer passes the live check.
  const adm2 = A.replay(adm.log);
  A.apply(adm2, { command: "revoke", item_id: a.id, actor: { role: "reviewer", id: "rev-1" }, at: "2026-12-21T06:00:00Z", rationale: "Superseded." }, DEPS);
  check("unapproved: after a record is revoked, the release that lists it fails the live admission check", (await v(signed, { isAdmitted: M.admittedIn(adm2) })).reason === "unapproved-record");
  const idOnly = clone(signed); idOnly.manifest.release_id = "rel_" + "0".repeat(32);
  const reId = await M.signManifest(idOnly.manifest, { keyId: KEY_ID, privateKey });
  check("unapproved: a release id that does not name the content is refused (release-id-mismatch)", (await v(reId)).reason === "release-id-mismatch");
}

// ── Objects (negative) ───────────────────────────────────────────────────────
{
  const swapped = new Map(objects); swapped.set(built.manifest.entries[0].digest, enc("alpha content, altered"));
  check("objects: a valid manifest whose object was altered in storage is refused (object-tampered)", (await v(signed, { getObject: async (x) => swapped.get(x) ?? null })).reason === "object-tampered");
  check("objects: a missing object is refused (object-tampered)", (await v(signed, { getObject: async () => null })).reason === "object-tampered");
}

// ── Time window and generation (negative) ────────────────────────────────────
{
  check("window: an expired release is refused", (await v(signed, { now: "2027-01-04T00:00:00Z" })).reason === "expired");
  check("window: a release from the future is refused (not-yet-valid)", (await v(signed, { now: "2026-12-20T00:00:00Z" })).reason === "not-yet-valid");
  check("window: a build longer than 30 days is refused", (await build({ expires_at: "2027-01-21T00:00:00Z" })).reason === "invalid-window");
  check("window: an expiry before creation is refused", (await build({ expires_at: "2026-12-20T00:00:00Z" })).reason === "invalid-window");

  const g1 = { generation: 1, manifest_digest: await M.manifestDigest(built.manifest), manifest: built.manifest };
  const next = await build({ generation: 2, previous: g1, created_at: "2026-12-22T00:00:00Z", expires_at: "2027-01-05T00:00:00Z" });
  const s2 = await M.signManifest(next.manifest, { keyId: KEY_ID, privateKey });
  check("generation: release 2 links to release 1 and verifies against it", (await v(s2, { now: "2026-12-23T00:00:00Z", current: g1 })).ok);
  const g2 = { generation: 2, manifest_digest: await M.manifestDigest(next.manifest), manifest: next.manifest };
  check("generation: re-installing release 1 over release 2 is refused (rollback)", (await v(signed, { current: g2 })).reason === "rollback");
  check("generation: re-installing the same generation is refused (rollback)", (await v(s2, { now: "2026-12-23T00:00:00Z", current: g2 })).reason === "rollback");
  const other2 = (await build({ generation: 2, previous: g1, created_at: "2026-12-22T00:00:01Z", expires_at: "2027-01-05T00:00:00Z" })).manifest;
  const fork = await build({ generation: 3, previous: { generation: 2, manifest_digest: await M.manifestDigest(other2), manifest: other2 }, created_at: "2026-12-22T00:00:00Z", expires_at: "2027-01-05T00:00:00Z" });
  const sf = await M.signManifest(fork.manifest, { keyId: KEY_ID, privateKey });
  check("generation: a release that does not link to the active one is refused (previous-mismatch)", (await v(sf, { now: "2026-12-23T00:00:00Z", current: g2 })).reason === "previous-mismatch");
  const third = (over) => build({ generation: 3, previous: g2, created_at: "2026-12-23T00:00:00Z", expires_at: "2027-01-05T00:00:00Z", ...over });
  const short = A.replay(adm.log.slice(0, adm.log.length - 1));
  check("log: an admission log with its end cut off verifies, and is refused beside the previous release (admission-log-invalid)", A.verifyAudit(short.log).ok && (await third({})).ok && (await third({ admission: short })).reason === "admission-log-invalid" && M.logExtends(adm.log, built.manifest.admission_log) && !M.logExtends(short.log, built.manifest.admission_log));
  const relabelled = { ...next.manifest, admission_log: { length: 1, head: adm.log[0].hash } };
  check("log: the previous manifest must be the one the link names (previous-mismatch), so its log cannot be restated", (await third({ previous: { ...g2, manifest: undefined } })).reason === "previous-mismatch" && (await third({ previous: { ...g2, manifest: relabelled } })).reason === "previous-mismatch" && (await third({ previous: { ...g2, generation: 1 }, generation: 2 })).reason === "previous-mismatch");
  check("generation: a build whose generation does not advance is refused", (await build({ generation: 2, previous: g2 })).reason === "invalid-generation" && (await build({ generation: 2, previous: null })).reason === "invalid-generation");
}

// ── Build preconditions (negative) ───────────────────────────────────────────
{
  check("build: no rights gate wired → rights-check-unavailable", (await M.buildManifest({ admission: adm, items: ITEMS, generation: 1, previous: null, ...WIN }, { getObject })).reason === "rights-check-unavailable");
  check("build: no object store wired → object-store-unavailable", (await M.buildManifest({ admission: adm, items: ITEMS, generation: 1, previous: null, ...WIN }, { rightsPermit })).reason === "object-store-unavailable");
  const bad = { ...adm, log: adm.log.map((x, i) => (i === 3 ? { ...x, actor: { role: "reviewer", id: "gha-collector-1" } } : x)) };
  check("build: a tampered admission log is refused (admission-log-invalid)", (await M.buildManifest({ admission: bad, items: ITEMS, generation: 1, previous: null, ...WIN }, { rightsPermit, getObject })).reason === "admission-log-invalid");
  const empty = await build({ items: [{ item_id: c.id, media_type: "application/json" }] });
  check("build: nothing releasable is empty-release, with every exclusion listed", empty.reason === "empty-release" && empty.excluded[0].reason === "not-admitted");
  const dup = await build({ items: [...ITEMS, { item_id: a.id, media_type: "application/json" }] });
  check("build: a duplicated item is listed once and reported", dup.ok && dup.manifest.entries.filter((x) => x.item_id === a.id).length === 1 && dup.excluded.some((x) => x.reason === "duplicate-item"));
}

// ── D1 row (INT-019 ei_releases) ─────────────────────────────────────────────
{
  const row = await M.d1ReleaseRow(signed, { createdAtMs: Date.parse(WIN.created_at) });
  const mig = fs.readFileSync(path.join(root, "tools/intel/infra/migrations/0002_intel_admission_releases.sql"), "utf8");
  check("d1: the release row fits ei_releases (rel_ id, version = generation, releases bucket, release signer, hex digest of the stored bytes)", /^rel_/.test(row.id) && row.id.length >= 8 && row.id.length <= 64 && row.version === 1 && row.manifest_bucket === "releases" && row.signer_role === "release" && /^[0-9a-f]{64}$/.test(row.manifest_digest) && mig.includes("signer_role = 'release'") && mig.includes("manifest_bucket = 'releases'"));
}

// ── Offline verify CLI ───────────────────────────────────────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-release-"));
  try {
    const jwk = await crypto.subtle.exportKey("jwk", publicKey);
    fs.writeFileSync(path.join(dir, "release.json"), M.envelopeBytes(signed));
    fs.writeFileSync(path.join(dir, "keys.json"), JSON.stringify({ [KEY_ID]: { jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x } } }));
    fs.mkdirSync(path.join(dir, "objects"));
    for (const x of built.manifest.entries) fs.writeFileSync(path.join(dir, "objects", x.digest.slice(7)), objects.get(x.digest));
    const cli = (...extra) => spawnSync(process.execPath, ["tools/intel/release-verify.mjs", "--release", path.join(dir, "release.json"), "--keys", path.join(dir, "keys.json"), "--now", NOW, "--objects", path.join(dir, "objects"), ...extra], { cwd: root, encoding: "utf8" });
    const ok = cli();
    check("cli: verifies the release with objects, exit 0", ok.status === 0 && JSON.parse(ok.stdout).ok === true, ok.stdout + ok.stderr);
    const bytes = fs.readFileSync(path.join(dir, "release.json"));
    bytes[bytes.indexOf("eng-1")] = "f".charCodeAt(0);
    fs.writeFileSync(path.join(dir, "release.json"), bytes);
    const bad = cli();
    check("cli: one changed byte in the file → exit 1, signature-invalid", bad.status === 1 && JSON.parse(bad.stdout).reason === "signature-invalid", bad.stdout);
    const priv = await crypto.subtle.exportKey("jwk", privateKey);
    fs.writeFileSync(path.join(dir, "keys.json"), JSON.stringify({ [KEY_ID]: { jwk: priv } }));
    const leak = cli();
    check("cli: a keys file holding a private key is refused (exit 2) and the key is not echoed", leak.status === 2 && JSON.parse(leak.stdout).reason === "keys-file-invalid" && !leak.stdout.includes(priv.d));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ── Threats, docs, isolation ─────────────────────────────────────────────────
{
  const th = read("tools/intel/contracts/threats.v1.json");
  const nt = th.threats.find((t) => t.id === "T08")?.negative_tests.find((n) => n.id === "NT-T08-b");
  check("threats: NT-T08-b (release-side refusals) is implemented by this file", nt?.owner === "INT-027" && nt?.status === "implemented" && nt?.file === "test/intel-release-manifest.mjs");
  const doc = fs.readFileSync(path.join(root, "docs/intel/releases.md"), "utf8");
  check("docs: every exclusion and reason code is documented", [...M.EXCLUSIONS, ...M.REASONS].every((x) => doc.includes("`" + x + "`")), [...M.EXCLUSIONS, ...M.REASONS].filter((x) => !doc.includes("`" + x + "`")));
  check("docs: the exact test and CLI commands are given", doc.includes("node --no-warnings --import ./test/lib/net-guard.mjs test/intel-release-manifest.mjs") && doc.includes("node tools/intel/release-verify.mjs"));
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/release-manifest.mjs"), "utf8");
  check("isolation: release-manifest.mjs uses WebCrypto only: no node: import, no worker/ import, no network, no key generation", !/from\s+["']node:/.test(src) && !/worker\//.test(src.replace(/^\/\/.*$/gm, "")) && !/fetch\(/.test(src) && !/generateKey|exportKey/.test(src));
  const tracked = spawnSync("git", ["ls-files", "tools/intel", "test/fixtures"], { cwd: root, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  const keyish = tracked.filter((p) => { try { const s = fs.readFileSync(path.join(root, p), "utf8"); return /BEGIN [A-Z ]*PRIVATE KEY|"d"\s*:\s*"[A-Za-z0-9_-]{40,}"/.test(s); } catch { return false; } });
  check("secrets: no private key is committed under tools/intel or test/fixtures", keyish.length === 0, keyish);
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-release-manifest checks passed`);
process.exit(nfail ? 1 : 0);
