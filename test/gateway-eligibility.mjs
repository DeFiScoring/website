// Ethereum Gateway eligibility, permitted uses and costs (#786, pilot #712).
//
//   node test/gateway-eligibility.mjs
//
// Offline. Synthetic gate records only; the committed public record holds
// statuses, never terms, figures or account identifiers.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMON_GATES, RIGHTS_GATE, USES, USE_GATES, gateStatus, quotedCost, testAccessVerdict,
  useVerdict, useVerdicts, validateEligibilityRecord,
} from "../worker/lib/gateway-eligibility.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const committed = JSON.parse(fs.readFileSync(path.join(root, "docs/decisions/gateway-eligibility.json"), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const NOW = Date.parse("2026-12-16T12:00:00Z");
const passGate = (id, over = {}) => ({ id, status: "pass", reviewer: "reviewer-a", reviewed_on: "2026-12-01", expires_on: "2027-06-01", condition: "synthetic", ...over });
const allIds = [...new Set([...COMMON_GATES, ...Object.values(RIGHTS_GATE), "test_access"])];
const record = (over = {}) => ({ schema: "gateway-eligibility/1", network: "ethereum", activation: "none", gates: allIds.map((id) => passGate(id, over[id] ?? {})) });
const without = (rec, id) => ({ ...rec, gates: rec.gates.filter((g) => g.id !== id) });

// ---- the committed public record ----
check("the committed record is valid (statuses only, activation none, every gate present)", validateEligibilityRecord(committed).length === 0, validateEligibilityRecord(committed));
check("every committed gate is unresolved with no reviewer, date or expiry (nothing approved by silence)",
  committed.gates.every((g) => g.status === "unresolved" && g.reviewer === null && g.reviewed_on === null && g.expires_on === null));
check("no committed use is permitted", Object.values(useVerdicts(committed, NOW)).every((v) => !v.permitted && v.verdict === "unresolved"));
check("committed test access is not granted", !testAccessVerdict(committed, NOW).permitted);
check("the committed record has no quote, so cost is unknown, not zero", committed.quote === null && quotedCost(committed.quote).status === "unknown" && quotedCost(committed.quote).amount === null);
check("the committed record holds no amount, currency figure, account id or URL",
  !/(\d+\.\d{2}|usd|eur|account[_-]?id|https?:\/\/|token|secret)/i.test(JSON.stringify(committed.gates)));

// ---- silence is never approval ----
check("an absent gate → unresolved (no_record)", gateStatus(undefined, NOW).status === "unresolved" && gateStatus(undefined, NOW).reason === "no_record");
check("pass without a reviewer → unresolved", gateStatus(passGate("x", { reviewer: null }), NOW).reason === "no_reviewer");
check("pass without a review date → unresolved", gateStatus(passGate("x", { reviewed_on: null }), NOW).reason === "no_review_date");
check("pass without an expiry → unresolved", gateStatus(passGate("x", { expires_on: null }), NOW).reason === "no_expiry");
check("an unknown status word → unresolved", gateStatus({ id: "x", status: "ok" }, NOW).reason === "status_unknown");
for (const id of ["upstream_dependencies", "rights.public_rating", "availability_sla"]) {
  const v = useVerdict(without(record(), id), "public_rating", NOW);
  check(`public rating with ${id} missing → unresolved, not permitted`, v.verdict === "unresolved" && !v.permitted, v);
}
check("no quote → cost unknown, amount null", quotedCost(undefined).status === "unknown" && quotedCost({}).status === "unknown");
check("an amount with no source or date → unknown (unsourced)", quotedCost({ amount: "0", currency: "USD" }).reason === "unsourced");
check("an amount given as a number → unknown (amount_not_exact)", quotedCost({ amount: 0, currency: "USD", quoted_by: "r", quoted_on: "2026-12-01" }).reason === "amount_not_exact");
check("zero only from an explicit, dated, sourced quote", quotedCost({ amount: "0", currency: "USD", quoted_by: "r", quoted_on: "2026-12-01" }).status === "quoted");

// ---- five distinct uses, no inheritance ----
check("the five uses are distinct and each has its own rights gate",
  USES.length === 5 && new Set(USES.map((u) => RIGHTS_GATE[u])).size === 5 && USES.every((u) => USE_GATES[u].includes(RIGHTS_GATE[u])));
