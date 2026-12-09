/* Evidence-type taxonomy (#194): validator, corroboration rule, credential
 * guard, request identity, and the classification of every upstream call
 * site.
 *
 * Pure: no worker boot, no network. The call-site check reads source files
 * and fails when an upstream read is added without saying what kind of
 * evidence it returns (docs/data-contracts/evidence-callsites.json).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EVIDENCE_TAXONOMY_VERSION, EVIDENCE_TYPES, EVIDENCE_TYPE_NAMES, BASE_REQUIRED,
  DATA_STATUSES_119, LICENCE_CLASSES, RESULT, validateEnvelope, corroborates, satisfies,
} from "../worker/lib/evidence.js";
import {
  requestIdentity, identityKey, identityHash, findCredential, findCredentialDeep, REDACTED,
} from "../worker/lib/request-identity.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const fx = JSON.parse(read("test/datasets/evidence/envelopes.json"));
const doc = read("docs/data-contracts/evidence-types.md");
const callsites = JSON.parse(read("docs/data-contracts/evidence-callsites.json"));

/* ---------- taxonomy shape and documentation ---------- */

check("eight evidence types", EVIDENCE_TYPE_NAMES.length === 8, EVIDENCE_TYPE_NAMES);
for (const t of EVIDENCE_TYPE_NAMES) {
  const def = EVIDENCE_TYPES[t];
  check(`${t}: can_attest, cannot_attest and sub_kinds are non-empty`,
    def.can_attest.length && def.cannot_attest.length && def.sub_kinds.length, def);
  const section = doc.split(/^### /m).find((s) => s.startsWith("`" + t + "`"));
  check(`${t}: documented with its own section`, !!section, t);
  if (section) {
    for (const f of def.required) check(`${t}: doc lists mandatory field ${f}`, section.includes("`" + f + "`"), f);
    for (const k of def.sub_kinds) check(`${t}: doc lists sub-kind ${k}`, section.includes("`" + k + "`"), k);
    check(`${t}: doc has Can attest / Cannot attest`, /Can attest/.test(section) && /Cannot attest/.test(section), t);
  }
}
for (const f of BASE_REQUIRED) check(`doc lists base field ${f}`, doc.includes("`" + f + "`"), f);
for (const c of Object.keys(LICENCE_CLASSES)) check(`doc lists licence class ${c}`, doc.includes("`" + c + "`"), c);
check("curated_research and issuer_disclosure are never live",
  EVIDENCE_TYPES.curated_research.live === false && EVIDENCE_TYPES.issuer_disclosure.live === false);

/* ---------- version pin ---------- */

check("doc states the taxonomy version", doc.includes(`Taxonomy version: **${EVIDENCE_TAXONOMY_VERSION}**`), EVIDENCE_TAXONOMY_VERSION);
check("CHANGELOG has an entry for this taxonomy version",
  read("CHANGELOG.md").includes(`Evidence taxonomy v${EVIDENCE_TAXONOMY_VERSION}`), EVIDENCE_TAXONOMY_VERSION);
check("call-site map is for this taxonomy version", callsites.taxonomy_version === EVIDENCE_TAXONOMY_VERSION, callsites.taxonomy_version);

/* ---------- #119 vocabulary ---------- */

const dsPath = path.join(root, "worker/lib/data-status.js");
if (fs.existsSync(dsPath)) {
  const ds = await import(pathToFileURL(dsPath).href);
  check("pinned #119 statuses equal worker/lib/data-status.js",
    JSON.stringify([...ds.STATUSES].sort()) === JSON.stringify([...DATA_STATUSES_119].sort()),
    { pinned: DATA_STATUSES_119, live: ds.STATUSES });
} else {
  console.log("SKIP  #119 cross-check: worker/lib/data-status.js not on this branch yet (PR #265)");
}

/* ---------- validator: one valid fixture per type ---------- */

for (const t of EVIDENCE_TYPE_NAMES) {
  const env = fx.valid[t];
  const r = validateEnvelope(env);
  check(`valid ${t} fixture is accepted`, r.result === RESULT.VALID, r);
}

/* ---------- validator: negatives, each with a distinct reason ---------- */

const primaries = [];
for (const n of fx.negatives) {
  const r = validateEnvelope(n.envelope);
  check(`negative ${n.id} is rejected`, r.result === RESULT.REJECTED, r);
  check(`negative ${n.id} carries reason ${n.expect}`, r.reasons.includes(n.expect), r.reasons);
  primaries.push(n.expect);
}
check("negative fixtures have distinct reasons (credential variants excepted)",
  new Set(primaries).size === new Set(fx.negatives.map((n) => n.id.startsWith("market_feed_with") ? "cred" : n.id)).size,
  primaries);

check("an unknown optional field is accepted with a warning", (() => {
  const r = validateEnvelope({ ...fx.valid.market_feed, vendor_extra: 1 });
  return r.result === RESULT.WARNING && r.warnings.includes("unknown_field:vendor_extra");
})());
check("subject_id and dataset are known optional fields (no warning)",
  validateEnvelope({ ...fx.valid.market_feed, subject_id: "ast_0000000000000000000000000a", dataset: "price_usd" }).result === RESULT.VALID);
check("a non-object is rejected, not thrown", validateEnvelope(null).result === RESULT.REJECTED);
check("an unknown evidence type is rejected",
  validateEnvelope({ ...fx.valid.market_feed, evidence_type: "rumour" }).reasons.includes("unknown_evidence_type"));
check("a sub-kind from another type is rejected",
  validateEnvelope({ ...fx.valid.marketplace, sub_kind: "spot_price" }).reasons.includes("unknown_sub_kind"));
check("a status outside #119 is rejected",
  validateEnvelope({ ...fx.valid.market_feed, status: "fine" }).reasons.includes("unknown_status"));
check("a chain_state at a non-hash block hash is rejected",
  validateEnvelope({ ...fx.valid.chain_state, block_hash: "0x1234" }).reasons.includes("bad_block_hash"));
check("ingested_at before observed_at is rejected",
  validateEnvelope({ ...fx.valid.market_feed, ingested_at: "2026-11-30T11:00:00Z" }).reasons.includes("ingested_before_observed"));
check("raw_ref must be present as a key (null allowed until #196)",
  (() => { const e = { ...fx.valid.market_feed }; delete e.raw_ref; return validateEnvelope(e).reasons.includes("missing_field:raw_ref"); })());
check("a raw_ref that is not a sha256 ref is rejected",
  validateEnvelope({ ...fx.valid.market_feed, raw_ref: "r2://bucket/x" }).reasons.includes("bad_raw_ref"));

/* ---------- corroboration ---------- */

for (const c of fx.corroboration) {
  const r = corroborates(c.a, c.b);
  check(`corroboration ${c.id}: independent=${c.expect_independent}`, r.independent === c.expect_independent, r);
  check(`corroboration ${c.id}: reason ${c.expect_reason}`, r.reason === c.expect_reason, r);
  const back = corroborates(c.b, c.a);
  check(`corroboration ${c.id} is symmetric`, back.independent === r.independent, back);
}
check("two reads of the same source are not independent",
  corroborates(fx.valid.market_feed, fx.valid.market_feed).independent === false);
check("satisfies() checks the factor's accepted types",
  satisfies(fx.valid.chain_state, ["chain_state"]) && !satisfies(fx.valid.marketplace, ["market_feed"]));

/* ---------- credentials never in a locator ---------- */

const allFixtureEnvelopes = [
  ...Object.values(fx.valid),
  ...fx.corroboration.flatMap((c) => [c.a, c.b]),
];
for (const e of allFixtureEnvelopes) {
  const hit = findCredentialDeep(e.locator, "locator");
  check(`fixture locator ${e.evidence_type}/${e.source_id} has no credential`, !hit, hit);
}
check("a vendor-prefixed key name is redacted in identities",
  !identityKey(requestIdentity("https://pro-api.example.invalid/p?ids=a&x_cg_pro_api_key=SECRET123")).includes("SECRET123"));
check("a 0x-hex value under a secret-looking name is not a credential",
  !findCredentialDeep({ token: "0x" + "fe".repeat(20) }) && !!findCredentialDeep({ token: "abcdef123456" }));
check("a field named key is scanned by content, not condemned by name",
  !findCredentialDeep({ key: "GET host.invalid/p?apikey=[redacted]" }) && !!findCredentialDeep({ key: "GET host.invalid/p?apikey=REAL123" }));
check("call-site map contains no credential", !findCredentialDeep(callsites), findCredentialDeep(callsites));
for (const [s, expected] of [
  ["https://eth-mainnet.g.alchemy.com/v2/abcDEF123456", "alchemy_path_key"],
  ["https://eth-mainnet.g.alchemy.com/v2/[redacted]", null],
  ["https://api.example.invalid/x?apikey=SECRET123", "secret_param"],
  ["https://api.example.invalid/x?apikey=[redacted]", null],
  ["Bearer abcdefghijklmnop", "bearer"],
  ["https://u:p@host.invalid/", "basic_auth_userinfo"],
  ["sk_live_abcdefghijk", "stripe_key"],
  ["0x" + "ab".repeat(32), null],
  ["https://api.example.invalid/x?x_cg_pro_api_key=SECRET123", "secret_param"],
  ["https://api.example.invalid/x?refresh_token=SECRET123", "secret_param"],
]) {
  check(`findCredential(${JSON.stringify(s).slice(0, 48)}) = ${expected}`, findCredential(s) === expected, findCredential(s));
}

/* ---------- request identity ---------- */

{
  const a = requestIdentity({
    url: "https://eth-mainnet.g.alchemy.com/v2/FAKEKEY0000000000000000000000000?b=2&a=1",
    method: "post",
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "eth_call", params: [{ to: "0xabc", data: "0x01" }, "latest"] }),
  });
  const key = identityKey(a);
  check("identity: Alchemy key in the path is redacted", a.path === `/v2/${REDACTED}` && !key.includes("FAKEKEY"), a);
  check("identity: query sorted and method upper-cased", a.method === "POST" && a.query[0][0] === "a", a);
  check("identity: JSON-RPC id is not part of identity", !("id" in a.body), a.body);
  const b = requestIdentity({
    url: "https://eth-mainnet.g.alchemy.com/v2/OTHERKEY000000000000000000000000?a=1&b=2", method: "POST",
    body: { params: [{ data: "0x01", to: "0xabc" }, "latest"], method: "eth_call", id: 99, jsonrpc: "2.0" },
  });
  check("identity: same request under another key and id has the same key", identityKey(b) === key, [identityKey(b), key]);
  const c = requestIdentity("https://api.etherscan.io/v2/api?chainid=1&apikey=REALKEY&module=account&action=balance");
  check("identity: Etherscan apikey redacted", !identityKey(c).includes("REALKEY") && identityKey(c).includes("apikey=" + REDACTED), identityKey(c));
  check("identity key has no credential", !findCredential(identityKey(c)) && !findCredential(key), [identityKey(c), key]);
  const h1 = await identityHash(a), h2 = await identityHash(b);
  check("identity hash is stable and prefixed", h1 === h2 && /^rid:[0-9a-f]{16}$/.test(h1), [h1, h2]);
  const d = requestIdentity("https://user:pass@host.invalid/p");
  check("identity: userinfo dropped", !identityKey(d).includes("pass"), identityKey(d));
}

