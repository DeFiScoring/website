/* Credential-free request identity (#194).
 *
 * The evidence taxonomy itself landed on main (worker/lib/evidence.js,
 * test/evidence-types.mjs). This suite covers the additive piece from the
 * parallel #194 branch: a normalized request identity with secrets stripped,
 * used as an evidence locator and as a key for replay datasets.
 */
import {
  requestIdentity, identityKey, identityHash, findCredential, findCredentialDeep, REDACTED,
} from "../worker/lib/request-identity.js";
import { LICENCE_CLASSES, COMMITTABLE_LICENCE_CLASSES, licenceClassOf, isCommittable } from "../worker/lib/licence-class.js";
import { STORAGE_CLASS_FOR_LICENCE } from "../validation/lib/pit-archive.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

check("a vendor-prefixed key name is redacted in identities",
  !identityKey(requestIdentity("https://pro-api.example.invalid/p?ids=a&x_cg_pro_api_key=SECRET123")).includes("SECRET123"));
check("a 0x-hex value under a secret-looking name is not a credential",
  !findCredentialDeep({ token: "0x" + "fe".repeat(20) }) && !!findCredentialDeep({ token: "abcdef123456" }));
check("a field named key is scanned by content, not condemned by name",
  !findCredentialDeep({ key: "GET host.invalid/p?apikey=[redacted]" }) && !!findCredentialDeep({ key: "GET host.invalid/p?apikey=REAL123" }));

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

/* ---------- provisional licence classes ---------- */
check("five licence classes", Object.keys(LICENCE_CLASSES).length === 5, Object.keys(LICENCE_CLASSES));
check("committable classes are a subset of the classes", COMMITTABLE_LICENCE_CLASSES.every((c) => c in LICENCE_CLASSES));
check("restricted and unknown are never committable", !isCommittable("vendor_terms_restricted") && !isCommittable("unknown"));
check("an unrecognised class falls back to unknown (restricted)", licenceClassOf("cc0-ish") === "unknown" && !isCommittable("cc0-ish") && !isCommittable(undefined));
check("pit-archive maps exactly these licence classes",
  JSON.stringify(Object.keys(STORAGE_CLASS_FOR_LICENCE).sort()) === JSON.stringify(Object.keys(LICENCE_CLASSES).sort()), Object.keys(STORAGE_CLASS_FOR_LICENCE));
check("pit-archive never keeps values for non-committable classes",
  Object.keys(LICENCE_CLASSES).filter((c) => !isCommittable(c)).every((c) => STORAGE_CLASS_FOR_LICENCE[c] === "hash_only"));