check("no use lists another use's rights gate", USES.every((u) => USES.filter((o) => o !== u).every((o) => !USE_GATES[u].includes(RIGHTS_GATE[o]))));
{
  const all = useVerdicts(record(), NOW);
  check("with every gate passed and in date, all five uses are permitted", USES.every((u) => all[u].permitted), all);
  for (const u of USES) {
    const rec = record({ [RIGHTS_GATE[u]]: { status: "blocked" } });
    const v = useVerdicts(rec, NOW);
    check(`${u} rejected → only ${u} is blocked; the other four keep their own verdicts`,
      v[u].verdict === "blocked" && !v[u].permitted && USES.filter((o) => o !== u).every((o) => v[o].permitted), v);
  }
  const onlyPrivate = record(Object.fromEntries(USES.filter((u) => u !== "private_review").map((u) => [RIGHTS_GATE[u], { status: "unresolved" }])));
  const v = useVerdicts(onlyPrivate, NOW);
  check("private review permitted does not permit exported report, public rating, API or assistant",
    v.private_review.permitted && USES.filter((u) => u !== "private_review").every((u) => !v[u].permitted), v);
  check("an unknown use is refused, not mapped to a neighbour", useVerdict(record(), "public_ratings", NOW).reason === "unknown_use" && !useVerdict(record(), "public_ratings", NOW).permitted);
  check("private review does not need the SLA gate; every external use does",
    !USE_GATES.private_review.includes("availability_sla") && USES.filter((u) => u !== "private_review").every((u) => USE_GATES[u].includes("availability_sla")));
}

// ---- reviewer, expiry, lapse ----
{
  const lapsed = record({ grant_terms: { expires_on: "2026-12-10" } });
  const v = useVerdicts(lapsed, NOW);
  check("a lapsed grant gate → blocked (restrictive), for every commercial use", USES.every((u) => v[u].verdict === "blocked"), v);
  check("lapse reason is recorded per gate", v.public_rating.gates.find((g) => g.id === "grant_terms").reason === "lapsed");
  check("expiry at the very start of its day counts as lapsed", gateStatus(passGate("x", { expires_on: "2026-12-16" }), Date.parse("2026-12-16T00:00:00Z")).status === "blocked");
  check("a review dated in the future → unresolved", gateStatus(passGate("x", { reviewed_on: "2026-12-20" }), NOW).reason === "review_in_future");
  const before = useVerdict(record({ rights_unused: {} }), "institutional_api", Date.parse("2027-05-31T00:00:00Z"));
  const after = useVerdict(record(), "institutional_api", Date.parse("2027-06-02T00:00:00Z"));
  check("the same record passes before expiry and is blocked after it", before.permitted && after.verdict === "blocked");
}

// ---- test access separate from commercial release ----
{
  const testOnly = record(Object.fromEntries(allIds.filter((id) => !["test_access", "account_region_eligibility"].includes(id)).map((id) => [id, { status: "unresolved" }])));
  const t = testAccessVerdict(testOnly, NOW);
  check("test access can pass while every commercial gate is unresolved", t.permitted && t.commercial_release === false, t);
  check("passing test access permits no commercial use", Object.values(useVerdicts(testOnly, NOW)).every((v) => !v.permitted));
  check("test access is not a gate of any commercial use", USES.every((u) => !USE_GATES[u].includes("test_access")));
  const noTest = record({ test_access: { status: "blocked" } });
  check("blocked test access does not block commercial uses that passed their own gates", !testAccessVerdict(noTest, NOW).permitted && useVerdict(noTest, "public_rating", NOW).permitted);
}

// ---- the public record cannot carry private terms ----
{
  const leaky = structuredClone(committed);
  leaky.gates[0].grant_balance = "12000";
  check("a gate with a private field (grant balance) → private_field", validateEligibilityRecord(leaky).some((x) => x.startsWith("private_field:")));
  const quoted = { ...structuredClone(committed), quote: { amount: "250", currency: "USD", quoted_by: "vendor", quoted_on: "2026-12-01" } };
  check("a published quote → quote_published", validateEligibilityRecord(quoted).includes("quote_published"));
  const active = { ...structuredClone(committed), activation: "requested" };
  check("anything but activation: none → activation_not_none (no purchase or activation)", validateEligibilityRecord(active).includes("activation_not_none"));
  const missing = { ...structuredClone(committed), gates: committed.gates.filter((g) => g.id !== "rights.connected_assistant") };
  check("a record missing a use's rights gate → missing", validateEligibilityRecord(missing).includes("missing:rights.connected_assistant"));
  const src = fs.readFileSync(path.join(root, "worker/lib/gateway-eligibility.js"), "utf8");
  check("the module makes no request (no fetch, no import)", !/\bfetch\s*\(|^import /m.test(src));
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
