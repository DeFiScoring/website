/* A synthetic knowledge release over the REAL modules, no double: admission
 * with a second person (INT-025, INT-026), a signed release (INT-027), the
 * channel publisher, the sync client (INT-028) and revocation (INT-029).
 * Throw-away keys, offline. test/intel-release-e2e.mjs tests that path itself;
 * this file lets the suites of its readers use what it really produces.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as A from "../../tools/intel/lib/admission.mjs";
import * as R from "../../tools/intel/lib/reviewer-authz.mjs";
import * as M from "../../tools/intel/lib/release-manifest.mjs";
import * as P from "../../tools/intel/lib/release-publish.mjs";
import * as V from "../../tools/intel/lib/revocation.mjs";
import { createSyncClient, memoryTransport, PATHS } from "../../tools/intel/lib/sync-client.mjs";
import { generateSigningKeyPair } from "../../tools/intel/lib/signature.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const json = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const DAY = 86400e3, T0 = Date.parse("2026-12-20T00:00:00Z"), CHANNEL = "intel-knowledge", KEY = "release-synthetic";
const must = (r, what) => { if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r).slice(0, 600)}`); return r; };

/** bodies: [{ record_id, kind, title, data, depends_on? }] → { client, now, revoke(record_id), cleanup } */
export async function realRelease(bodies) {
  const store = new Map();
  const put = async (b) => { const d = await M.sha256Digest(b); store.set(d, b); return d; };
  const getObject = async (d) => store.get(d) ?? null;
  const evidence = [{ kind: "ci-test-result", digest: await put(new TextEncoder().encode("synthetic result")) }];
  const grant = (id, roles) => ({ id, roles, granted_by: "owner-designate", granted_at: iso(T0 - 5 * DAY), expires_at: iso(T0 + 60 * DAY) });
  const authorizeDecision = R.reviewerGate(json("tools/intel/contracts/reviewer-authz.v1.json"), { version: 1, grants: [grant("eng-1", ["engineering-reviewer"]), grant("rev-1", ["revocation-reviewer"])] },
    { identities: json("tools/intel/contracts/identities.v1.json"), environment: "intel-local", credentialFor: () => ({ name: "INTEL_REVIEWER_TOKEN", key_id: "rev-key", issued_at: iso(T0 - DAY) }), audit: R.createAuthzAudit() });
  const rightsPermit = () => ({ permitted: true });
  const adm = A.createAdmission(), items = new Map();
  let t = T0;
  const run = (cmd) => must(A.apply(adm, { at: iso(t += 1000), ...cmd }, { evidenceCollected: (list) => ({ collected: list.every((e) => store.has(e.digest)) }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit, authorizeDecision }), cmd.command);
  const PROC = { role: "processor", id: "intel-processor" }, ENG = { role: "reviewer", id: "eng-1" }, REV = { role: "reviewer", id: "rev-1" };
  for (const body of bodies) {
    const digest = await put(P.candidateBytes(body));
    const { item_id } = run({ command: "submit", actor: PROC, submission: { contract: A.ADMISSION_CONTRACT, subject: { kind: body.kind, id: body.record_id, digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "collector", id: "gha-collector" }, evidence: [], reviewer_must_not_be: [] } }).entry;
    run({ command: "promote", item_id, actor: PROC, evidence });
    run({ command: "open_review", item_id, actor: ENG });
    run({ command: "approve", item_id, actor: ENG, evidence, digest, rationale: "Synthetic approval in a test." });
    items.set(body.record_id, item_id);
  }

  const kp = await generateSigningKeyPair(), signer = { keyId: KEY, privateKey: kp.privateKey };
  const publicKey = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: typeof kp.public_key === "string" ? kp.public_key : kp.public_key.x }, { name: "Ed25519" }, false, ["verify"]);
  const built = must(await M.buildManifest({ admission: adm, items: [...items.values()].map((item_id) => ({ item_id, media_type: "application/json" })), generation: 1, previous: null, created_at: iso(T0 + DAY), expires_at: iso(T0 + 15 * DAY) }, { rightsPermit, getObject }), "build");
  const n1 = V.buildNotice({ channel: CHANNEL, issuedAt: T0 + DAY, ttlS: 2 * 86400 });
  const published = must(await P.publishChannel({ release: await M.signManifest(built.manifest, signer), verify: { trustedKeys: { [KEY]: { publicKey } }, current: null }, log: adm.log, getObject, rightsPermit,
    channel: { name: CHANNEL, previous: null }, notice: n1, signer, now: iso(T0 + DAY) }), "publish");

  const files = new Map(published.files), clock = { now: T0 + DAY + 60e3 };
  files.set(PATHS.revocation, await V.signNotice(n1, signer));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-real-release-"));
  const keyring = { [KEY]: { identity: "release", public_key: kp.public_key, not_before: iso(T0 - DAY), not_after: iso(T0 + 365 * DAY), status: "active" } };
  const client = createSyncClient({ root: dir, keyring, channel: CHANNEL, transport: memoryTransport(files), now: () => clock.now, revocation: V.revocationHooks({ keyring, channel: CHANNEL, root: dir }) });
  must(await client.sync(), "sync");
  return {
    client, now: () => clock.now,
    async revoke(record_id) {
      run({ command: "revoke", item_id: items.get(record_id), actor: REV, rationale: "Synthetic revocation in a test." });
      const { revoke } = P.revocationsFor({ log: adm.log, published: published.records, reasonFor: () => "poisoned" });
      const n2 = V.buildNotice({ channel: CHANNEL, ttlS: 2 * 86400, previous: n1, previousSha: await V.noticeSha(n1), issuedAt: clock.now, addRecords: revoke, records: published.records.map((x) => x.record) });
      files.set(PATHS.revocation, await V.signNotice(n2, signer));
      must(await client.sync(), "sync");
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
