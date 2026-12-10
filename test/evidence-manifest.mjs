/* Evidence-to-feature manifest (#182): every required card input has an entry; gaps are
 * reported, never readiness; coverage records distinguish missing, stale, zero and unset budgets.
 * Standalone: `node test/evidence-manifest.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { manifestProblems, manifestGaps, uncoveredFactors, coverageRecord, INPUT_STATES } from "../worker/lib/evidence-manifest.js";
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
  const all = Object.fromEntries(ids.map((id) => [id, { value: 1, as_of: "2026-11-30T12:00:00.000Z" }]));
  const budgets = Object.fromEntries(ids.map((id) => [id, 86400]));
  const licences = Object.fromEntries(ids.map((id) => [id, true])); // fixture only: no licence record exists yet (#195)
  const ok = coverageRecord(M, "protocol_token", "tok_ok", all, { as_of: AS_OF, budgets, licences });
  check("all inputs present within budget → can_rate", ok.can_rate && ok.inputs.every((i) => i.state === "present"));
  const unset = coverageRecord(M, "protocol_token", "tok_ok", all, { as_of: AS_OF, licences });
  check("budgets unset (today) → budget_unset, never fresh; cannot rate", !unset.can_rate && unset.inputs.every((i) => i.state === "budget_unset"));
  const today = coverageRecord(M, "protocol_token", "tok_ok", all, { as_of: AS_OF, budgets });
  check("today, with no licence record anywhere, every observed input is licence_missing and nothing can rate",
    !today.can_rate && today.inputs.every((i) => i.state === "licence_missing"));
  // S05-018: one reference source without a licence; every other input licensed and fresh.
  const ref = "pt.ladder_depth";
  const oneMissing = coverageRecord(M, "protocol_token", "tok_lic", all, { as_of: AS_OF, budgets, licences: { ...licences, [ref]: false } });
  check("a reference source without a licence record is licence_missing, its factor not present, and the subject cannot rate",
    !oneMissing.can_rate && oneMissing.inputs.find((i) => i.id === ref).state === "licence_missing" &&
    oneMissing.inputs.filter((i) => i.state !== "present").length === 1 && oneMissing.factors[M.entries.find((e) => e.id === ref).factor] !== "present", oneMissing.inputs);
  const recorded = { entries: M.entries.map((e) => (e.id === ref ? { ...e, licence_record_ref: "lic_fixture_1" } : e)) };
  check("a licence record on the entry itself is enough for that input",
    coverageRecord(recorded, "protocol_token", "tok_lic", all, { as_of: AS_OF, budgets, licences: { ...licences, [ref]: false } }).can_rate);
  check("a missing licence is reported before staleness (lawful availability first)",
    coverageRecord(M, "protocol_token", "tok_lic", { ...all, [ref]: { value: 1, as_of: "2026-11-01T00:00:00.000Z" } }, { as_of: AS_OF, budgets, licences: { ...licences, [ref]: false } })
      .inputs.find((i) => i.id === ref).state === "licence_missing");
  const zero = coverageRecord(M, "protocol_token", "tok_z", { ...all, "pt.protocol_owned_liquidity": { value: 0, as_of: "2026-11-30T12:00:00.000Z" } }, { as_of: AS_OF, budgets, licences });
  check("a real zero is observed_zero, distinct from missing, and still counts", zero.can_rate && zero.inputs.find((i) => i.id === "pt.protocol_owned_liquidity").state === "observed_zero");
  const failed = coverageRecord(M, "protocol_token", "tok_f", { ...all, "pt.treasury": { state: "unavailable" } }, { as_of: AS_OF, budgets, licences });
  check("collector failure → unavailable, factor missing, cannot rate", !failed.can_rate && failed.factors.treasury === "missing" && failed.inputs.find((i) => i.id === "pt.treasury").state === "unavailable");
  const partial = coverageRecord(M, "protocol_token", "tok_p", { ...all, "pt.mint_authority": undefined }, { as_of: AS_OF, budgets, licences });
  check("one of three supply inputs missing → factor partial, cannot rate", !partial.can_rate && partial.factors.supply_unlocks === "partial");
  const stale = coverageRecord(M, "protocol_token", "tok_s", { ...all, "pt.ladder_depth": { value: 1, as_of: "2026-11-20T00:00:00.000Z" } }, { as_of: AS_OF, budgets, licences });
  check("input older than its budget → stale, cannot rate", !stale.can_rate && stale.inputs.find((i) => i.id === "pt.ladder_depth").state === "stale");
  check("every input state is in the contract vocabulary", [ok, unset, today, oneMissing, zero, failed, partial, stale].every((r) => r.inputs.every((i) => INPUT_STATES.includes(i.state))));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
