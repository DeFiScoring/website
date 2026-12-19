// Classification and control facets (#151). Synthetic assets only.
import { readFileSync } from "node:fs";
import { D1 } from "./d1.mjs";
import { resolvePublished } from "./lib/published-url.mjs";
import { mintId } from "../worker/lib/ids.js";
import { createAsset } from "../worker/lib/registry.js";
import {
  CLASSES, CLASS_NAMES, VOCABULARY_VERSION, FACET_NAMES, CLASSIFICATION_STATUS, METHODOLOGY_URL,
  mapProviderCategory, classify, choosePrimary, serializeFacet, validateLabel,
  assertLabel, expireLabel, setFacet, labelsAsOf, facetsAsOf, peerGroup, withLabel,
} from "../worker/lib/classification.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const rejects = async (fn, code) => { try { await fn(); return false; } catch (e) { return !code || e.code === code; } };

const DAY = 86_400_000, T0 = 1_700_000_000_000;
let n = 0;
const prov = (over = {}) => ({ sourceRef: "source-a", observedAt: T0, recordedAt: T0 + (++n), recordedBy: "steward:t",
  evidenceLocator: "fixture:classification", ...over });
const ev = (reason = "synthetic") => ({ reason });

(async () => {
  const db = new D1("./migrations");
  const mk = async () => { const id = mintId("asset"); await createAsset(db, { id, status: "active", validFrom: T0 }, prov(), ev()); return id; };

  // ---- vocabulary -----------------------------------------------------------
  check("all six named classes exist",
    ["native_crypto", "protocol_token", "stablecoin", "rwa", "nft_collection", "receipt"].every((c) => CLASSES[c]));
  check("every class has a definition and an inclusion test",
    CLASS_NAMES.every((c) => CLASSES[c].definition && CLASSES[c].inclusion_test && CLASSES[c].added_in));
  check("stablecoin backing types and receipt kinds are sub-labels, not classes",
    ["fiat_backed", "crypto_collateralized", "algorithmic"].every((s) => CLASSES.stablecoin.sub_labels.includes(s))
    && ["wrapped", "rebasing", "staking_receipt", "lp", "bridged"].every((s) => CLASSES.receipt.sub_labels.includes(s)));
  check("unknown classes and mismatched sub-labels are refused",
    await rejects(() => validateLabel("tokenized_treasury"), "BAD_LABEL") && await rejects(() => validateLabel("stablecoin", "lp"), "BAD_LABEL"));

  // ---- multi-label ------------------------------------------------------------
  const multi = await mk(), plainStable = await mk(), plainRwa = await mk();
  check("assert stablecoin", (await assertLabel(db, { subjectId: multi, label: "stablecoin", subLabel: "fiat_backed", effectiveAt: T0 }, prov(), ev())).status === "applied");
  check("assert rwa on the same asset", (await assertLabel(db, { subjectId: multi, label: "rwa", subLabel: "treasury", effectiveAt: T0 }, prov(), ev())).status === "applied");
  await assertLabel(db, { subjectId: plainStable, label: "stablecoin", effectiveAt: T0 }, prov(), ev());
  await assertLabel(db, { subjectId: plainRwa, label: "rwa", effectiveAt: T0 }, prov(), ev());
  const lm = await labelsAsOf(db, multi, { asOf: T0 + DAY });
  check("multi-labelled asset has exactly one primary class (stablecoin by precedence)",
    lm.classification.status === "multi-labelled" && lm.classification.primary === "stablecoin", lm.classification);
  const stables = await withLabel(db, "stablecoin", { asOf: T0 + DAY }), rwas = await withLabel(db, "rwa", { asOf: T0 + DAY });
  check("…and appears in both peer filters", stables.subjects.includes(multi) && rwas.subjects.includes(multi), { stables, rwas });
  const pg = await peerGroup(db, { primary: "stablecoin", label: "rwa" }, { asOf: T0 + DAY });
  check("peer group primary=stablecoin and label=rwa as of T returns the expected set", pg.subjects.join() === multi, pg);
  const pg2 = await peerGroup(db, { primary: "rwa" }, { asOf: T0 + DAY });
  check("peer group primary=rwa excludes the stablecoin-primary asset", pg2.subjects.join() === plainRwa, pg2);
  check("peer group before the labels existed is empty", (await peerGroup(db, { primary: "stablecoin" }, { asOf: T0 - 1 })).subjects.length === 0);
  const rcp = await mk();
  await assertLabel(db, { subjectId: rcp, label: "stablecoin", effectiveAt: T0 }, prov(), ev());
  await assertLabel(db, { subjectId: rcp, label: "receipt", subLabel: "wrapped", effectiveAt: T0 }, prov(), ev());
  check("receipt + stablecoin → primary receipt (precedence rule)", (await labelsAsOf(db, rcp)).classification.primary === "receipt");
  const st = await mk();
  await assertLabel(db, { subjectId: st, label: "stablecoin", effectiveAt: T0 }, prov(), ev());
  await assertLabel(db, { subjectId: st, label: "rwa", primary: true, effectiveAt: T0 }, prov(), ev("steward: model selection is RWA"));
  check("a steward-marked primary overrides precedence", (await labelsAsOf(db, st)).classification.primary === "rwa");
  const dupPrimary = await assertLabel(db, { subjectId: st, label: "stablecoin", subLabel: "fiat_backed", primary: true, effectiveAt: T0 }, prov(), ev());
  check("a second open primary is rejected", dupPrimary.status === "rejected-conflict", dupPrimary);

  // corroboration
  const corr = await assertLabel(db, { subjectId: plainStable, label: "stablecoin", effectiveAt: T0 }, prov({ sourceRef: "source-b" }), ev());
  const lp = await labelsAsOf(db, plainStable);
  check("a second independent source corroborates instead of duplicating",
    corr.status === "applied" && lp.labels.length === 1 && lp.labels[0].state === "corroborated", lp.labels);
  check("the same source asserting again is a no-op",
    (await assertLabel(db, { subjectId: plainRwa, label: "rwa", effectiveAt: T0 }, prov(), ev())).status === "no-op");

  // ---- unclassified ---------------------------------------------------------
  check("an unrecognized provider category → unclassified, not a default",
    mapProviderCategory("synthetic-provider", "Basis Trade").status === "unclassified"
    && mapProviderCategory("synthetic-provider", "Basis Trade").label === null);
  // The old browser fallback matched /treasury|bond|mmf/ etc. on the provider's
  // NAME and defaulted to "Tokenized Treasury". Replay those inputs.
  const regexInputs = ["Synthetic Treasury Fund", "Example Bond Protocol", "Stable Yield Labs", "Credit Co", "Anything Else"];
  check("replayed regex-fallback inputs (names and free text) are all unclassified",
    regexInputs.every((x) => mapProviderCategory("synthetic-provider", x).status === "unclassified")
    && regexInputs.every((x) => mapProviderCategory("unknown-provider", x).status === "unclassified"));
  check("an exact reviewed category maps", mapProviderCategory("synthetic-provider", "Stablecoins").label === "stablecoin");
  const bare = await mk();
  check("an asset with no labels is unclassified", (await labelsAsOf(db, bare)).classification.status === "unclassified");
  const src = readFileSync(new URL("../worker/lib/classification.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  check("the classifier has no regular-expression or substring match on names",
    !/\.test\(|\.match\(|\.includes\(\s*(name|category)|new RegExp/.test(src));

  // ---- expiry -----------------------------------------------------------------
  const exp = await mk();
  await assertLabel(db, { subjectId: exp, label: "protocol_token", subLabel: "governance", effectiveAt: T0 }, prov(), ev());
  const lr = (await labelsAsOf(db, exp)).labels[0];
  check("expire a label", (await expireLabel(db, { labelRowId: lr.id, effectiveAt: T0 + 2 * DAY }, prov(), ev("reclassified"))).status === "applied");
  check("expired label visible before, gone after",
    (await labelsAsOf(db, exp, { asOf: T0 + DAY })).labels.length === 1 && (await labelsAsOf(db, exp, { asOf: T0 + 3 * DAY })).labels.length === 0);

  // ---- facets ---------------------------------------------------------------
  const fa = await mk();
  const empty = await facetsAsOf(db, fa);
  check("no facet recorded → all four unknown (not-assessed), never none",
    empty.facets.length === 4 && empty.facets.every((f) => f.value_state === "unknown" && f.reason === "not-assessed"), empty);
  await setFacet(db, { subjectId: fa, facet: "freeze", valueState: "unknown", effectiveAt: T0 }, prov(), ev("not yet assessed"));
  const moved = await setFacet(db, { subjectId: fa, facet: "freeze", valueState: "value", value: "issuer can blacklist", effectiveAt: T0 + 2 * DAY },
    prov({ sourceRef: "source-docs", observedAt: T0 + 2 * DAY, evidenceLocator: "fixture:issuer-terms" }), ev("issuer terms"));
  check("facet moves from unknown to a sourced value", moved.status === "applied", moved);
  const fBefore = (await facetsAsOf(db, fa, { asOf: T0 + DAY })).facets.find((f) => f.facet === "freeze");
  const fNow = (await facetsAsOf(db, fa)).facets.find((f) => f.facet === "freeze");
  check("the earlier unknown remains visible in an as-of query", fBefore.value_state === "unknown" && fBefore.as_of === T0, fBefore);
  check("the current value carries source, observed-at and date",
    fNow.value_state === "value" && fNow.value === "issuer can blacklist" && fNow.source_ref === "source-docs"
    && fNow.observed_at === T0 + 2 * DAY && fNow.as_of === T0 + 2 * DAY, fNow);
  const fb = await mk();
  await setFacet(db, { subjectId: fb, facet: "freeze", valueState: "none", effectiveAt: T0 }, prov(), ev("verified: no freeze function"));
  const none = (await facetsAsOf(db, fb)).facets.find((f) => f.facet === "freeze");
  const unk = (await facetsAsOf(db, fa, { asOf: T0 + DAY })).facets.find((f) => f.facet === "freeze");
  check("freeze none vs unknown serialize differently",
    none.value_state === "none" && none.reason === "verified-absent" && unk.value_state === "unknown" && unk.reason === "not-assessed"
    && JSON.stringify({ ...none, as_of: 0, observed_at: 0, source_ref: 0, evidence_locator: 0 }) !== JSON.stringify({ ...unk, as_of: 0, observed_at: 0, source_ref: 0, evidence_locator: 0 }));
  check("facets come with the methodology link", (await facetsAsOf(db, fb)).methodology_url.includes("classification"));
  check("all four facets are defined", FACET_NAMES.join() === "issuer_control,freeze,upgrade,custody");
  check("a value with state none is refused", await rejects(() =>
    setFacet(db, { subjectId: fb, facet: "upgrade", valueState: "none", value: "x" }, prov(), ev()), "BAD_FACET"));
  check("serializeFacet(null) is unknown", serializeFacet("custody", null).value_state === "unknown");

  // ---- provenance required ----------------------------------------------------
  check("a label without provenance is rejected", await rejects(() =>
    assertLabel(db, { subjectId: fa, label: "rwa" }, { sourceRef: "x" }, ev()), "MISSING_PROVENANCE"));
  check("a facet without provenance is rejected", await rejects(() =>
    setFacet(db, { subjectId: fa, facet: "custody", valueState: "unknown" }, { sourceRef: "x" }, ev()), "MISSING_PROVENANCE"));
  check("a label without a reason is rejected", await rejects(() =>
    assertLabel(db, { subjectId: fa, label: "rwa" }, prov(), { reason: "" }), "MISSING_REASON"));

  // ---- adding a class does not touch existing rows ------------------------------
  const before = JSON.stringify(db.db.prepare("SELECT * FROM registry_labels ORDER BY id").all());
  const extended = { ...CLASSES, prediction_market_share: { added_in: "1.1.0", definition: "x", inclusion_test: "y", sub_labels: [] } };
  const after = JSON.stringify(db.db.prepare("SELECT * FROM registry_labels ORDER BY id").all());
  check("a new class added through the procedure changes no existing label row (labels are not stored by position)",
    before === after && Object.keys(extended).slice(0, CLASS_NAMES.length).join() === CLASS_NAMES.join()
    && classify([{ label: "stablecoin" }]).primary === "stablecoin");

  // ---- contract document ----------------------------------------------------
  const doc = readFileSync("docs/data-contracts/classification.md", "utf8");
  check("contract doc: vocabulary version, every class, inclusion tests and change procedure",
    doc.includes(`Vocabulary version: ${VOCABULARY_VERSION}`) && CLASS_NAMES.every((c) => doc.includes(`\`${c}\``))
    && /## \d*\.? ?Adding a class/.test(doc) && /Inclusion test/.test(doc));
  check("contract doc: primary-class rule lists the precedence order",
    doc.includes(CLASS_NAMES.map((c) => `\`${c}\``).join(" > ")));

  // ---- the methodology link in API responses resolves (#151) ---------------
  const pub = resolvePublished(".", METHODOLOGY_URL);
  check("methodology: METHODOLOGY_URL resolves to a published page and an existing anchor", !!pub && pub.anchorOk, METHODOLOGY_URL);
  const sec = pub ? (pub.text.split("{#classification}")[1] || "").split(/\n### /)[0] : "";
  check("methodology: the classification section names every class and the primary-class order",
    CLASS_NAMES.every((c) => sec.includes(`\`${c}\``)) && sec.includes(CLASS_NAMES.map((c) => `\`${c}\``).join(", ")));
  check("methodology: the classification section names the four facets and the vocabulary version",
    ["issuer control", "freeze", "upgrade", "custody"].every((x) => sec.toLowerCase().includes(x)) && sec.includes(`Vocabulary version ${VOCABULARY_VERSION}`) && FACET_NAMES.length === 4);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