/* ---------- every upstream call site is classified ---------- */

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n").map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1")).join("\n");
}

// fetch() sites: (file, enclosing top-level function).
function fetchSites(file) {
  const src = stripComments(read(file));
  const out = [];
  let fn = null;
  for (const line of src.split("\n")) {
    const m = line.match(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/);
    if (m) fn = m[1];
    if (/(?<![.\w])fetch\(/.test(line) && !/async\s+fetch\(/.test(line)) out.push({ file, function: fn });
  }
  return out;
}

// Calls to a named helper: (file, enclosing top-level function).
function callerSites(file, helper) {
  const src = stripComments(read(file));
  const out = [];
  let fn = null;
  const re = new RegExp(`(?<![.\\w])${helper}\\(`);
  for (const line of src.split("\n")) {
    const m = line.match(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/);
    if (m) fn = m[1];
    if (fn !== helper && re.test(line) && !/function\s/.test(line)) out.push({ file, function: fn, via: helper });
  }
  return out;
}

const scanned = callsites.scanned_files.filter((f) => fs.existsSync(path.join(root, f)));
const found = scanned.flatMap(fetchSites);
// A row marked "helper" is a generic fetch wrapper: every function that calls
// it must be classified in its own right, so wrapping fetch cannot hide a read.
for (const h of callsites.sites.filter((s) => s.helper && scanned.includes(s.file))) {
  found.push(...callerSites(h.file, h.function));
}
const key = (s) => `${s.file}#${s.function}`;
const mapped = new Map(callsites.sites.map((s) => [key(s), s]));
const foundKeys = new Set(found.map(key));

for (const s of found) {
  check(`call site ${key(s)} is classified`, mapped.has(key(s)), s);
}
for (const s of callsites.sites) {
  if (!scanned.includes(s.file)) continue; // file not on this branch (e.g. protocol-score.js before #265)
  // A removed read is not a hazard; warn so the row is cleaned up, don't fail.
  if (!foundKeys.has(key(s))) console.log(`WARN  mapped site ${key(s)} no longer has a fetch(); remove its row`);
}
for (const s of callsites.sites) {
  const kinds = ["evidence_type", "transport", "not_evidence", "helper"].filter((k) => k in s);
  check(`mapped site ${key(s)} has exactly one classification`, kinds.length === 1, kinds);
  if (s.evidence_type) {
    check(`mapped site ${key(s)} uses a known type and sub-kind`,
      EVIDENCE_TYPES[s.evidence_type] && EVIDENCE_TYPES[s.evidence_type].sub_kinds.includes(s.sub_kind), s);
  }
  if (s.transport) check(`mapped site ${key(s)} names a known transport`, s.transport in callsites.transports, s.transport);
  for (const extra of s.also_carries || []) {
    check(`${key(s)} also_carries ${extra.field}: known type/sub-kind`,
      EVIDENCE_TYPES[extra.evidence_type] && EVIDENCE_TYPES[extra.evidence_type].sub_kinds.includes(extra.sub_kind), extra);
  }
}
for (const [t, ops] of Object.entries(callsites.transports)) {
  for (const [op, c] of Object.entries(ops)) {
    if (op.startsWith("$")) continue;
    check(`transport ${t} op ${op} uses a known type and sub-kind`,
      EVIDENCE_TYPES[c.evidence_type] && EVIDENCE_TYPES[c.evidence_type].sub_kinds.includes(c.sub_kind), c);
  }
}

// Transport operations used anywhere in the worker.
function walk(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []);
}
const used = { jsonrpc: new Set(), etherscan: new Set(), moralis: new Set() };
for (const f of walk("worker")) {
  const src = stripComments(read(f));
  for (const m of src.matchAll(/method:\s*['"]((?:eth|alchemy|net|debug|trace)_\w+)['"]/g)) used.jsonrpc.add(m[1]);
  for (const m of src.matchAll(/alchemyRpc\(\s*\w+\s*,\s*\w+\s*,\s*['"](\w+)['"]/g)) used.jsonrpc.add(m[1]);
  for (const m of src.matchAll(/module:\s*['"](\w+)['"]\s*,\s*action:\s*['"](\w+)['"]/g)) used.etherscan.add(`${m[1]}.${m[2]}`);
  for (const m of src.matchAll(/moralisGet\(\s*\w+\s*,\s*\w+\s*,\s*`([^`]+)`/g)) used.moralis.add(m[1].replace(/\$\{\s*(\w+)\s*\}/g, "{$1}"));
}
for (const [t, ops] of Object.entries(used)) {
  check(`transport ${t}: at least one operation found (scanner sanity)`, ops.size > 0, t);
  for (const op of ops) check(`transport ${t} op ${op} is classified`, op in callsites.transports[t], op);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
