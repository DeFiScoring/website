/* Evidence-to-feature manifest (#182): every required card input has an entry; gaps are
 * reported, never readiness; coverage records distinguish missing, stale, zero and unset budgets.
 * Standalone: `node test/evidence-manifest.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { manifestProblems, manifestGaps, uncoveredFactors, uncoveredCollectors, coverageRecord, INPUT_STATES, CHAIN_READ_CLASSES } from "../worker/lib/evidence-manifest.js";
import { FACTOR_GROUPS } from "../worker/lib/class-protocol-token.js";
import { FIXTURES } from "./fixtures/class-protocol-token/dossiers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const M = JSON.parse(read("docs/models/evidence-manifest.json"));
const CARD = read("docs/models/cards/protocol-token.md");

// ── 1. shape and card coverage (the facts test) ─────────────────────────────
check("manifest is well-formed", manifestProblems(M).length === 0, manifestProblems(M));
check("every protocol-token factor group has at least one manifest entry", uncoveredFactors(M, "protocol_token", FACTOR_GROUPS).length === 0, uncoveredFactors(M, "protocol_token", FACTOR_GROUPS));
{
  const cardFactors = [...CARD.matchAll(/^- \*\*(\w+)\*\*/gm)].map((x) => x[1]);
  check("every factor the card names has a manifest entry", cardFactors.length === 5 && cardFactors.every((f) => M.entries.some((e) => e.factor === f)), cardFactors);
  for (const f of FACTOR_GROUPS) {
    const cut = { ...M, entries: M.entries.filter((e) => e.factor !== f) };
    check(`facts test bites: removing ${f}'s entries is reported`, JSON.stringify(uncoveredFactors(cut, "protocol_token", FACTOR_GROUPS)) === JSON.stringify([f]));
  }
  const read_fields = ["supply.observations", "supply.unlocks", "supply.mint", "controls", "treasury", "incidents", "liquidity.steps", "liquidity.protocol_owned_share"];
  check("every dossier field the evaluator reads is covered by an entry", read_fields.every((f) => M.entries.some((e) => e.dossier_path.startsWith(f))));
  check("every fixture reference names an existing synthetic fixture",
    M.entries.filter((e) => e.class_label === "protocol_token").every((e) => { const [file, id] = e.fixture.split("#"); return fs.existsSync(path.join(root, file)) && FIXTURES.some((x) => x.id === id); }));
  check("curated inputs carry as-of, review-by, source and author role (records, not code constants)",
    M.entries.filter((e) => e.collector.kind === "curated_record").every((e) => ["as_of", "review_by", "source", "author_role"].every((k) => e.curated_record_fields.includes(k)))
    && M.entries.some((e) => e.collector.kind === "curated_record"));
  check("facts test (#182): every protocol-token input has a collection contract; removing one is reported",
    uncoveredCollectors(M, "protocol_token").length === 0 &&
    JSON.stringify(uncoveredCollectors({ ...M, entries: M.entries.map((e) => (e.id === "pt.treasury" ? { ...e, collection: undefined } : e)) }, "protocol_token")) === '["pt.treasury"]');
  check("no entry depends on an owner-operated node alone", M.entries.every((e) => e.source_classes.some((s) => s !== "node_rpc")));
  check("bad entry is reported (unknown source class)", manifestProblems({ entries: [{ ...M.entries[0], source_classes: ["vibes"] }] }).some((x) => x.startsWith("entry_sources_invalid")));
}

// ── 2. gaps are routed, not hidden ──────────────────────────────────────────
{
  const gaps = manifestGaps(M);
  check("every entry still has a blocking gap (no readiness asserted)", gaps.length === M.entries.length);
  check("every entry lists the missing licence record (#195) and freshness budget (#146)", gaps.every((g) => g.gaps.includes("licence_record_missing (#195)") && g.gaps.includes("freshness_budget_unset (#146)")));
  check("every collector is not_built, and the sink owner is named", M.entries.every((e) => e.collector.status === "not_built" && /session 07/.test(e.collector.sink)));
  check("native crypto (#187) is listed with its card, not silently omitted", M.classes.native_crypto && M.classes.native_crypto.card === "docs/models/cards/native-crypto.md");
  const fake = { entries: [{ ...M.entries[0], licence_record_ref: "lic_1", freshness_budget_ref: "fb_1", collector: { ...M.entries[0].collector, status: "running" } }] };
  check("an entry with licence, budget and a running collector has no gap", manifestGaps(fake).length === 0);
}

