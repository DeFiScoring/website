// Registry seed from the in-repo lists, parity and legacy crosswalk (#159).
// Inputs: the real repository lists (public catalog data) plus synthetic edge rows.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { planSeed, applySeed, crosswalkLegacy, renderReport, registryFieldParity, LISTS } from "../worker/lib/registry-seed.js";
import { readLists, parseProtocolsYaml, parseRwaTokens, protocolParity, REPORT_PATH } from "../scripts/seed-registry.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const clone = (x) => JSON.parse(JSON.stringify(x));

const lists = await readLists(root);
const plan = planSeed(lists);

// ---- 1. parity: YAML catalog vs the mirrored module ---------------------------------------
{
  const p = protocolParity(lists.protocols, lists.protocolsModule);
  check("YAML catalog and protocols-data.js agree entry by entry", p.status === "in-sync", p.differences);
  const yaml = clone(lists.protocols);
  yaml.find((x) => x.slug === "aave-v3").contracts[0].label = "Pool (Mainnet)";
  const d = protocolParity(yaml, lists.protocolsModule);
  check("a one-field difference in a synthetic copy → drift naming the slug and field", d.status === "drift" && d.differences.length === 1 && d.differences[0].slug === "aave-v3" && d.differences[0].field === "contracts", d);
  const missing = protocolParity(lists.protocols.slice(1), lists.protocolsModule);
  check("an entry missing from one side → drift naming it", missing.status === "drift" && missing.differences[0].field === "(entry)");
}

// ---- 2. the committed report matches the lists ------------------------------------------------
{
  const committed = readFileSync(path.join(root, REPORT_PATH), "utf8");
  const fresh = renderReport(plan, { sourceCommit: "HEAD of the branch that changes the lists" });
  check("seed report is current (run `node scripts/seed-registry.mjs --report` after changing a list)", committed === fresh);
  const total = (l) => plan.report[l].total;
  const yieldCount = Object.values(lists.yieldTokens).reduce((n, l) => n + l.length, 0);
  check("every chain, protocol slug, yield token and RWA token has exactly one report row",
    total("chains") === lists.chains.length && total("protocols") === lists.protocols.length && total("yield_tokens") === yieldCount && total("rwa_tokens") === Object.keys(lists.rwaTokens).length,
    plan.report);
  check("no row is dropped: outcomes sum to each list's size", LISTS.every((l) => { const c = plan.report[l]; return c.mapped + c["mapped-with-warning"] + c.unmapped + c["skipped-duplicate"] === c.total; }));
  check("every non-mapped row carries a reason or warning", plan.rows.every((r) => r.outcome === "mapped" || r.reasons.length + r.warnings.length > 0));
  check("every protocol listed in the YAML is seeded", lists.protocols.every((p) => plan.rows.some((r) => r.list === "protocols" && r.key === p.slug && r.outcome.startsWith("mapped"))));
}

// ---- 3. no guesses ------------------------------------------------------------------------------
{
  const two = planSeed({
    chains: lists.chains,
    yieldTokens: { ethereum: [
      { slug: "x", category: "liquid_staking", contract: "0x" + "1".repeat(40), symbol: "rcpt", name: "Receipt", underlying: "SYN", priceModel: "wrapped" },
      { slug: "y", category: "x", contract: "0x" + "2".repeat(40), symbol: "SYN", name: "Synthetic One" },
      { slug: "z", category: "x", contract: "0x" + "3".repeat(40), symbol: "SYN", name: "Synthetic Two" },
    ] },
  });
  const r = two.rows.find((x) => x.key.endsWith("1".repeat(40)));
  check("receipt whose underlying ticker matches two assets → underlying reported ambiguous, not linked", r.warnings.includes("underlying-ticker-ambiguous:SYN") && !("underlying_id" in r.writes));
  const bl = plan.rows.find((x) => x.key.endsWith("0x7712c34205737192402172409a8f7ccef8aa2aec"));
  check("an issuer string naming two parties is reported, with no issuer link", bl.warnings.some((w) => w.startsWith("issuer-names-multiple-parties")) && bl.writes.issuer === null);
  // From Ondo's address list and Etherscan. The list once had Curve's 3Crv contract as OUSG, so anyone
  // holding 3Crv was told that they held tokenized Treasuries.
  const OUSG = "0x1b19c19393e2d034d8ff31ff34c81252fcbbee92", THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490"; // identity-hygiene: public-contract
  check("OUSG stands for Ondo's own contract, and Curve's 3Crv is not a tracked RWA token", lists.rwaTokens[OUSG]?.symbol === "OUSG" && !lists.rwaTokens[THREE_CRV]);
  check("RWA categories outside the #151 vocabulary are reported unclassified", plan.rows.filter((x) => x.list === "rwa_tokens" && x.writes).every((x) => x.warnings.some((w) => w.startsWith("category-unclassified"))));
  const dup = plan.rows.find((x) => x.list === "rwa_tokens" && x.outcome === "skipped-duplicate");
  check("a token in both lists is seeded once; the second is skipped-duplicate naming the first", dup && dup.reasons[0].startsWith("same-deployment-as:yield_tokens:"));
  check("unknown chain → unmapped with the reason", planSeed({ chains: lists.chains, rwaTokens: { ["0x" + "4".repeat(40)]: { symbol: "Q", name: "Q", issuer: "Q Co", category: "Stablecoin", chain: "nowhere" } } }).rows.find((x) => x.list === "rwa_tokens").reasons[0] === "unknown-chain:nowhere");
  check("YAML reader fails loudly on an unrecognised line", throws(() => parseProtocolsYaml("protocols:\n  - slug: a\n    weird: 1\n")));
  check("RWA reader fails loudly on a malformed entry", throws(() => parseRwaTokens('  const RWA_TOKENS = {\n    "0xabc": { symbol: "A" },\n  };')));
}

