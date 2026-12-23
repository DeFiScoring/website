// Subject references (#156): worker/lib/subject.js, docs/data-contracts/subjects.md.
// Synthetic only. `node test/subject.mjs --write` regenerates the GENERATED
// blocks of subjects.md from the library, then checks as usual.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { mintId } from "../worker/lib/ids.js";
import {
  SUBJECT_TYPES, SUBJECT_STATUS, SUBJECT_QUESTIONS, SUBJECTS_CONTRACT_VERSION,
  parseSubject, subject, walletSubject, resolveSubject, checkModelSubject, validatePayload,
  withhold, lookThrough, sameSubject,
  SUBJECT_TYPE_ALIASES, NON_SUBJECT_KEYS, BINDING, SCHEMA_RULE, SUBJECT_INVENTORY,
  canonicalSubjectType, protocolSubjectForSlug, renderSubjectTables, bindingProblems,
} from "../worker/lib/subject.js";
import { QUANTITIES, QUANTITY_KEYS, SUBJECT_TYPES as QUANTITY_SUBJECT_TYPES } from "../worker/lib/quantity.js";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { planSeed, applySeed } from "../worker/lib/registry-seed.js";

const DOC = "docs/data-contracts/subjects.md";
const blockRe = (name) => new RegExp(`(<!-- BEGIN GENERATED: ${name} -->\\n)([\\s\\S]*?)(<!-- END GENERATED: ${name} -->)`);
if (process.argv.includes("--write")) {
  const blocks = renderSubjectTables();
  writeFileSync(DOC, Object.entries(blocks).reduce((t, [n, md]) => t.replace(blockRe(n), (_, a, __, c) => a + md + "\n" + c), readFileSync(DOC, "utf8")));
  console.log(`wrote ${DOC}`);
}

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const WALLET = "0x00000000000000000000000000000000000001A6";