// ── 3. coverage record ──────────────────────────────────────────────────────
{
  const AS_OF = "2026-12-01T00:00:00.000Z";
  const ids = M.entries.filter((e) => e.class_label === "protocol_token").map((e) => e.id);
  const CHAIN = ["node_rpc", "indexer"];
  const SRC = Object.fromEntries(M.entries.map((e) => [e.id, e.source_classes.find((c) => !CHAIN.includes(c)) || e.source_classes[0]]));
  const EVM = { chain_family: "evm", published_reads: ["evm"] }; // chain-only inputs: a published EVM read (S05-049 is tested separately)
  const all = Object.fromEntries(ids.map((id) => [id, { value: 1, as_of: "2026-11-30T12:00:00.000Z", source_class: SRC[id] }]));
  const budgets = Object.fromEntries(ids.map((id) => [id, 86400]));
  const licences = Object.fromEntries(ids.map((id) => [id, [SRC[id]]])); // fixture only, per source: no licence record exists yet (#195)
  const ok = coverageRecord(M, "protocol_token", "tok_ok", all, { ...EVM, as_of: AS_OF, budgets, licences });
  check("all inputs present within budget → can_rate", ok.can_rate && ok.inputs.every((i) => i.state === "present"));
  const unset = coverageRecord(M, "protocol_token", "tok_ok", all, { ...EVM, as_of: AS_OF, licences });
  check("budgets unset (today) → budget_unset, never fresh; cannot rate", !unset.can_rate && unset.inputs.every((i) => i.state === "budget_unset"));
  const today = coverageRecord(M, "protocol_token", "tok_ok", all, { ...EVM, as_of: AS_OF, budgets });
  check("today, with no licence record anywhere, every observed input is licence_missing and nothing can rate",
    !today.can_rate && today.inputs.every((i) => i.state === "licence_missing"));
  // S05-018: one reference source without a licence; every other input licensed and fresh.
  const ref = "pt.ladder_depth";
  const oneMissing = coverageRecord(M, "protocol_token", "tok_lic", all, { ...EVM, as_of: AS_OF, budgets, licences: { ...licences, [ref]: false } });
  check("a reference source without a licence record is licence_missing, its factor not present, and the subject cannot rate",
    !oneMissing.can_rate && oneMissing.inputs.find((i) => i.id === ref).state === "licence_missing" &&
    oneMissing.inputs.filter((i) => i.state !== "present").length === 1 && oneMissing.factors[M.entries.find((e) => e.id === ref).factor] !== "present", oneMissing.inputs);
  const recorded = { entries: M.entries.map((e) => (e.id === ref ? { ...e, licence_record_ref: { [SRC[ref]]: "lic_fixture_1" } } : e)) };
  check("a licence record on the entry itself is enough for that input from that source",
    coverageRecord(recorded, "protocol_token", "tok_lic", all, { ...EVM, as_of: AS_OF, budgets, licences: { ...licences, [ref]: false } }).can_rate);
  check("a missing licence is reported before staleness (lawful availability first)",
    coverageRecord(M, "protocol_token", "tok_lic", { ...all, [ref]: { value: 1, as_of: "2026-11-01T00:00:00.000Z", source_class: SRC[ref] } }, { ...EVM, as_of: AS_OF, budgets, licences: { ...licences, [ref]: false } })
      .inputs.find((i) => i.id === ref).state === "licence_missing");
  const zero = coverageRecord(M, "protocol_token", "tok_z", { ...all, "pt.protocol_owned_liquidity": { value: 0, as_of: "2026-11-30T12:00:00.000Z", source_class: SRC["pt.protocol_owned_liquidity"] } }, { ...EVM, as_of: AS_OF, budgets, licences });
  check("a real zero is observed_zero, distinct from missing, and still counts", zero.can_rate && zero.inputs.find((i) => i.id === "pt.protocol_owned_liquidity").state === "observed_zero");
  const failed = coverageRecord(M, "protocol_token", "tok_f", { ...all, "pt.treasury": { state: "unavailable" } }, { ...EVM, as_of: AS_OF, budgets, licences });
  check("collector failure → unavailable, factor missing, cannot rate", !failed.can_rate && failed.factors.treasury === "missing" && failed.inputs.find((i) => i.id === "pt.treasury").state === "unavailable");
  const partial = coverageRecord(M, "protocol_token", "tok_p", { ...all, "pt.mint_authority": undefined }, { ...EVM, as_of: AS_OF, budgets, licences });
  check("one of three supply inputs missing → factor partial, cannot rate", !partial.can_rate && partial.factors.supply_unlocks === "partial");
  const stale = coverageRecord(M, "protocol_token", "tok_s", { ...all, "pt.ladder_depth": { value: 1, as_of: "2026-11-20T00:00:00.000Z", source_class: SRC["pt.ladder_depth"] } }, { ...EVM, as_of: AS_OF, budgets, licences });
  check("input older than its budget → stale, cannot rate", !stale.can_rate && stale.inputs.find((i) => i.id === "pt.ladder_depth").state === "stale");
  // S05-N32: licensing is per source and never inferred from one source to another.
  const multi = M.entries.find((e) => e.class_label === "protocol_token" && e.source_classes.length > 1);
  const [lic, other] = multi.source_classes;
  const fromOther = { ...all, [multi.id]: { ...all[multi.id], source_class: other } };
  const st32 = (obs, lics, man = M) => coverageRecord(man, "protocol_token", "tok_n32", obs, { ...EVM, as_of: AS_OF, budgets, licences: lics }).inputs.find((i) => i.id === multi.id).state;
  check("S05-N32: a licence for one source does not cover an observation from another source of the same input",
    st32(fromOther, { ...licences, [multi.id]: [lic] }) === "licence_missing" && st32(fromOther, { ...licences, [multi.id]: [lic, other] }) === "present");
  check("S05-N32: an input-wide grant (true) does not license a multi-source input",
    st32(all, { ...licences, [multi.id]: true }) === "licence_missing");
  const noSrc = { ...all, [multi.id]: { value: 1, as_of: "2026-11-30T12:00:00.000Z" } };
  check("S05-N32: on a multi-source input, an observation that does not name its source is not licensed by any grant",
    st32(noSrc, { ...licences, [multi.id]: multi.source_classes }) === "licence_missing");
  const refOne = { entries: M.entries.map((e) => (e.id === multi.id ? { ...e, licence_record_ref: { [lic]: "lic_fixture_2" } } : e)) };
  const refStr = { entries: M.entries.map((e) => (e.id === multi.id ? { ...e, licence_record_ref: "lic_fixture_3" } : e)) };
  check("S05-N32: an entry's own licence record covers only the source it names; a bare reference on a multi-source entry covers none",
    st32(all, { ...licences, [multi.id]: [] }, refOne) === (all[multi.id].source_class === lic ? "present" : "licence_missing") &&
    st32(fromOther, { ...licences, [multi.id]: [] }, refOne) === "licence_missing" && st32(all, { ...licences, [multi.id]: [] }, refStr) === "licence_missing");
  const single = M.entries.find((e) => e.class_label === "protocol_token" && e.source_classes.length === 1);
  if (single) check("S05-N32: on a single-source input, true or a bare reference still licenses that one source",
    coverageRecord(M, "protocol_token", "tok_n32", { ...all, [single.id]: { value: 1, as_of: "2026-11-30T12:00:00.000Z" } }, { ...EVM, as_of: AS_OF, budgets, licences: { ...licences, [single.id]: true } })
      .inputs.find((i) => i.id === single.id).state === "present");
  check("every input state is in the contract vocabulary", [ok, unset, today, oneMissing, zero, failed, partial, stale].every((r) => r.inputs.every((i) => INPUT_STATES.includes(i.state))));

  // S05-049: chain reads for a family whose read capability is not published never count.
  // A protocol token issued on a non-EVM chain; circulating supply is a chain read (node_rpc/indexer).
  const R = "pt.circulating_supply";
  const nb = budgets, nl = Object.fromEntries(ids.map((id) => [id, id === R ? ["node_rpc", "indexer", "curated_research"] : ["curated_research"]]));
  const nat = (sc, extra = {}) => Object.fromEntries(ids.map((id) => [id, { value: 1, as_of: "2026-11-30T12:00:00.000Z", source_class: id === R ? sc : "curated_research", ...(id === R ? extra : {}) }]));
  const st = (r) => r.inputs.find((i) => i.id === R).state;
  const utxo = coverageRecord(M, "protocol_token", "ast_utxo", nat("node_rpc"), { as_of: AS_OF, budgets: nb, licences: nl, chain_family: "utxo", published_reads: ["evm"] });
  check("S05-049: a node read for a non-EVM family with no published read is read_unpublished, and the subject cannot rate",
    st(utxo) === "read_unpublished" && !utxo.can_rate && utxo.factors.supply_unlocks !== "present", utxo.inputs);
  const zeroUtxo = coverageRecord(M, "protocol_token", "ast_utxo", nat("indexer", { value: 0 }), { as_of: AS_OF, budgets: nb, licences: nl, chain_family: "utxo", published_reads: ["evm"] });
  check("S05-049: a zero from an unpublished read is never observed_zero", st(zeroUtxo) === "read_unpublished");
  const unknown = coverageRecord(M, "protocol_token", "ast_unk", nat("node_rpc"), { as_of: AS_OF, budgets: nb, licences: nl, published_reads: ["evm", "utxo"] });
  check("S05-049: a chain read with the family unknown is read_unpublished", st(unknown) === "read_unpublished");
  const published = coverageRecord(M, "protocol_token", "ast_utxo", nat("node_rpc"), { as_of: AS_OF, budgets: nb, licences: nl, chain_family: "utxo", published_reads: ["evm", "utxo"] });
  check("S05-049: once that family's read is published, the same observation counts", st(published) === "present" && published.can_rate, published.inputs);
  const curated = coverageRecord(M, "protocol_token", "ast_utxo", nat("curated_research"), { as_of: AS_OF, budgets: nb, licences: nl, chain_family: "utxo" });
  check("S05-049: curated research is not a chain read and is unaffected", st(curated) === "present");
  check("S05-049: an unavailable read stays unavailable (the failure is reported, not reclassified)",
    coverageRecord(M, "protocol_token", "ast_utxo", { ...nat("node_rpc"), [R]: { state: "unavailable", source_class: "node_rpc" } }, { as_of: AS_OF, budgets: nb, licences: nl, chain_family: "utxo" }).inputs.find((i) => i.id === R).state === "unavailable");
  check("S05-049: read_unpublished is in the contract vocabulary and chain-read classes are listed", INPUT_STATES.includes("read_unpublished") && CHAIN_READ_CLASSES.join() === "node_rpc,indexer");
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
