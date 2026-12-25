/* Evidence-type taxonomy and observation envelope (#194).
 *
 * One synthetic valid envelope per type; the five negative fixtures from the
 * issue, each rejected with a distinct reason; the corroboration rule; a
 * credential pattern test over every fixture locator; a classification for
 * every outbound call site in worker/ (fetch() and an injected fetchImpl());
 * and the doc/version/changelog pin.
 * Synthetic data only.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  EVIDENCE_TAXONOMY_VERSION, EVIDENCE_TYPES, TYPE_NAMES, CALL_SITES, COMMON_REQUIRED, COMMON_OPTIONAL,
  validateEnvelope, independent, containsCredential, containsSecretValue, safeLocator,
} from "../worker/lib/evidence.js";
import { fieldPermitted, CHANNELS, PERMIT_REASON, REDISTRIBUTION_CLASSES } from "../worker/lib/licence-class.js";
import { callSitesInSource, scanCallSites } from "../scripts/outbound-call-sites.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const HASH = "0x" + "ab".repeat(32);
const base = (type, extra = {}) => ({
  evidence_type: type, source_id: "src_synthetic", licence_id: "lic_synthetic",
  observed_at: "2026-12-09T12:00:00Z", ingested_at: "2026-12-09T12:00:05Z", unit: "wei",
  locator: "GET api.example.invalid/v1/thing?chainid=1", raw_ref: "raw/2026/12/09/abc", status: "observed", ...extra,
});
const VALID = {
  chain_state: base("chain_state", { sub_kind: "account_balance", chain_id: 1, block_number: 20_000_000, block_hash: HASH, finality: "finalized" }),
  chain_index: base("chain_index", { sub_kind: "transfer_history" }),
  market_feed: base("market_feed", { sub_kind: "spot_price", unit: "usd" }),
  protocol_aggregate: base("protocol_aggregate", { sub_kind: "tvl", unit: "usd" }),
  marketplace: base("marketplace", { sub_kind: "listed_ask", venue: "venue_synthetic", unit: "eth" }),
  issuer_disclosure: base("issuer_disclosure", { sub_kind: "attestation", document_date: "2026-11-30", document_hash: HASH, publisher: "issuer_synthetic", reviewer: "analyst_synthetic", unit: "usd" }),
  curated_research: base("curated_research", { sub_kind: "dossier", reviewer: "analyst_synthetic", reviewed_at: "2026-12-01", unit: "n/a" }),
  derived: base("derived", { sub_kind: "score", inputs: ["obs_1", "obs_2"], unit: "points" }),
};

check("taxonomy has exactly the eight #194 types", JSON.stringify(TYPE_NAMES) === JSON.stringify(
  ["chain_state", "chain_index", "market_feed", "protocol_aggregate", "marketplace", "issuer_disclosure", "curated_research", "derived"]), TYPE_NAMES);
for (const [t, env] of Object.entries(VALID)) {
  const r = validateEnvelope(env);
  check(`valid ${t} envelope is accepted`, r.result === "valid", r);
}

{
  // #197 ingest envelopes carry the dataset they were fetched for.
  const r = validateEnvelope({ ...VALID.market_feed, dataset: "price" });
  check("an envelope carrying `dataset` is valid with no unknown_field warning",
    r.result === "valid" && !r.warnings.some((w) => w.startsWith("unknown_field")), r);
}

/* ---------- negatives, each with a distinct reason ---------- */
const { block_hash, ...noHash } = VALID.chain_state;
const { sub_kind, ...noSubKind } = VALID.marketplace;
const { document_date, ...noDocDate } = VALID.issuer_disclosure;
const credLocator = { ...VALID.market_feed, locator: "GET pro-api.example.invalid/api/v3/simple/price?ids=x&x_cg_pro_api_key=1&apikey=SECRETSECRET" };
const negatives = [
  ["chain_state without block hash", noHash, "chain_state_missing_block_hash"],
  ["marketplace without sub-kind", noSubKind, "marketplace_missing_sub_kind"],
  ["issuer_disclosure without document date", noDocDate, "issuer_disclosure_missing_document_date"],
  ["market_feed with a credential in its locator", credLocator, "credential_in_locator"],
  ["curated_research labelled live", { ...VALID.curated_research, live: true }, "curated_research_labelled_live"],
  ["issuer_disclosure labelled live", { ...VALID.issuer_disclosure, live: true }, "issuer_disclosure_labelled_live"],
  ["unknown evidence type", { ...VALID.chain_index, evidence_type: "rumour" }, "unknown_evidence_type"],
  ["status outside the #119 vocabulary", { ...VALID.chain_index, status: "probably" }, "unknown_status"],
  ["chain_state with a malformed block hash", { ...VALID.chain_state, block_hash: "0x1234" }, "chain_state_invalid_block_hash"],
];
const seen = new Set();
for (const [name, env, reason] of negatives) {
  const r = validateEnvelope(env);
  check(`rejects ${name} (${reason})`, r.result === "rejected" && r.reasons.includes(reason), r);
  seen.add(r.reasons.join("|"));
}
check("every negative fixture is rejected with a distinct reason", seen.size === negatives.length, [...seen]);

