/* Knowledge revocation and rollback propagation (INT-029, #1097): signed
 * cumulative notices applied before any release, removal of revoked records
 * and their dependents from retrieval, rollback to a retained generation or
 * fail closed, no rollback to a revoked generation, stale clients fail closed,
 * and notice succession (no rollback, equivocation or dropped entries).
 * Synthetic data and throw-away keys only; offline.
 *   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-revocation.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSyncClient, memoryTransport, REASONS as SYNC_REASONS, OUTCOMES, SimulatedCrash } from "../tools/intel/lib/sync-client.mjs";
import {
  revocationHooks, buildNotice, signNotice, noticeSha, validateNotice, checkSuccession, dependentClosure, admissionPlan, filterRecords, noticeView,
  REASONS, REASON_CODES, NOTICE_FIELDS, GENERATION_ENTRY_FIELDS, RECORD_ENTRY_FIELDS, NOTICE_PATH, POLICY_DEFAULTS, POLICY_CAPS, REVOCATION_CONTRACT_VERSION,
} from "../tools/intel/lib/revocation.mjs";
import { assembleContext } from "../tools/intel/lib/context.js";
import { CHANNEL, T0, iso, makeKey, keyringOf, record, buildRelease, sign, manifestSha, channelStore } from "./lib/intel-release-double.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const tmpRoots = [];
function tmpRoot() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "intel-revoke-")); tmpRoots.push(d); return d; }
const enc = new TextEncoder();

const relKey = await makeKey("release-2026a");
const keyring = keyringOf(relKey);
const BASE = T0 + 7300e3;
let clock = BASE;
const now = () => clock;

const recA = record("rec_fix_alpha", { title: "Retry the flaky price fetch", data: { fingerprint: "fp-alpha" } });
const recB = record("rec_fix_beta", { title: "Pin the freshness boundary", data: { fingerprint: "fp-beta" } });
const recD = record("rec_fix_delta", { title: "Delta builds on alpha retry", data: { fingerprint: "fp-delta" }, depends_on: ["rec_fix_alpha"] });
const recE = record("rec_fix_epsilon", { title: "Epsilon builds on delta", data: { fingerprint: "fp-epsilon" }, depends_on: ["rec_fix_delta"] });
const recC = record("rec_fix_gamma", { title: "Guard the zero exposure", data: { fingerprint: "fp-gamma" } });

const rel1 = await buildRelease([recA, recB, recD, recE], { generation: 1 });
const sha1 = await manifestSha(rel1.manifest);
const rel2 = await buildRelease([recA, recB, recC, recD, recE], { generation: 2, previous: { generation: 1, manifest_sha256: sha1 }, created: T0 + 3600e3 });
const sha2 = await manifestSha(rel2.manifest);
const rel3 = await buildRelease([recB, recC], { generation: 3, previous: { generation: 2, manifest_sha256: sha2 }, created: T0 + 7200e3 });
const digestOf = (rel, id) => rel.manifest.objects.find((o) => o.record_id === id).digest;

const NOTICE_OFFSET = 7200e3; // after rel3 is created
/** Publisher state: a chain of notices. */
function publisher() {
  let prev = null, prevSha = null;
  return {
    async next(opts = {}) {
      // Notices are issued after the releases they cover (a release newer than the applied notice is refused).
      const n = buildNotice({ previous: prev, previousSha: prevSha, channel: CHANNEL, ttlS: opts.ttlS ?? 86400, records: opts.records || [], ...opts, issuedAt: iso((opts.issuedAt ?? T0) + NOTICE_OFFSET) });
      prev = n; prevSha = await noticeSha(n);
      return { notice: n, sha: prevSha, bytes: await signNotice(n, { privateKey: relKey.privateKey, keyId: relKey.keyId }) };
    },
    get last() { return prev; },
  };
}

function client(ch, opts = {}) {
  const dir = opts.root || tmpRoot();
  return createSyncClient({
    root: dir, keyring, channel: CHANNEL, transport: opts.transport || memoryTransport(ch.map), now, faults: opts.faults || null,
    revocation: revocationHooks({ keyring, channel: CHANNEL, root: dir, policy: opts.revPolicy }),
  });
}
const ids = (s) => (s.ok ? s.hits.map((h) => h.record_id).sort() : s);

/* ---------- applied first; required ---------- */
{
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const c = client(ch);
  const r = await c.sync();
  check("required: with no notice published, sync refuses (notice-missing) and activates no release", !r.ok && r.reason === REASONS.NOTICE_MISSING && (await c.status()).state !== "ready", r);
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  const r2 = await c.sync();
  check("positive: an empty notice (sequence 1) then generation 1 activates; all four records retrievable", r2.ok && r2.generation === 1 && (await c.status()).records === 4, { r2, st: await c.status() });
}

/* ---------- record revocation and dependents ---------- */
{
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  const c = client(ch);
  await c.sync();
  // Publish a notice naming only alpha: the client itself must remove delta and epsilon (defence in depth).
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, addRecords: [{ record_id: "rec_fix_alpha", digest: digestOf(rel1, "rec_fix_alpha"), reason_code: "poisoned" }] })).bytes);
  const r = await c.sync();
  const s = await c.search("retry alpha delta epsilon freshness");
  check("record: a revoked record is removed from retrieval at once (same generation, no new release; sync reports unchanged)", r.ok && r.outcome === OUTCOMES.UNCHANGED && s.ok && !ids(s).includes("rec_fix_alpha") && (await c.get("rec_fix_alpha")).reason === SYNC_REASONS.NOT_FOUND, { r, s: ids(s) });
  check("record: dependents (delta → alpha, epsilon → delta) are removed transitively by the client", !ids(s).includes("rec_fix_delta") && !ids(s).includes("rec_fix_epsilon") && ids(s).includes("rec_fix_beta"), ids(s));
  check("record: status counts only live records", (await c.status()).records === 1, await c.status());
  // A new generation that still lists the revoked digest is refused.
  await ch.publish(relKey, rel2);
  const r2 = await c.sync();
  check("record: a new manifest that still lists a revoked record is refused (revoked); generation 1 stays", !r2.ok && r2.reason === REASONS.REVOKED && (await c.status()).generation === 1, r2);
  await ch.publish(relKey, rel3);
  const r3 = await c.sync();
  check("record: a later generation without the revoked record activates", r3.ok && r3.generation === 3, r3);
}
{
  // Revocation by record id (digest null) covers every version of the record.
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const pub = publisher();
  const withBeta = await pub.next({ addRecords: [{ record_id: "rec_fix_beta", digest: null, reason_code: "rights-withdrawn" }] });
  ch.map.set(NOTICE_PATH, withBeta.bytes);
  const fresh = await client(ch).sync();
  check("record: a client that does not hold a release refuses a manifest listing revoked content (revoked bytes never downloaded)", !fresh.ok && fresh.reason === REASONS.REVOKED, fresh);
  const pub2 = publisher();
  ch.map.set(NOTICE_PATH, (await pub2.next()).bytes);
  const c = client(ch);
  await c.sync();
  ch.map.set(NOTICE_PATH, (await pub2.next({ issuedAt: T0 + 60e3, addRecords: [{ record_id: "rec_fix_beta", digest: null, reason_code: "rights-withdrawn" }] })).bytes);
  const r = await c.sync();
  const s = await c.search("freshness boundary");
  check("record: a revocation by record id (all versions) removes it from retrieval", r.ok && s.ok && s.hits.length === 0, { r, s });
  const beta2 = record("rec_fix_beta", { title: "Pin the freshness boundary v2", data: { fingerprint: "fp-beta-2" } });
  const relB = await buildRelease([recA, beta2], { generation: 2, previous: { generation: 1, manifest_sha256: sha1 }, created: T0 + 3600e3 });
  await ch.publish(relKey, relB);
  const r2 = await c.sync();
  check("record: a new version under a record-id revocation is refused", !r2.ok && r2.reason === REASONS.REVOKED, r2);
}

