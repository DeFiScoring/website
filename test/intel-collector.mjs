// INT-011 (#1079): trusted artifact collector — trusted context, workflow
// lint, API provenance, bounded download, redirect credential isolation,
// digest, run/attempt/commit/name binding, archive limits, upload envelope.
//
// Offline; node built-ins only. The GitHub API and the artifact storage host
// are fakes (fetchImpl below); every archive is built here; the token and the
// signing key are made-up strings. Covers NT-T01-a, NT-T01-b, NT-T02-b and
// NT-T04-a of tools/intel/contracts/threats.v1.json (#1141).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  CONTRACT, SCHEMA_VERSION, collectorContextProblems, trustOf, nameProblem,
  inspectZip, extractEntries, collectArtifact, downloadArtifact, buildIngestBatch, buildIngestBatches, signIngestRequest, envelopeProblems, canonicalJson,
} from "../tools/intel/lib/collector.mjs";
import { lintCollectorWorkflow } from "../tools/intel/lib/collector-lint.mjs";
import { toEnvelope, fromEnvelope, registerCiRecords, CI_ALLOW } from "../tools/intel/lib/ci-envelope.js";
import { validateArtifact } from "../tools/intel/ci/schema.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 600)}` : ""}`);
}

// ── a small zip writer ──────────────────────────────────────────────────────
// entries: [{ name, data, method=8, symlink, encrypted, declaredSize, crc, localName,
//   localCrc, madeBy, descriptor (sizes after the data, as upload-artifact writes them), gap }]
function zip(entries, { zip64 = false, comment = "", count = entries.length, cdTail = "" } = {}) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    const method = e.method ?? 8;
    const comp = e.raw ?? (method === 8 ? zlib.deflateRawSync(data) : data);
    const nameB = Buffer.from(e.name), lnameB = Buffer.from(e.localName ?? e.name);
    const crc = e.crc ?? zlib.crc32(data);
    const size = e.declaredSize ?? data.length;
    const flags = (e.encrypted ? 1 : 0) | (e.descriptor ? 8 : 0);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(e.localMethod ?? method, 8);
    if (!e.descriptor) { lh.writeUInt32LE((e.localCrc ?? crc) >>> 0, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(size, 22); }
    const after = Buffer.alloc(e.descriptor ? 16 : 0);
    if (e.descriptor) { after.writeUInt32LE(0x08074b50, 0); after.writeUInt32LE((e.descriptor.crc ?? crc) >>> 0, 4); after.writeUInt32LE(comp.length, 8); after.writeUInt32LE(size, 12); }
    const gap = Buffer.from(e.gap ?? "");
    lh.writeUInt16LE(lnameB.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(((e.madeBy ?? (e.symlink ? 3 : 0)) << 8) | 20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc >>> 0, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(nameB.length, 28);
    ch.writeUInt32LE(e.symlink ? ((0o120777 << 16) >>> 0) : ((0o100644 << 16) >>> 0), 38);
    ch.writeUInt32LE(e.localOffset ?? offset, 42);
    locals.push(lh, lnameB, comp, after, gap);
    centrals.push(ch, nameB);
    offset += lh.length + lnameB.length + comp.length + after.length + gap.length;
  }
  const cd = Buffer.concat([...centrals, Buffer.from(cdTail)]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8); eocd.writeUInt16LE(count, 10); eocd.writeUInt16LE(comment.length, 20);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...locals, cd, eocd, Buffer.from(comment)]);
}
const sha = (b) => `sha256:${crypto.createHash("sha256").update(b).digest("hex")}`;

// ── fixtures ────────────────────────────────────────────────────────────────
const REPO = "example-org/example-repo";
const TOKEN = "fake-actions-token-0123456789abcdef";
const NOW = "2026-12-19T12:00:00Z";
const HEAD = "a".repeat(40);
const run = (o = {}) => ({
  id: 7001, run_attempt: 2, path: ".github/workflows/ci.yml", event: "push", status: "completed", conclusion: "failure",
  head_sha: HEAD, head_branch: "main", head_repository: { full_name: REPO }, repository: { full_name: REPO },
  pull_requests: [], run_started_at: "2026-12-19T10:00:00Z", ...o,
});
const goodZipEntries = () => [
  { name: "results.jsonl", data: '{"kind":"ci.failure"}\n'.repeat(20) },
  { name: "nested/coverage.json", data: JSON.stringify({ lines: 10 }), method: 0 },
  { name: "intel-provenance.json", data: JSON.stringify({ run_id: 7001, run_attempt: 2, head_sha: HEAD, head_branch: "main", event: "push", repo: REPO }) },
  { name: "evil.js", data: "globalThis.__intelCollectorExecuted = true;" },
];
const artifact = (bytes, o = {}) => ({
  id: 3001, name: "intel-records", size_in_bytes: bytes.length, expired: false, digest: sha(bytes),
  created_at: "2026-12-19T10:20:00Z", workflow_run: { id: 7001, head_sha: HEAD }, ...o,
});

// A fake GitHub API + storage. served: what the storage returns; calls: every request.
function fakeNet({ served, apiStatus = 302, location = "https://productionresults.blob.core.windows.net/a/b?sig=x", storageStatus = 200, storageHeaders = {}, noLength = false, chain = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init: { ...init, signal: undefined } });
    const u = new URL(url);
    if (u.hostname === "api.github.com") {
      if (apiStatus === 200) return new Response(served, { status: 200 });
      if (apiStatus >= 300 && apiStatus < 400) return new Response(null, { status: apiStatus, headers: { location } });
      return new Response("{}", { status: apiStatus, headers: storageHeaders });
    }
    if (init.redirect !== "error") throw new Error("storage hop must use redirect: error");
    if (chain) return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
    if (storageStatus !== 200) return new Response("", { status: storageStatus, headers: storageHeaders });
    const body = noLength
      ? new ReadableStream({ start(c) { for (let i = 0; i < served.length; i += 1024) c.enqueue(served.subarray(i, i + 1024)); c.close(); } })
      : served;
    return new Response(body, { status: 200, headers: noLength ? {} : { "content-length": String(served.length) } });
  };
  return { fetchImpl, calls };
}

async function collect({ zipBytes, runO = {}, artO = {}, net = {}, expect = { name: "intel-records", attempt: 2, head_sha: HEAD }, limits, listedBytes } = {}) {
  const bytes = zipBytes ?? zip(goodZipEntries());
  const n = fakeNet({ served: bytes, ...net });
  const r = await collectArtifact({ repo: REPO, run: run(runO), artifact: artifact(listedBytes ?? bytes, artO), expect, fetchImpl: n.fetchImpl, token: TOKEN, now: NOW, ...(limits ? { limits: { ...CONTRACT.limits, ...limits } } : {}) });
  return { r, calls: n.calls };
}