const warn = validateEnvelope({ ...VALID.chain_index, vendor_hint: "x", raw_ref: null, licence_id: "unregistered" });
check("unknown optional field, pending raw_ref (#196) and pending licence (#195) → accepted-with-warning",
  warn.result === "accepted-with-warning" && ["unknown_field_vendor_hint", "raw_ref_pending_196", "licence_pending_195"].every((w) => warn.warnings.includes(w)), warn);

/* ---------- corroboration ---------- */
const a = { ...VALID.market_feed, source_id: "src_vendor_a", lineage: ["src_exchange_x"] };
const b = { ...VALID.market_feed, source_id: "src_vendor_b", lineage: ["src_exchange_x", "src_exchange_y"] };
const c = { ...VALID.market_feed, source_id: "src_vendor_c", lineage: ["src_exchange_z"] };
const ab = independent(a, b);
check("two observations sharing an upstream are not independent", ab.independent === false && ab.shared === "src_exchange_x", ab);
check("observations with disjoint lineage are independent", independent(a, c).independent === true);
check("two figures from the same source are never independent", independent(a, { ...a, lineage: [] }).independent === false);

/* ---------- credentials ---------- */
const fixtures = [...Object.values(VALID), ...negatives.map((n) => n[1]).filter((e) => e !== credLocator)];
check("no fixture locator (other than the deliberate negative) contains a credential",
  fixtures.every((e) => !containsCredential(e.locator)), fixtures.filter((e) => containsCredential(e.locator)).map((e) => e.locator));
const samples = [
  ["POST", "https://eth-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWx"],
  ["GET", "https://api.etherscan.io/v2/api?chainid=1&module=account&action=balance&address=0x00000000000000000000000000000000000000a1&apikey=FAKEKEY123456"],
  ["GET", "https://eth-mainnet.g.alchemy.com/nft/v3/AbCdEfGhIjKlMnOpQrStUvWx/getContractsForOwner?owner=0x01"],
  ["GET", "https://pro-api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd&x_cg_pro_api_key=FAKE"],
];
const locs = samples.map(([m, u]) => safeLocator(m, u));
check("safeLocator strips keys from paths and query strings",
  locs.every((l) => !containsCredential(l) && !/FAKE|AbCdEf/.test(l)) && locs[0] === "POST eth-mainnet.g.alchemy.com/v2/<key>"
    && locs[1].includes("action=balance") && locs[1].includes("chainid=1"), locs);
{
  // An address segment under /v2/ or /v3/ is a subject, not a key (#405 review).
  const A1 = "0x" + "1a".repeat(20), A2 = "0x" + "2b".repeat(20);
  const l1 = safeLocator("GET", `https://deep-index.example.invalid/api/v2/${A1}/erc20`);
  const l2 = safeLocator("GET", `https://deep-index.example.invalid/api/v2/${A2}/erc20`);
  check("safeLocator keeps address path segments: two wallets, two identities", l1 !== l2 && l1.includes(A1) && l2.includes(A2), [l1, l2]);
  check("containsCredential does not flag an address under /v2/ or /v3/",
    !containsCredential(l1) && !containsCredential(`https://api.example.invalid/v3/${A1}`), l1);
  check("a key-shaped path segment next to an address is still masked",
    safeLocator("GET", `https://eth-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWx/x?owner=${A1}`) === `GET eth-mainnet.g.alchemy.com/v2/<key>/x?owner=${A1}`);
}
check("safeLocator is stable: same request, same locator, regardless of parameter order",
  safeLocator("GET", "https://x.invalid/p?b=2&a=1") === safeLocator("get", "https://x.invalid/p?a=1&b=2"));