/* ---------- generation revocation: rollback or fail closed ---------- */
{
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel1);
  const c = client(ch);
  await c.sync();
  await ch.publish(relKey, rel2);
  await c.sync();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, addGenerations: [{ generation: 2, reason_code: "poisoned" }], rollbackTo: { generation: 1, manifest_sha256: sha1 } })).bytes);
  const r = await c.sync();
  const st = await c.status();
  const state = c.loadState().state;
  check("generation: revoking the active generation rolls back to the retained generation named in the notice", st.state === "ready" && st.generation === 1 && state.high_water.generation === 2, { r, st, state });
  check("generation: the revoked generation's directory is pruned from disk", !fs.readdirSync(c.dirs.gens).some((n) => n.startsWith("g2-")), fs.readdirSync(c.dirs.gens));
  check("generation: the server still serving the revoked generation does not reactivate it (refused, revoked)", !r.ok && r.reason === REASONS.REVOKED && (await c.status()).generation === 1, r);
  await ch.publish(relKey, rel3);
  const r3 = await c.sync();
  check("generation: a newer generation activates after a rollback", r3.ok && r3.generation === 3, r3);
  // NT-T10-a in one place: lower version, expired manifest, revoked release.
  await ch.publish(relKey, rel2);
  const low = await c.sync();
  const expired = await buildRelease([recB], { generation: 4, previous: null, created: T0 - 8 * 86400e3, ttlS: 86400 });
  await ch.publish(relKey, expired);
  const exp = await c.sync();
  const relRevoked = await buildRelease([recB, recC], { generation: 5, previous: null, created: T0 + 7200e3 });
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 120e3, addGenerations: [{ generation: 5, reason_code: "compromised-key" }] })).bytes);
  await ch.publish(relKey, relRevoked);
  const rev = await c.sync();
  check("NT-T10-a: a lower version, an expired manifest and a revoked release are each refused by the client", !low.ok && low.reason === SYNC_REASONS.ROLLBACK && !exp.ok && exp.reason === SYNC_REASONS.MANIFEST_EXPIRED && !rev.ok && rev.reason === REASONS.REVOKED && (await c.status()).generation === 3, { low, exp, rev });
}
{
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel1);
  const c = client(ch);
  await c.sync();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, addGenerations: [{ generation: 1, reason_code: "poisoned" }] })).bytes);
  const r = await c.sync();
  const s = await c.search("retry");
  check("fail closed: revoking the active generation with no rollback target stops retrieval (revoked)", !s.ok && s.reason === SYNC_REASONS.REVOKED && (await c.status()).state === "unavailable", { r, s });
  await ch.publish(relKey, rel2);
  const r2 = await c.sync();
  check("fail closed: a newer, unrevoked generation activates and clears the fail-closed flag", r2.ok && r2.generation === 2 && (await c.search("gamma")).ok && c.loadState().state.revocation.failed_closed === false, r2);
}
{
  // rollback_to names a generation the client does not hold: fail closed, never fetch an old one.
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel2);
  const c = client(ch);
  await c.sync();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, addGenerations: [{ generation: 2, reason_code: "poisoned" }], rollbackTo: { generation: 1, manifest_sha256: sha1 } })).bytes);
  await ch.publish(relKey, rel1);
  const r = await c.sync();
  check("rollback target not held locally: the client fails closed and does not download the older generation", (await c.status()).state === "unavailable" && !r.ok && r.reason === SYNC_REASONS.ROLLBACK, { r, st: await c.status() });
}
{
  // min_generation: everything below it is revoked, active and retained alike.
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel1);
  const c = client(ch);
  await c.sync();
  await ch.publish(relKey, rel2);
  await c.sync();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, minGeneration: 3 })).bytes);
  await c.sync();
  check("min_generation: generations below it are deactivated and dropped from the retained list", (await c.status()).state === "unavailable" && c.loadState().state.retained.length === 0, { st: await c.status(), state: c.loadState().state });
}