// ── positive control ────────────────────────────────────────────────────────
{
  delete globalThis.__intelCollectorExecuted;
  const { r, calls } = await collect();
  check("positive control: a trusted main-branch artifact is accepted", r.state === "accepted", r);
  check("positive control: trusted, no trust reasons", r.envelope?.trust === "trusted" && r.envelope?.trust_reasons.length === 0, r.envelope?.trust_reasons);
  check("positive control: the envelope satisfies the contract", envelopeProblems(r.envelope).length === 0, envelopeProblems(r.envelope));
  check("positive control: four entries, each with its SHA-256", r.envelope?.entries.length === 4 && r.envelope?.entries.every((e) => /^[0-9a-f]{64}$/.test(e.sha256)));
  check("positive control: entry hashes are the hashes of the content", (r.entries ?? []).every((e) => crypto.createHash("sha256").update(e.data).digest("hex") === e.sha256));
  check("positive control: provenance is the API's", r.envelope?.provenance.run_id === 7001 && r.envelope?.provenance.run_attempt === 2 && r.envelope?.provenance.head_sha === HEAD && r.envelope?.provenance.source === "github-actions-api");
  check("positive control: the embedded provenance agrees and is not used", r.envelope?.embedded_provenance?.present === true && r.envelope?.embedded_provenance?.used === false && r.envelope?.embedded_provenance?.differs?.length === 0);
  check("positive control: two requests, the API then storage", calls.length === 2 && new URL(calls[0].url).hostname === "api.github.com" && /blob\.core\.windows\.net$/.test(new URL(calls[1].url).hostname));
  check("token goes to the API with redirect: manual", calls[0].init.headers.authorization === `Bearer ${TOKEN}` && calls[0].init.redirect === "manual");
  check("token is never sent to the storage host; that hop refuses further redirects", !String(JSON.stringify(calls[1].init)).includes(TOKEN) && calls[1].init.redirect === "error" && calls[1].init.credentials === "omit");
  check("artifact code is never executed (evil.js is held as bytes)", globalThis.__intelCollectorExecuted === undefined && (r.entries ?? []).some((e) => e.name === "evil.js" && Buffer.isBuffer(e.data)));
  check("the token appears nowhere in the receipt", !String(JSON.stringify(r.envelope)).includes(TOKEN));
  check("canonical JSON sorts keys", canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }) === '{"a":[2,{"c":2,"d":1}],"b":1}');
  check("the old fixture records are not INT-007 records, so no batch is built from them", buildIngestBatch(r, { batch_id: "b-1", created_at: NOW }).reason === "invalid-records");
  const served = await collect({ net: { apiStatus: 200 } });
  check("a direct 200 from the API is read too (no redirect)", served.r?.state === "accepted" && served.calls.length === 1);
}

