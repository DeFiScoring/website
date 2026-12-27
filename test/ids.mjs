// Canonical identifiers (#149): docs/data-contracts/identifiers.md.
// Every fixture is synthetic: chain references, contracts and mints below
// describe no real asset or wallet.
import { readFileSync } from "node:fs";
import {
  ID_KINDS, PARSE_STATUS, IDS_CONTRACT_VERSION, SUPPORTED_CHAIN_NAMESPACES,
  mintId, formatId, parseId, isCanonicalId, canonicalPath,
  normalizeDeployment, parseDeploymentKey, formatDeploymentKey, isNativeDeployment,
  toChecksumAddress,
} from "../worker/lib/ids.js";
import { seeded } from "./lib/seed.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// Seeded PRNG (mulberry32) so the property test is reproducible (#199).
// TEST_SEED=<n> runs it with another seed; each property failure names the
// seed and the command that replays it.
const { rnd, seed: SEED, withSeed } = seeded("ids", 149);
const bytes = (n) => Uint8Array.from({ length: n }, () => Math.floor(rnd() * 256));
const hex = (n) => Array.from(bytes(n), (b) => b.toString(16).padStart(2, "0")).join("");
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (n) => Array.from({ length: n }, () => B58[Math.floor(rnd() * 58)]).join("");

// Synthetic chain references (not any real network's).
const EVM_A = "990001";
const EVM_B = "990002";
const UTXO_REF = "00000000000000000000000000000149";
const SOL_REF = "SyntheticGenesis1111111111111111";
const CONTRACT = "0x" + "ab".repeat(20);

// ---- canonical IDs ---------------------------------------------------------
{
  const id = mintId("asset", { random: () => bytes(16) });
  check("mint: asset id is ast_ + 26 lower-case base32", /^ast_[0-9a-hjkmnp-tv-z]{26}$/.test(id), id);
  check("parse: minted id is valid and round-trips", parseId(id).status === "valid" && parseId(id).id === id && parseId(id).kind === "asset", parseId(id));
  check("parse: upper-case spelling normalizes to the same id", parseId(id.toUpperCase()).id === id, parseId(id.toUpperCase()));
  check("formatId(kind, body) rebuilds the same id", formatId("asset", id.slice(4)) === id);
  for (const kind of Object.keys(ID_KINDS)) {
    const k = mintId(kind, { random: () => bytes(16) });
    check(`mint/parse round-trip for ${kind}`, parseId(k).kind === kind && isCanonicalId(k, kind) && !isCanonicalId(k, kind === "asset" ? "protocol" : "asset"), k);
  }
  check("parse: unknown prefix", parseId("tok_" + id.slice(4)).status === PARSE_STATUS.unknownPrefix);
  check("parse: malformed (wrong length, excluded letters, junk)",
    ["ast_123", "ast_" + "i".repeat(26), "ast_" + "u".repeat(26), "ast-" + id.slice(4), "", null, 42, "ast_" + id.slice(4) + "0"]
      .every((x) => parseId(x).status === PARSE_STATUS.malformed));
  check("parse: a body above 128 bits is malformed (one spelling per value)",
    parseId("ast_z" + id.slice(5)).status === PARSE_STATUS.malformed);
  const zero = mintId("entity", { random: () => new Uint8Array(16) });
  const max = mintId("entity", { random: () => new Uint8Array(16).fill(255) });
  check("mint: all-zero and all-ones bodies are valid edges", zero === "ent_" + "0".repeat(26) && parseId(max).status === "valid", { zero, max });
  check("canonicalPath: site and API paths carry the id",
    canonicalPath(id) === `/assets/${id}` && canonicalPath(id, { api: true }) === `/api/v1/assets/${id}`);
  let threw = false; try { canonicalPath("usdc"); } catch { threw = true; }
  check("canonicalPath refuses a slug", threw);
  let badKind = false; try { mintId("token"); } catch { badKind = true; }
  check("mint: unknown kind rejected", badKind);
}

// A tombstoned id can never be minted again.
{
  const fixed = bytes(16);
  const tomb = mintId("asset", { random: () => fixed });
  const issued = new Set([tomb]); // the registry keeps tombstones in this set
  let err = null;
  try { mintId("asset", { random: () => fixed, isTaken: (x) => issued.has(x) }); } catch (e) { err = e; }
  check("mint: an id equal to a tombstoned id is rejected", err && err.code === "ID_REUSE", err && err.message);
}