/* ---------- notice succession, signature, staleness ---------- */
{
  const ch = channelStore();
  const pub = publisher();
  const n1 = await pub.next();
  const n2 = await pub.next({ issuedAt: T0 + 60e3, addRecords: [{ record_id: "rec_other_retired", digest: null, reason_code: "poisoned" }], minGeneration: 1 });
  ch.map.set(NOTICE_PATH, n2.bytes);
  await ch.publish(relKey, rel1);
  const c = client(ch);
  await c.sync();
  await ch.publish(relKey, rel2);
  ch.map.set(NOTICE_PATH, n1.bytes);
  const r = await c.sync();
  check("succession: an older notice (lower sequence) is refused and no release is activated that run", !r.ok && r.reason === REASONS.NOTICE_ROLLBACK && (await c.status()).generation === 1, r);
  const fork = buildNotice({ previous: n1.notice, previousSha: n1.sha, channel: CHANNEL, issuedAt: iso(T0 + 61e3), ttlS: 86400 });
  ch.map.set(NOTICE_PATH, await signNotice(fork, { privateKey: relKey.privateKey, keyId: relKey.keyId }));
  const r2 = await c.sync();
  check("succession: the same sequence with other bytes is refused (notice-equivocation)", !r2.ok && r2.reason === REASONS.NOTICE_EQUIVOCATION, r2);
  const dropped = { ...n2.notice, sequence: 3, previous_notice_sha256: n2.sha, issued_at: iso(T0 + 120e3), expires_at: iso(T0 + 120e3 + 86400e3), revoked_records: [] };
  ch.map.set(NOTICE_PATH, await signNotice(dropped, { privateKey: relKey.privateKey, keyId: relKey.keyId }));
  const r3 = await c.sync();
  check("succession: a notice that drops an earlier revocation is refused (notice-drops-entry); the applied notice is unchanged", !r3.ok && r3.reason === REASONS.NOTICE_DROPS_ENTRY && c.loadState().state.revocation.notice_sha256 === n2.sha, r3);
  const withGen = { ...n2.notice, sequence: 3, previous_notice_sha256: n2.sha, issued_at: iso(T0 + 90e3), expires_at: iso(T0 + 90e3 + 86400e3), revoked_generations: [{ generation: 9, reason_code: "poisoned" }] };
  ch.map.set(NOTICE_PATH, await signNotice(withGen, { privateKey: relKey.privateKey, keyId: relKey.keyId }));
  await c.sync();
  const dropGen = { ...withGen, sequence: 4, previous_notice_sha256: await noticeSha(withGen), issued_at: iso(T0 + 100e3), expires_at: iso(T0 + 100e3 + 86400e3), revoked_generations: [] };
  ch.map.set(NOTICE_PATH, await signNotice(dropGen, { privateKey: relKey.privateKey, keyId: relKey.keyId }));
  const rg = await c.sync();
  check("succession: a notice that drops an earlier generation revocation is refused (notice-drops-entry)", !rg.ok && rg.reason === REASONS.NOTICE_DROPS_ENTRY && c.loadState().state.revocation.notice_sha256 === await noticeSha(withGen), rg);
  const lowered = { ...withGen, sequence: 4, previous_notice_sha256: await noticeSha(withGen), issued_at: iso(T0 + 120e3), expires_at: iso(T0 + 120e3 + 86400e3), min_generation: 1 };
  const raised = { ...lowered, min_generation: 2 };
  ch.map.set(NOTICE_PATH, await signNotice(raised, { privateKey: relKey.privateKey, keyId: relKey.keyId }));
  await c.sync();
  const lowered4 = { ...raised, sequence: 5, previous_notice_sha256: await noticeSha(raised), min_generation: 1 };
  ch.map.set(NOTICE_PATH, await signNotice(lowered4, { privateKey: relKey.privateKey, keyId: relKey.keyId }));
  const r4 = await c.sync();
  check("succession: a notice that lowers min_generation is refused", !r4.ok && r4.reason === REASONS.NOTICE_MIN_LOWERED, r4);
  const badChain = { ...raised, sequence: 5, previous_notice_sha256: "0".repeat(64) };
  ch.map.set(NOTICE_PATH, await signNotice(badChain, { privateKey: relKey.privateKey, keyId: relKey.keyId }));
  const r5 = await c.sync();
  check("succession: the next sequence must name the applied notice's digest (notice-chain-mismatch)", !r5.ok && r5.reason === REASONS.NOTICE_CHAIN, r5);
}
{
  const ch = channelStore();
  const pub = publisher();
  const n1 = await pub.next();
  await ch.publish(relKey, rel1);
  const stranger = await makeKey("release-stranger");
  const collector = await makeKey("collector-2026a", { identity: "collector" });
  const ring2 = keyringOf(relKey, collector);
  const cases = [
    ["a notice signed by an unknown key", await signNotice(n1.notice, { privateKey: stranger.privateKey, keyId: stranger.keyId }), "key-unknown", keyring],
    ["a notice signed by a non-release identity", await signNotice(n1.notice, { privateKey: collector.privateKey, keyId: collector.keyId }), "key-wrong-identity", ring2],
    ["a manifest envelope served as a notice", await sign(relKey, "intel.release-manifest.v1", n1.notice), "envelope-wrong-type", keyring],
  ];
  for (const [label, bytes, reason, ring] of cases) {
    const dir = tmpRoot();
    ch.map.set(NOTICE_PATH, bytes);
    const c = createSyncClient({ root: dir, keyring: ring, channel: CHANNEL, transport: memoryTransport(ch.map), now, revocation: revocationHooks({ keyring: ring, channel: CHANNEL, root: dir }) });
    const r = await c.sync();
    check(`signature: ${label} is refused (${reason}) and no release is activated`, !r.ok && r.reason === reason && (await c.status()).state !== "ready", r);
  }
  const env = JSON.parse(new TextDecoder().decode(n1.bytes));
  env.payload = env.payload.slice(0, 30) + (env.payload[30] === "A" ? "B" : "A") + env.payload.slice(31);
  ch.map.set(NOTICE_PATH, enc.encode(JSON.stringify(env)));
  const r = await client(ch).sync();
  check("signature: a notice with one changed byte is refused (signature-invalid)", !r.ok && r.reason === "signature-invalid", r);
}
{
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next({ ttlS: 86400 })).bytes);
  await ch.publish(relKey, rel1);
  const c = client(ch);
  await c.sync();
  ch.map.set(NOTICE_PATH, { reason: "transport-unavailable" });
  await ch.publish(relKey, rel2);
  const r = await c.sync();
  check("blocked notice path: with the revocation channel unreachable, a newer release is NOT activated (offline)", !r.ok && r.outcome === OUTCOMES.OFFLINE && (await c.status()).generation === 1, r);
  check("offline with a fresh notice: retrieval continues", (await c.search("retry")).ok);
  clock = T0 + NOTICE_OFFSET + 86400e3 + 1000;
  const s = await c.search("retry");
  check("stale: once the applied notice expires, retrieval fails closed (stale)", !s.ok && s.reason === REASONS.STALE && (await c.status()).reason === REASONS.STALE, s);
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 86400e3, ttlS: 86400 })).bytes);
  const r2 = await c.sync();
  check("stale: a fresh notice restores retrieval and the release activates", r2.ok && (await c.search("retry")).ok, r2);
  clock = BASE;
  const expiredNotice = await pub.next({ issuedAt: T0 - 3 * 86400e3, ttlS: 86400 });
  ch.map.set(NOTICE_PATH, expiredNotice.bytes);
  const r3 = await client(ch).sync();
  check("stale: an expired notice is refused (notice-expired)", !r3.ok && r3.reason === REASONS.NOTICE_EXPIRED, r3);
}

