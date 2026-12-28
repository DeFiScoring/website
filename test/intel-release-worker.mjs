/* From a reviewer's decision to a local client, nothing stubbed between
 * (INT-025 to INT-029: #1093 to #1097).
 *
 * Decisions on the durable logs (knowledge.mjs) -> signed release and notice ->
 * R2 -> the bundled release Worker in local workerd -> HTTP on loopback -> the
 * sync client in its own process, stopped with SIGKILL at every step and
 * before every file operation. Throw-away keys, synthetic records and people, no account.
 *   node --no-warnings test/intel-release-worker.mjs
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { bundleIntelWorker } from "./fixtures/intel/pipeline/bundle.mjs";
import { createKnowledge } from "../tools/intel/lib/knowledge.mjs";
import { ADMISSION_CONTRACT } from "../tools/intel/lib/admission.mjs";
import { permits } from "../tools/intel/lib/rights.js";
import * as M from "../tools/intel/lib/release-manifest.mjs";
import * as P from "../tools/intel/lib/release-publish.mjs";
import * as V from "../tools/intel/lib/revocation.mjs";
import { PATHS, STEPS } from "../tools/intel/lib/sync-client.mjs";
import { stageEvidence } from "./lib/intel-evidence.mjs";
import { writeChannel } from "../tools/intel/lib/channel-store.mjs";
import { generateSigningKeyPair } from "../tools/intel/lib/signature.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 700)}` : ""}`);
}
const enc = (s) => new TextEncoder().encode(s), sha = (s) => createHash("sha256").update(s).digest("hex");
const T0 = Math.floor(Date.now() / 1000) * 1000, DAY = 86400_000, iso = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";
const CHANNEL = "intel-knowledge", KEY = "release-syn";

// ---------------------------------------------------------------- decisions
let clock = T0 - 3600_000;
const db = new D1(path.join(root, "tools/intel/infra/migrations"));
const grant = (id, roles, duties) => ({ id, roles, ...(duties ? { duties } : {}), granted_by: "owner-designate", granted_at: iso(T0 - DAY), expires_at: iso(T0 + 20 * DAY) });
const k = createKnowledge({ db, environment: "intel-local", now: () => (clock += 1000), registry: { version: 1, grants: [grant("eng-1", ["engineering-reviewer"]), grant("rev-1", ["revocation-reviewer"]), grant("steward-1", [], ["rights-steward"])] } });
const who = (id) => ({ id, key_id: `key-${id}`, issued_at: iso(T0 - DAY) });
const must = async (p) => { const r = await p; if (!r.ok) throw new Error(JSON.stringify(r)); return r; };
const store = new Map(), put = async (b) => { const d = await M.sha256Digest(b); store.set(d, b); return d; }, getObject = async (d) => store.get(d) ?? null;
const cite = [{ kind: "ci-test-result", digest: await put(enc("synthetic log")) }];
stageEvidence(db.db, cite[0]);
async function admit(n, uses = ["storage", "indexing", "rag", "redistribution"]) {
  const uri = `kb://synthetic/${n}`, first = await must(k.observe({ kind: "knowledge", agent_id: "intel-processor", agent_ref: n, source: { system: "synthetic", uri }, source_revision: "r1", content_digest: "sha256:" + sha(n), observed_at: iso(clock) }));
  const id = first.canonical_id;
  const digest = await put(P.candidateBytes({ record_id: id, kind: "repair-pattern", title: `Repair ${n}`, data: { cause: "synthetic" } }));
  const item_id = (await must(k.submit("intel-processor", { command: "submit", submission: { contract: ADMISSION_CONTRACT, subject: { kind: "repair-pattern", id, digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "collector", id: "gha-collector" }, evidence: [] } }))).item.item_id;
  await must(k.submit("intel-processor", { command: "promote", item_id, evidence: cite }));
  await must(k.decide(who("eng-1"), { command: "open_review", item_id }));
  for (const use of uses) await must(k.decide(who("steward-1"), { command: "record_right", subject: id, use, state: "granted", source: "internal_authored", licence_ref: "INTERNAL-SYN-1", grantor: "synthetic-owner", valid_from: iso(T0 - DAY) }));
  await must(k.decide(who("eng-1"), { command: "approve", item_id, digest, evidence: cite, rationale: "Reproduced locally." }));
  return { id, item_id, media_type: "application/json" };
}
const one = await admit("one"), two = await admit("two");
const listed = ({ item_id, media_type }) => ({ item_id, media_type });

// ---------------------------------------------------------------- releases
const kp = await generateSigningKeyPair(), stranger = await generateSigningKeyPair(), signer = { keyId: KEY, privateKey: kp.privateKey };
const trustedKeys = { [KEY]: { publicKey: await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: kp.public_key.x ?? kp.public_key }, { name: "Ed25519" }, false, ["verify"]) } };
const keyring = { [KEY]: { identity: "release", public_key: kp.public_key, not_before: iso(T0 - DAY), not_after: iso(T0 + 100 * DAY), status: "active" } };
let notice = null, noticeSha = null, prev = null;
const nextNotice = async (at, o = {}) => { notice = V.buildNotice({ channel: CHANNEL, issuedAt: at, ttlS: 2 * 86400, previous: notice, previousSha: noticeSha, ...o }); noticeSha = await V.noticeSha(notice); return V.signNotice(notice, signer); };
async function release(at, items) {
  const s = await k.load(), rightsPermit = (subject, uses, t) => permits(s.ledger, s.xw, subject.id, uses, t), generation = (prev?.generation ?? 0) + 1;
  const b = await M.buildManifest({ admission: s.adm, items: items.map(listed), generation, previous: prev && { generation: prev.generation, manifest_digest: prev.digest, manifest: prev.manifest }, created_at: iso(at), expires_at: iso(at + 10 * DAY) }, { rightsPermit, getObject });
  if (!b.ok) return b;
  const bytes = await nextNotice(at);
  const p = await P.publishChannel({ release: await M.signManifest(b.manifest, signer), verify: { trustedKeys, current: prev && { generation: prev.generation, manifest_digest: prev.digest } }, log: s.adm.log, getObject, rightsPermit, channel: { name: CHANNEL, previous: prev && { generation: prev.generation, manifest_sha256: prev.manifest_sha256 } }, notice, signer, now: iso(at) });
  if (!p.ok) return p;
  prev = { generation, manifest: b.manifest, digest: await M.manifestDigest(b.manifest), manifest_sha256: p.manifest_sha256 };
  return { ok: true, at, excluded: b.excluded, files: p.files, notice: bytes, records: p.records };
}
const r1 = await release(T0 - 600_000, [one]), r2 = await release(T0 - 300_000, [one, two]);
check("two releases are built from the stored decisions, with the stored rights", r1.ok && r2.ok, [r1.reason, r2.reason, r2.detail]);

// ---------------------------------------------------------------- the Worker
const TOKEN = "synthetic-sync-token-" + "s".repeat(24), OLD = "synthetic-old-token-" + "o".repeat(24), LATE = "synthetic-late-token-" + "l".repeat(24);
const entry = (t, o = {}) => ({ client: "laptop-1", sha256: sha(t), status: "active", not_before: iso(T0 - DAY), not_after: iso(T0 + 20 * DAY), ...o });
const HASHES = { k1: entry(TOKEN), k0: entry(OLD, { status: "revoked" }), k2: entry(LATE, { not_before: iso(T0 - 5 * DAY), not_after: iso(T0 - DAY) }) };
const bundle = await bundleIntelWorker("tools/intel/worker/release.js");
check("the bundle holds only tools/intel files, and no database, queue, quarantine or signing code", bundle.inputs.length > 3 && bundle.inputs.every((f) => f.startsWith("tools/intel/")) && !bundle.inputs.some((f) => /d1-stores|pipeline|queue|quarantine|review|knowledge|event-log|signature|channel-store/.test(f)), bundle.inputs);
{
  const inv = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/bindings.v1.json"), "utf8")), deploy = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/infra/deploy.v1.json"), "utf8"));
  check("it has no config and no binding in the inventory, and the deployment hold is on", !!inv.planned_workers["intel-release"] && !inv.bindings.some((b) => b.binding === "INTEL_RELEASES") && !fs.readdirSync(path.join(root, "tools/intel/infra")).some((f) => /release/.test(f)) && deploy.deployment_hold === true);
}
const { Miniflare, convertV4MiniflareOptions } = await import(path.join(root, "node_modules/miniflare/dist/src/index.js"));
const start = (bindings, r2Buckets = { INTEL_RELEASES: "releases" }) => new Miniflare(convertV4MiniflareOptions({ cf: false, modules: true, compatibilityDate: "2025-01-01", script: fs.readFileSync(bundle.scriptPath, "utf8"), bindings: { INTEL_ENVIRONMENT: "intel-local", INTEL_SYNC_TOKEN_HASHES: JSON.stringify(HASHES), ...bindings }, r2Buckets, outboundService: () => new Response("outbound disabled", { status: 503 }) }));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-release-"));
const mf = start({});
let n = 0;
try {
  const url = new URL("/releases/", await mf.ready).href, bucket = await mf.getR2Bucket("INTEL_RELEASES");
  const write = (r, floor) => writeChannel({ bucket, files: r.files, notice: r.notice, keyring, channel: CHANNEL, now: iso(r.at), floor });
  const dir = () => path.join(tmp, `c${n++}`);
  /** One client process. */
  const client = (d, o = {}) => new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", path.join(root, "test/fixtures/intel/release/client.mjs"), JSON.stringify({ root: d, url, keyring, channel: CHANNEL, ...o })], { env: { PATH: process.env.PATH, INTEL_SYNC_TOKEN: o.token ?? TOKEN }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (x) => { out += x; }); p.stderr.on("data", (x) => { err += x; });
    p.on("close", (code, signal) => { let r = null; try { r = JSON.parse(out.trim().split("\n").at(-1)); } catch { /* killed */ } resolve({ ...r, signal, err }); });
  });
  const ONE = [one.id].join(), BOTH = [one.id, two.id].sort().join();
  const w1 = await write(r1, null);

  console.log("one client, two releases");
  const d = dir();
  const s1 = await client(d);
  check("the first release is fetched over HTTP, verified and activated", w1.ok && s1.sync?.outcome === "activated" && s1.ids.join() === ONE, s1);
  const w2 = await write(r2, w1.floor);
  check("the second one follows, and a repeat changes nothing", (await client(d)).ids.join() === BOTH && (await client(d)).sync.outcome === "unchanged");
  check("the token is in no file the client wrote", !fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).some((e) => fs.readFileSync(path.join(e.parentPath, e.name), "utf8").includes(TOKEN)));

  console.log("who may read, and what");
  const ask = async (p, { token = TOKEN, ...init } = {}) => { const r = await mf.dispatchFetch("https://release.invalid" + p, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) } }); return { status: r.status, text: await r.text() }; };
  const latest = "/releases/manifests/latest", object = "/releases/" + [...r2.files.keys()].find((x) => x.startsWith("objects/"));
  check("the three paths answer a live token", (await ask(latest)).status === 200 && (await ask("/releases/revocations/latest")).status === 200 && (await ask(object)).status === 200);
  for (const [name, token] of [["none", null], ["unknown", "u".repeat(40)], ["revoked", OLD], ["expired", LATE], ["short", "short"]]) check(`token ${name}: 401 on every path`, (await Promise.all([latest, object, "/quarantine/x"].map((p) => ask(p, { token })))).every((r) => r.status === 401 && !r.text.includes("payload")));
  for (const m of ["POST", "PUT", "DELETE", "PATCH"]) check(`${m}: 405, nothing changes`, (await ask(latest, { method: m })).status === 405);
  await bucket.put("quarantine/sha256/" + "a".repeat(64), "secret"); await bucket.put("private", "secret");
  const odd = ["/", "/healthz", "/releases/", "/releases/private", "/releases/quarantine/sha256/" + "a".repeat(64), "/releases/objects/sha256/../../../private", "/releases/objects/sha256/%2e%2e/private", object + "/", object.toUpperCase(), latest + "?x=1", "/releases/objects/sha256/" + "b".repeat(64)];
  const got = await Promise.all(odd.map((p) => ask(p)));
  check("other keys, traversal, queries and unknown digests: 404", got.every((r) => r.status === 404 && !r.text.includes("secret")), got.map((r, i) => [odd[i], r.status]));
  const refused = await client(dir(), { token: OLD });
  check("a client with a revoked token gets nothing", refused.sync?.ok === false && refused.ids.length === 0, refused);
  const kept = await client(d, { token: OLD });
  check("a client whose token is revoked keeps the release it verified, and learns why", kept.sync.ok === false && /unauthorized|denied|refused|auth/.test(kept.sync.reason) && kept.ids.join() === BOTH, kept);

  console.log("process killed at every step");
  for (const step of STEPS) {
    const c = dir(), m1 = { ...r1 };
    // The older release first, so there is a generation to keep.
    for (const key of [PATHS.revocation, PATHS.manifest]) await bucket.put(key, m1.files.get(key) ?? m1.notice);
    await bucket.put(PATHS.revocation, r1.notice);
    const before = await client(c);
    await bucket.put(PATHS.revocation, r2.notice); await bucket.put(PATHS.manifest, r2.files.get(PATHS.manifest));
    const dead = await client(c, { die: step });
    const during = await client(c, { read: true });
    const after = await client(c);
    const left = [...fs.readdirSync(path.join(c, "staging")), ...fs.readdirSync(c).filter((f) => /tmp|stale|\.lock/.test(f))];
    check(`killed at "${step}": it still serves a whole release, and the next run finishes`, before.ids.join() === ONE && dead.signal === "SIGKILL" && during.ids.join() === (step === "cleanup" ? BOTH : ONE) && after.sync?.ok && after.ids.join() === BOTH && !left.length, { before: before.ids, dead: dead.signal, during, after, left });
  }
  {
    // Not only at a step: before every single call that changes a file, the lock's included.
    // From nothing, and as an update of a client that already serves the first release.
    const put = async (r) => { await bucket.put(PATHS.revocation, r.notice); await bucket.put(PATHS.manifest, r.files.get(PATHS.manifest)); };
    const served = dir();
    await put(r1); await client(served); await put(r2);
    for (const [name, from, whole] of [["a first sync", null, ["", BOTH]], ["an update", served, [ONE, BOTH]]]) {
      const at = async (k) => { const c = dir(); if (from) fs.cpSync(from, c, { recursive: true }); const x = await client(c, { dieAtWrite: k }), seen = await client(c, { read: true }), fin = await client(c); return { k, killed: x.signal === "SIGKILL", seen, fin }; };
      const runs = [];
      while (runs.every((r) => r.killed) && runs.length < 200) runs.push(...await Promise.all([1, 2, 3, 4].map((i) => at(runs.length + i))));
      const killed = runs.filter((r) => r.killed).length, bad = runs.find(({ seen, fin }) => !whole.includes(seen.ids.join()) || fin.ids.join() !== BOTH);
      check(`${name} killed before each of its ${killed} file operations: only a whole release is served, and the next run finishes`, killed > 20 && runs.length < 200 && !bad, bad ?? killed);
    }
  }
  {
    const c = dir(); await client(c);
    fs.writeFileSync(path.join(c, "sync.lock"), JSON.stringify({ pid: process.pid, start: "another-boot:1", at: Date.now() }));
    check("a lock whose process number now belongs to another program is taken over", (await client(c)).sync?.outcome === "unchanged");
    const start = fs.existsSync("/proc/self/stat") ? undefined : null;
    fs.writeFileSync(path.join(c, "sync.lock"), JSON.stringify({ pid: process.pid, at: Date.now() - (start === null ? 0 : 60_000) }));
    check("a recent lock of a running process is respected", (await client(c)).sync?.reason === "sync-in-progress");
    fs.writeFileSync(path.join(c, "sync.lock"), JSON.stringify({ pid: process.pid, at: Date.now() - 2 * DAY }));
    check("one without a start time is given up after a day", (await client(c)).sync?.outcome === "unchanged");
    if (start === undefined) {
      // Two containers on one directory: the other one's process 1 is not this one's.
      const lock = (ms) => fs.writeFileSync(path.join(c, "sync.lock"), JSON.stringify({ pid: process.pid, start: "another-boot:1", space: "pid:[1]", at: Date.now() - ms }));
      lock(60_000); const held = await client(c);
      lock(2 * 3600_000); const old = await client(c);
      check("a lock from another container is respected for an hour, whatever its process number is here", held.sync?.reason === "sync-in-progress" && old.sync?.outcome === "unchanged", [held.sync, old.sync]);
    }
    const both = await Promise.all(Array.from({ length: 6 }, () => client(c)));
    check("six clients on one directory at once: each finishes or steps back, and the release stays whole", both.every((r) => (r.sync?.ok || r.sync?.reason === "sync-in-progress") && r.ids.join() === BOTH) && !fs.existsSync(path.join(c, "sync.lock")), both.map((r) => r.sync));
  }

  console.log("damaged local files, a hostile channel, offline and expiry");
  for (const [name, edit] of [["object", (c) => { const g = path.join(c, "generations"), x = fs.readdirSync(g).at(-1), o = path.join(g, x, "objects"); fs.writeFileSync(path.join(o, fs.readdirSync(o)[0]), "{}"); }], ["index", (c) => { const g = path.join(c, "generations"); fs.writeFileSync(path.join(g, fs.readdirSync(g).at(-1), "index.json"), "{}"); }], ["signed manifest", (c) => { const g = path.join(c, "generations"); fs.writeFileSync(path.join(g, fs.readdirSync(g).at(-1), "manifest.envelope.json"), "{}"); }]]) {
    const c = dir(); await client(c); edit(c);
    const read = await client(c, { read: true }), fixed = await client(c);
    check(`a changed local ${name}: nothing is served until the next sync restores it`, read.ids.length === 0 && read.reason && fixed.sync?.ok && fixed.ids.join() === BOTH, [read, fixed]);
  }
  {
    const good = r2.files.get(PATHS.manifest), v = JSON.parse(new TextDecoder().decode(good));
    const forged = await V.signNotice(notice, { keyId: KEY, privateKey: stranger.privateKey });
    const c = dir(); await client(c);
    for (const [name, key, bytes, restore] of [["an older signed release", PATHS.manifest, r1.files.get(PATHS.manifest), good], ["a manifest with a changed payload", PATHS.manifest, enc(JSON.stringify({ ...v, payload: v.payload.slice(0, -4) + "AAAA" })), good], ["an older signed notice", PATHS.revocation, r1.notice, r2.notice], ["a notice signed by a stranger", PATHS.revocation, forged, r2.notice]]) {
      await bucket.put(key, bytes);
      const r = await client(c), fresh = name.startsWith("an older") ? null : await client(dir());
      check(`${name}: refused, and what was verified stays`, r.sync?.ok === false && r.ids.join() === BOTH && (!fresh || fresh.ids.length === 0), [r.sync, fresh?.sync]);
      await bucket.put(key, restore);
    }
    const off = await client(c, { url: "http://127.0.0.1:9/releases/" });
    check("offline: the verified release keeps serving", off.sync?.outcome === "offline" && off.ids.join() === BOTH, off);
    const late = await client(c, { url: "http://127.0.0.1:9/releases/", skew: 11 * DAY });
    check("offline past its expiry: nothing is served", late.sync?.ok === false && late.ids.length === 0 && !!late.reason, late);
  }

  console.log("a revoked right reaches the client");
  {
    await must(k.decide(who("steward-1"), { command: "revoke_right", subject: one.id, uses: ["rag"], reason: "licence withdrawn" }));
    const r3 = await release(T0 - 100_000, [one, two]);
    check("the next release leaves the item out although its approval still stands", r3.ok && r3.records.map((x) => x.record.record_id).join() === two.id && r3.excluded.length === 1 && r3.excluded[0].item_id === one.item_id && r3.excluded[0].reason === "rights-not-permitted", [r3.reason, r3.excluded]);
    await must(k.decide(who("rev-1"), { command: "revoke", item_id: one.item_id, rationale: "The right was withdrawn." }));
    const bytes = await nextNotice(T0 - 50_000, { addRecords: [{ record_id: one.id, reason_code: "rights-withdrawn" }], records: r2.records.map((x) => x.record) });
    const w = await writeChannel({ bucket, notice: bytes, keyring, channel: CHANNEL, now: iso(T0 - 50_000), floor: w2.floor });
    const after = await client(d);
    check("with the notice alone, the client stops serving it", w.ok && after.ids.join() === two.id, [w.reason, after]);
    check("and stays so offline", (await client(d, { url: "http://127.0.0.1:9/releases/" })).ids.join() === two.id);
    check("a new client never receives it", !(await client(dir())).ids.includes(one.id));
  }
} finally { await mf.dispose(); }

console.log("closed by default");
for (const [name, bindings, buckets] of [["no token list", { INTEL_SYNC_TOKEN_HASHES: "" }], ["one malformed entry", { INTEL_SYNC_TOKEN_HASHES: JSON.stringify({ ...HASHES, bad: { client: "x" } }) }], ["a token that lives for years", { INTEL_SYNC_TOKEN_HASHES: JSON.stringify({ k1: entry(TOKEN, { not_after: iso(T0 + 900 * DAY) }) }) }], ["an unknown environment", { INTEL_ENVIRONMENT: "production" }], ["a binding it does not know", {}, { INTEL_RELEASES: "releases", INTEL_QUARANTINE: "quarantine" }], ["no bucket", {}, {}]]) {
  const m = start(bindings, buckets);
  try { check(`${name}: 503 for everyone`, (await m.dispatchFetch("https://release.invalid/releases/manifests/latest", { headers: { authorization: `Bearer ${TOKEN}` } })).status === 503); } finally { await m.dispose(); }
}
bundle.dispose();
fs.rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