// ---- deployment natural keys -----------------------------------------------
const evm = (ref, addr, ns = "erc20") => normalizeDeployment({
  chainNamespace: "eip155", chainReference: ref, assetNamespace: ns, assetReference: addr });
{
  // Same ticker, different contracts → different keys (tickers are not input).
  const a = evm(EVM_A, "0x" + "a1".repeat(20)), b = evm(EVM_A, "0x" + "b2".repeat(20));
  check("two contracts that share a ticker get different natural keys", a.key && b.key && a.key !== b.key, { a, b });

  const lower = CONTRACT;
  const checksum = toChecksumAddress(lower);
  const upper = "0x" + lower.slice(2).toUpperCase();
  const k1 = evm(EVM_A, lower), k2 = evm(EVM_A, checksum), k3 = evm(EVM_A, upper);
  check("mixed-case (checksummed), lower and upper spellings give one key",
    k1.key === k2.key && k2.key === k3.key && k1.key === `eip155:${EVM_A}/erc20:${lower}`, { k1, k2, k3, checksum });
  const badChecksum = checksum.replace(/[a-f]/, (c) => c.toUpperCase()) === checksum
    ? checksum.replace(/[A-F]/, (c) => c.toLowerCase())
    : checksum.replace(/[a-f]/, (c) => c.toUpperCase());
  check("a mixed-case address with a wrong checksum is malformed, not a new deployment",
    evm(EVM_A, badChecksum).status === "malformed", badChecksum);

  const onA = evm(EVM_A, lower), onB = evm(EVM_B, lower);
  check("one contract address on two EVM chains → two deployment keys", onA.key !== onB.key, { onA, onB });

  check("eip155 reference with a leading zero is malformed",
    evm("0" + EVM_A, lower).status === "malformed");

  // Native asset with no contract on a non-EVM chain.
  const btcLike = normalizeDeployment({ chainNamespace: "bip122", chainReference: UTXO_REF.toUpperCase(), assetNamespace: "slip44", assetReference: "0" });
  check("non-EVM native asset (no contract) normalizes", btcLike.status === "valid" && btcLike.key === `bip122:${UTXO_REF}/slip44:0`, btcLike);
  check("…and round-trips through format and parse",
    parseDeploymentKey(btcLike.key).key === btcLike.key && formatDeploymentKey(btcLike.parts) === btcLike.key && isNativeDeployment(btcLike.key));
  check("a contract token is not native", !isNativeDeployment(onA.key));

  const mint = b58(43);
  const sol = normalizeDeployment({ chainNamespace: "solana", chainReference: SOL_REF, assetNamespace: "token", assetReference: mint });
  check("solana token keeps base58 case", sol.status === "valid" && sol.key.endsWith(mint), sol);
  const solLower = normalizeDeployment({ chainNamespace: "solana", chainReference: SOL_REF, assetNamespace: "token", assetReference: mint.toLowerCase() });
  check("…and a case-folded mint is a different key (base58 is case-sensitive)", solLower.key !== sol.key, solLower);

  check("unsupported chain namespace is reported as such",
    normalizeDeployment({ chainNamespace: "cosmos", chainReference: "x", assetNamespace: "slip44", assetReference: "118" }).status === PARSE_STATUS.unsupportedChainNamespace);
  check("UTXO chain rejects a contract-style asset namespace",
    normalizeDeployment({ chainNamespace: "bip122", chainReference: UTXO_REF, assetNamespace: "erc20", assetReference: CONTRACT }).status === "malformed");
  check("parseDeploymentKey rejects junk",
    ["", "eip155:1", "eip155:1/erc20", "eip155:1/erc20:0x12", "a:b/c:d/e:f", null].every((x) => parseDeploymentKey(x).status !== "valid"));
  check("supported namespaces are listed", SUPPORTED_CHAIN_NAMESPACES.join() === "eip155,bip122,solana");
}