/* ---------- a release newer than the applied notice (architecture section 09: current revocations override old snapshots) ---------- */
{
  // The channel withholds newer notices but serves a newer release: it is not activated.
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 - NOTICE_OFFSET })).bytes); // issued at T0, before rel2 (T0 + 1 h)
  await ch.publish(relKey, rel1);
  const c = client(ch);
  const r1 = await c.sync();
  await ch.publish(relKey, rel2);
  const r2 = await c.sync();
  check("binding: a release created after the applied notice is refused (notice-older-than-release); the previous release stays active",
    r1.ok && !r2.ok && r2.reason === REASONS.NOTICE_OLDER_THAN_RELEASE && (await c.status()).generation === 1, { r1, r2 });
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 3600e3 - NOTICE_OFFSET })).bytes); // re-issued with the release
  const r3 = await c.sync();
  check("binding: once the publisher issues a notice with the release, it activates", r3.ok && (await c.status()).generation === 2, r3);
}

/* ---------- the release key is replaced while clients hold a notice it signed ---------- */
for (const how of ["revoked", "ended"]) {
  const newKey = await makeKey("release-2026c");
  const oldKey = await makeKey("release-2026old", how === "ended" ? { notAfter: BASE + 3600e3 } : {});
  const ring = keyringOf(oldKey, newKey);
  const put = (n, k) => signNotice(n, { privateKey: k.privateKey, keyId: k.keyId });
  const chain = async (prev, o = {}) => { const n = buildNotice({ previous: prev?.n ?? null, previousSha: prev?.sha ?? null, channel: CHANNEL, issuedAt: iso(BASE), ttlS: 86400, ...o }); return { n, sha: await noticeSha(n) }; };
  const n1 = await chain(null), n2 = await chain(n1, { minGeneration: 1, addRecords: [{ record_id: "rec_other_retired", digest: null, reason_code: "poisoned" }] });
  const dir = tmpRoot(), ch = channelStore();
  const open = () => createSyncClient({ root: dir, keyring: ring, channel: CHANNEL, transport: memoryTransport(ch.map), now, revocation: revocationHooks({ keyring: ring, channel: CHANNEL, root: dir }) });
  ch.map.set(NOTICE_PATH, await put(n2.n, oldKey));
  await ch.publish(oldKey, rel2);
  const first = await open().sync();
  if (how === "revoked") ring[oldKey.keyId].status = "revoked"; else clock = BASE + 7200e3;
  const reason = how === "revoked" ? "key-not-usable" : "key-outside-window";
  const held = () => JSON.stringify(open().loadState().state);
  const before = held();
  check(`key ${how}: what the old key signed is no longer served`, first.ok && (await open().search("retry")).reason === reason, first);

  // The holder of the old key also controls the channel.
  const jump = await chain(n2, { minGeneration: 1 });
  jump.n.sequence = 900; jump.n.previous_notice_sha256 = "a".repeat(64);
  ch.map.set(NOTICE_PATH, await put(jump.n, oldKey));
  const a1 = await open().sync();
  const forged = JSON.parse(new TextDecoder().decode(await put(jump.n, oldKey)));
  forged.signature.key_id = newKey.keyId;
  ch.map.set(NOTICE_PATH, enc.encode(JSON.stringify(forged)));
  const a2 = await open().sync();
  check(`key ${how}: its holder cannot issue the next notice, under its own name or the new key's; the state does not move`, a1.reason === reason && a2.reason === "signature-invalid" && held() === before, { a1, a2 });

  // The floor of the old notice holds for notices the new key signs, replayed or mistaken.
  const wrong = {
    "notice-rollback": n1.n,
    "notice-equivocation": { ...n2.n, issued_at: iso(BASE + 1000) },
    "notice-chain-mismatch": { ...(await chain(n2)).n, previous_notice_sha256: "b".repeat(64) },
    "notice-drops-entry": { ...(await chain(n2)).n, revoked_records: [] },
  };
  const got = {};
  for (const [want, n] of Object.entries(wrong)) { ch.map.set(NOTICE_PATH, await put(n, newKey)); got[want] = (await open().sync()).reason; }
  check(`key ${how}: sequence, digest, chain and entries of the old notice stay the floor`, Object.entries(got).every(([w, g]) => w === g) && held() === before, got);

  // A changed store is still refused, also when the new notice is good.
  const n3 = await chain(n2, { addGenerations: [{ generation: 2, reason_code: "compromised-key" }], minGeneration: 3 });
  ch.map.set(NOTICE_PATH, await put(n3.n, newKey));
  const stateFile = path.join(dir, "state.json"), noticeFile = path.join(dir, "revocations", `notice-${n2.sha}.json`);
  const good = fs.readFileSync(noticeFile), goodState = fs.readFileSync(stateFile, "utf8");
  const swapped = await put(n1.n, oldKey), badSig = JSON.parse(good.toString());
  badSig.signature.sig = (badSig.signature.sig[0] === "A" ? "B" : "A") + badSig.signature.sig.slice(1);
  const tampered = {};
  for (const [name, bytes] of [["another notice", swapped], ["a changed signature", enc.encode(JSON.stringify(badSig))], ["a cut-off file", good.subarray(0, 200)]]) { fs.writeFileSync(noticeFile, bytes); tampered[name] = (await open().sync()).reason; }
  // A lower floor written by hand, in both files: the notice in the store was never signed.
  const low = JSON.parse(Buffer.from(swapped).toString()); low.signature.sig = badSig.signature.sig;
  fs.writeFileSync(path.join(dir, "revocations", `notice-${n1.sha}.json`), JSON.stringify(low));
  fs.writeFileSync(noticeFile, good);
  fs.writeFileSync(stateFile, goodState.replace(n2.sha, n1.sha));
  tampered["another digest in state.json"] = (await open().sync()).reason;
  check(`key ${how}: a changed stored notice or state.json is still refused (local-tampered)`, Object.values(tampered).every((r) => r === REASONS.TAMPERED), tampered);
  fs.rmSync(path.join(dir, "revocations", `notice-${n1.sha}.json`));
  fs.writeFileSync(stateFile, goodState);

  const r = await open().sync(), s = open().loadState().state;
  check(`key ${how}: the next notice under the new key is applied; the generation the old key signed is gone and the generation floor is kept`, s.revocation.notice_sha256 === n3.sha && s.active === null && s.high_water.generation === 2 && !r.ok, { r, s });
  await ch.publish(newKey, rel3);
  const r3 = await open().sync();
  check(`key ${how}: …and the next release under the new key activates`, r3.ok && r3.generation === 3 && (await open().search("exposure")).ok, r3);
  clock = BASE;
}
{
  // The notice alone rests on the lost key: what it says is no longer known to be the publisher's word.
  const oldKey = await makeKey("release-2026old"), ring = keyringOf(oldKey, relKey), dir = tmpRoot(), ch = channelStore();
  const c = createSyncClient({ root: dir, keyring: ring, channel: CHANNEL, transport: memoryTransport(ch.map), now, revocation: revocationHooks({ keyring: ring, channel: CHANNEL, root: dir }) });
  ch.map.set(NOTICE_PATH, await signNotice(buildNotice({ channel: CHANNEL, issuedAt: iso(BASE), ttlS: 86400 }), { privateKey: oldKey.privateKey, keyId: oldKey.keyId }));
  await ch.publish(relKey, rel1);
  const r = await c.sync(), before = await c.search("retry");
  ring[oldKey.keyId].status = "revoked";
  const after = await c.search("retry");
  check("key revoked: a release under a good key is not served on a notice the revoked key signed", r.ok && before.ok && !after.ok && after.reason === "key-not-usable", { r, after });
}
for (const [how, end] of [["revoked", (k) => { k.status = "revoked"; }], ["ended", (k) => { k.not_after = iso(BASE - 1000); }]]) {
  // The client lost state.json, and the newest notice it stored rests on a key that has since ended. The channel
  // offers an older notice, still valid, under another good key.
  const oldKey = await makeKey("release-2026old"), good = await makeKey("release-2026c"), ring = keyringOf(oldKey, good, relKey), dir = tmpRoot(), ch = channelStore();
  const open = () => createSyncClient({ root: dir, keyring: ring, channel: CHANNEL, transport: memoryTransport(ch.map), now, revocation: revocationHooks({ keyring: ring, channel: CHANNEL, root: dir }) });
  const sign = (n, k) => signNotice(n, { privateKey: k.privateKey, keyId: k.keyId });
  const n1 = buildNotice({ channel: CHANNEL, issuedAt: iso(BASE), ttlS: 86400 }), one = await sign(n1, good);
  const n2 = buildNotice({ previous: n1, previousSha: await noticeSha(n1), channel: CHANNEL, issuedAt: iso(BASE), ttlS: 86400, addGenerations: [{ generation: 1, reason_code: "poisoned" }] });
  ch.map.set(NOTICE_PATH, one);
  await ch.publish(relKey, rel1);
  const first = await open().sync();
  ch.map.set(NOTICE_PATH, await sign(n2, oldKey));
  await open().sync();
  end(ring[oldKey.keyId]);
  for (const lost of ["{}", null, "revocation"]) {
    const p = path.join(dir, "state.json"), was = fs.readFileSync(p, "utf8");
    if (lost === null) fs.rmSync(p); else fs.writeFileSync(p, lost === "revocation" ? JSON.stringify({ ...JSON.parse(was), revocation: null }) : lost);
    if (lost !== "revocation") await open().recoverState();
    ch.map.set(NOTICE_PATH, one);
    const r = await open().sync(), found = await open().search("retry");
    check(`key ${how}, client state lost (${lost ?? "no file"}): the older notice is refused and the revoked release stays gone`, first.ok && !r.ok && r.reason === REASONS.NOTICE_ROLLBACK && !found.ok, { first, r, found });
    fs.writeFileSync(p, was);
  }
}
{
  // The same, but the key that signed the newest notice was taken out of the keyring altogether.
  const oldKey = await makeKey("release-2026old"), good = await makeKey("release-2026c"), ring = keyringOf(oldKey, good, relKey), dir = tmpRoot(), ch = channelStore(), entry = ring[oldKey.keyId];
  const open = () => createSyncClient({ root: dir, keyring: ring, channel: CHANNEL, transport: memoryTransport(ch.map), now, revocation: revocationHooks({ keyring: ring, channel: CHANNEL, root: dir }) });
  const sign = (n, k) => signNotice(n, { privateKey: k.privateKey, keyId: k.keyId });
  const n1 = buildNotice({ channel: CHANNEL, issuedAt: iso(BASE), ttlS: 86400 }), one = await sign(n1, good);
  const n2 = buildNotice({ previous: n1, previousSha: await noticeSha(n1), channel: CHANNEL, issuedAt: iso(BASE), ttlS: 86400, addGenerations: [{ generation: 1, reason_code: "poisoned" }] });
  ch.map.set(NOTICE_PATH, one);
  await ch.publish(relKey, rel1);
  await open().sync();
  ch.map.set(NOTICE_PATH, await sign(n2, oldKey));
  await open().sync();
  const newest = path.join(dir, "revocations", `notice-${await noticeSha(n2)}.json`), whole = fs.readFileSync(newest);
  const p = path.join(dir, "state.json"), was = fs.readFileSync(p, "utf8"), stored = path.join(dir, "revocations", `notice-${await noticeSha(n1)}.json`);
  for (const [how, extra] of [["alone", false], ["beside an older one that verifies", true]]) for (const lost of ["{}", null, "revocation"]) {
    delete ring[oldKey.keyId];
    if (extra) fs.writeFileSync(stored, one);
    if (lost === null) fs.rmSync(p); else fs.writeFileSync(p, lost === "revocation" ? JSON.stringify({ ...JSON.parse(was), revocation: null }) : lost);
    if (lost !== "revocation") await open().recoverState();
    ch.map.set(NOTICE_PATH, one);
    const r = await open().sync(), found = await open().search("retry");
    check(`key removed, client state lost (${lost ?? "no file"}), its notice ${how}: no notice is applied`, !r.ok && r.reason === "key-unknown" && !found.ok, { r, found });
    ring[oldKey.keyId] = { ...entry, status: "revoked" };
    const back = await open().sync();
    check("…with the key back in the keyring as revoked, the older notice is a rollback", !back.ok && back.reason === REASONS.NOTICE_ROLLBACK, back);
    fs.writeFileSync(newest, whole.subarray(0, 100)); fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(was), revocation: null }));
    const cut = await open().sync();
    check("…and when its file is damaged too, no other notice is applied", !cut.ok && cut.reason === REASONS.TAMPERED, cut);
    fs.writeFileSync(newest, whole);
    fs.writeFileSync(p, was);
  }
}
{
  // The publisher signs the current notice and release again under the new key, without changing them.
  const oldKey = await makeKey("release-2026old"), newKey = await makeKey("release-2026c"), ring = keyringOf(oldKey, newKey);
  const dir = tmpRoot(), ch = channelStore();
  const open = () => createSyncClient({ root: dir, keyring: ring, channel: CHANNEL, transport: memoryTransport(ch.map), now, revocation: revocationHooks({ keyring: ring, channel: CHANNEL, root: dir }) });
  const n = buildNotice({ channel: CHANNEL, issuedAt: iso(BASE), ttlS: 86400 });
  for (const k of [oldKey, newKey]) { ch.map.set(NOTICE_PATH, await signNotice(n, { privateKey: k.privateKey, keyId: k.keyId })); await ch.publish(k, rel1); if (k === oldKey) { await open().sync(); ring[oldKey.keyId].status = "revoked"; } }
  const r = await open().sync();
  check("key revoked: the same notice and release signed again by the new key restore retrieval", r.ok && (await open().search("retry")).ok, r);
}
{
  // A disk that takes only part of a write must not leave a cut-off notice under its final name.
  const ch = channelStore(), pub = publisher(), dir = tmpRoot();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel1);
  const real = fs.writeSync;
  fs.writeSync = (fd, b, off, len, pos) => (typeof b === "string" ? real(fd, b, off, len) : real(fd, b, off ?? 0, Math.min(len ?? b.length, 100), pos));
  let r;
  try { r = await client(ch, { root: dir }).sync(); } finally { fs.writeSync = real; }
  check("short writes: the stored notice is complete, and retrieval works after a restart", r.ok && (await client(ch, { root: dir }).search("retry")).ok, r);
}