// ── the ingest request: INT-013 route, INT-014 batch, INT-018 signature, INT-007 records ──
{
  const { buildRecords } = await import("../tools/intel/ci/emit.mjs");
  const { generateSigningKeyPair, verifyRequest, loadKeyring, memoryNonceStore } = await import("../tools/intel/lib/signature.js");
  const { createRegistry, validateBatch } = await import("../tools/intel/lib/validate.js");
  const { createIngestHandler } = await import("../tools/intel/lib/ingest.js");
  const T0 = Date.parse("2026-12-19T10:00:00Z");
  const records7 = (o = {}) => buildRecords({
    results: [{ name: "test/a.mjs", code: 1, signal: null, status: "failed", passed: 1, total: 2, ms: 5, startedAt: T0, timedOut: false, firstFailure: "bad two  →  boom",
      assertions: [{ name: "ok one", outcome: "passed" }, { name: "bad two", outcome: "failed", detail: "boom" }] }],
    provenance: { repository: REPO, commit: HEAD, ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: "7001", run_attempt: 2,
      job: "worker", workflow: "CI", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-19T10:10:00Z", ...o },
    startedAt: T0, finishedAt: T0 + 300000, exitCode: 1,
  });
  const jsonl = (recs) => recs.map((x) => JSON.stringify(x)).join("\n") + "\n";
  const entries7 = (text) => [
    { name: "ci-intel.jsonl", data: text },
    { name: "intel-provenance.json", data: JSON.stringify({ run_id: 7001, run_attempt: 2, head_sha: HEAD, head_branch: "main", event: "push", repo: REPO }) },
  ];
  const collect7 = (text, o = {}) => collect({ zipBytes: zip(entries7(text)), ...o }).then((x) => x.r);
  const good = await collect7(jsonl(records7()));
  const b = buildIngestBatch(good, { batch_id: "b-7001-2", created_at: NOW });
  check("ingest: a trusted artifact of INT-007 records becomes a batch", b.ok === true && b.records === 8, b);
  const lines = new TextDecoder().decode(b.body ?? new Uint8Array()).split("\n");
  const h = JSON.parse(lines[0] || "{}");
  check("ingest: the header comes from the API provenance, not the artifact",
    h.record_type === "batch" && h.schema_version === 1 && h.source_repository === REPO && h.source_commit === HEAD && h.source_run_id === 7001 &&
    h.source_run_attempt === 2 && h.source_workflow === ".github/workflows/ci.yml" && h.source_artifact === "intel-records" && h.record_count === 8, h);
const CI = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/ci-records.v1.json"), "utf8"));
  const back = lines.slice(1, 9).map((l) => fromEnvelope(JSON.parse(l), CI));
  check("ingest: records follow the header in order, and each converts back to the INT-007 record it came from", lines.length === 10 && lines[9] === "" && back.every((r, i) => canonicalJson(r) === canonicalJson(records7()[i])), back[0]);
  check("ingest: converted back, the artifact still passes INT-007", validateArtifact(jsonl(back)).ok === true, validateArtifact(jsonl(back)).errors);
  check("envelope: INT-014 field names, no null anywhere", lines.slice(1, 9).every((l) => { const r = JSON.parse(l); return r.record_type && r.schema_version === 1 && r.record_id && !("schema" in r) && !("id" in r) && !/:null[,}]/.test(l); }));
  const empty = createRegistry().freeze();
  const headerOnly = new TextEncoder().encode(JSON.stringify({ ...h, record_count: 0 }) + "\n");
  check("ingest: the header satisfies INT-014's batch header", validateBatch(headerOnly, { registry: empty }).ok === true, validateBatch(headerOnly, { registry: empty }));

  // Refusals.
  check("ingest: an untrusted receipt is never turned into a batch",
    buildIngestBatch(await collect7(jsonl(records7()), { runO: { head_branch: "feature" } }), { batch_id: "b", created_at: NOW }).reason === "untrusted");
  check("ingest: a refused collection is never turned into a batch", buildIngestBatch({ state: "refused" }, { batch_id: "b", created_at: NOW }).reason === "not-accepted");
  const noJsonl = await collect({ zipBytes: zip([entries7("")[1]]) }).then((x) => x.r);
  check("ingest: an artifact without a .jsonl entry gives no batch", buildIngestBatch(noJsonl, { batch_id: "b", created_at: NOW }).reason === "no-records");
  const otherRun = await collect7(jsonl(records7({ run_id: "7002" })));
  const om = buildIngestBatch(otherRun, { batch_id: "b", created_at: NOW });
  check("ingest: records naming another run are refused (CI24-08)", om.reason === "records-mismatch" && /run_id/.test(om.detail), om);
  const otherCommit = buildIngestBatch(await collect7(jsonl(records7({ commit: "b".repeat(40) }))), { batch_id: "b", created_at: NOW });
  check("ingest: records naming another commit are refused (CI24-08)", otherCommit.reason === "records-mismatch" && /commit/.test(otherCommit.detail), otherCommit);
  const otherAttempt = buildIngestBatch(await collect7(jsonl(records7({ run_attempt: 1 }))), { batch_id: "b", created_at: NOW });
  check("ingest: records naming another attempt are refused (CI24-08)", otherAttempt.reason === "records-mismatch", otherAttempt);
  const broken = jsonl(records7()).replace('"schema":"ci-intel/run/1"', '"schema":"ci-intel/run/9"');
  check("ingest: a record INT-007 refuses makes the whole artifact refused", buildIngestBatch(await collect7(broken), { batch_id: "b", created_at: NOW }).reason === "invalid-records");
  const dup = jsonl(records7()).replace('{"schema":"ci-intel/run/1",', '{"schema":"ci-intel/run/1","schema":"ci-intel/run/1",');
  check("ingest: a duplicate key is refused, not resolved last-wins", buildIngestBatch(await collect7(dup), { batch_id: "b", created_at: NOW }).reason === "invalid-records");

  // INT-018 signature, verified the way the ingest Worker verifies it.
  const kp = await generateSigningKeyPair();
  const other = await generateSigningKeyPair();
  const ts = Math.floor(Date.parse(NOW) / 1000);
  const keyring = loadKeyring({ "collector-1": { identity: "collector", public_key: kp.public_key, not_before: ts - 86400, not_after: ts + 86400, status: "active" } });
  const req = await signIngestRequest({ body: b.body, privateKey: kp.privateKey, key_id: "collector-1", timestamp: ts, nonce: "nonce-0000000000000000000001" });
  check("signature: POST /ingest, NDJSON, length and every INT-018 header",
    req.method === "POST" && req.path === "/ingest" && req.headers["content-type"] === "application/x-ndjson" && req.headers["content-length"] === String(b.body.byteLength) &&
    ["x-intel-signature", "x-intel-key-id", "x-intel-identity", "x-intel-audience", "x-intel-timestamp", "x-intel-nonce", "x-intel-content-sha256"].every((k) => req.headers[k]) &&
    req.headers["x-intel-identity"] === "collector" && req.headers["x-intel-audience"] === "intel-ingest", req.headers);
  const verify = (r2, o = {}) => verifyRequest({ method: r2.method, path: r2.path, query: "", headers: r2.headers, body: r2.body, audience: "intel-ingest", keyring, nonces: memoryNonceStore(), now: ts, ...o });
  check("signature: verifies against the collector's public key", (await verify(req)).ok === true);
  check("signature: a changed body fails", (await verify({ ...req, body: new TextEncoder().encode(new TextDecoder().decode(b.body).replace("7001", "7009")) })).ok === false);
  const forged = await signIngestRequest({ body: b.body, privateKey: other.privateKey, key_id: "collector-1", timestamp: ts, nonce: "nonce-0000000000000000000002" });
  check("signature: another key under the collector's key id fails", (await verify(forged)).ok === false);
  check("signature: no private key material in the request", !/"d"|private/i.test(JSON.stringify(req.headers)));

  // The real INT-013 handler, with a header-only batch: route, auth, header and provenance.
  const stored = [];
  const env = { INTEL_ENVIRONMENT: "intel-local", INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled", INTEL_QUARANTINE: { put() {}, get() {} }, INTEL_PROCESSING: { send() {} } };
  const handler = createIngestHandler({
    registry: empty, keyring, nonces: memoryNonceStore(), now: () => Date.parse(NOW), sink: () => {},
    quarantine: () => ({ put: async (o) => { stored.push(o); return { ok: true, created: true, digest: "sha256:" + "0".repeat(64), key: "q/1" }; } }),
  });
  const send = async (body, nonce) => {
    const r2 = await signIngestRequest({ body, privateKey: kp.privateKey, key_id: "collector-1", timestamp: ts, nonce });
    return handler.fetch(new Request("https://ingest.invalid" + r2.path, { method: r2.method, headers: r2.headers, body: r2.body }), env);
  };
  const res = await send(headerOnly, "nonce-0000000000000000000003");
  check("INT-013 handler: accepts the collector's signed header-only batch (202)", res.status === 202, [res.status, await res.clone().text()]);
  check("INT-013 handler: stores the API provenance from our header", stored[0]?.provenance?.run_id === 7001 && stored[0]?.provenance?.artifact === "intel-records" && stored[0]?.identity?.role === "collector", stored[0]?.provenance);
  // INT-007 records through the real handler, with the INT-007 kinds registered.
  const ci = registerCiRecords(createRegistry(), CI).freeze();
  const ciHandler = createIngestHandler({
    registry: ci, keyring, nonces: memoryNonceStore(), now: () => Date.parse(NOW), sink: () => {}, allow: CI_ALLOW,
    quarantine: () => ({ put: async (o) => { stored.push(o); return { ok: true, created: true, digest: "sha256:" + "0".repeat(64), key: "q/2" }; } }),
  });
  let nonce = 10;
  const sendCi = async (body) => {
    const r2 = await signIngestRequest({ body, privateKey: kp.privateKey, key_id: "collector-1", timestamp: ts, nonce: "nonce-" + String(++nonce).padStart(22, "0") });
    const r3 = await ciHandler.fetch(new Request("https://ingest.invalid" + r2.path, { method: r2.method, headers: r2.headers, body: r2.body }), env);
    return { status: r3.status, body: await r3.json() };
  };
  const full = await sendCi(b.body);
  check("INT-013 handler: accepts INT-007 records (202), all 8 clean", full.status === 202 && full.body.records === 8 && full.body.accepted === 8, full);
  const unregistered = await send(b.body, "nonce-0000000000000000000004");
  check("INT-013 handler: without the INT-007 kinds registered they are still refused (422)", unregistered.status === 422);

  // Every INT-007 kind, with every nullable field null and then set.
  check("envelope: every INT-007 kind and version is registered", ci.list().join() === Object.keys(CI.kinds).map((k) => `${k}/1`).sort().join(), ci.list());
  const { record: rec7 } = await import("../tools/intel/ci/schema.mjs");
  const ref = (p) => `${p}_${"a".repeat(24)}`;
  const sample = (kind, f, full) => {
    if (f.nullable && !full) return null;
    if (f.type === "object") return Object.fromEntries(Object.entries(f.fields).map(([k, x]) => [k, sample(kind, x, full)]));
    if (f.type === "integer" || f.type === "number") return Math.max(1, f.min ?? 0);
    if (f.ref) return ref(CI.kinds[f.ref].id_prefix);
    if (f.enum) return f.enum[0];
    if (f.format) return f.format.startsWith("RFC") ? "2026-12-19T10:00:00Z" : "test/a.mjs";
    return ["a", "a/b", "a/", "7001", "1.0.0", "SIGTERM", "a".repeat(40), "a".repeat(64), "tk_" + "a".repeat(24), "ak_" + "a".repeat(24)].find((v) => v.length <= f.max_length && (!f.pattern || new RegExp(f.pattern).test(v)));
  };
  const one = (r) => validateBatch(new TextEncoder().encode(JSON.stringify({ ...h, record_count: 1 }) + "\n" + JSON.stringify(r) + "\n"), { registry: ci });
  for (const [kind, k] of Object.entries(CI.kinds)) {
    const outcomes = [false, true].map((fullFields) => {
      const r = rec7(kind, { ...(kind === "provenance" ? {} : { provenance: ref("prv") }), ...Object.fromEntries(Object.entries(k.fields).map(([n, f]) => [n, sample(kind, f, fullFields)])) });
      const e = toEnvelope(r), v = one(e);
      return { ok: v.ok, error: v.error, same: canonicalJson(fromEnvelope(JSON.parse(JSON.stringify(e)), CI)) === canonicalJson(r) };
    });
    check(`envelope: ${kind} validates and round-trips, with nulls and without`, outcomes.every((o) => o.ok && o.same), outcomes);
  }
  const run = JSON.parse(lines[2]), tst = JSON.parse(lines.slice(1).find((l) => l.includes('"record_type":"test"')));
  for (const [name, r, code] of [
    ["an unknown field", { ...run, extra: 1 }, "unknown_field"],
    ["a missing required field", { ...run, commit: undefined }, "missing_field"],
    ["an explicit null", { ...run, workflow: null }, "wrong_type"],
    ["another version", { ...run, schema_version: 2 }, "unsupported_schema"],
    ["another kind's id", { ...run, record_id: ref("job") }, "pattern_mismatch"],
    ["a value outside the enum", { ...run, event: "fork" }, "value_not_allowed"],
    ["a string over three bytes per character of the INT-007 limit", { ...run, workflow: "w".repeat(601) }, "string_too_long"],
    ["an absolute path", { ...tst, source_path: "/etc/passwd" }, "pattern_mismatch"],
    ["a path with ..", { ...tst, source_path: "test/../x.mjs" }, "pattern_mismatch"],
    ["a path ending in .", { ...tst, source_path: "test/." }, "pattern_mismatch"],
    ["a path with an empty segment", { ...tst, source_path: "test//x.mjs" }, "pattern_mismatch"],
  ]) { const v = one(r); check(`envelope: ${name} is refused (${code})`, v.ok === false && v.error.code === code, v); }
  check("envelope: a dotted file name is still a path", one({ ...tst, source_path: "test/.hidden/..x/a.b.mjs" }).ok === true);
  let threw = 0;
  for (const f of [() => toEnvelope({ schema: "other/run/1", id: "x" }), () => fromEnvelope({ record_type: "constructor", schema_version: 1, record_id: "x" }, CI), () => fromEnvelope({ ...run, schema_version: 2 }, CI),
    () => registerCiRecords(createRegistry(), { family: "ci-intel", kinds: { run: { schema: ["ci-intel/run/1"], id_prefix: "run", fields: { x: { type: "date" } } }, provenance: { schema: [], id_prefix: "prv", fields: {} } } })]) { try { f(); } catch { threw++; } }
  check("envelope: foreign records and contract types it does not know throw", threw === 4, threw);

  // Classification: long paths are not credentials, but a real token in a path-like field still is.
  const { classifyRecord } = await import("../tools/intel/lib/redaction.js");
  const longPath = "test/Fixtures/pro-reports/Risk-Sections2/visual-baselines-Q4/x.mjs";
  check("classification: a long mixed path would be held without the waivers, and is accepted with them",
    classifyRecord({ ...tst, source_path: longPath }).disposition === "quarantine" && classifyRecord({ ...tst, source_path: longPath }, { allow: CI_ALLOW }).disposition === "accept");
  check("classification: a token in a waived field, or a mixed token in a message, is still caught",
    classifyRecord({ ...tst, source_path: "test/" + ["gh", "p_"].join("") + "A1b2C3d4".repeat(5) }, { allow: CI_ALLOW }).disposition === "quarantine" &&
    classifyRecord({ ...tst, reason: "Zx9+Kq2/Lm7_Tr4-Wd8=Pb3Vn6Hy1Jc5Fg0" }, { allow: CI_ALLOW }).disposition === "quarantine");

  // A V8 version has four numbers, like an address. As "customer data" it refused the whole batch.
  const ran = { record_type: "execution", schema_version: 1, record_id: "exe_1", node_version: "22.24.0", v8_version: "12.4.254.21-node.57" }, address = [8, 8, 8, 8].join(".");
  check("classification: a V8 version is not a customer's address, and only that field is waived",
    classifyRecord(ran).disposition === "refuse" && classifyRecord(ran, { allow: CI_ALLOW }).disposition === "accept" &&
    classifyRecord({ ...ran, node_version: address }, { allow: CI_ALLOW }).disposition === "refuse" && classifyRecord({ ...tst, reason: `from ${address}` }, { allow: CI_ALLOW }).disposition === "refuse");
  check("classification: a credential in the version field is still caught",
    classifyRecord({ ...ran, v8_version: ["gh", "p_"].join("") + "A1b2C3d4".repeat(5) }, { allow: CI_ALLOW }).disposition === "quarantine");

  // An artifact larger than one batch.
  const many = (n) => buildRecords({
    results: [{ name: "test/a.mjs", code: 0, signal: null, status: "passed", passed: n, total: n, ms: 5, startedAt: T0, timedOut: false, firstFailure: null,
      assertions: Array.from({ length: n }, (_, i) => ({ name: `assertion number ${i} ` + "x".repeat(300), outcome: "passed" })) }],
    provenance: { repository: REPO, commit: HEAD, ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: "7001", run_attempt: 2,
      job: "worker", workflow: "CI", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-19T10:10:00Z" },
    startedAt: T0, finishedAt: T0 + 300000, exitCode: 0,
  });
  const bigText = jsonl(many(4500)), big = await collect7(bigText);
  const bs = buildIngestBatches(big, { batch_id: "b-7001-2", created_at: NOW });
  const total = bs.batches?.length;
  check(`split: 4,500 assertions become ${total} batches within INT-014's limits`, bs.ok && total > 1 && bs.batches.every((x) => validateBatch(x.body, { registry: ci }).ok), bs.reason ?? bs.batches?.map((x) => validateBatch(x.body, { registry: ci }).error));
  check("split: ids name the part, and the header counts add up", bs.batches?.every((x, i) => x.header.batch_id === `b-7001-2.${i + 1}of${total}`) && bs.batches.reduce((a, x) => a + x.header.record_count, 0) === bs.records);
  const joined = (bs.batches ?? []).flatMap((x) => new TextDecoder().decode(x.body).split("\n").slice(1, -1)).map((l) => fromEnvelope(JSON.parse(l), CI));
  check("split: joined and converted back, the parts are the whole artifact, in order", validateArtifact(jsonl(joined)).ok && joined.map((r) => r.id).join() === many(4500).map((r) => r.id).join());
  check("split: the same artifact splits the same way (a retry has the same digests)", Buffer.concat(buildIngestBatches(big, { batch_id: "b-7001-2", created_at: NOW }).batches.map((x) => Buffer.from(x.body))).equals(Buffer.concat(bs.batches.map((x) => Buffer.from(x.body)))));
  const partStatus = [];
  for (const x of bs.batches) partStatus.push((await sendCi(x.body)).status);
  check("split: the real handler accepts every part", partStatus.every((x) => x === 202), partStatus);
  check("split: buildIngestBatch, for one request, refuses it as too-large", buildIngestBatch(big, { batch_id: "b", created_at: NOW }).reason === "too-large");

  // Two entries that repeat records (two files of one job share provenance and run).
  const two = (second) => collect({ zipBytes: zip([...entries7(jsonl(records7())), { name: "more.jsonl", data: second }]) }).then((x) => buildIngestBatch(x.r, { batch_id: "b", created_at: NOW }));
  check("two entries with the same records: each is sent once", (await two(jsonl(records7()))).records === 8);
  const clash = await two(jsonl(records7()).replace('"conclusion":"failure"', '"conclusion":"cancelled"'));
  check("two entries with one id and different content are refused", clash.reason === "invalid-records" && /different content/.test(clash.detail), clash);
}

// ── NT-T01-b: untrusted workflow refused before download ────────────────────
{
  const { r, calls } = await collect({ runO: { path: ".github/workflows/pr-playground.yml" } });
  check("NT-T01-b: a workflow not on the trusted list is refused", r.state === "refused" && r.reason === "untrusted-workflow", r);
  check("NT-T01-b: nothing was requested", calls.length === 0);
  const nc = await collect({ runO: { status: "in_progress" } });
  check("a run that has not completed is refused before download", nc.r.reason === "run-not-completed" && nc.calls.length === 0);
  const rm = await collect({ runO: { repository: { full_name: "someone/else" } } });
  check("a run of another repository is refused before download", rm.r.reason === "repo-mismatch" && rm.calls.length === 0);
}

// ── NT-T01-a: fork PR artifact claiming main ────────────────────────────────
{
  const { r } = await collect({ runO: { event: "pull_request", head_branch: "feature", head_repository: { full_name: "forker/example-repo" }, pull_requests: [{ number: 5 }] } });
  const cov = ".github/workflows/intel-coverage.yml";
  check("coverage records (INT-009): trusted from a push to main, untrusted from a pull request",
    (await collect({ runO: { path: cov } })).r.envelope?.trust === "trusted" &&
    (await collect({ runO: { path: cov, event: "pull_request", head_branch: "feature", pull_requests: [{ number: 5 }] } })).r.envelope?.trust === "untrusted");
  check("NT-T01-a: a fork pull_request artifact is accepted only as untrusted", r.state === "accepted" && r.envelope?.trust === "untrusted", r.envelope?.trust);
  check("NT-T01-a: provenance is the API's (pull_request, feature, fork), not the embedded main claim",
    r.envelope?.provenance.event === "pull_request" && r.envelope?.provenance.head_branch === "feature" && r.envelope?.provenance.head_repo === "forker/example-repo");
  check("NT-T01-a: the disagreement is recorded and the embedded claim is not used",
    r.envelope?.embedded_provenance?.used === false && r.envelope?.embedded_provenance?.differs?.includes("event") && r.envelope?.embedded_provenance?.differs?.includes("head_branch"), r.envelope?.embedded_provenance);
  const entries = goodZipEntries();
  entries[2].data = JSON.stringify({ run_id: 9999, head_sha: "b".repeat(40) });
  const lying = await collect({ zipBytes: zip(entries) });
  check("an embedded claim that disagrees with the API makes even a main run untrusted",
    lying.r.state === "accepted" && lying.r.envelope?.trust === "untrusted" && /embedded provenance/.test(lying.r.envelope?.trust_reasons?.join()), lying.r.envelope?.trust_reasons);
  check("trust: schedule on main from this repository is trusted", trustOf(run({ event: "schedule" }), REPO).trust === "trusted");
  check("trust: push to another branch is untrusted", trustOf(run({ head_branch: "dev" }), REPO).trust === "untrusted");
  check("trust: workflow_run or pull_request_target events are untrusted",
    trustOf(run({ event: "workflow_run" }), REPO).trust === "untrusted" && trustOf(run({ event: "pull_request_target" }), REPO).trust === "untrusted");
}

// ── NT-T02-b and digest ─────────────────────────────────────────────────────
{
  const bytes = zip(goodZipEntries());
  const tampered = Buffer.from(bytes); tampered[40] ^= 0xff;
  const t = await collect({ zipBytes: tampered, listedBytes: bytes });
  check("NT-T02-b: bytes that differ from the listed digest are refused as tampered", t.r.state === "refused" && t.r.reason === "tampered", t.r);
  const md = await collect({ artO: { digest: null } });
  check("a listing without a digest is refused before download", md.r.reason === "digest-missing" && md.calls.length === 0);
  const wd = await collect({ artO: { digest: "md5:abc" } });
  check("a digest that is not sha256 is refused", wd.r.reason === "digest-missing");
}

// ── binding: run, commit, name, attempt ─────────────────────────────────────
{
  const cases = [
    ["another run's artifact", { artO: { workflow_run: { id: 7002, head_sha: HEAD } } }],
    ["another commit's artifact", { artO: { workflow_run: { id: 7001, head_sha: "b".repeat(40) } } }],
    ["an artifact listing with no commit", { artO: { workflow_run: { id: 7001 } } }],
    ["another artifact name", { artO: { name: "something-else" } }],
    ["an artifact from an earlier attempt", { artO: { created_at: "2026-12-19T09:00:00Z" } }],
    ["a run now on another attempt", { runO: { run_attempt: 3 } }],
    ["a run on another commit than expected", { runO: { head_sha: "c".repeat(40) }, artO: { workflow_run: { id: 7001, head_sha: "c".repeat(40) } } }],
  ];
  for (const [label, o] of cases) {
    const { r, calls } = await collect(o);
    check(`mismatched: ${label} is refused before download`, r.state === "refused" && r.reason === "mismatched" && calls.length === 0, r);
  }
}

// ── stale, expired, oversized ───────────────────────────────────────────────
{
  const s = await collect({ artO: { created_at: "2026-10-01T00:00:00Z" }, runO: { run_started_at: "2026-09-30T00:00:00Z" } });
  check(`stale: older than ${CONTRACT.limits.max_age_days} days is refused`, s.r.reason === "stale" && s.calls.length === 0, s.r);
  const e = await collect({ artO: { expired: true } });
  check("expired: listed expired is refused before download", e.r.reason === "expired" && e.calls.length === 0);
  const g = await collect({ net: { storageStatus: 410 } });
  check("expired: storage answering 410 is refused as expired", g.r.reason === "expired", g.r);
  const o1 = await collect({ artO: { size_in_bytes: CONTRACT.limits.max_zip_bytes + 1 } });
  check("oversized: a listing over the limit is refused before download", o1.r.reason === "oversized" && o1.calls.length === 0);
  const big = zip([{ name: "a.bin", data: crypto.randomBytes(5000), method: 0 }]);
  const o2 = await collect({ zipBytes: big, limits: { max_zip_bytes: 4000 }, artO: { size_in_bytes: 100 } });
  check("oversized: content-length over the limit is refused without reading", o2.r.reason === "oversized" && /content-length/.test(o2.r.detail), o2.r);
  const o3 = await collect({ zipBytes: big, limits: { max_zip_bytes: 4000 }, artO: { size_in_bytes: 100 }, net: { noLength: true } });
  check("oversized: a streamed body with no length is cut off at the limit", o3.r.reason === "oversized" && /passed/.test(o3.r.detail), o3.r);
}

// ── redirects ───────────────────────────────────────────────────────────────
{
  const bad = [
    ["another host", "https://evil.example/zip"],
    ["a look-alike host", "https://blob.core.windows.net.evil.example/zip"],
    ["plain http", "http://productionresults.blob.core.windows.net/zip"],
    ["credentials in the URL", "https://user:pw@productionresults.blob.core.windows.net/zip"],
    ["the bare suffix", "https://blob.core.windows.net/zip"],
  ];
  for (const [label, location] of bad) {
    const { r, calls } = await collect({ net: { location } });
    check(`redirect to ${label} is refused and not followed`, r.reason === "redirect-untrusted" && calls.length === 1, r);
  }
  const none = await collect({ net: { location: "" } });
  check("a redirect without a location is refused", none.r.reason === "redirect-untrusted");
  const chain = await collect({ net: { chain: true } });
  check("a second redirect from storage is not followed", chain.r.state === "refused" && chain.calls.length === 2, chain.r);
  const rl = await collect({ net: { apiStatus: 403, storageHeaders: { "x-ratelimit-remaining": "0" } } });
  check("API rate limit is reported as rate-limited", rl.r.reason === "rate-limited", rl.r);
  const nf = await collect({ net: { apiStatus: 404 } });
  check("API 404 is reported as not-found", nf.r.reason === "not-found");
  const pd = await collect({ net: { apiStatus: 401 } });
  check("API 401 is reported as permission-denied", pd.r.reason === "permission-denied");
  const throwing = await collectArtifact({ repo: REPO, run: run(), artifact: artifact(zip(goodZipEntries())), expect: { name: "intel-records", attempt: 2 }, fetchImpl: async () => { throw new Error("connect ECONNREFUSED"); }, token: TOKEN, now: NOW });
  check("a network error is fetch-failed and does not leak the token", throwing.reason === "fetch-failed" && !String(JSON.stringify(throwing)).includes(TOKEN), throwing);
}

{
  // The connection drops halfway through the body.
  const bytes = zip(goodZipEntries()), n = fakeNet({ served: bytes });
  const cut = async (url, init) => new URL(url).hostname === "api.github.com" ? n.fetchImpl(url, init)
    : new Response(new ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, 50)); }, pull(c) { c.error(new Error("terminated")); } }), { status: 200 });
  const one = (fetchImpl, o = {}) => collectArtifact({ repo: REPO, run: run(o), artifact: artifact(bytes), expect: { name: "intel-records", attempt: 2, ...o.expect }, fetchImpl, token: TOKEN, now: NOW });
  const r = await one(cut).catch((e) => ({ threw: e.message }));
  check("a body that stops halfway is fetch-failed, not an exception", r.state === "refused" && r.reason === "fetch-failed", r);
  const limited = await collect({ net: { apiStatus: 429, storageHeaders: { "retry-after": "90", "x-ratelimit-reset": "1", "set-cookie": "a=b" } } });
  check("a rate-limited refusal carries the server's wait, and only that", JSON.stringify(limited.r.rate_limit) === '{"retry-after":"90","x-ratelimit-reset":"1"}', limited.r);
  const attached = await collect({ runO: { pull_requests: [{ number: 4 }] } });
  check("a main-branch run attached to a pull request is untrusted", attached.r.envelope?.trust === "untrusted" && attached.r.envelope.trust_reasons.some((x) => /pull request/.test(x)), attached.r.envelope?.trust_reasons);
  const queued = await collect({ runO: { event: "merge_group" } });
  check("a merge-queue run is untrusted", queued.r.envelope?.trust === "untrusted" && queued.r.envelope.trust_reasons.some((x) => /event merge_group/.test(x)));
  const late = await one(n.fetchImpl, { expect: { next_attempt_started_at: "2026-12-19T10:15:00Z" } });
  check("an artifact created after the next attempt started is refused", late.reason === "mismatched" && /attempt 3 started/.test(late.detail), late);
  const address = ["person", "example.com"].join("@");
  const named = await collect({ zipBytes: zip([{ name: `${address}.jsonl`, data: "{}" }]), runO: { head_branch: `fix/${address}` } });
  check("an address in a branch or entry name is not in the receipt", named.r.state === "accepted" && !JSON.stringify(named.r.envelope).includes(address), named.r.envelope);
}