(async () => {
  // ---- types and parsing ----------------------------------------------------
  check("subject types are the seven named in the contract (entity canonical since 1.1.0)",
    SUBJECT_TYPES.join() === "wallet,asset,deployment,protocol,nft_collection,entity,portfolio", SUBJECT_TYPES);
  check("every subject type states its question, unit and direction",
    SUBJECT_TYPES.every((t) => SUBJECT_QUESTIONS[t]?.question && SUBJECT_QUESTIONS[t].unit && SUBJECT_QUESTIONS[t].direction));
  const four = ["wallet", "asset", "protocol", "portfolio"];
  const measures = four.map((t) => SUBJECT_QUESTIONS[t].measure);
  check("wallet, asset, protocol and portfolio are four different measures", new Set(measures).size === 4, measures);
  check("…and each of the four is never compared with the other three",
    four.every((t) => four.filter((o) => o !== t).every((o) => SUBJECT_QUESTIONS[t].never_compare_with.includes(o))));

  // ---- vocabulary (1.1.0) ---------------------------------------------------
  const ent = mintId("entity");
  const viaAlias = parseSubject({ subject_type: "issuer", subject_id: ent });
  check("issuer is a deprecated alias: parsed as entity, reported as normalized",
    viaAlias.status === "valid" && viaAlias.subject.subject_type === "entity" && viaAlias.normalized_from === "issuer", viaAlias);
  check("entity parses directly with no normalization note",
    (() => { const p = parseSubject({ subject_type: "entity", subject_id: ent }); return p.status === "valid" && !("normalized_from" in p); })());
  check("aliases point at canonical types only", Object.values(SUBJECT_TYPE_ALIASES).every((t) => SUBJECT_TYPES.includes(t))
    && Object.keys(SUBJECT_TYPE_ALIASES).every((a) => !SUBJECT_TYPES.includes(a)));
  check("fx_pair is a documented non-subject key and never parses as a subject",
    "fx_pair" in NON_SUBJECT_KEYS && parseSubject({ subject_type: "fx_pair", subject_id: "EUR/USD" }).status === "unknown-type"
    && canonicalSubjectType("fx_pair") === null);
  const v1Schema = JSON.parse(readFileSync("docs/data-contracts/schemas/read-api-v1.schema.json", "utf8"));
  const v1Enum = v1Schema.$defs.subject.properties.subject_type.enum;
  check("every subject_type in the /api/v1 schema enum is a canonical subject type", v1Enum.every((t) => SUBJECT_TYPES.includes(t)), v1Enum);
  const v1Ids = { asset: mintId("asset"), nft_collection: mintId("collection"), entity: ent, protocol: mintId("protocol"), deployment: mintId("deployment") };
  check("every /api/v1 schema enum value parses with a registry id of its kind",
    v1Enum.every((t) => parseSubject({ subject_type: t, subject_id: v1Ids[t] }).status === "valid"), v1Enum.map((t) => [t, parseSubject({ subject_type: t, subject_id: v1Ids[t] }).status]));

  // ---- binding to the quantity contract (#174) -------------------------------
  check("quantity.js SUBJECT_TYPES mirrors this library exactly", JSON.stringify(QUANTITY_SUBJECT_TYPES) === JSON.stringify(SUBJECT_TYPES));
  check("bindingProblems() is empty", bindingProblems().length === 0, bindingProblems());
  check("every SUBJECT_QUESTIONS quantity is a quantity key, 'none', or null when undecided or several",
    SUBJECT_TYPES.every((t) => { const q = SUBJECT_QUESTIONS[t]; return QUANTITY_KEYS.includes(q.quantity) || q.quantity === "none" || (q.quantity === null && [BINDING.pending, BINDING.separate].includes(q.binding)); }));
  check("every QUANTITIES subject type is a subject type here",
    QUANTITY_KEYS.every((k) => QUANTITIES[k].subject_types.every((s) => SUBJECT_TYPES.includes(s))));
  check("the protocol and portfolio bindings carry their dated owner decision, and nothing is pending",
    SUBJECT_QUESTIONS.protocol.binding === BINDING.legacy && SUBJECT_QUESTIONS.portfolio.binding === BINDING.separate
    && ["protocol", "portfolio"].every((t) => /^Owner decision 2026-12-22/.test(SUBJECT_QUESTIONS[t].decided))
    && SUBJECT_TYPES.every((t) => SUBJECT_QUESTIONS[t].binding !== BINDING.pending));
  check("a portfolio's total value and aggregate risk are two values with different quantities",
    SUBJECT_QUESTIONS.portfolio.values.map((v) => v.quantity).join() === "market_size,risk_severity" && SUBJECT_QUESTIONS.portfolio.quantity === null);
  check("the protocol number keeps its legacy scale and non-conforming direction",
    SUBJECT_QUESTIONS.protocol.legacy?.direction === "higher_is_safer" && SUBJECT_QUESTIONS.protocol.legacy.conforms === false
    && /legacy/.test(SUBJECT_QUESTIONS.protocol.unit) && /non-conforming/.test(SUBJECT_QUESTIONS.protocol.direction));
  check("every registered legacy model family is listed under each subject type it accepts",
    LEGACY_MODELS.every((m) => m.subject_types.every((t) => SUBJECT_QUESTIONS[t].model_families.includes(m.family.family_id))),
    LEGACY_MODELS.map((m) => [m.family.family_id, m.subject_types]));
  check("wallet address normalizes to lower case", walletSubject(WALLET).subject_id === WALLET.toLowerCase());

  const asset = mintId("asset"), dep1 = mintId("deployment"), dep2 = mintId("deployment"), prot = mintId("protocol");

  // ---- the five invalid cases ----------------------------------------------
  const v1 = validatePayload({ score: 700 });
  check("invalid 1: payload missing subject fails validation", !v1.ok && v1.status === SUBJECT_STATUS.missing, v1);
  const m = checkModelSubject({ id: "wallet-credit@1", accepts: ["wallet"] }, { subject_type: "asset", subject_id: asset });
  const out = m.status === SUBJECT_STATUS.mismatched ? withhold({ subject: m.subject, value: 712 }, m.status) : null;
  check("invalid 2: wallet model on an asset subject → mismatched and no number",
    m.status === "mismatched" && out.value === null && out.reason === "subject-mismatched", { m, out });
  check("invalid 3: unknown subject type", parseSubject({ subject_type: "token", subject_id: asset }).status === "unknown-type");
  check("invalid 4: id of the wrong kind for the type (deployment id as asset)",
    parseSubject({ subject_type: "asset", subject_id: dep1 }).status === "malformed");
  const lookup = async (s) => (s.subject_id === asset ? "tombstoned" : "not-found");
  const t = await resolveSubject({ subject_type: "asset", subject_id: asset }, lookup);
  const u = await resolveSubject({ subject_type: "protocol", subject_id: prot }, lookup);
  check("invalid 5: tombstoned and unresolved registry ids are reported, not published",
    t.status === "tombstoned" && u.status === "unresolved-id", { t, u });
  check("wallets need no registry lookup", (await resolveSubject(walletSubject(WALLET), lookup)).status === "valid");
  check("a ticker or slug is never a subject id",
    ["USDC", "aave-v3", "ethereum:0xabc"].every((x) => parseSubject({ subject_type: "asset", subject_id: x }).status === "malformed"));

  // ---- issue fixtures --------------------------------------------------------
  // RWA page: the user's held asset vs a market row.
  const held = walletSubject(WALLET);
  const marketRow = subject("asset", asset);
  check("RWA page: wallet-held view and market row are two different subject references",
    !sameSubject(held, marketRow) && held.subject_type !== marketRow.subject_type);
  const govToken = subject("asset", mintId("asset"));
  const protocol = subject("protocol", prot);
  check("a protocol and its governance token have different subject types and ids",
    protocol.subject_type === "protocol" && govToken.subject_type === "asset" && protocol.subject_id !== govToken.subject_id);
  const lt = lookThrough([
    { asset_id: asset, deployment_id: dep1, amount: "100" },
    { asset_id: asset, deployment_id: dep2, amount: "250" },
  ]);
  check("portfolio: same asset on two chains → one asset subject with two deployment legs",
    lt.length === 1 && lt[0].subject.subject_id === asset && lt[0].legs.length === 2
    && lt[0].legs.every((l) => l.subject.subject_type === "deployment"), lt);
  check("portfolio ids have their own shape and are never wallets",
    parseSubject({ subject_type: "portfolio", subject_id: "pfo_" + "0".repeat(26) }).status === "valid"
    && parseSubject({ subject_type: "portfolio", subject_id: WALLET }).status === "malformed");

  // ---- legacy endpoint: additive subject ---------------------------------------
  globalThis.fetch = async () => new Response("{}", { headers: { "content-type": "application/json" } });
  const ORIGIN = "https://defiscoring.com";
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub", ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
  const res = await worker.fetch(new Request(`${ORIGIN}/api/wallet-score?wallet=${WALLET}`, { headers: { origin: ORIGIN } }), env, { waitUntil() {} });
  const body = await res.json();
  check("/api/wallet-score carries subject {wallet, address}",
    res.status === 200 && sameSubject(body.subject, walletSubject(WALLET)), { status: res.status, subject: body.subject });
  check("/api/wallet-score keeps its existing fields",
    ["success", "score", "pillars", "scoring_currency"].every((k) => k in body), Object.keys(body));
  check("/api/wallet-score payload validates", validatePayload(body).ok);

  // ---- schema rule: score/rank tables carry subject columns -------------------
  // Tables are selected by name AND by score-like column. The exceptions
  // (grandfathered legacy tables, batch headers, non-score look-alike columns)
  // are SCHEMA_RULE in the library and are rendered into the contract.
  const db = new D1("./migrations").db;
  const allTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  const colsOf = (n) => db.prepare(`PRAGMA table_info(${n})`).all().map((c) => c.name);
  const NAME_RE = /(score|rank|rating|cap_obs|fdv_obs|tvl_obs|^risk_snapshots$|^risk_snapshot_items$)/;
  const COL_RE = /(score|severity|^rank$|cap_value|tvl_usd|market_cap|confidence)/;
  const selected = allTables.filter((n) => NAME_RE.test(n) || colsOf(n).some((c) => COL_RE.test(c)));
  check("the selector finds the known score tables by name or column",
    ["health_scores", "rank_snapshot_rows", "dimension_values", "model_evaluations", "risk_overrides", "tvl_observations", "intel_events", "risk_snapshots"].every((n) => selected.includes(n)), selected);
  for (const [t] of Object.entries(SCHEMA_RULE.grandfathered)) {
    check(`grandfathered ${t} exists and is in the contract inventory`, allTables.includes(t) && SUBJECT_INVENTORY.some((r) => r.producer.includes("`" + t + "`")));
  }
  for (const [t] of Object.entries(SCHEMA_RULE.not_scores)) check(`not-a-score exception ${t} exists`, allTables.includes(t));
  const scoreTables = selected.filter((n) => !(n in SCHEMA_RULE.grandfathered) && !(n in SCHEMA_RULE.not_scores));
  for (const [header, child] of Object.entries(SCHEMA_RULE.headers)) {
    const cols = colsOf(child);
    check(`header ${header}: its per-subject table ${child} carries subject_type and subject_id`, allTables.includes(header) && cols.includes("subject_type") && cols.includes("subject_id"), cols);
    if (scoreTables.includes(header)) scoreTables.splice(scoreTables.indexOf(header), 1);
  }
  const lacking = scoreTables.filter((n) => { const cols = colsOf(n); return !(cols.includes("subject_type") && cols.includes("subject_id")); });
  check("no score, severity, rank, capitalization or confidence table lacks subject_type and subject_id", lacking.length === 0, lacking);
  // Every subject_type CHECK constraint in migrations uses canonical types or a documented non-subject key.
  const migSql = readdirSync("./migrations").filter((f) => f.endsWith(".sql")).map((f) => readFileSync(`./migrations/${f}`, "utf8")).join("\n");
  const checkVals = [];
  for (const m of migSql.matchAll(/CHECK\s*\(([^\n]*subject_type[^\n]*)\)/g)) {
    for (const q of m[1].matchAll(/subject_type\s*(?:=\s*'([a-z_]+)'|IN\s*\(([^)]*)\))/g)) {
      if (q[1]) checkVals.push(q[1]);
      if (q[2]) for (const v of q[2].matchAll(/'([a-z_]+)'/g)) checkVals.push(v[1]);
    }
  }
  check("migrations have subject_type CHECK constraints to inspect", checkVals.length >= 3, checkVals);
  check("every subject_type value in a migration CHECK is a canonical type or a non-subject key",
    checkVals.every((v) => SUBJECT_TYPES.includes(v) || v in NON_SUBJECT_KEYS), [...new Set(checkVals)]);

  // ---- protocol subject for the legacy slug endpoint ---------------------------
  const rdb = new D1("./migrations");
  const plan = planSeed({ protocols: [{ slug: "synthetic-lend", name: "Synthetic Lend", category: "Lending", contracts: [] }] });
  await applySeed(rdb, plan, { at: 1767225600000, sourceCommit: "fixture" });
  const ps = await protocolSubjectForSlug(rdb, "synthetic-lend");
  check("protocolSubjectForSlug: a mapped slug → its prt_ protocol subject", ps && ps.subject_type === "protocol" && parseSubject(ps).status === "valid", ps);
  check("protocolSubjectForSlug: an unmapped slug → null (no guess)", (await protocolSubjectForSlug(rdb, "not-a-mapped-slug")) === null);
  check("protocolSubjectForSlug: a malformed slug or no db → null",
    (await protocolSubjectForSlug(rdb, "Bad Slug!")) === null && (await protocolSubjectForSlug(null, "synthetic-lend")) === null);
  check("protocolSubjectForSlug: a contract-style key is never read as a protocol",
    (await protocolSubjectForSlug(rdb, "ethereum:0x" + "1".repeat(40))) === null);

  // ---- contract document --------------------------------------------------------
  const doc = readFileSync(DOC, "utf8");
  check("contract version matches the library", doc.includes(`Version: ${SUBJECTS_CONTRACT_VERSION}`));
  check("contract History has a line for the current version", doc.includes(`- ${SUBJECTS_CONTRACT_VERSION}:`));
  check("contract tabulates every subject type", SUBJECT_TYPES.every((t) => doc.includes(`| \`${t}\``)));
  const PRODUCERS = ["migrations/0001_init.sql", "/api/score/{slug}", "assets/js/rwa-asset-score.js", "migrations/0007_alerts.sql",
    "migrations/0002_watchlists.sql", "/api/wallet-score", "POST /api/health-score", "/api/health-score/{wallet}/history",
    "/api/score-explanation", "/badge/{wallet}", "/card/{wallet}", "POST /api/intel/event", "intel_daily_aggregates",
    "rank_snapshot_rows", "cap_observations", "fdv_observations", "tvl_observations", "worker/handlers/v1/assets.js",
    "fx_observations", "model_evaluations", "dimension_values", "risk_snapshot_items", "risk_overrides", "correction_requests",
    "worker/lib/class-nft.js", "worker/lib/portfolio-analysis.js"];
  check("contract inventory names every current score producer", PRODUCERS.every((x) => doc.includes(x)), PRODUCERS.filter((x) => !doc.includes(x)));
  for (const [name, md] of Object.entries(renderSubjectTables())) {
    const m = doc.match(blockRe(name));
    check(`${DOC} block "${name}" equals the rendered table (run \`node test/subject.mjs --write\`)`, m && m[2] === md + "\n");
  }
  check("contract records the dated owner decisions", /### Owner decisions/.test(doc) && !/Pending owner decisions/.test(doc) && doc.includes("22 December 2026") && doc.includes("`higher_is_safer`"));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