/* ---------- from the verified store to context assembly (INT-052) ---------- */
{
  const passage = (n, over = {}) => ({ path: `src/m${n}.js`, commit: "c".repeat(40), line_start: 3, line_end: 4, text: `const limit = ${n};\nretry(limit);`, ...over });
  const pBase = record("rec_ctx_base", { title: "Base", data: passage(1) });
  const pDep = record("rec_ctx_dep", { title: "Builds on base", data: passage(2), depends_on: ["rec_ctx_base"] });
  const pNote = record("rec_ctx_note", { title: "Names no source", data: { cause: "synthetic" } });
  const pOnNote = record("rec_ctx_on_note", { title: "Builds on the note", data: passage(3), depends_on: ["rec_ctx_note"] });
  const pHeld = record("rec_ctx_held", { title: "Held out", data: passage(4, { eval_holdout: true }) });
  const all = [pBase, pDep, pNote, pOnNote, pHeld];
  const rel = await buildRelease(all, { generation: 1 });
  const ch = channelStore(), pub = publisher(), dir = tmpRoot(), c = client(ch, { root: dir });
  check("context: nothing synced, no generation", (await c.contextGeneration()).ok === false);
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel);
  await c.sync();
  const ask = async (generation) => assembleContext({ query: "retry limit", hits: all.map((r, i) => ({ record_id: r.record_id, score: 9 - i })), generation, budget_tokens: 2000, rights: () => true });
  const g1 = await c.contextGeneration(), a1 = await ask(g1.generation);
  const included = (a) => a.citations.map((x) => x.record_id).sort().join();
  const why = (a, id) => a.excluded.find((x) => x.record_id === id)?.reason;
  check("context: the client's verified records are accepted, with the source each names in its signed data", g1.ok && a1.ok && included(a1) === "rec_ctx_base,rec_ctx_dep,rec_ctx_on_note" && a1.manifest_sha256 === "sha256:" + await manifestSha(rel.manifest) && a1.citations[0].citation === `[C1] src/m1.js:L3-L4@${"c".repeat(40)}` && a1.text.includes("const limit = 1;"), a1);
  check("context: a record that names no source, and a held-out one, are excluded with the reason", why(a1, "rec_ctx_note") === "provenance_invalid" && why(a1, "rec_ctx_held") === "heldout_evaluation", a1.excluded);
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, addRecords: [{ record_id: "rec_ctx_base", digest: digestOf(rel, "rec_ctx_base"), reason_code: "poisoned" }] })).bytes);
  await c.sync();
  const g2 = await c.contextGeneration(), a2 = await ask(g2.generation);
  check("context: a revoked record and what builds on it are not in the next generation", included(a2) === "rec_ctx_on_note" && !JSON.stringify(g2.generation.records).includes("const limit = 1"), a2);
  const f = path.join(c.dirs.gens, fs.readdirSync(c.dirs.gens)[0], "objects", digestOf(rel, "rec_ctx_dep").slice(7));
  const good = fs.readFileSync(f);
  fs.writeFileSync(f, good.toString().replace("limit = 2", "limit = 9"));
  const bad = await c.contextGeneration();
  check("context: a changed object gives no generation at all (local-tampered)", !bad.ok && bad.reason === REASONS.TAMPERED && bad.generation === undefined, bad);
  fs.writeFileSync(f, good);
  clock = T0 + NOTICE_OFFSET + 3 * 86400e3;
  const old = await c.contextGeneration();
  check("context: nor does a stale one", !old.ok && old.reason === REASONS.STALE, old);
  clock = BASE;
}