/* ---------- every outbound call site is classified ---------- */
// fetch(), an injected fetchImpl() and the transport wrappers; the scanner is
// shared with scripts/trust-register.mjs (scripts/outbound-call-sites.mjs).
const sites = scanCallSites(root);
const unclassified = [...sites].filter((s) => !CALL_SITES[s]);
check(`every outbound call site in worker/ (${sites.size}) is classified into one evidence type or non_evidence`,
  unclassified.length === 0, { unclassified, hint: "add it to CALL_SITES in worker/lib/evidence.js" });
const badType = Object.entries(CALL_SITES).filter(([, v]) => v.type !== "non_evidence" && !EVIDENCE_TYPES[v.type]);
const badSub = Object.entries(CALL_SITES).filter(([, v]) => v.sub_kind && !EVIDENCE_TYPES[v.type]?.sub_kinds.includes(v.sub_kind));
check("every classification names a known type and sub-kind", !badType.length && !badSub.length, { badType, badSub });
// A classified site that no longer exists is a stale row (#194): remove it
// from CALL_SITES, the doc's table and the trust register, or re-key it to
// where the call moved.
const staleSites = (classified, present) => Object.keys(classified).filter((s) => !present.has(s));
const gone = staleSites(CALL_SITES, sites);
check("no classified call site is stale", gone.length === 0, { gone, hint: "remove or re-key it in CALL_SITES (worker/lib/evidence.js) and docs/data-contracts/evidence-types.md" });
check("the stale-site check flags a synthetic missing key",
  JSON.stringify(staleSites({ ...CALL_SITES, "worker/lib/synthetic.js#gone": { type: "non_evidence" } }, sites)) === JSON.stringify(["worker/lib/synthetic.js#gone"]));
for (const mod of ["worker/lib/providers.js", "worker/lib/prices.js", "worker/lib/nft.js"]) {
  check(`${mod}: every call site classified`, [...sites].filter((s) => s.startsWith(mod)).every((s) => CALL_SITES[s]));
}