/* ---------- #184 evidence items, stance, counterevidence, source documentation ---------- */
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  const vm = await import("node:vm");
  const { fileURLToPath } = await import("node:url");
  const { D1 } = await import("./d1.mjs");
  const { recordObservation } = await import("../worker/lib/lineage.js");
  const { syntheticEvidence } = await import("./fixtures/lineage/evidence.mjs");
  const { SOURCE_CLASSES } = await import("../worker/lib/class-gate.js");
  const E = await import("../worker/lib/evidence.js");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const db = new D1(path.join(root, "migrations"));
  const REG = JSON.parse(fs.readFileSync(path.join(root, "assets/fixtures/research/licences.json"), "utf8"));

  const hexOf = (n) => n.toString(16).padStart(2, "0").repeat(32);
  const obj = (n, source_id) => {
    db.db.prepare(`INSERT INTO evidence_objects (ref, key, cls, size, request_identity, evidence_type, source_id, licence_class, observed_at, ingested_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(`sha256:${hexOf(n)}`, `evidence/sha256/${hexOf(n).slice(0, 2)}/${hexOf(n)}`, "evidence", 10, null, "issuer_disclosure", source_id, "synthetic", "2026-11-30", "2026-12-01T00:00:00Z");
    return hexOf(n);
  };
  const S = { subject_type: "asset", subject_id: "asset:synthetic/rwa-01" };
  const item = (h, extra) => ({ ...S, evidence_type: "issuer_disclosure", document_kind: "attestation", source_id: "Demo issuer filings",
    published_at: "2026-11-30", retrieved_at: "2026-12-01T00:00:00Z", content_hash: h, storage_ref: `sha256:${h}`, reviewer_role: "risk_research",
    summary: "Synthetic reserve attestation.", ...extra });
  const AT = (h) => `2026-12-0${h}T00:00:00Z`;
  const rec = async (it, at = AT(2)) => (await E.recordEvidenceItem(db, it, { at })).item_id;
  const accept = (item_id, at = AT(3)) => E.reviewEvidenceItem(db, { item_id, decision: "accepted", reviewer_role: "model_reviewer", reason: "document read", at });

  // validation
  check("evidence item: a valid item has no problems", E.evidenceItemProblems(item(hexOf(1), { dimension: "reserves", stance: "supports" })).length === 0,
    E.evidenceItemProblems(item(hexOf(1), { dimension: "reserves", stance: "supports" })));
  check("evidence item: an unknown stance is refused", E.evidenceItemProblems(item(hexOf(1), { dimension: "reserves", stance: "neutral" })).includes("unknown_stance"));
  check("evidence item: a contradicting item must state materiality", E.evidenceItemProblems(item(hexOf(1), { dimension: "reserves", stance: "contradicts" })).includes("contradiction_materiality_required"));
  check("evidence item: a person's name is not a reviewer role", E.evidenceItemProblems(item(hexOf(1), { dimension: "reserves", stance: "supports", reviewer_role: "Jane Analyst" })).includes("reviewer_role_required"));
  check("evidence item: the storage ref must be the content hash", E.evidenceItemProblems(item(hexOf(1), { dimension: "reserves", stance: "supports", storage_ref: `sha256:${hexOf(2)}` })).includes("storage_ref_does_not_match_content_hash"));
  check("stance words map onto the export's role words (default supporting, research fixture counterevidence)",
    E.STANCE_ROLE.supports === "supporting" && E.STANCE_ROLE.contradicts === "counterevidence" && E.STANCES.every((s) => E.STANCE_ROLE[s]));

  // storage
  const hA = obj(1, "Demo issuer filings"), hB = obj(2, "Demo research desk"), hC = obj(3, "Demo research desk"), hD = obj(4, "Demo market feed B"),
    hE = obj(5, "Demo issuer filings"), hF = obj(6, "Demo issuer filings"), hG = obj(7, "Demo issuer filings"), hI = obj(8, "Demo issuer filings");
  let refused = null;
  try { await rec(item(hexOf(99), { dimension: "reserves", stance: "supports" })); } catch (e) { refused = e.code; }
  check("an item whose bytes are not in the evidence store is refused", refused === "evidence_object_not_stored", refused);
  const A = await rec(item(hA, { dimension: "reserves", stance: "supports" }));
  const B = await rec(item(hB, { dimension: "reserves", stance: "contradicts", material: true, contradicts_item_id: A, source_id: "Demo research desk", document_kind: "incident_report", summary: "Synthetic report of a reserve shortfall." }));
  const C = await rec(item(hC, { dimension: "liquidity", stance: "contradicts", material: false, source_id: "Demo research desk", document_kind: "dossier" }));
  const D = await rec(item(hD, { dimension: "liquidity", stance: "supports", source_id: "Demo market feed B", evidence_type: "market_feed", document_kind: "observation", summary: "Depth figure under vendor terms." }));
  const Ei = await rec(item(hE, { dimension: "reserves", stance: "supports", summary: "Submitted, not yet reviewed." }));
  const F = await rec(item(hF, { dimension: "reserves", stance: "context", summary: "Rejected." }));
  const G = await rec(item(hG, { dimension: "governance", stance: "supports" }));
  refused = null;
  try { await rec(item(hA, { dimension: "reserves", stance: "supports" })); } catch (e) { refused = e.message; }
  check("the same submission cannot be stored twice", /UNIQUE|PRIMARY/.test(String(refused)), refused);
  refused = null;
  try { await rec(item(hI, { dimension: "liquidity", stance: "contradicts", material: true, contradicts_item_id: A })); } catch (e) { refused = e.code; }
  check("a contradiction must target an item of the same subject and dimension", refused === "contradicts_item_id_other_subject_or_dimension", refused);
  refused = null;
  try { db.db.exec(`UPDATE evidence_items SET stance = 'supports' WHERE item_id = '${B}'`); } catch (e) { refused = e.message; }
  check("evidence items are append-only (schema trigger)", /append-only/.test(String(refused)), refused);
  // The item with a changed stance under its own id: SQLite's REPLACE skips the delete trigger.
  refused = null;
  const wasA = JSON.stringify(db.db.prepare("SELECT * FROM evidence_items WHERE item_id = ?").get(A));
  try {
    const r = { ...db.db.prepare("SELECT * FROM evidence_items WHERE item_id = ?").get(A), summary: "rewritten" };
    db.db.prepare(`INSERT OR REPLACE INTO evidence_items (${Object.keys(r).join(",")}) VALUES (${Object.keys(r).map(() => "?").join(",")})`).run(...Object.values(r));
  } catch (e) { refused = e.message; }
  check("INSERT OR REPLACE cannot rewrite an evidence item", /append-only/.test(String(refused)) && JSON.stringify(db.db.prepare("SELECT * FROM evidence_items WHERE item_id = ?").get(A)) === wasA, refused);
  for (const id of [A, B, C, D, G]) await accept(id);
  refused = null;
  try { db.db.exec("INSERT OR REPLACE INTO evidence_item_reviews SELECT review_id, item_id, 'rejected', reviewer_role, reason, at FROM evidence_item_reviews"); } catch (e) { refused = e.message; }
  check("INSERT OR REPLACE cannot turn an acceptance into a rejection", /append-only/.test(String(refused)) && db.db.prepare("SELECT COUNT(*) n FROM evidence_item_reviews WHERE decision = 'rejected'").get().n === 0, refused);
  await E.reviewEvidenceItem(db, { item_id: F, decision: "rejected", reviewer_role: "model_reviewer", reason: "not about this subject", at: AT(3) });
  // G's object expires: the link breaks, the item stays on record.
  db.db.prepare("UPDATE evidence_objects SET state = 'expired', tombstone_rule = 'fixture', tombstone_reason = 'synthetic expiry', expired_at = ? WHERE ref = ?").run(AT(4), `sha256:${hG}`);

  const items = await E.evidenceItemsFor(db, S);
  const p1 = E.assetEvidencePayload({ ...S, items, register: REG, as_of: AT(5) });
  const ids = p1.evidence.map((x) => x.id);
  check("supporting and contradicting items come back in the same response, each with its stance",
    p1.evidence.some((x) => x.stance === "supports") && p1.evidence.some((x) => x.stance === "contradicts") && p1.evidence.every((x) => E.STANCES.includes(x.stance)), p1.evidence.map((x) => [x.id, x.stance]));
  check("submitted and rejected items are not public", !ids.includes(Ei) && !ids.includes(F), ids);
  check("an expired evidence object makes the item link_broken (kept, marked)", p1.evidence.find((x) => x.id === G)?.status === "link_broken" && p1.evidence.find((x) => x.id === G)?.reason === "object_expired");
  check("unresolved material counterevidence makes the dimension conflicting (sources_in_conflict)", p1.counterevidence.reserves.effect === "conflicting" && p1.counterevidence.reserves.reason_code === "sources_in_conflict", p1.counterevidence.reserves);
  check("non-material counterevidence lowers confidence by one level", p1.counterevidence.liquidity.effect === "confidence_lowered" && p1.counterevidence.liquidity.confidence_levels_lowered === 1, p1.counterevidence.liquidity);
  check("a dimension with no counterevidence has no effect", p1.counterevidence.governance.effect === "none");
  const dPub = p1.evidence.find((x) => x.id === D);
  check("public redaction: a licence-restricted summary is removed and the licence named", dPub.summary === null && dPub.withheld_under_licence === true && dPub.licence === "Demo vendor terms (display only)", dPub);
  check("public output carries roles only, no storage key and no free personal fields",
    p1.evidence.every((x) => /^[a-z_]+$/.test(x.reviewer_role) && !("key" in x) && !("actor" in x)) && !JSON.stringify(p1).includes("evidence/sha256/"));
  check("counts by stance (a link_broken item still counts, marked)", JSON.stringify(p1.counts) === JSON.stringify({ supports: 3, contradicts: 2, context: 0 }), p1.counts);

  // resolution needs two distinct reviewer roles
  await E.reviewEvidenceItem(db, { item_id: B, decision: "resolved", reviewer_role: "risk_research", reason: "shortfall cured per later filing", at: AT(6) });
  const p2 = E.assetEvidencePayload({ ...S, items: await E.evidenceItemsFor(db, S), register: REG });
  check("one reviewer's resolution is not enough: still conflicting", p2.counterevidence.reserves.effect === "conflicting");
  await E.reviewEvidenceItem(db, { item_id: B, decision: "resolved", reviewer_role: "model_reviewer", reason: "confirmed", at: AT(7) });
  const p3 = E.assetEvidencePayload({ ...S, items: await E.evidenceItemsFor(db, S), register: REG });
  check("resolved by two roles: confidence lowered, no longer conflicting", p3.counterevidence.reserves.effect === "confidence_lowered" && p3.evidence.find((x) => x.id === B).resolved === true, p3.counterevidence.reserves);
  // supersession
  const I = await rec(item(hI, { dimension: "reserves", stance: "supports", supersedes_id: A, summary: "Newer attestation." }), AT(8));
  await accept(I, AT(8));
  const p4 = E.assetEvidencePayload({ ...S, items: await E.evidenceItemsFor(db, S), register: REG });
  check("an accepted replacement marks the old item superseded", p4.evidence.find((x) => x.id === A).status === "superseded" && p4.evidence.find((x) => x.id === I).status === "accepted");
  // hash mismatch on read
  const tampered = E.effectiveStates((await E.evidenceItemsFor(db, S)).map((x) => (x.item_id === I ? { ...x, read_state: "tampered" } : x)));
  check("a document whose bytes no longer match the hash is link_broken (hash_mismatch)", tampered.find((x) => x.item_id === I).state === "link_broken" && tampered.find((x) => x.item_id === I).state_reason === "hash_mismatch");
  check("linkState: a row whose ref differs from the item hash is a mismatch", E.linkState({ storage_ref: `sha256:${hexOf(1)}`, content_hash: hexOf(1) }, { ref: `sha256:${hexOf(2)}`, state: "stored" }).reason === "hash_mismatch");
  check("the payload is deterministic", JSON.stringify(E.assetEvidencePayload({ ...S, items: await E.evidenceItemsFor(db, S), register: REG })) === JSON.stringify(p4));

  // the browser export (#222) reads the payload unchanged: role preserved, restricted text withheld
  {
    const sandbox = { window: {}, URLSearchParams, fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }) };
    vm.createContext(sandbox);
    for (const f of ["research-source.js", "research-export.js"]) vm.runInContext(fs.readFileSync(path.join(root, "assets/js", f), "utf8"), sandbox);
    const RX = sandbox.window.DefiResearchExport;
    const ans = { asset: { asset_id: "rwa-01", name: "Synthetic", symbol: "SYN" }, snapshot: { snapshot_id: "s", as_of: AT(5), model_version: "m", rating: {}, dimensions: [], evidence: p4.evidence } };
    const x = RX ? RX.build(ans, REG) : null;
    check("research-export build() keeps each item's role and withholds the restricted summary",
      !!x && x.evidence.length === p4.evidence.length && x.evidence.find((e) => e.id === B)?.role === "counterevidence" && x.evidence.find((e) => e.id === D)?.withheld_under_licence === true,
      x && x.evidence.map((e) => [e.id, e.role]));
  }

  // source documentation and the foreign-key check
  check("source documentation classes equal the class gate's source classes", JSON.stringify(E.SOURCE_DOC_CLASSES) === JSON.stringify(SOURCE_CLASSES), SOURCE_CLASSES);
  for (const [src, cls] of [["feed_a", "market_feed"], ["indexer_a", "indexer"]]) {
    await recordObservation(db, { ...S, metric_key: cls === "indexer" ? "top10_share" : "price_usd", unit: cls === "indexer" ? "ratio" : "USD", source_id: src, source_class: cls,
      evidence: syntheticEvidence(cls), value_text: "0.5", status: "observed", observed_at: AT(1), ingested_at: AT(1) });
  }
  const doc = (source_id, source_class, extra = {}) => ({ source_id, observes: "synthetic fixture values", source_class, method_summary: "Synthetic: read once per fixture run.",
    cadence: "per fixture run", limitations: ["Synthetic; describes no real source."], licence_id: "unregistered", hierarchy: [{ class_label: "stablecoin", position: 1 }], ...extra });
  const docs = [doc("feed_a", "market_feed"), doc("Demo issuer filings", "issuer_filing"), doc("Demo research desk", "curated_research"), doc("Demo market feed B", "market_feed")];
  const extra = [["evidence_items", "source_id"]];
  const missing = await E.undocumentedSources(db, docs, { extraTables: extra });
  check("FK check: an observation source with no documentation entry is reported", JSON.stringify(missing) === JSON.stringify([{ source_id: "indexer_a", seen_in: ["observations"] }]), missing);
  check("FK check: every referenced source documented → nothing reported", (await E.undocumentedSources(db, [...docs, doc("indexer_a", "indexer")], { extraTables: extra })).length === 0);
  check("source documentation: limitations, class and cadence are required",
    ["limitations_required", "unknown_source_class", "cadence_required"].every((k) => E.sourceDocProblems(doc("x", "vendor", { limitations: [], cadence: "" })).includes(k)));
  const sp = E.sourcesPayload([...docs, doc("indexer_a", "indexer", { limitations: [] })], REG);
  check("/api/v1/sources payload: licence named, restricted marked, incomplete entries listed not dropped",
    sp.sources.length === 5 && sp.sources.find((s) => s.source_id === "Demo market feed B").redistribution === "forbidden" &&
    sp.sources.find((s) => s.source_id === "feed_a").licence === "not in the licence register" && sp.sources.find((s) => s.source_id === "indexer_a").documentation_status === "incomplete", sp.sources);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