/* ---------- local tampering cannot un-revoke ---------- */
async function revokedSetup() {
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next({ addRecords: [{ record_id: "rec_fix_alpha", digest: null, reason_code: "secret-leak" }] })).bytes);
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  const c = client(ch, { root: dir });
  await c.sync();
  return { ch, dir, c };
}
{
  const { ch, dir } = await revokedSetup();
  const p = path.join(dir, "state.json");
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  j.revocation = null;
  fs.writeFileSync(p, JSON.stringify(j));
  const s = await client(ch, { root: dir }).search("retry");
  check("local tamper: clearing the applied notice from state.json fails closed at once (stale)", !s.ok && s.reason === REASONS.STALE, s);
}
{
  const { ch, dir } = await revokedSetup();
  const nd = path.join(dir, "revocations");
  const f = path.join(nd, fs.readdirSync(nd)[0]);
  const e = JSON.parse(fs.readFileSync(f, "utf8"));
  e.signature.sig = (e.signature.sig[0] === "A" ? "B" : "A") + e.signature.sig.slice(1);
  fs.writeFileSync(f, JSON.stringify(e));
  const s = await client(ch, { root: dir }).search("retry");
  check("local tamper: an edited notice file fails closed (local-tampered)", !s.ok && s.reason === REASONS.TAMPERED, s);
  fs.rmSync(f);
  const s2 = await client(ch, { root: dir }).search("retry");
  check("local tamper: a deleted notice file fails closed (local-tampered)", !s2.ok && s2.reason === REASONS.TAMPERED, s2);
}
{
  const { ch, dir } = await revokedSetup();
  const p = path.join(dir, "state.json");
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  j.revocation = { notice_sha256: j.revocation.notice_sha256, failed_closed: false, extra: 1 };
  fs.writeFileSync(p, JSON.stringify(j));
  const st = await client(ch, { root: dir }).status();
  check("local tamper: an unexpected field in the revocation state is state-corrupt", st.state === "unavailable" && st.reason === SYNC_REASONS.STATE_CORRUPT, st);
}