/* ---------- injected fetchImpl() counts as outbound ---------- */
{
  const SYN = "worker/lib/synthetic-injected.js";
  const src = [
    "// fetchImpl(commented) is not a call",
    "export async function readFeed(url, { fetch: fetchImpl = globalThis.fetch } = {}) {",
    "  const res = await fetchImpl(url);",
    "  return res.json();",
    "}",
    "export async function viaBinding(env) {",
    "  return env.SERVICE.fetchImpl(\"https://x.invalid\");",
    "}",
    "function wrap(fetchImpl) {",
    "  return async function inner(r) { return fetchImpl(r.url); };",
    "}",
  ].join("\n");
  const found = callSitesInSource(SYN, src);
  check("scanner: a synthetic file with an injected fetchImpl() call is detected", found.has(`${SYN}#readFeed`), [...found]);
  check("scanner: a member call obj.fetchImpl() and a commented fetchImpl( are not counted", !found.has(`${SYN}#viaBinding`) && found.size === 2, [...found]);
  check("scanner: a fetchImpl() inside a returned closure is named after the enclosing declaration", found.has(`${SYN}#wrap`), [...found]);
  check("scanner: an unclassified new fetchImpl() site fails the classification check",
    [...found].some((s) => !CALL_SITES[s]) && [...new Set([...sites, ...found])].filter((s) => !CALL_SITES[s]).includes(`${SYN}#readFeed`), [...found]);
  check("scanner: fetch(), fetchImpl(), scoringFetch() and tierFetch() all count; fetchImplFoo() does not",
    ["fetch(u)", "fetchImpl(u)", "scoringFetch(u)", "tierFetch(u)"].every((c) => callSitesInSource("w.js", `function f() {\n  return ${c};\n}`).size === 1)
      && callSitesInSource("w.js", "function f() {\n  return fetchImplFoo(u);\n}").size === 0);
}
check("worker/lib/ingest-market-sink.js#fetchTransport is found by the scan and classified market_feed",
  sites.has("worker/lib/ingest-market-sink.js#fetchTransport") && CALL_SITES["worker/lib/ingest-market-sink.js#fetchTransport"]?.type === "market_feed",
  CALL_SITES["worker/lib/ingest-market-sink.js#fetchTransport"]);
check("worker/lib/chain/egress.js#rpcCall is found by the scan and classified chain_state (chain RPC)",
  sites.has("worker/lib/chain/egress.js#rpcCall") && CALL_SITES["worker/lib/chain/egress.js#rpcCall"]?.type === "chain_state",
  CALL_SITES["worker/lib/chain/egress.js#rpcCall"]);

/* ---------- documentation, version, changelog ---------- */
const doc = fs.readFileSync(path.join(root, "docs/data-contracts/evidence-types.md"), "utf8");
check("the contract doc covers all eight types with can / cannot attest",
  TYPE_NAMES.every((t) => doc.includes("`" + t + "`") && doc.includes(EVIDENCE_TYPES[t].can_attest) && doc.includes(EVIDENCE_TYPES[t].cannot_attest)));
check(`the doc states taxonomy version ${EVIDENCE_TAXONOMY_VERSION} and has a changelog entry for it`,
  doc.includes(`Version: \`${EVIDENCE_TAXONOMY_VERSION}\``) && new RegExp(`^- \\*\\*${EVIDENCE_TAXONOMY_VERSION}\\*\\*`, "m").test(doc.split("## Changelog")[1] || ""));
/* ---------- credential shapes without a parameter name (#194 gap) ---------- */
// Built at run time so this file holds no token-shaped literal.
const J = (s) => Buffer.from(JSON.stringify(s)).toString("base64url");
const TOKENS = {
  jwt: `${J({ alg: "HS256" })}.${J({ sub: "synthetic-test" })}.c3ludGhldGljLXNpZ25hdHVyZQ`,
  stripe: ["sk", "live", "SYNTHETIC0000000000000000"].join("_"),
  github: ["gh" + "p", "SYNTHETIC".padEnd(36, "0")].join("_"),
  json_field: JSON.stringify({ apiKey: "SYNTHETIC-not-a-key" }),
};
for (const [k, v] of Object.entries(TOKENS)) check(`containsCredential detects a bare ${k}`, containsCredential(v), v);
check("a secret-named JSON field holding 0x-hex or <redacted> is not a credential",
  !containsCredential(JSON.stringify({ privateKey: "0x" + "ab".repeat(32) })) && !containsCredential(JSON.stringify({ apiKey: "<redacted>" })));