// ── archive limits ──────────────────────────────────────────────────────────
async function archive(entries, label, reason, opts) {
  const bytes = zip(entries, opts);
  const { r } = await collect({ zipBytes: bytes });
  check(`archive: ${label} → ${reason}`, r.state === "refused" && r.reason === reason, r);
}
await archive([{ name: "../x", data: "1" }], "a ../ member", "traversal");
await archive([{ name: "a/../../b", data: "1" }], "a nested .. member", "traversal");
await archive([{ name: "/etc/passwd", data: "1" }], "an absolute member", "traversal");
await archive([{ name: "C:/x", data: "1" }], "a drive-letter member", "traversal");
await archive([{ name: "a\\..\\b", data: "1" }], "a backslash member", "traversal");
await archive([{ name: "a\u0000b", data: "1" }], "a NUL in a member name", "traversal");
await archive([{ name: "a//b", data: "1" }], "an empty path segment", "traversal");
await archive([{ name: `${"d/".repeat(9)}f`, data: "1" }], "a member nested too deep", "traversal");
await archive([{ name: "x".repeat(256), data: "1" }], "a member name too long", "traversal");
await archive([{ name: "link", data: "/etc/passwd", symlink: true }], "a symlink member", "symlink");
await archive([{ name: "a.txt", data: "1" }, { name: "A.TXT", data: "2" }], "duplicate names", "duplicate-entry");
await archive([{ name: "secret", data: "1", encrypted: true }], "an encrypted member", "encrypted");
await archive([{ name: "x", data: "1", method: 99, raw: Buffer.from("1") }], "an unknown method", "unsupported-method");
await archive([{ name: "bomb", data: Buffer.alloc(200000) }], "a 1000:1 member", "ratio-exceeded");
await archive([{ name: "x", data: "hello world, hello world", declaredSize: 5 }], "a member that inflates past its size", "size-mismatch");
await archive([{ name: "x", data: "hello", crc: 12345 }], "a wrong CRC", "crc-mismatch");
await archive([{ name: "x", data: "hello", localName: "y" }], "local and central names differ", "header-mismatch");
await archive([{ name: "a", data: "hello" }, { name: "b", data: "world", localOffset: 0 }], "two members sharing data", "header-mismatch");
await archive([{ name: "x", data: "hello", localCrc: 7 }], "local and central CRC differ", "header-mismatch");
await archive([{ name: "x", data: "hello", descriptor: { crc: 7 } }], "a data descriptor with another CRC", "unaccounted-data");
await archive([{ name: "x", data: "/etc/passwd", symlink: true, madeBy: 0 }], "a symlink made on another system", "symlink");
await archive([{ name: "x", data: "1", symlink: true, madeBy: 19 }], "a symlink made on macOS", "symlink");
await archive([{ name: "x", data: "1", gap: "hidden" }, { name: "y", data: "2" }], "bytes between two members", "unaccounted-data");
await archive([{ name: "x", data: "1", gap: "hidden" }], "bytes before the central directory", "unaccounted-data");
await archive([{ name: "x", data: "hello", raw: Buffer.concat([zlib.deflateRawSync(Buffer.from("hello")), Buffer.from("hidden")]) }], "bytes after the compressed data", "unaccounted-data");
await archive([{ name: "x", data: "1" }], "an archive comment", "unaccounted-data", { comment: "hidden" });
await archive([{ name: "x", data: "1" }, { name: "y", data: "2" }], "a member the archive does not count", "unaccounted-data", { count: 1 });
await archive([{ name: "x", data: "1" }], "bytes inside the central directory after its entries", "unaccounted-data", { cdTail: "hidden" });
{
  // Stored data that holds a whole local entry of its own, listed as a member too.
  const inner = zip([{ name: "b", data: "world", method: 0 }]).subarray(0, 36);
  await archive([{ name: "a", data: inner, method: 0 }, { name: "b", data: "world", method: 0, localOffset: 31 }], "a member inside another's data", "overlap");
  const { r } = await collect({ zipBytes: zip([{ name: "a.jsonl", data: "one\n".repeat(50), descriptor: {} }, { name: "b.jsonl", data: "two\n", descriptor: {} }]) });
  check("archive: sizes after the data, as upload-artifact writes them, are accepted", r.state === "accepted" && r.entries[1].data.toString() === "two\n", r);
}
await archive([{ name: "x", data: "1" }], "a zip64 marker", "unsupported-zip", { zip64: true });
{
  const many = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}`, data: "1", method: 0 }));
  const { r } = await collect({ zipBytes: zip(many), limits: { max_entries: 5 } });
  check("archive: more entries than the limit → too-many-entries", r.reason === "too-many-entries", r);
  const { r: r2 } = await collect({ zipBytes: zip([{ name: "a", data: Buffer.alloc(3000), method: 0 }]), limits: { max_entry_bytes: 2000 } });
  check("archive: an entry over the entry limit → oversized", r2.reason === "oversized", r2);
  const { r: rt } = await collect({ zipBytes: zip([{ name: "a", data: Buffer.alloc(1500), method: 0 }, { name: "b", data: Buffer.alloc(1500), method: 0 }]), limits: { max_entry_bytes: 2000, max_total_bytes: 2500 } });
  check("archive: CI24-04, two members under the entry limit but over the total → oversized", rt.reason === "oversized" && /more than 2500/.test(rt.detail), rt);
  const { r: r3 } = await collect({ zipBytes: Buffer.from("PK not really a zip at all, just text padding......") });
  check("archive: bytes that are not a zip → not-zip", r3.reason === "not-zip", r3);
  let caught = null;
  try { inspectZip(Buffer.from([1, 2, 3])); } catch (e) { caught = e.reason; }
  check("inspectZip refuses a 3-byte buffer", caught === "not-zip");
  const overlapBytes = zip([{ name: "a", data: "hello" }]);
  const entries = inspectZip(overlapBytes);
  check("inspectZip then extractEntries returns the content", extractEntries(overlapBytes, entries)[0].data.toString() === "hello");
  check("nameProblem accepts plain nested names", nameProblem("a/b/c.json") === null && nameProblem("dir/") === null);
}

// ── collector context and workflow lint (NT-T04-a) ──────────────────────────
{
  const env = { GITHUB_EVENT_NAME: "workflow_run", GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: REPO, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/intel-collector.yml@refs/heads/main` };
  check("context: workflow_run on main from the collector workflow is accepted", collectorContextProblems(env, { repo: REPO }).length === 0, collectorContextProblems(env, { repo: REPO }));
  const bad = [
    ["pull_request_target", { GITHUB_EVENT_NAME: "pull_request_target" }],
    ["pull_request", { GITHUB_EVENT_NAME: "pull_request" }],
    ["another branch", { GITHUB_REF: "refs/heads/feature" }],
    ["another workflow file", { GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/other.yml@refs/heads/main` }],
    ["a workflow from another ref", { GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/intel-collector.yml@refs/heads/feature` }],
    ["another repository", { GITHUB_REPOSITORY: "someone/else" }],
    ["no workflow ref", { GITHUB_WORKFLOW_REF: "" }],
  ];
  for (const [label, o] of bad) check(`context: ${label} is refused`, collectorContextProblems({ ...env, ...o }, { repo: REPO }).length > 0);

  const example = read("docs/intel/collector.workflow.example.yml");
  check("lint: the example collector workflow passes (positive control)", lintCollectorWorkflow(example).length === 0, lintCollectorWorkflow(example));
  const variants = [
    ["pull_request_target", (s) => s.replace("on:\n  workflow_run:", "on:\n  pull_request_target:\n  workflow_run:"), /pull_request_target/],
    ["pull_request", (s) => s.replace("on:\n  workflow_run:", "on:\n  pull_request:\n  workflow_run:"), /pull_request/],
    ["a checkout of the run's head", (s) => s.replace("persist-credentials: false", "persist-credentials: false\n          ref: ${{ github.event.workflow_run.head_sha }}"), /head of the run/],
    ["a checkout of the head repository", (s) => s.replace("persist-credentials: false", "persist-credentials: false\n          repository: ${{ github.event.workflow_run.head_repository.full_name }}"), /head repository/],
    ["write permissions", (s) => s.replace("      actions: read", "      actions: write"), /actions: write/],
    ["write-all", (s) => s.replace("permissions:\n  contents: read", "permissions: write-all"), /write-all/],
    ["no top-level permissions", (s) => s.replace("permissions:\n  contents: read\n\n", ""), /no top-level permissions/],
    ["persisted checkout credentials", (s) => s.replace("        with:\n          persist-credentials: false\n", ""), /persist-credentials/],
    ["secrets: inherit", (s) => s + "\n  other:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n", /secrets: inherit/],
    ["the signing key outside its environment", (s) => s.replace("    environment: intel-collector\n", ""), /outside the intel-collector environment/],
    ["no workflow_run trigger", (s) => s.replace("  workflow_run:\n    workflows: [\"Tests\", \"CI intelligence coverage\"]\n    types: [completed]\n    branches: [main]\n", "  push:\n"), /not triggered by workflow_run/],
  ];
  const job = (s, extra) => s + `\n  second:\n    runs-on: ubuntu-latest\n    steps:\n${extra}`;
  variants.push(
    ["write permissions in one line", (s) => s.replace("permissions:\n  contents: read", "permissions: { contents: write, actions: write }"), /contents: write/],
    ["a quoted write permission", (s) => s.replace("      actions: read", '      actions: "write"'), /actions: write/],
    ["a quoted ref", (s) => s.replace("persist-credentials: false", 'persist-credentials: false\n          ref: "${{ github.event.workflow_run.head_sha }}"'), /another ref/],
    ["a ref written with brackets", (s) => s.replace("persist-credentials: false", "persist-credentials: false\n          ref: ${{ github['event'].workflow_run.head_sha }}"), /another ref/],
    ["a git checkout in a command", (s) => s.replace(/run: node .*/, "run: git fetch origin $RUN_ID && git checkout FETCH_HEAD"), /command is not on the allow-list/],
    ["a command substitution", (s) => s.replace(/run: node .*/, "run: echo \"$(gh pr checkout 1)\""), /command is not on the allow-list/],
    ["the signing key in a second job", (s) => job(s, "      - run: node tools/intel/x.mjs\n        env:\n          INTEL_COLLECTOR_SIGNING_KEY: ${{ secrets.INTEL_COLLECTOR_SIGNING_KEY }}\n"), /job second uses INTEL_COLLECTOR_SIGNING_KEY outside/],
    ["another secret", (s) => job(s, "      - run: node tools/intel/x.mjs\n        env:\n          GH_TOKEN: ${{ secrets.OTHER }}\n"), /secret that is not on the allow-list/],
    ["every secret at once", (s) => job(s, "      - run: node tools/intel/x.mjs\n        env:\n          INTEL_ALL: ${{ toJSON(secrets) }}\n"), /secret that is not on the allow-list/],
    ["another variable", (s) => s.replace("vars.INTEL_INGEST_URL", "vars.INTEL_OTHER"), /expression that is not on the allow-list/],
    ["a variable next to a listed one", (s) => s.replace("vars.INTEL_INGEST_URL }}", "vars.INTEL_INGEST_URL || vars.X }}"), /expression that is not on the allow-list/],
    ["another action", (s) => job(s, `      - uses: someone/action@${"a".repeat(40)}\n`), /not an allowed action/],
    ["an action that is not pinned", (s) => job(s, "      - uses: actions/setup-node@v7\n"), /not an allowed action/],
    ["a key it does not know", (s) => s.replace("    timeout-minutes: 10", "    timeout-minutes: 10\n    container: node"), /container is not on the allow-list/],
    ["a file it cannot read", (s) => s + "\n\t- [", /cannot be read/],
  );
  for (const [label, mut, re] of variants) {
    const m = mut(example);
    const p = lintCollectorWorkflow(m);
    check(`NT-T04-a lint refuses ${label}`, m !== example && p.some((x) => re.test(x)), p);
  }
  check("the example workflow is not active (it is outside .github/workflows)", !fs.existsSync(path.join(root, ".github/workflows/intel-collector.yml")));
}