// ---- 4. apply: idempotent, provenance, no user rows touched ---------------------------------------
const db = new D1(path.join(root, "migrations"));
const AT = Date.UTC(2026, 11, 9);
{
  db.db.prepare("INSERT INTO watchlists (wallet, item, kind, label, added_at) VALUES ('0xw', 'aave-v3', 'protocol', NULL, 1), ('0xw', 'ethereum:0x7F39C581F595B53C5CB19BD0B3F8DA6C935E2CA0', 'token', NULL, 2), ('0xw', 'not-a-protocol', 'protocol', NULL, 3)").run();
  const before = JSON.stringify(db.db.prepare("SELECT * FROM watchlists ORDER BY item").all());
  const counts = () => Object.fromEntries(["registry_assets", "registry_deployments", "registry_entities", "registry_names", "registry_relationships", "registry_identifier_mappings", "registry_events"].map((t) => [t, db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
  const a = await applySeed(db, plan, { at: AT, sourceCommit: "fixture" });
  const c1 = counts();
  const b = await applySeed(db, plan, { at: AT, sourceCommit: "fixture" });
  const c2 = counts();
  check("first run writes the seed", a.applied > 0 && c1.registry_assets === plan.rows.filter((r) => r.writes?.kind === "token" && r.outcome.startsWith("mapped")).length, { a, c1 });
  check("running the seed twice yields identical registry contents (idempotent)", b.applied === 0 && JSON.stringify(c1) === JSON.stringify(c2), { b, c1, c2 });
  check("the same ids are found on the second run", JSON.stringify(a.ids) === JSON.stringify(b.ids));
  const prov = db.db.prepare("SELECT DISTINCT source_ref, recorded_by FROM registry_assets").all();
  check("seeded rows carry repository provenance", prov.every((p) => p.source_ref.startsWith("repo:") && p.source_ref.endsWith("@fixture") && p.recorded_by === "seed:registry-159"), prov);
  const ondo = db.db.prepare("SELECT COUNT(DISTINCT to_id) AS e, COUNT(*) AS n FROM registry_relationships WHERE kind = 'issued_by' AND to_id IN (SELECT subject_id FROM registry_names WHERE value = 'Ondo Finance')").get();
  check("one issuer entity per issuer, shared by its tokens", ondo.e === 1 && ondo.n === 2, ondo);
  check("no underlying_of relationship is created from a ticker", db.db.prepare("SELECT COUNT(*) AS n FROM registry_relationships WHERE kind = 'underlying_of'").get().n === 0);
  check("protocol contracts map to the protocol, method provider-declared", db.db.prepare("SELECT COUNT(*) AS n FROM registry_identifier_mappings WHERE provider = 'repo-protocols' AND provider_id GLOB 'eip155:*' AND method = 'provider-declared'").get().n > 0);

  // ---- 5. crosswalk
  const cw = (x) => crosswalkLegacy(db, x, { chains: lists.chains });
  const slug = await cw("aave-v3");
  check("crosswalk: legacy protocol slug → protocol id", slug.status === "resolved" && slug.kind === "protocol" && slug.id.startsWith("prt_") && slug.id === a.ids["protocols:aave-v3"]);
  const tok = await cw("ethereum:0x7F39C581F595B53C5CB19BD0B3F8DA6C935E2CA0");
  check("crosswalk: chain:contract (any case) → deployment id", tok.status === "resolved" && tok.kind === "deployment" && tok.id.startsWith("dep_") && tok.asset_id === a.ids["yield_tokens:ethereum:0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0"], tok);
  check("crosswalk: chain string → chain reference", (await cw("arbitrum")).chain_ref === "eip155:42161");
  const unk = await cw("not-a-protocol");
  check("crosswalk: unknown item returned as-is, flagged legacy-unknown", unk.status === "legacy-unknown" && unk.item === "not-a-protocol");
  check("crosswalk: unknown contract → legacy-unknown", (await cw("ethereum:0x" + "9".repeat(40))).status === "legacy-unknown");
  for (const row of db.db.prepare("SELECT item FROM watchlists").all()) await cw(row.item);
  check("no watchlist row is rewritten or deleted", JSON.stringify(db.db.prepare("SELECT * FROM watchlists ORDER BY item").all()) === before);
}

// ---- 5b. field-level parity: registry contents vs the source lists, field by field --------
{
  const fp = await registryFieldParity(db, lists, plan);
  check("seeded registry matches every list field by field (chain ref, contract, decimals, ticker, name, issuer, underlying, protocol contracts)", fp.status === "in-sync" && fp.checked > 100, fp.differences.slice(0, 5));
  const drift = async (mutate, list, field) => {
    const l = clone({ chains: lists.chains, protocols: lists.protocols, yieldTokens: lists.yieldTokens, rwaTokens: lists.rwaTokens });
    mutate(l);
    const r = await registryFieldParity(db, l, plan);
    return r.status === "drift" && r.differences.length > 0 && r.differences.every((d) => [].concat(list).includes(d.list) && d.field === field) ? r : { failed: true, r: r.differences.slice(0, 3) };
  };
  const ch = await drift((l) => { l.chains.find((c) => c.id === "ethereum").chainId = 5; }, ["yield_tokens", "rwa_tokens"], "chain_reference");
  check("mutation (chains): a changed chain id → chain_reference drift on that chain's tokens", !ch.failed && ch.differences.every((d) => d.key.startsWith("ethereum:") && d.expected === "eip155:5"), ch);
  const pr = await drift((l) => { l.protocols.find((p) => p.slug === "aave-v3").name = "Aave V3 (renamed)"; }, "protocols", "display_name");
  check("mutation (protocols): a renamed protocol → display_name drift naming the slug", !pr.failed && pr.differences.length === 1 && pr.differences[0].key === "aave-v3", pr);
  const yt = await drift((l) => { l.yieldTokens.ethereum.find((t) => t.symbol === "wstETH").symbol = "WSTETH2"; }, "yield_tokens", "ticker");
  check("mutation (yield_tokens): a changed ticker → ticker drift naming the contract", !yt.failed && yt.differences.length === 1 && yt.differences[0].key === "ethereum:0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0", yt);
  const rwaKey = Object.keys(lists.rwaTokens).find((a) => { const r = plan.rows.find((x) => x.list === "rwa_tokens" && x.key === `${lists.rwaTokens[a].chain}:${a.toLowerCase()}`); return r?.writes?.issuer; });
  const rw = await drift((l) => { l.rwaTokens[rwaKey].issuer = "Someone Else Ltd"; }, "rwa_tokens", "issuer");
  check("mutation (rwa_tokens): a changed issuer → issuer drift naming the token", !!rwaKey && !rw.failed && rw.differences.length === 1 && rw.differences[0].expected[0] === "Someone Else Ltd", rw);
  // Registry-side mutations: an invented decimals value and a lost protocol contract are drift too.
  // Deployments are immutable once written, so the decimals case seeds a fresh
  // registry from a plan with an invented value (a write bug).
  const bad = clone(plan);
  bad.rows.find((r) => r.key === "ethereum:0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0").writes.parts.decimals = 18;
  const db2 = new D1(path.join(root, "migrations"));
  await applySeed(db2, bad, { at: AT, sourceCommit: "fixture" });
  const dec = await registryFieldParity(db2, lists, plan);
  check("registry mutation: decimals not in the source list → decimals drift (never invented)", dec.differences.length === 1 && dec.differences[0].field === "decimals", dec.differences);
  // Closing a mapping cannot be undone, so it runs on its own seeded copy.
  const db3 = new D1(path.join(root, "migrations"));
  await applySeed(db3, plan, { at: AT, sourceCommit: "fixture" });
  const cm = db3.db.prepare("SELECT id FROM registry_identifier_mappings WHERE provider = 'repo-protocols' AND provider_id GLOB 'eip155:*' ORDER BY id LIMIT 1").get().id;
  db3.db.prepare("UPDATE registry_identifier_mappings SET state = 'closed', valid_to = valid_from, closed_at = valid_from WHERE id = ?").run(cm);
  const lost = await registryFieldParity(db3, lists, plan);
  check("registry mutation: a closed protocol contract mapping → contracts drift", lost.differences.length === 1 && lost.differences[0].list === "protocols" && lost.differences[0].field === "contracts", lost.differences);
  check("…and the untouched registry is still in sync", (await registryFieldParity(db, lists, plan)).status === "in-sync");
}

// ---- 6. deprecation plan ------------------------------------------------------------------------
{
  const doc = readFileSync(path.join(root, "docs/data-contracts/registry-legacy-deprecation.md"), "utf8");
  const readers = ["_data/protocols.yml", "protocols-data.js", "chains.js", "defi-protocols.js", "rwa-asset-score.js", "watchlists.item", "_data/scores.yml"];
  check("deprecation plan names each legacy reader", readers.every((r) => doc.includes(r)), readers.filter((r) => !doc.includes(r)));
  check("…each with an owner epic and target milestone", doc.split("\n").filter((l) => l.startsWith("| `")).every((l) => /#\d+/.test(l) && /\| (M\d|n\/a)/.test(l)));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