/* ---------- evidence type beside a served `source` (#194) ---------- */
{
  const { evidenceTypeOf, LABELLED_SOURCES, NFT_FLOOR_TYPE } = await import("../worker/lib/evidence-labels.js");
  const all = Object.entries(LABELLED_SOURCES).flatMap(([k, list]) => list.map((x) => evidenceTypeOf(k, x)));
  check("every served label is a type of the taxonomy", all.length > 0 && [...all, NFT_FLOOR_TYPE].every((t) => TYPE_NAMES.includes(t)), all);
  check("an unknown, missing or inherited source name has no type", ["new-vendor", null, undefined, "", "constructor", "identity"].every((x) => evidenceTypeOf("token", x) === null));
  let threw = false; try { evidenceTypeOf("nope", "alchemy"); } catch { threw = true; }
  check("an unknown kind is an error, not a null", threw);
  // A provider tier added without a label would be served as null.
  const src = (f) => fs.readFileSync(new URL(`../worker/lib/${f}`, import.meta.url), "utf8");
  const named = (f) => [...new Set([...src(f).matchAll(/^\s*source:\s*'([a-z_]+)'/gm)].map((x) => x[1]))].sort();
  check("every source name the NFT and token readers write has a label",
    named("nft.js").length === 3 && named("nft.js").every((x) => evidenceTypeOf("nft", x)) && named("providers.js").length === 3 && named("providers.js").every((x) => evidenceTypeOf("token", x)), [named("nft.js"), named("providers.js")]);
}
/* ---------- a path key inside other text (#1352) ---------- */
{
  const K = ["SYNTHETIC", "path", "KEY-0123_456789"].join("");
  const A = "0x" + "1a".repeat(20);
  const FORMS = {
    "a bare URL": (u) => u,
    "a URL followed by /": (u) => u + "/",
    "a URL inside JSON": (u) => JSON.stringify({ url: u }),
    "a URL inside JSON with escaped slashes": (u) => JSON.stringify({ url: u }).replaceAll("/", "\\/"),
    "a URL followed by a query string": (u) => u + "?a=1",
    "a URL inside a sentence": (u) => `The call to ${u} failed, then recovered.`,
    "a URL ending a sentence": (u) => `The call failed at ${u}.`,
    "a URL in brackets": (u) => `The call failed (${u}), then recovered.`,
  };
  for (const v of ["v2", "v3"]) for (const [what, f] of Object.entries(FORMS)) {
    const key = f(`https://node.example.invalid/${v}/${K}`), addr = f(`https://node.example.invalid/${v}/${A}`);
    check(`containsCredential detects a /${v}/ key in ${what}, and not an address there`, containsCredential(key) && !containsCredential(addr), [key, addr]);
  }
  check("containsCredential does not flag a short or already masked /v2/ or /v3/ segment in a text",
    ["/v2/api", "/v3/simple/price", "/v2/<key>", "/v3/<redacted>"].every((p) => !containsCredential(JSON.stringify({ url: `https://node.example.invalid${p}?a=1` }))));
}
/* ---------- boundaries found by an independent check (#1352) ---------- */
{
  const K = ["SYNTHETIC", "path", "KEY-0123_456789"].join(""), A = "0x" + "1a".repeat(20), H = "https://node.example.invalid";
  const HOLDS = {
    "a path key after a double slash": `${H}/v2//${K}`, "a token in a URL fragment": `${H}/cb#access_token=${K}`,
    "a header kept as a pair": JSON.stringify(["x-api-key", K]), "a key field holding a list": JSON.stringify({ apiKey: [K] }),
    "a setting as NAME=value": `ALCHEMY_API_KEY=${K}`, "a setting as name: value": `api_key: ${K}`,
  };
  for (const [what, t] of Object.entries(HOLDS)) check(`containsCredential detects ${what}, also inside JSON`, containsCredential(t) && containsCredential(JSON.stringify({ m: t })), t);
  const PROSE = ["The api key is missing.", "api_key: required", "password: see the runbook-for-operators", JSON.stringify(["password", "username"]), `api_key: ${A}`,
    JSON.stringify(["x-api-key", A]), `${H}/v2//${A}`, `${H}/page#token-list`, JSON.stringify({ apiKey: ["<redacted>"] })];
  check("prose about keys, field names, addresses and redacted values are not credentials", PROSE.every((t) => !containsCredential(t)), PROSE.filter((t) => containsCredential(t)));

  const known = ["ab+Cd", "9_known=="].join("/");
  const enc = [known, encodeURIComponent(known), encodeURIComponent(encodeURIComponent(known)), JSON.stringify({ m: known }).replaceAll("/", "\\/"), JSON.stringify(JSON.stringify({ m: known }))];
  check("containsSecretValue finds a known value as written and encoded", enc.every((t) => containsSecretValue(`x ${t} y`, [known])), enc);
  check("containsSecretValue ignores short, missing and absent values", !containsSecretValue("abc", ["abc"]) && !containsSecretValue("abc", undefined) && !containsSecretValue("abc", [null, ""]) && !containsSecretValue("other", [known]) && !containsSecretValue(null, [known]));

  const urls = [`/v2/${K}`, `/v2/${K}.json`, `/v2//${K}`, `/v3/%53${K.slice(1)}`, `/nft/v3/${K}/getNFTs`, `/v2/${K}/x/v2/${K}`, `/x?clientSecret=${K}`, `/x?passwd=${K}`, `/x?api_key=${K}`, `/x?accessToken=${K}`];
  const leaked = urls.filter((u) => safeLocator("GET", H + u).includes(K.slice(1)));
  check("safeLocator keeps no key in any path or parameter form", leaked.length === 0, leaked);
  check("safeLocator still tells two addresses, two pages and two files apart",
    safeLocator("GET", `${H}/v2/${A}?page=1`) === `GET node.example.invalid/v2/${A}?page=1` && safeLocator("GET", `${H}/v2/${A}`) !== safeLocator("GET", `${H}/v2/0x${"2b".repeat(20)}`)
    && safeLocator("GET", `${H}/x?monkey=1`) === "GET node.example.invalid/x?monkey=1");
}
/* ---------- the same credentials under one or more layers of encoding (#1352) ---------- */
{
  const K = ["SYNTHETIC", "path", "KEY-0123_456789"].join("");
  const A = "0x" + "1a".repeat(20);
  const H = "https://node.example.invalid";
  const j = (v) => JSON.stringify(v);
  const each = (t, ch, to) => t.replaceAll(ch, to);
  const ENC = {
    "as written": (t) => t,
    "JSON in JSON": (t) => j({ m: j({ m: t }) }),
    "JSON in JSON in JSON": (t) => j({ m: j({ m: j({ m: t }) }) }),
    "nested JSON with escaped slashes": (t) => j({ m: each(j({ m: t }), "/", "\\/") }),
    "\\u0026 and \\u003d escapes": (t) => each(each(j({ m: t }), "&", "\\u0026"), "=", "\\u003d"),
    "\\u002F escapes": (t) => each(j({ m: t }), "/", "\\u002F"),
    "percent-encoding": (t) => `${H}/redirect?to=${encodeURIComponent(t)}`,
    "double percent-encoding": (t) => `${H}/redirect?to=${encodeURIComponent(encodeURIComponent(t))}`,
    "HTML entities": (t) => each(each(t, "&", "&amp;"), "/", "&#x2F;"),
  };
  const SECRET = {
    "a path key": `${H}/v2/${K}`,
    "a path key before a sub-path": `${H}/v3/${K}/getNFTs?owner=${A}`,
    "a first query parameter": `${H}/api?apikey=${K}`,
    "a later query parameter": `${H}/api?module=account&apikey=${K}`,
    "a user:password URL": `https://user:${K}@node.example.invalid/x`,
    "a secret-named JSON field": j({ api_key: K }),
    "a secret-named single-quoted field": `{'apiKey': '${K}'}`,
    "an Authorization field": j({ Authorization: `Basic ${K}` }),
  };
  for (const [what, t] of Object.entries(SECRET)) {
    const missed = Object.entries(ENC).filter(([, f]) => !containsCredential(f(t))).map(([n]) => n);
    check(`containsCredential detects ${what} under every encoding`, missed.length === 0, missed);
  }
  const PLAIN = {
    "an address after /v2/": `${H}/v2/${A}?a=1&b=2`,
    "an ordinary URL": `${H}/api?module=account&address=${A}`,
    "a masked key": `${H}/v2/<key>?x=1`,
    "an address in a token field": j({ token: A, token_symbol: "USDC" }),
    "a Windows path and a percentage": "C:\\new\\table is 50%25 full",
  };
  for (const [what, t] of Object.entries(PLAIN)) {
    const flagged = Object.entries(ENC).filter(([, f]) => containsCredential(f(t))).map(([n]) => n);
    check(`containsCredential does not flag ${what} under any encoding`, flagged.length === 0, flagged);
  }
  check("a header after an escaped line break is detected", containsCredential(j({ dump: `GET /x\r\nBearer ${K}` })) && containsCredential(j({ dump: `line\nsk_test_${"a1".repeat(10)}` })));
  // Bodies can be large. Quadratic matching on 1 MB would take minutes.
  const t0 = performance.now();
  for (const unit of ["\\", "%25", "'", "&amp;", "\\u0026", "?a", '"a']) containsCredential(unit.repeat(Math.ceil(1e6 / unit.length)));
  const ms = performance.now() - t0;
  check("1 MB of repeated escape characters is scanned in linear time", ms < 10_000, Math.round(ms));
}
check("ordinary field names that contain 'key' or 'token' are not flagged",
  !containsCredential(JSON.stringify({ token: "0x" + "fe".repeat(20), token_symbol: "USDC", keyword: "lending", monkey: "abcdefgh" })));

