/* Intel service identities and secrets (#1072, INT-004).
 *   - the shipped contract validates, and each way of breaking it is refused;
 *   - the full identity x action matrix: allowed exactly where granted;
 *   - unauthorized access: unknown, revoked, production, non-intel, mismatched,
 *     expired, revoked-key and malformed requests are all denied with a fixed
 *     reason, including prototype-property names;
 *   - no secret value reaches a decision, a log line or the scanned files;
 *   - the doc's permission matrix equals the contract;
 *   - the module is isolated from the production Worker and the site builds.
 * Synthetic values only, built at run time. No network, no clock, no secrets.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  IDENTITIES_CONTRACT_VERSION, REASONS, validateContract, authorize, credentialStatus, permissionMatrix,
  permissionMatrixMarkdown, containsSecretMaterial, redactForLog, decisionLogLine,
} from "../tools/intel/lib/identities.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail !== undefined ? `  →  ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
}
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const CONTRACT = JSON.parse(read("tools/intel/contracts/identities.v1.json"));
const clone = () => JSON.parse(JSON.stringify(CONTRACT));

// Synthetic secret shapes, assembled so that no literal token sits in the repository.
const rnd = (n, chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789") => Array.from({ length: n }, (_, i) => chars[(i * 7 + 3) % chars.length]).join("");
const FAKE = {
  pem: ["-----BEGIN", " PRIVATE KEY-----\n", rnd(40)].join(""),
  github: ["gh", "p_", rnd(36)].join(""),
  jwt: ["ey", "J", rnd(12), ".ey", "J", rnd(12), ".", rnd(16)].join(""),
  aws: ["AK", "IA", rnd(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")].join(""),
  bearer: ["Bear", "er ", rnd(32)].join(""),
  urlpass: ["https://", "user", ":", rnd(12), "@host.invalid/x"].join(""),
  assign: ["INTEL_COLLECTOR_SIGNING", "_KEY=", rnd(32)].join(""),
  json: ['{"signing', '_key": "', rnd(24), '"}'].join(""),
  query: ["https://x.invalid/?tok", "en=", rnd(20)].join(""),
};

// ---------------------------------------------------------------- contract
check("contract version is 1 and the module agrees", CONTRACT.version === 1 && IDENTITIES_CONTRACT_VERSION === 1);
const shipped = validateContract(CONTRACT);
check("the shipped contract validates", shipped.ok, shipped.errors);
check("the five required identities exist and are distinct", ["collector", "processor", "reviewer", "release", "sync"].every((i) => CONTRACT.identities[i]) && Object.keys(CONTRACT.identities).length === 5);

const breakers = [
  ["a grant of an unknown action", (c) => c.identities.collector.grants.push("ingest.delete"), /unknown action/],
  ["a separation-of-duties violation (reviewer also submits)", (c) => c.identities.reviewer.grants.push("ingest.submit"), /holds ingest\.submit and admission\.decide/],
  ["admission and signing in one identity", (c) => c.identities.release.grants.push("admission.decide"), /admission\.decide and release\.sign/],
  ["a write grant on the read-only sync identity", (c) => c.identities.sync.grants.push("artifact.write"), /read-only identity sync/],
  ["a value field on a credential", (c) => { c.identities.collector.credentials[0].value = "redacted-placeholder"; }, /secret value field/],
  ["a private_key field anywhere", (c) => { c.identities.release.private_key = "x"; }, /secret value field/],
  ["a secret-shaped string anywhere", (c) => { c.identities.sync.purpose = FAKE.github; }, /looks like secret material/],
  ["a credential name outside INTEL_*", (c) => { c.identities.collector.credentials[0].name = "COLLECTOR_KEY"; }, /does not match/],
  ["a reused production secret name", (c) => { c.credential_name_pattern = "^[A-Z_]+$"; c.identities.collector.credentials[0].name = "CLOUDFLARE_API_TOKEN"; }, /reuses a production secret name/],
  ["one credential shared by two identities", (c) => { c.identities.release.credentials.push({ ...c.identities.collector.credentials[0] }); }, /also held by/],
  ["an undeclared credential store", (c) => { c.identities.reviewer.credentials[0].holder.store = "repository-file"; }, /not a declared credential store/],
  ["a holder that keeps its secret as a public key", (c) => { c.identities.collector.credentials[0].holder.store = "public-key"; }, /never keeps its secret as a public key/],
  ["operator-supplied without an open decision", (c) => { delete c.identities.sync.credentials[0].open_decision; }, /needs an open_decision/],
  ["rotation beyond the maximum", (c) => { c.identities.collector.credentials[0].rotation_max_days = 400; }, /rotation_max_days must be/],
  ["an overlap as long as the rotation", (c) => { c.identities.collector.credentials[0].overlap_days = 90; }, /overlap_days must be/],
  ["an environment outside intel-*", (c) => c.environments.push("staging"), /does not start with/],
  ["a production environment listed as intel", (c) => { c.forbidden_resources.environments.push("intel-production"); }, /also forbidden/],
  ["a missing identity", (c) => { delete c.identities.release; }, /identity release is missing/],
  ["a wildcard action", (c) => { c.actions["artifact.*"] = { resource: "artifact-store", writes: true }; }, /malformed|wildcard/],
  ["an action on an unknown resource", (c) => { c.actions["billing.read"] = { resource: "billing", writes: false }; }, /unknown resource/],
  ["an identity with no grants", (c) => { c.identities.sync.grants = []; }, /has no grants/],
  ["a wrong schema", (c) => { c.schema = "intel.other"; }, /schema must be/],
];
for (const [name, mutate, expect] of breakers) {
  const c = clone();
  mutate(c);
  const r = validateContract(c);
  check(`validator refuses ${name}`, !r.ok && r.errors.some((e) => expect.test(e)), r.errors);
}
check("validator refuses a non-object", validateContract(null).ok === false && validateContract([]).ok === false);

// ---------------------------------------------------------------- matrix
const NOW = "2026-12-19T12:00:00Z";
const FRESH = "2026-12-10T00:00:00Z";
const credFor = (id) => {
  const c = CONTRACT.identities[id].credentials[0];
  return c ? { name: c.name, key_id: `${id}-2026-12`, issued_at: FRESH } : undefined;
};
const resFor = (action) => `intel-${CONTRACT.actions[action].resource}`;
let matrixOk = true;
const mismatches = [];
let cases = 0;
for (const id of Object.keys(CONTRACT.identities)) {
  for (const action of Object.keys(CONTRACT.actions)) {
    cases++;
    const d = authorize(CONTRACT, { identity: id, action, resource: resFor(action), environment: "intel-staging", credential: credFor(id) }, { now: NOW });
    const granted = CONTRACT.identities[id].grants.includes(action);
    if (d.allow !== granted || (!granted && d.reason !== "not-granted")) { matrixOk = false; mismatches.push({ id, action, d }); }
  }
}
check(`full matrix: ${cases} identity/action pairs allowed exactly where granted, denied as not-granted elsewhere`, matrixOk && cases === 85, mismatches);
const pm = permissionMatrix(CONTRACT);
check("permissionMatrix agrees with the grants", Object.entries(pm.rows).every(([id, row]) => Object.entries(row).every(([a, v]) => v === CONTRACT.identities[id].grants.includes(a))));
check("each identity holds a non-empty, disjoint duty: no action is granted to collector and to anyone else",
  Object.entries(CONTRACT.identities).every(([id, s]) => id === "collector" || !s.grants.includes("ingest.submit")));
check("only reviewer may decide admission; only release may sign", Object.entries(CONTRACT.identities).every(([id, s]) =>
  (s.grants.includes("admission.decide") === (id === "reviewer")) && (s.grants.includes("release.sign") === (id === "release"))));

// ---------------------------------------------------------------- unauthorized access
const base = { identity: "collector", action: "ingest.submit", resource: "intel-ingest-endpoint", environment: "intel-production", credential: credFor("collector") };
const ok = authorize(CONTRACT, base, { now: NOW });
check("collector may submit to the intel ingestion endpoint in intel-production", ok.allow && ok.reason === "allowed" && ok.credential_status === "ok", ok);
check("a suffixed resource of the right class is accepted (intel-quarantine-eu)", authorize(CONTRACT, { identity: "processor", action: "quarantine.write", resource: "intel-quarantine-eu", environment: "intel-local" }, { now: NOW }).allow);
check("processor needs no credential (binding identity)", authorize(CONTRACT, { identity: "processor", action: "metadata.write", resource: "intel-metadata-db", environment: "intel-staging" }, { now: NOW }).allow);

const denials = [
  ["an unknown identity", { identity: "admin" }, "unknown-identity"],
  ["the __proto__ identity", { identity: "__proto__" }, "unknown-identity"],
  ["the constructor identity", { identity: "constructor" }, "unknown-identity"],
  ["the toString action", { action: "toString" }, "unknown-action"],
  ["an unknown action", { action: "ingest.delete" }, "unknown-action"],
  ["the production Worker as resource", { resource: "defiscoring" }, "production-resource"],
  ["the production D1 as resource", { resource: "defi_health" }, "production-resource"],
  ["the production environment", { environment: "production" }, "production-resource"],
  ["the pages-production environment", { environment: "pages-production" }, "production-resource"],
  ["an unlisted environment", { environment: "intel-dev" }, "environment-not-intel"],
  ["an upper-case prefix", { resource: "INTEL-ingest-endpoint" }, "production-resource"],
  ["a resource without the intel prefix", { resource: "ingest-endpoint" }, "production-resource"],
  ["another resource class", { resource: "intel-quarantine" }, "resource-mismatch"],
  ["a class name with extra letters", { resource: "intel-ingest-endpointx" }, "resource-mismatch"],
  ["a path-traversal resource", { resource: "intel-ingest-endpoint/../defi_health" }, "resource-mismatch"],
  ["a look-alike prefix (Cyrillic i)", { resource: "\u0456ntel-ingest-endpoint" }, "production-resource"],
  ["no credential", { credential: undefined }, "credential-missing"],
  ["another identity's credential", { credential: { name: "INTEL_RELEASE_SIGNING_KEY", key_id: "k1", issued_at: FRESH } }, "credential-mismatch"],
  ["a malformed key id", { credential: { name: "INTEL_COLLECTOR_SIGNING_KEY", key_id: "../k", issued_at: FRESH } }, "credential-mismatch"],
  ["an expired key (91 days)", { credential: { name: "INTEL_COLLECTOR_SIGNING_KEY", key_id: "k-old", issued_at: "2026-09-19T12:00:00Z" } }, "credential-expired"],
  ["a key issued in the future", { credential: { name: "INTEL_COLLECTOR_SIGNING_KEY", key_id: "k-f", issued_at: "2027-01-01T00:00:00Z" } }, "credential-age-unknown"],
  ["a key with no issue time", { credential: { name: "INTEL_COLLECTOR_SIGNING_KEY", key_id: "k-n" } }, "credential-age-unknown"],
  ["a key with a non-ISO issue time", { credential: { name: "INTEL_COLLECTOR_SIGNING_KEY", key_id: "k-n", issued_at: "yesterday" } }, "credential-age-unknown"],
  ["a missing field", { environment: undefined }, "malformed-request"],
  ["a numeric identity", { identity: 7 }, "malformed-request"],
];
for (const [name, patch, reason] of denials) {
  const d = authorize(CONTRACT, { ...base, ...patch }, { now: NOW });
  check(`denied: ${name} → ${reason}`, d.allow === false && d.reason === reason, d);
}
const revKey = authorize(CONTRACT, base, { now: NOW, revocations: { keys: [{ name: "INTEL_COLLECTOR_SIGNING_KEY", key_id: "collector-2026-12" }] } });
check("denied: a revoked key id → key-revoked", !revKey.allow && revKey.reason === "key-revoked", revKey);
const revId = authorize(CONTRACT, base, { now: NOW, revocations: { identities: ["collector"] } });
check("denied: a revoked identity → identity-revoked, before any grant is read", !revId.allow && revId.reason === "identity-revoked", revId);
check("denied: no clock given means the key age is unknown", authorize(CONTRACT, base, {}).reason === "credential-age-unknown");
check("denied: a non-object request", authorize(CONTRACT, null, { now: NOW }).reason === "malformed-request" && authorize(CONTRACT, "x", { now: NOW }).allow === false);
check("every reason code used is declared", [...denials.map((d) => d[2]), "key-revoked", "identity-revoked", "allowed", "not-granted"].every((r) => REASONS.includes(r)));
const reviewerSubmits = authorize(CONTRACT, { identity: "reviewer", action: "ingest.submit", resource: "intel-ingest-endpoint", environment: "intel-staging", credential: credFor("reviewer") }, { now: NOW });
check("denied: the reviewer cannot submit an artifact", !reviewerSubmits.allow && reviewerSubmits.reason === "not-granted");
const syncWrites = ["release.publish", "revocation.publish", "artifact.write", "metadata.write"].map((a) => authorize(CONTRACT, { identity: "sync", action: a, resource: resFor(a), environment: "intel-local", credential: credFor("sync") }, { now: NOW }));
check("denied: sync cannot write anything", syncWrites.every((d) => !d.allow && d.reason === "not-granted"), syncWrites);

// ---------------------------------------------------------------- rotation
const coll = CONTRACT.identities.collector.credentials[0];
check("credentialStatus: 82 days old is ok, 83..89 rotate-now, 90 expired",
  credentialStatus(coll, "2026-09-28T12:00:00Z", NOW) === "ok"
  && credentialStatus(coll, "2026-09-27T12:00:00Z", NOW) === "rotate-now"
  && credentialStatus(coll, "2026-09-21T12:00:00Z", NOW) === "rotate-now"
  && credentialStatus(coll, "2026-09-20T12:00:00Z", NOW) === "expired");
const soon = authorize(CONTRACT, { ...base, credential: { ...base.credential, issued_at: "2026-09-25T12:00:00Z" } }, { now: NOW });
check("a key in its overlap window is still allowed and says rotate-now", soon.allow && soon.credential_status === "rotate-now", soon);
check("every credential rotates within 180 days with an overlap shorter than its rotation",
  Object.values(CONTRACT.identities).flatMap((s) => s.credentials).every((c) => c.rotation_max_days <= 180 && c.overlap_days < c.rotation_max_days));

// ---------------------------------------------------------------- no secret in decisions or logs
const secretValue = rnd(40);
const leaky = authorize(CONTRACT, { ...base, credential: { ...base.credential, value: secretValue, signature: secretValue } }, { now: NOW });
check("a decision never echoes credential material", leaky.allow && !JSON.stringify(leaky).includes(secretValue), leaky);
const line = decisionLogLine({ ...leaky, token: secretValue, credential: { value: secretValue } });
check("decisionLogLine writes only the fixed fields", !line.includes(secretValue) && Object.keys(JSON.parse(line)).sort().join() === "action,allow,credential_status,identity,key_id,reason,resource", line);
check("decisionLogLine of garbage is a denial line", JSON.parse(decisionLogLine(null)).allow === false);
const red = redactForLog({ headers: { Authorization: FAKE.bearer, "x-request": "ok" }, body: `prefix ${secretValue} suffix`, nested: [{ INTEL_SYNC_TOKEN: "anything" }], key_id: "collector-2026-12", url: FAKE.urlpass, note: "INTEL_COLLECTOR_SIGNING_KEY is rotated" },
  { secretValues: [secretValue], secretNames: ["INTEL_SYNC_TOKEN"] });
const redText = JSON.stringify(red);
check("redactForLog removes known values, secret-named fields and secret shapes; keeps key ids and names",
  !redText.includes(secretValue) && !redText.includes(FAKE.bearer) && red.headers.Authorization === "<redacted>" && red.nested[0].INTEL_SYNC_TOKEN === "<redacted>"
  && red.url === "<redacted>" && red.key_id === "collector-2026-12" && red.headers["x-request"] === "ok" && red.note === "INTEL_COLLECTOR_SIGNING_KEY is rotated", red);
const circ = { a: 1 }; circ.self = circ;
check("redactForLog survives a circular object", redactForLog(circ).self === "[circular]");

for (const [k, v] of Object.entries(FAKE)) check(`containsSecretMaterial detects a ${k} shape`, containsSecretMaterial(v));
// Built from parts, as every canary here. Joined to a name, or in a format only INT-015 listed.
const alnum = "aB3".repeat(12), joined = {
  "AWS key after a name": "KEY_" + "AK" + "IA" + "ABCDEFGHIJKLMNOP", "temporary AWS key": "AS" + "IA" + "ABCDEFGHIJKLMNOP", "GitHub token in a file name": "x_" + "gh" + "p_" + alnum + ".mjs",
  "Google API key": "AI" + "za" + "aB3-_".repeat(7), "npm token": "np" + "m_" + alnum, "restricted Stripe key": "a_" + "rk" + "_live_" + alnum,
  "quoted password with spaces": 'password = "' + "my dog rex 1984" + '"', "single-quoted passphrase": "DB_PASSPHRASE='" + "my dog rex 1984" + "'",
};
for (const [k, v] of Object.entries(joined)) check(`containsSecretMaterial detects: ${k}`, containsSecretMaterial(`see ${v} here`) && containsSecretMaterial(`see ${v} here`));
{
  const t0 = performance.now();
  for (const p of ["password", "passphrase-", "ey" + "J-", "SECRET_", "?token", '"api_key']) containsSecretMaterial(p.repeat(Math.ceil(16000 / p.length)) + "!");
  check("containsSecretMaterial takes linear time on repeated pieces of its own patterns", performance.now() - t0 < 2000);
}
const benign = ["INTEL_COLLECTOR_SIGNING_KEY", "sha256:" + "ab".repeat(32), "0fb0165a1e9ee788ebd1bc00d61e89b5b2323745", '"signing_key": "<redacted>"', "key_id=collector-2026-12", "Bearer token required"];
check("containsSecretMaterial passes names, digests, commit SHAs and redacted values", benign.every((s) => !containsSecretMaterial(s)), benign.filter(containsSecretMaterial));

// ---------------------------------------------------------------- docs
const doc = read("docs/intel/identities.md");
const m = doc.match(/<!-- intel-permission-matrix:start -->\n([\s\S]*?)\n<!-- intel-permission-matrix:end -->/);
check("docs/intel/identities.md shows the permission matrix rendered from the contract", m && m[1] === permissionMatrixMarkdown(CONTRACT), m && m[1]);
const credNames = Object.values(CONTRACT.identities).flatMap((s) => s.credentials.map((c) => c.name));
check("the doc names every credential and every denial reason", credNames.every((n) => doc.includes(n)) && REASONS.filter((r) => r !== "allowed").every((r) => doc.includes(`\`${r}\``)), REASONS.filter((r) => !doc.includes(r)));

// ---------------------------------------------------------------- scanner
const scan = spawnSync(process.execPath, [path.join(root, "scripts/intel-secret-scan.mjs"), "--json"], { encoding: "utf8" });
const scanOut = JSON.parse(scan.stdout || "{}");
check("intel-secret-scan: the repository's intel scope is clean", scan.status === 0 && scanOut.findings?.length === 0 && scanOut.scanned >= 3, scan.stdout + scan.stderr);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-scan-"));
try {
  fs.mkdirSync(path.join(tmp, "tools/intel/contracts"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "docs/intel"), { recursive: true });
  fs.mkdirSync(path.join(tmp, ".github/workflows"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "tools/intel/contracts/identities.v1.json"), JSON.stringify(CONTRACT));
  const runScan = () => spawnSync(process.execPath, [path.join(root, "scripts/intel-secret-scan.mjs"), "--root", tmp], { encoding: "utf8" });
  check("intel-secret-scan: a clean scratch tree passes", runScan().status === 0);
  fs.writeFileSync(path.join(tmp, "docs/intel/notes.md"), `ok\nconfig ${FAKE.assign}\n`);
  let r = runScan();
  check("intel-secret-scan: a secret in a doc fails with file:line, without printing the value", r.status === 1 && /docs\/intel\/notes\.md:2 secret-shape/.test(r.stdout) && !r.stdout.includes(FAKE.assign.split("=")[1]), r.stdout);
  fs.rmSync(path.join(tmp, "docs/intel/notes.md"));
  fs.writeFileSync(path.join(tmp, ".github/workflows/intel-x.yml"), `env:\n  T: ${FAKE.github}\n`);
  r = runScan();
  check("intel-secret-scan: a token in an intel workflow fails", r.status === 1 && /intel-x\.yml:2/.test(r.stdout), r.stdout);
  fs.rmSync(path.join(tmp, ".github/workflows/intel-x.yml"));
  fs.writeFileSync(path.join(tmp, "tools/intel/deploy.pem"), "placeholder\n");
  r = runScan();
  check("intel-secret-scan: a key file type fails", r.status === 1 && /deploy\.pem:0 secret-file-type/.test(r.stdout), r.stdout);
  fs.rmSync(path.join(tmp, "tools/intel/deploy.pem"));
  fs.symlinkSync("/etc/hostname", path.join(tmp, "tools/intel/link"));
  r = runScan();
  check("intel-secret-scan: a symlink fails", r.status === 1 && /link:0 symlink/.test(r.stdout), r.stdout);
  fs.rmSync(path.join(tmp, "tools/intel/link"));
  const bad = clone(); bad.identities.collector.credentials[0].value = "x";
  fs.writeFileSync(path.join(tmp, "tools/intel/contracts/identities.v1.json"), JSON.stringify(bad));
  r = runScan();
  check("intel-secret-scan: a contract with a value field fails", r.status === 1 && /contract: .*secret value field/.test(r.stdout), r.stdout);
  check("intel-secret-scan: an unknown flag is a usage error (exit 2)", spawnSync(process.execPath, [path.join(root, "scripts/intel-secret-scan.mjs"), "--nope"], { encoding: "utf8" }).status === 2);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

// ---------------------------------------------------------------- isolation
const lib = read("tools/intel/lib/identities.mjs");
const imports = [...lib.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((x) => x[1]);
check("the intel module imports only redaction.js, which imports nothing (no worker/ code, no network)", imports.join() === "./redaction.js" && !/\bfetch\s*\(|process\.env|Date\.now\s*\(|new Date\s*\(\s*\)/.test(lib), imports);
const pub = JSON.parse(read("scripts/publish-manifest.json"));
check("neither site build publishes tools/ or docs/ (publish allowlist and Jekyll exclude)", !pub.top_level.includes("tools") && !pub.top_level.includes("docs") && /^\s+- tools$/m.test(read("_config.yml")) && /^\s+- docs$/m.test(read("_config.yml")));
const wr = read("wrangler.jsonc");
check("no intel credential name appears in the production Worker config or production workflows",
  credNames.every((n) => !wr.includes(n)) && fs.readdirSync(path.join(root, ".github/workflows")).filter((f) => !/^intel-/.test(f)).every((f) => credNames.every((n) => !read(`.github/workflows/${f}`).includes(n))));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