/* ---------- independent review findings (regressions) ---------- */
async function revokedGen2() {
  // N1 applied, gen 2 active; N2 revokes gen 2 and rolls back to gen 1.
  const ch = channelStore();
  const pub = publisher();
  const n1 = await pub.next();
  ch.map.set(NOTICE_PATH, n1.bytes);
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  await client(ch, { root: dir }).sync();
  await ch.publish(relKey, rel2);
  await client(ch, { root: dir }).sync();
  const n2 = await pub.next({ issuedAt: T0 + 60e3, addGenerations: [{ generation: 2, reason_code: "poisoned" }], rollbackTo: { generation: 1, manifest_sha256: sha1 } });
  ch.map.set(NOTICE_PATH, n2.bytes);
  await client(ch, { root: dir }).sync();
  return { ch, dir, n1, n2 };
}
{
  // A client killed after it stored a notice and before state.json recorded it.
  const { ch, dir, n2 } = await revokedGen2(), p = path.join(dir, "state.json");
  const j = JSON.parse(fs.readFileSync(p, "utf8")), gen2 = { generation: j.high_water.generation, manifest_sha256: j.high_water.manifest_sha256 };
  fs.writeFileSync(p, JSON.stringify({ ...j, revocation: null, active: gen2, retained: [] }));
  await client(ch, { root: dir }).sync();
  const c = client(ch, { root: dir }), st = await c.status(), now = c.loadState().state;
  check("a stored notice that state.json does not name is applied again, also against the active generation", now.revocation?.notice_sha256 !== undefined && gen2.generation === 2 && st.generation !== 2 && now.active?.generation !== 2 && !!n2, { st, now });
}
{
  const { ch, dir, n1 } = await revokedGen2();
  fs.writeFileSync(path.join(dir, "state.json"), "{}");
  const rec = await client(ch, { root: dir }).recoverState();
  ch.map.set(NOTICE_PATH, n1.bytes);
  await ch.publish(relKey, rel2);
  const r = await client(ch, { root: dir }).sync();
  const st = await client(ch, { root: dir }).status();
  check("review R1: after recoverState, replaying the older notice with the revoked generation is refused (notice-rollback); nothing serves gen 2", rec.ok && !r.ok && r.reason === REASONS.NOTICE_ROLLBACK && st.generation !== 2, { rec, r, st });
  check("review R1: recoverState seeds the revocation floor from the stored notice (fail closed until the next good sync)", client(ch, { root: dir }).loadState().state.revocation?.failed_closed === true);
}
{
  const { ch, dir, n1 } = await revokedGen2();
  const p = path.join(dir, "state.json");
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  j.revocation = null;
  fs.writeFileSync(p, JSON.stringify(j));
  ch.map.set(NOTICE_PATH, n1.bytes);
  await ch.publish(relKey, rel2);
  const r = await client(ch, { root: dir }).sync();
  check("review R1: with the applied notice cleared from state.json, a replayed older notice is still refused (stored notices are the floor) — local edits never un-revoke", !r.ok && r.reason === REASONS.NOTICE_ROLLBACK && (await client(ch, { root: dir }).status()).generation !== 2, r);
}
{
  // R3: a client that already failed closed rolls back when a later notice names a retained target.
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel1);
  const c = client(ch);
  await c.sync();
  await ch.publish(relKey, rel2);
  await c.sync();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, addGenerations: [{ generation: 2, reason_code: "poisoned" }] })).bytes);
  await c.sync();
  const failed = await c.status();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 120e3, rollbackTo: { generation: 1, manifest_sha256: sha1 } })).bytes);
  await c.sync();
  check("review R3: a failed-closed client rolls back when a later notice names a retained generation", failed.state === "unavailable" && (await c.status()).generation === 1, { failed, now: await c.status() });
}
{
  check("review R2: the default notice validity (the revocation-suppression bound) is 2 days", POLICY_DEFAULTS.max_notice_validity_s === 2 * 86400);
}

/* ---------- crashes around revocation ---------- */
for (const stepName of ["fetch-revocation", "apply-revocation"]) {
  const ch = channelStore();
  const pub = publisher();
  ch.map.set(NOTICE_PATH, (await pub.next()).bytes);
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  await client(ch, { root: dir }).sync();
  ch.map.set(NOTICE_PATH, (await pub.next({ issuedAt: T0 + 60e3, addRecords: [{ record_id: "rec_fix_beta", digest: null, reason_code: "incorrect" }] })).bytes);
  let crashed = false;
  try { await client(ch, { root: dir, faults: (s) => { if (s === stepName) { crashed = true; throw new SimulatedCrash(s); } } }).sync(); } catch (e) { if (!(e instanceof SimulatedCrash)) throw e; }
  const c = client(ch, { root: dir });
  const before = await c.search("freshness");
  await c.sync();
  const after = await c.search("freshness");
  check(`crash before ${stepName}: the previous notice still applies, retrieval still verifies, and the next sync applies the new one`, crashed && before.ok && ids(before).includes("rec_fix_beta") && after.ok && !ids(after).includes("rec_fix_beta"), { before: ids(before), after: ids(after) });
}