// ── envelope contract ───────────────────────────────────────────────────────
{
  const { r } = await collect();
  const env = JSON.parse(JSON.stringify(r.envelope ?? {}));
  const bad = (mut) => { try { const e = JSON.parse(JSON.stringify(env)); mut(e); return envelopeProblems(e); } catch { return []; } };
  check("envelope: unknown version refused", bad((e) => { e.schema_version = "intel.collector-upload/9.0.0"; }).some((p) => /schema_version/.test(p)));
  check("envelope: missing provenance refused", bad((e) => { delete e.provenance; }).some((p) => /provenance/.test(p)));
  check("envelope: provenance not from the API refused", bad((e) => { e.provenance.source = "artifact"; }).some((p) => /source/.test(p)));
  check("envelope: unknown field refused", bad((e) => { e.extra = 1; }).some((p) => /unknown field extra/.test(p)));
  check("envelope: a traversal entry name refused", bad((e) => { e.entries[0].name = "../x"; }).some((p) => /entry name/.test(p)));
  check("envelope: a bad digest refused", bad((e) => { e.artifact.digest = "sha256:xyz"; }).some((p) => /digest/.test(p)));
  check("envelope: a bad trust label refused", bad((e) => { e.trust = "maybe"; }).some((p) => /trust/.test(p)));
  check("envelope: carries the contract version", env.schema_version === SCHEMA_VERSION && SCHEMA_VERSION === "intel.collector-upload/1.4.0");
}

