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
  CONTRACT, SCHEMA_VERSION, collectorContextProblems, lintCollectorWorkflow, trustOf, nameProblem,
  inspectZip, extractEntries, collectArtifact, downloadArtifact, signUpload, verifyUpload, envelopeProblems, canonicalJson,
} from "../tools/intel/lib/collector.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 600)}` : ""}`);
}

// ── a small zip writer ──────────────────────────────────────────────────────
// entries: [{ name, data, method=8, symlink, encrypted, declaredSize, crc, localName }]
function zip(entries, { zip64 = false } = {}) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    const method = e.method ?? 8;
    const comp = e.raw ?? (method === 8 ? zlib.deflateRawSync(data) : data);
    const nameB = Buffer.from(e.name), lnameB = Buffer.from(e.localName ?? e.name);
    const crc = e.crc ?? zlib.crc32(data);
    const size = e.declaredSize ?? data.length;
    const flags = e.encrypted ? 1 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(e.localMethod ?? method, 8);
    lh.writeUInt32LE(crc >>> 0, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(lnameB.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(e.symlink ? (3 << 8) | 20 : 20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc >>> 0, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(nameB.length, 28);
    ch.writeUInt32LE(e.symlink ? ((0o120777 << 16) >>> 0) : ((0o100644 << 16) >>> 0), 38);
    ch.writeUInt32LE(e.localOffset ?? offset, 42);
    locals.push(lh, lnameB, comp);
    centrals.push(ch, nameB);
    offset += lh.length + lnameB.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
const sha = (b) => `sha256:${crypto.createHash("sha256").update(b).digest("hex")}`;

// ── fixtures ────────────────────────────────────────────────────────────────
const REPO = "example-org/example-repo";
const TOKEN = "fake-actions-token-0123456789abcdef";
const KEY = "fake-collector-signing-key-0123456789abcdef";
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
  const signed = signUpload(r.envelope ?? {}, KEY, { timestamp: NOW, nonce: "n-0001" });
  check("signed upload verifies with the key", verifyUpload(signed, KEY));
  check("signed upload fails with another key", !verifyUpload(signed, "another-fake-key-0123456789abcdefgh"));
  const tamperedBody = { ...signed, body: String(signed.body).replace('"trusted"', '"untrusted"') };
  check("a changed body fails verification", !verifyUpload(tamperedBody, KEY));
  check("a changed nonce fails verification", !verifyUpload({ ...signed, headers: { ...signed.headers, "x-intel-nonce": "n-0002" } }, KEY));
  check("the signing key appears nowhere in the signed upload", !String(JSON.stringify(signed)).includes(KEY));
  check("canonical JSON sorts keys", canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }) === '{"a":[2,{"c":2,"d":1}],"b":1}');
  let threw = false;
  try { signUpload(r.envelope, "short", { timestamp: NOW, nonce: "x" }); } catch { threw = true; }
  check("a short signing key is refused", threw);
  const served = await collect({ net: { apiStatus: 200 } });
  check("a direct 200 from the API is read too (no redirect)", served.r?.state === "accepted" && served.calls.length === 1);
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
await archive([{ name: "x", data: "1" }], "a zip64 marker", "unsupported-zip", { zip64: true });
{
  const many = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}`, data: "1", method: 0 }));
  const { r } = await collect({ zipBytes: zip(many), limits: { max_entries: 5 } });
  check("archive: more entries than the limit → too-many-entries", r.reason === "too-many-entries", r);
  const { r: r2 } = await collect({ zipBytes: zip([{ name: "a", data: Buffer.alloc(3000), method: 0 }]), limits: { max_entry_bytes: 2000 } });
  check("archive: an entry over the entry limit → oversized", r2.reason === "oversized", r2);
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
    ["no workflow_run trigger", (s) => s.replace("  workflow_run:\n    workflows: [\"CI\"]\n    types: [completed]\n    branches: [main]\n", "  push:\n"), /not triggered by workflow_run/],
  ];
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
  check("envelope: carries the contract version", env.schema_version === SCHEMA_VERSION && SCHEMA_VERSION === "intel.collector-upload/1.0.0");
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