// A ticker rename leaves every canonical ID unchanged: the ID is not derived
// from any attribute, and the deployment key takes no ticker input at all.
{
  const asset = { id: mintId("asset", { random: () => bytes(16) }), ticker: "ABC", name: "Synthetic" };
  const dep = { id: mintId("deployment", { random: () => bytes(16) }), key: evm(EVM_A, CONTRACT).key, assetId: asset.id };
  const renamed = { ...asset, ticker: "XYZ", name: "Synthetic Renamed" };
  const reKey = evm(EVM_A, CONTRACT).key;
  check("a ticker rename leaves the asset id, deployment id and natural key unchanged",
    renamed.id === asset.id && dep.key === reKey && !asset.id.includes("abc") && !dep.id.toLowerCase().includes("abc"));
  check("normalizeDeployment ignores any ticker passed alongside",
    normalizeDeployment({ chainNamespace: "eip155", chainReference: EVM_A, assetNamespace: "erc20", assetReference: CONTRACT, ticker: "ABC" }).key === reKey);
}

// ---- property test ---------------------------------------------------------
// N generated deployments across all three families and every asset
// namespace, each submitted in several spellings: the key is injective over
// distinct deployments and normalization is idempotent.
{
  const N = 5000;
  // key → the deployment it was made from, stated by the generator. Comparing with the library's own
  // output instead would not see two deployments given one key and one normalized tuple.
  const seen = new Map();
  let injective = true, idempotent = true, spellingStable = true, firstBad = null;
  for (let i = 0; i < N; i++) {
    const fam = i % 3;
    let input, variants;
    if (fam === 0) {
      const addr = "0x" + hex(20);
      const ns = ["erc20", "erc721", "erc1155"][i % 3 === 0 ? (i >> 2) % 3 : 0];
      const ref = String(990000 + (i % 7));
      input = { chainNamespace: "eip155", chainReference: ref, assetNamespace: ns, assetReference: addr };
      variants = [
        { ...input, assetReference: toChecksumAddress(addr) },
        { ...input, assetReference: "0x" + addr.slice(2).toUpperCase(), chainNamespace: "EIP155", assetNamespace: ns.toUpperCase() },
      ];
    } else if (fam === 1) {
      input = { chainNamespace: "bip122", chainReference: hex(16), assetNamespace: "slip44", assetReference: String(i % 4) };
      variants = [{ ...input, chainReference: input.chainReference.toUpperCase() }];
    } else {
      input = { chainNamespace: "solana", chainReference: b58(32), assetNamespace: i % 5 ? "token" : "slip44", assetReference: i % 5 ? b58(32 + (i % 13)) : "501" };
      variants = [{ ...input, chainNamespace: " solana " }];
    }
    const n = normalizeDeployment(input);
    if (n.status !== "valid") { injective = false; firstBad = firstBad || { input, n }; continue; }
    const again = parseDeploymentKey(n.key);
    if (again.key !== n.key) { idempotent = false; firstBad = firstBad || { n, again }; }
    for (const v of variants) {
      if (normalizeDeployment(v).key !== n.key) { spellingStable = false; firstBad = firstBad || { v, n }; }
    }
    const tuple = JSON.stringify([input.chainNamespace, input.chainReference, input.assetNamespace, input.assetReference]);
    if (JSON.stringify(Object.values(n.parts)) !== tuple) { injective = false; firstBad = firstBad || { input, n }; }
    if (seen.has(n.key) && seen.get(n.key) !== tuple) { injective = false; firstBad = firstBad || { key: n.key }; }
    seen.set(n.key, tuple);
  }
  const distinctTuples = new Set(seen.values()).size;
  check(`property (N=${N}): distinct deployments → distinct keys`, injective && distinctTuples === seen.size, withSeed(firstBad));
  check(`property (N=${N}): normalization is idempotent`, idempotent, withSeed(firstBad));
  check(`property (N=${N}): every accepted spelling of a deployment gives its one key`, spellingStable, withSeed(firstBad));

  // Deployments that differ in one part only: the same address on several chains and under several
  // standards, and each native coin type on several chains. One key each.
  const near = [];
  const addr = "0x" + hex(20), genesis = hex(16), sol = b58(32), mint = b58(44);
  for (const ref of ["1", "10", "11", "990003", "990004"]) {
    for (const ns of ["erc20", "erc721", "erc1155"]) near.push(["eip155", ref, ns, addr], ["eip155", ref, ns, "0x" + hex(20)]);
    for (const coin of ["0", "60", "614", "966"]) near.push(["eip155", ref, "slip44", coin]);
  }
  for (const coin of ["0", "2", "145"]) near.push(["bip122", genesis, "slip44", coin]);
  near.push(["solana", sol, "token", mint], ["solana", sol, "token", mint.slice(0, 43)], ["solana", sol, "slip44", "501"], ["solana", b58(32), "token", mint]);
  const keyOf = ([chainNamespace, chainReference, assetNamespace, assetReference]) => normalizeDeployment({ chainNamespace, chainReference, assetNamespace, assetReference }).key;
  const wrong = near.filter((d) => keyOf(d) !== `${d[0]}:${d[1]}/${d[2]}:${d[3]}`);
  check(`property: ${near.length} deployments that differ in one part only → one key each`, new Set(near.map(keyOf)).size === near.length && !wrong.length, withSeed(wrong.slice(0, 3)));

  const ids = new Set();
  for (let i = 0; i < N; i++) ids.add(mintId("deployment", { random: () => bytes(16) }));
  check(`property (N=${N}): minted ids are distinct`, ids.size === N, withSeed({ distinct: ids.size }));
  console.log(`property seed: ${SEED}`);
}