// ── boundaries ──────────────────────────────────────────────────────────────
{
  const local = await import("../tools/intel/lib/http.mjs");
  const orig = await import("../scripts/release-evidence.mjs");
  const times = ["2026-12-19T10:00:00Z", "2026-12-19T10:00:00.123+02:00", "2026-02-30T00:00:00Z", "2026-12-19 10:00", null, 5, "2026-12-19T24:00:00Z"];
  const http = [null, { error: true }, { status: 200 }, { status: 410 }, { status: 429 }, { status: 403, headers: { "x-ratelimit-remaining": "0" } }, { status: 403, headers: { "retry-after": "1" } }, { status: 403 }, { status: 401 }, { status: 404 }, { status: 502 }];
  check("tools/intel/lib/http.mjs agrees with scripts/release-evidence.mjs (isoTimeMs, classifyHttp)",
    times.every((t) => local.isoTimeMs(t) === orig.isoTimeMs(t)) && http.every((r) => local.classifyHttp(r) === orig.classifyHttp(r)));
  const libs = ["collector.mjs", "backfill.mjs", "http.mjs"].map((f) => path.join(root, "tools/intel/lib", f)).filter((f) => fs.existsSync(f));
  check("the collector libraries import nothing outside tools/intel (INT-003 isolation)", libs.every((f) => !/from\s+["']\.\.\/\.\.\//.test(fs.readFileSync(f, "utf8"))));
}
{
  const src = read("tools/intel/lib/collector.mjs");
  check("the collector never executes or writes artifact content", !/node:child_process|\beval\(|new Function|import\(|writeFile|createWriteStream|vm\./.test(src));
  check("the collector holds no secret value", !/INTEL_COLLECTOR_SIGNING_KEY\s*=|ghp_|github_pat_/.test(src));
  check("downloadArtifact is exported for INT-012 and needs an injected fetch", typeof downloadArtifact === "function" && /fetchImpl/.test(src));
  check("the contract is provisional and owned by #1079", CONTRACT.status === "provisional" && CONTRACT.issue === 1079);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