/* ---------- publisher helpers and validation ---------- */
{
  const recs = [recA, recB, recD, recE];
  check("publisher: dependentClosure follows depends_on transitively", JSON.stringify(dependentClosure(recs, ["rec_fix_alpha"])) === JSON.stringify(["rec_fix_delta", "rec_fix_epsilon"]));
  const cyc1 = record("rec_cyc_one", { depends_on: ["rec_cyc_two"] }), cyc2 = record("rec_cyc_two", { depends_on: ["rec_cyc_one"] });
  check("publisher: a dependency cycle terminates", JSON.stringify(dependentClosure([cyc1, cyc2], ["rec_cyc_one"])) === JSON.stringify(["rec_cyc_two"]));
  const plan = admissionPlan(recs, ["rec_fix_alpha"]);
  check("publisher: admissionPlan lists the candidates for INT-025 to move to revoked, marking dependents", plan.length === 3 && plan.find((p) => p.record_id === "rec_fix_alpha").dependent === false && plan.find((p) => p.record_id === "rec_fix_epsilon").dependent === true && plan.every((p) => p.candidate_id.startsWith("cnd_")), plan);
  const a = buildNotice({ channel: CHANNEL, issuedAt: iso(T0), ttlS: 3600, addRecords: [{ record_id: "rec_fix_alpha", digest: null, reason_code: "poisoned" }], records: recs });
  const b = buildNotice({ channel: CHANNEL, issuedAt: iso(T0), ttlS: 3600, addRecords: [{ record_id: "rec_fix_alpha", digest: null, reason_code: "poisoned" }], records: [...recs].reverse() });
  check("publisher: buildNotice is reproducible and lists dependents explicitly", JSON.stringify(a) === JSON.stringify(b) && a.revoked_records.map((r) => r.record_id).join() === "rec_fix_alpha,rec_fix_delta,rec_fix_epsilon", a.revoked_records);
  const n2 = buildNotice({ previous: a, previousSha: await noticeSha(a), channel: CHANNEL, issuedAt: iso(T0 + 1000), ttlS: 3600, addGenerations: [{ generation: 2, reason_code: "poisoned" }] });
  check("publisher: the next notice keeps every earlier entry and links the previous digest", n2.sequence === 2 && n2.revoked_records.length === 3 && n2.revoked_generations.length === 1 && n2.previous_notice_sha256 === await noticeSha(a) && checkSuccession(a, await noticeSha(a), n2, await noticeSha(n2)).ok);
  const nowS = Math.floor(T0 / 1000) + 10;
  const mut = (f) => { const n = JSON.parse(JSON.stringify(a)); f(n); return validateNotice(n, { channel: CHANNEL, nowS, policy: POLICY_DEFAULTS }); };
  check("validate: the publisher's notice is valid", validateNotice(a, { channel: CHANNEL, nowS, policy: POLICY_DEFAULTS }).ok);
  const cases = [
    ["an unknown field", (n) => { n.note = 1; }, REASONS.NOTICE_MALFORMED],
    ["an unknown reason code", (n) => { n.revoked_records[0].reason_code = "because"; }, REASONS.NOTICE_MALFORMED],
    ["unsorted records", (n) => { n.revoked_records.reverse(); }, REASONS.NOTICE_MALFORMED],
    ["a duplicated generation", (n) => { n.revoked_generations = [{ generation: 2, reason_code: "poisoned" }, { generation: 2, reason_code: "poisoned" }]; }, REASONS.NOTICE_MALFORMED],
    ["a rollback target that is itself revoked", (n) => { n.revoked_generations = [{ generation: 2, reason_code: "poisoned" }]; n.rollback_to = { generation: 2, manifest_sha256: "a".repeat(64) }; }, REASONS.NOTICE_MALFORMED],
    ["a rollback target below min_generation", (n) => { n.min_generation = 3; n.rollback_to = { generation: 2, manifest_sha256: "a".repeat(64) }; }, REASONS.NOTICE_MALFORMED],
    ["sequence 1 with a previous digest", (n) => { n.previous_notice_sha256 = "a".repeat(64); }, REASONS.NOTICE_MALFORMED],
    ["another channel", (n) => { n.channel = "intel-other"; }, REASONS.NOTICE_WRONG_CHANNEL],
    ["a validity longer than the policy", (n) => { n.expires_at = iso(T0 + 8 * 86400e3); }, REASONS.NOTICE_VALIDITY_TOO_LONG],
    ["an issue time in the future", (n) => { n.issued_at = iso(T0 + 3600e3); n.expires_at = iso(T0 + 7200e3); }, REASONS.NOTICE_NOT_YET_VALID],
  ];
  for (const [label, f, reason] of cases) { const r = mut(f); check(`validate: ${label} is refused (${reason})`, !r.ok && r.reason === reason, r); }
  const view = noticeView(a, "0".repeat(64));
  const live = filterRecords([recA, recB, recD, recE].map((r) => ({ record: r, digest: "sha256:" + "1".repeat(64) })), view);
  check("filter: filterRecords keeps only beta; a missing dependency also removes the dependent", JSON.stringify(live.map((x) => x.record.record_id)) === JSON.stringify(["rec_fix_beta"]) && filterRecords([{ record: recD, digest: "sha256:" + "2".repeat(64) }], noticeView(buildNotice({ channel: CHANNEL, issuedAt: iso(T0), ttlS: 60 }), "0".repeat(64))).length === 0);
  check("filter: with no verified notice nothing is served", filterRecords([{ record: recB, digest: "x" }], null).length === 0);
}

/* ---------- module hygiene, contract and docs ---------- */
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/revocation.mjs"), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  check("hygiene: revocation imports only node:fs, node:path, node:crypto and the envelope module; no logging", JSON.stringify(imports) === JSON.stringify(["node:fs", "node:path", "node:crypto", "./signed-envelope.mjs"]) && !/console\./.test(src), imports);
  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/revocation-notice.v1.json"), "utf8"));
  check("contract: schema, version and provides match the interface registry", contract.schema === "intel.revocation-notice" && contract.version === REVOCATION_CONTRACT_VERSION && contract.provides === "intel.revocation-notice.v1");
  const iface = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/interfaces.v1.json"), "utf8"));
  check("contract: INT-029 provides intel.revocation-notice.v1 in interfaces.v1.json", iface.items.some((e) => e.id === "INT-029" && e.provides.includes("intel.revocation-notice.v1")));
  check("contract: fields, entry fields, reason codes, reasons and policy equal the module's", JSON.stringify(contract.notice.fields) === JSON.stringify(NOTICE_FIELDS) && JSON.stringify(contract.notice.generation_entry_fields) === JSON.stringify(GENERATION_ENTRY_FIELDS) && JSON.stringify(contract.notice.record_entry_fields) === JSON.stringify(RECORD_ENTRY_FIELDS) && JSON.stringify(contract.reason_codes) === JSON.stringify(REASON_CODES) && JSON.stringify(contract.reasons) === JSON.stringify(Object.values(REASONS)) && JSON.stringify(contract.policy.defaults) === JSON.stringify(POLICY_DEFAULTS) && JSON.stringify(contract.policy.caps) === JSON.stringify(POLICY_CAPS) && contract.path === NOTICE_PATH);
  const doc = fs.readFileSync(path.join(root, "docs/intel/revocation.md"), "utf8");
  const missing = [...Object.values(REASONS), ...REASON_CODES].filter((r) => !doc.includes("`" + r + "`"));
  check("docs: docs/intel/revocation.md names every reason and reason code", missing.length === 0, missing);
}

for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-revocation checks passed`);
process.exit(nfail ? 1 : 0);