// ---- names every object carries -----------------------------------------------
{
  const inherited = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];
  const quiet = (f) => { try { return f(); } catch (e) { return { threw: e.message }; } };
  const asset = inherited.map((x) => quiet(() => parseDeploymentKey(`eip155:1/${x}:foo`)));
  check("an asset namespace named after an object's own machinery is malformed, and nothing throws", asset.every((r) => r.status === "malformed" && !r.key), asset);
  const chain = inherited.map((chainNamespace) => quiet(() => normalizeDeployment({ chainNamespace, chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + "11".repeat(20) })));
  check("the same names as a chain namespace are refused", chain.every((r) => r.status === "malformed" || r.status === "unsupported-chain-namespace"), chain);
  const minted = inherited.flatMap((x) => [quiet(() => mintId(x)), quiet(() => formatId(x, "0".repeat(26)))]);
  check("…and as an id kind: no id is minted or formatted", minted.every((r) => /unknown id kind/.test(r.threw || "")), minted);
}

// ---- the contract document -------------------------------------------------
{
  const doc = readFileSync(new URL("../docs/data-contracts/identifiers.md", import.meta.url), "utf8");
  check("contract doc states the library's version", doc.includes(`Version: ${IDS_CONTRACT_VERSION}`));
  check("contract doc has a worked example for every subject kind",
    Object.values(ID_KINDS).every((p) => new RegExp("`" + p + "_[0-9a-hjkmnp-tv-z]{26}`").test(doc)));
  check("contract doc lists every prefix the library mints",
    Object.values(ID_KINDS).every((p) => doc.includes("`" + p + "_`")));
  check("contract doc covers each identifier event",
    ["Ticker collision", "Contract migration", "Redenomination", "Delisting", "Multichain issuance", "Reorganization"]
      .every((e) => doc.includes(e)));
  check("contract doc lists the in-repo keys it replaces",
    ["_data/protocols.yml", "worker/lib/chains.js", "worker/lib/prices.js", "migrations/0002_watchlists.sql", "nativeCoingeckoId"]
      .every((f) => doc.includes(f)));
  check("contract doc says ticker, name and provider id are never keys",
    /ticker, name and provider identifier are never keys/i.test(doc));
  // Worked examples in the doc must themselves parse.
  const examples = doc.match(/`(ast|dep|col|ent|prt)_[0-9a-z]{26}`/g) || [];
  check("every id in the doc parses as valid", examples.length >= 5 && examples.every((e) => parseId(e.slice(1, -1)).status === "valid"), examples);
  const keys = doc.match(/`(eip155|bip122|solana):[^`\s]+\/[^`\s]+`/g) || [];
  check("every natural key in the doc is already normalized",
    keys.length >= 3 && keys.every((k) => parseDeploymentKey(k.slice(1, -1)).key === k.slice(1, -1)), keys);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