check("the doc lists every classified call site", Object.keys(CALL_SITES).every((s) => doc.includes("`" + s + "`")));

/* ---------- licence channels (#195, provisional: no licence is approved) ---------- */
{
  const AT = "2026-12-09T12:00:00Z";
  // Fixture 1: a display-only field is shown on the page, with its attribution
  // requirement surfaced, and omitted from export and API with a reason.
  const displayOnly = { redistribution_class: "display", expires_at: "2027-12-09T00:00:00Z", attribution: "Data: synthetic vendor" };
  const page = fieldPermitted(displayOnly, "page", AT);
  check("[licence] display-only: shown on the page with the attribution requirement surfaced",
    page.permitted === true && page.attribution_required === true && page.attribution === "Data: synthetic vendor", page);
  const exp = fieldPermitted(displayOnly, "export", AT), api = fieldPermitted(displayOnly, "api", AT);
  check("[licence] display-only: omitted from export and API, each with a reason",
    !exp.permitted && !api.permitted && exp.reason === PERMIT_REASON.CHANNEL_EXCLUDED && api.reason === PERMIT_REASON.CHANNEL_EXCLUDED, { exp, api });
  // Fixture 2: an expired record (expires_at <= at) is withheld on every channel.
  for (const expires_at of [AT, "2026-12-01T00:00:00Z"]) {
    const rs = CHANNELS.map((c) => fieldPermitted({ redistribution_class: "api", expires_at }, c, AT));
    check(`[licence] expired (expires_at ${expires_at === AT ? "==" : "<"} at): withheld on every channel`,
      rs.every((r) => !r.permitted && r.reason === PERMIT_REASON.EXPIRED), rs);
  }
  // Fixture 3: a missing record or an unknown class is withheld everywhere.
  const missing = CHANNELS.map((c) => fieldPermitted(null, c, AT));
  const unknown = CHANNELS.map((c) => fieldPermitted({ redistribution_class: "vendor_display_plus", expires_at: null }, c, AT));
  check("[licence] missing record or unknown class: withheld on every channel",
    missing.every((r) => !r.permitted && r.reason === PERMIT_REASON.NO_RECORD) && unknown.every((r) => !r.permitted && r.reason === PERMIT_REASON.UNKNOWN_CLASS), { missing, unknown });
  // Fixture 4: two sources sharing an upstream are reported not independent,
  // whatever each one's redistribution class allows.
  const va = { ...VALID.market_feed, source_id: "src_vendor_display", lineage: ["src_upstream_shared"] };
  const vb = { ...VALID.market_feed, source_id: "src_vendor_api", lineage: ["src_upstream_shared"] };
  const ind = independent(va, vb);
  check("[licence] two sources sharing an upstream are not independent", ind.independent === false && ind.shared === "src_upstream_shared", ind);
  // Class ladder and reasons.
  check("[licence] none permits no channel; api permits every channel",
    CHANNELS.every((c) => fieldPermitted({ redistribution_class: "none", expires_at: null }, c, AT).reason === PERMIT_REASON.NOT_REDISTRIBUTABLE)
    && CHANNELS.every((c) => fieldPermitted({ redistribution_class: "api", expires_at: null }, c, AT).permitted)
    && fieldPermitted({ redistribution_class: "display_export", expires_at: null }, "export", AT).permitted
    && !fieldPermitted({ redistribution_class: "display_export", expires_at: null }, "api", AT).permitted);
  check("[licence] the class list is none / display / display_export / api", JSON.stringify(Object.keys(REDISTRIBUTION_CLASSES)) === JSON.stringify(["none", "display", "display_export", "api"]));
  const reasons = Object.values(PERMIT_REASON);
  check("[licence] every reason is distinct", new Set(reasons).size === reasons.length, reasons);
  check("[licence] an unknown channel is withheld", fieldPermitted({ redistribution_class: "api", expires_at: null }, "email", AT).reason === PERMIT_REASON.UNKNOWN_CHANNEL);
  const lic = fs.readFileSync(path.join(root, "docs/data-contracts/licence-classes.md"), "utf8");
  check("[licence] licence-classes.md documents the channel classes as provisional, with no licence approved",
    ["none", "display", "display_export", "api"].every((c) => lic.includes("`" + c + "`")) && /no licence is approved/i.test(lic) && /provisional/i.test(lic) && lic.includes("fieldPermitted"));
}

