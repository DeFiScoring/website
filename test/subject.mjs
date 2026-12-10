// Subject references (#156): worker/lib/subject.js, docs/data-contracts/subjects.md.
// Synthetic only.
import { readFileSync, readdirSync } from "node:fs";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { mintId } from "../worker/lib/ids.js";
import {
  SUBJECT_TYPES, SUBJECT_STATUS, SUBJECT_QUESTIONS, SUBJECTS_CONTRACT_VERSION,
  parseSubject, subject, walletSubject, resolveSubject, checkModelSubject, validatePayload,
  withhold, lookThrough, sameSubject,
} from "../worker/lib/subject.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const WALLET = "0x00000000000000000000000000000000000001A6";

(async () => {
  // ---- types and parsing ----------------------------------------------------
  check("subject types are the seven named in the contract",
    SUBJECT_TYPES.join() === "wallet,asset,deployment,protocol,nft_collection,issuer,portfolio", SUBJECT_TYPES);
  check("every subject type states its question, unit and direction",
    SUBJECT_TYPES.every((t) => SUBJECT_QUESTIONS[t]?.question && SUBJECT_QUESTIONS[t].unit && SUBJECT_QUESTIONS[t].direction));
  const four = ["wallet", "asset", "protocol", "portfolio"].map((t) => SUBJECT_QUESTIONS[t].quantity);
  check("wallet, asset, protocol and portfolio are four different quantities", new Set(four).size === 4, four);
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
  // Applies to tables added from here on by #111/#112. The legacy wallet-keyed
  // health_scores table is grandfathered and listed in the contract inventory.
  const db = new D1("./migrations").db;
  const GRANDFATHERED = new Set(["health_scores"]);
  // Header tables hold one row per batch (e.g. a snapshot per cohort); their
  // per-subject values live in the named child table, which must carry the
  // subject columns itself.
  const HEADERS = { rank_snapshots: "rank_snapshot_rows" };
  const scoreTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
    .filter((n) => /(score|rank|cap_obs|rating)/.test(n) && !GRANDFATHERED.has(n));
  for (const [header, child] of Object.entries(HEADERS)) {
    if (!scoreTables.includes(header)) continue;
    const cols = db.prepare(`PRAGMA table_info(${child})`).all().map((c) => c.name);
    check(`header ${header}: its per-subject table ${child} carries subject_type and subject_id`, cols.includes("subject_type") && cols.includes("subject_id"), cols);
    scoreTables.splice(scoreTables.indexOf(header), 1);
  }
  const lacking = scoreTables.filter((n) => {
    const cols = db.prepare(`PRAGMA table_info(${n})`).all().map((c) => c.name);
    return !(cols.includes("subject_type") && cols.includes("subject_id"));
  });
  check("no new score/rank table lacks subject_type and subject_id", lacking.length === 0, lacking);

  // ---- contract document --------------------------------------------------------
  const doc = readFileSync("docs/data-contracts/subjects.md", "utf8");
  check("contract version matches the library", doc.includes(`Version: ${SUBJECTS_CONTRACT_VERSION}`));
  check("contract tabulates every subject type", SUBJECT_TYPES.every((t) => doc.includes(`| \`${t}\``)));
  check("contract inventory names every current score producer",
    ["migrations/0001_init.sql", "/api/score/{slug}", "assets/js/rwa-asset-score.js", "migrations/0007_alerts.sql", "migrations/0002_watchlists.sql", "/api/wallet-score"]
      .every((x) => doc.includes(x)));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