/* ---------- taxonomy fingerprint (#194) ---------- */
// sha256 of the taxonomy as exported: the types plus the common required and
// optional envelope fields. A change to any of them without a new changelog
// entry (version bump and fingerprint line) fails here.
{
  const fingerprint = (t) => createHash("sha256").update(JSON.stringify(t)).digest("hex");
  const taxonomy = { EVIDENCE_TYPES, COMMON_REQUIRED, COMMON_OPTIONAL };
  const fp = fingerprint(taxonomy);
  const changelog = doc.split("## Changelog")[1] || "";
  const entry = changelog.match(new RegExp(`^- \\*\\*${EVIDENCE_TAXONOMY_VERSION}\\*\\*.*\\n\\s+Fingerprint: ([0-9a-f]{64})\\s*$`, "m"));
  check(`the changelog entry for taxonomy version ${EVIDENCE_TAXONOMY_VERSION} carries the current fingerprint`,
    entry && entry[1] === fp, { expected: `Fingerprint: ${fp}`, found: entry && entry[1] });
  const mutated = structuredClone(taxonomy);
  mutated.EVIDENCE_TYPES.market_feed.sub_kinds = [...mutated.EVIDENCE_TYPES.market_feed.sub_kinds, "synthetic_extra"];
  const mutated2 = { ...structuredClone(taxonomy), COMMON_OPTIONAL: [...COMMON_OPTIONAL, "synthetic_field"] };
  check("a mutated taxonomy (new sub-kind, or new optional field) has a different fingerprint",
    fingerprint(mutated) !== fp && fingerprint(mutated2) !== fp && fingerprint(structuredClone(taxonomy)) === fp);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} evidence-types checks passed`);
process.exit(failed.length ? 1 : 0);
