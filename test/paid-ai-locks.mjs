// Nobody can be charged for AI until the owner approves provider terms, rates and a paid trial (#857, #858, #860).
// Each lock is checked on its own, so removing one by accident fails here even while the others hold.
// node test/paid-ai-locks.mjs
import fs from "node:fs";
import path from "node:path";
import * as P from "../worker/lib/usage-pricebook.js";
import { API_VARIANT, AGREEMENT_STATUS, runAttempt } from "../worker/lib/ai-adapter.js";
import { PayerLedger } from "../worker/lib/usage-ledger.js";
import { buildStatement, collect, topUp } from "../worker/lib/usage-statement.js";
import { decide, ACCOUNT_KINDS } from "../worker/lib/plan-rights.js";
import { TIERS, getSubscription } from "../worker/lib/tiers.js";
import { PayerLedgerDO } from "../worker/do/payer-ledger-do.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  → " + JSON.stringify(d, (_, v) => (typeof v === "bigint" ? String(v) : v))}`); };
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(m?js|cjs)$/.test(e.name) ? [path.join(dir, e.name)] : []);
const source = [...walk("worker"), ...walk("assets/js")].map((f) => [f, fs.readFileSync(f, "utf8")]);

console.log("lock 1: the site's own Worker cannot reach the paid path");
{
  const config = fs.readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  const configs = fs.readdirSync(".").filter((f) => /^wrangler.*\.(jsonc?|toml)$/.test(f)).filter((f) => /PAYER_LEDGER|PayerLedgerDO/.test(fs.readFileSync(f, "utf8").replace(/^\s*\/\/.*$/gm, "")));
  check("no configuration binds the payer ledger, and the site's binds no paid AI", configs.length === 0 && !/ANALYSIS_AI|ANALYSIS_WORKFLOW|ANALYSIS_CONTEXT/.test(config), configs);
  const seen = new Set(), entry = path.resolve("worker/index.js"), queue = [entry];
  while (queue.length) {
    const f = queue.pop(); if (seen.has(f)) continue; seen.add(f);
    for (const m of fs.readFileSync(f, "utf8").matchAll(/(?:from\s*|import\s*\(?\s*)["'](\.[^"']+)["']/g)) { const t = path.resolve(path.dirname(f), m[1]); if (fs.existsSync(t) && /\.m?js$/.test(t)) queue.push(t); }
  }
  const reach = [...seen].map((f) => path.relative(".", f)).filter((f) => /payer-ledger|usage-ledger|agent-workflow|analysis-workflow|ai-adapter/.test(f));
  check("nothing the site's Worker loads contains the ledger, the paid workflow or the model adapter", seen.size > 50 && reach.length === 0, { files: seen.size, reach });
}

console.log("lock 2: no route is qualified, so perfect usage is worth nothing");
const models = Object.keys(P.PRICE_BOOK.models);
const perfect = async (model) => (await runAttempt({ run: async () => ({ usage: { prompt_tokens: 2000, completion_tokens: 350 }, choices: [{ finish_reason: "stop", message: { content: "{}" } }] }) },
  { model, messages: [{ role: "user", content: "x" }], max_tokens: 500, request_id: `r-${model}` })).receipt;
{
  const priced = await Promise.all(models.map(async (m) => P.priceRun([await perfect(m)])));
  check("a complete receipt with real counters is not billable on any shipped model", models.length === 2 && priced.every((p) => p.nano === 0n && p.lines[0].reason === "route not qualified for billing"), priced);
  check("the rates are marked synthetic and no customer tariff is agreed", /^synthetic-/.test(P.PRICE_BOOK.revision) && models.every((m) => P.PRICE_BOOK.models[m].qualified === false) && AGREEMENT_STATUS === "none", AGREEMENT_STATUS);
  const almost = ["true", 1, "yes", {}, undefined].map((qualified) => ({ ...P.PRICE_BOOK, models: { [models[0]]: { ...P.PRICE_BOOK.models[models[0]], qualified } } }));
  const r = await perfect(models[0]);
  check("only the literal true would qualify a route", almost.every((b) => P.priceRun([r], b).nano === 0n) && [1, "true", {}].every((v) => P.priceRun([r], P.PRICE_BOOK, { qualified_override: v }).nano === 0n), null);
  const direct = P.priceRun([{ ...r, api_variant: "rest:/run" }], { ...P.PRICE_BOOK, models: { [models[0]]: { ...P.PRICE_BOOK.models[models[0]], qualified: true } } });
  check("a qualified model reached another way is still not billable", API_VARIANT === P.WORKERS_AI_VARIANT && direct.nano === 0n, direct);
}

console.log("lock 3: the test-only override is not used by the product");
{
  const uses = source.flatMap(([f, s]) => s.split("\n").filter((l) => /qualified_override\s*[:=]\s*true\b|qualified\s*:\s*true\b/.test(l) && !/^\s*(\/\/|\*)/.test(l)).map((l) => `${f}: ${l.trim()}`));
  check("no product file qualifies a route or passes the override", uses.length === 0, uses);
}

console.log("lock 4: a run needs a paid plan now, the switch, the member's opt-in and a hold");
{
  const open = { flag: true, hosted_opt_in: true, reservation_ok: true };
  const each = Object.keys(open).map((k) => ACCOUNT_KINDS.map((a) => decide(a, "hosted_specialist_run", { ...open, [k]: undefined }).allowed));
  check("without any one of them no kind of account is allowed", each.flat().every((x) => x === false), each);
  check("an expired or restricted account is refused with all three", ["expired", "restricted", "unknown"].every((k) => !decide(k, "hosted_specialist_run", open).allowed), null);
  // The last instant of a paid period is already outside it, for the member's plan and for the ledger's own record.
  const end = Date.parse("2026-12-31T00:00:00Z"), realNow = Date.now, sql = { exec: () => ({ toArray: () => [] }) };
  const ledger = new PayerLedgerDO({ storage: { sql, transactionSync: (f) => f() } }, {});
  ledger.hostedRecord = () => ({ account_kind: "pro", plan_ends_at: end, version: 1 });
  const at = async (ms, row) => { Date.now = () => ms; try { return [(await getSubscription({ HEALTH_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ tier: "pro", current_period_end: end, ...row }) }) }) } }, "u")).tier, ledger.readHostedAuthority({ member_id: "m", book_id: "b" }).account_kind].join(); } finally { Date.now = realNow; } };
  const rows = [{ status: "active", cancel_at_period_end: 1 }, { status: "past_due", cancel_at_period_end: 0 }];
  const edge = [];
  for (const r of rows) for (const ms of [end - 1, end, end + 1]) edge.push(await at(ms, r));
  check("a plan that is ending is paid one millisecond before the end and over at the end", edge.join(" ") === "pro,pro free,expired free,expired pro,pro free,expired free,expired", edge);
  const limits = Object.fromEntries(Object.entries(TIERS).map(([k, t]) => [k, Object.keys(t.limits).filter((l) => /token|hosted|specialist|nano/.test(l))]));
  check("no plan includes hosted AI or a token balance", Object.values(limits).every((l) => l.length === 0), limits);
}

console.log("lock 5: settling shipped prices captures nothing, and nothing can be collected");
{
  const now = Date.parse("2026-12-25T12:00:00Z"), rev = P.PRICE_BOOK.revision;
  const L = new PayerLedger({ payer_id: "p", period: "2026-12", policy_version: "v1", caps: { payer: 10n ** 9n, members: { m: 10n ** 9n }, books: { b: 10n ** 9n } } },
    { readHostedAuthority: () => ({ account_kind: "pro", policy_version: "v1", flag: true, hosted_opt_in: true, version: 1 }) });
  const scope = { member_id: "m", book_id: "b", policy_version: "v1", membership_version: 1, current_membership_version: 1, plan_hash: "h", period: "2026-12", tariff_revision: "t", rate_revision: rev, max_nano: 10n ** 7n, quote_expires_at: now + 1000,
    acceptance: { kind: "quote", member_id: "m", max_nano: String(10n ** 7n), rate_revision: rev, accepted_at: now, expires_at: now + 1000 } };
  scope.entitlement_ref = L.hostedEntitlement(scope).entitlement_ref;
  const held = L.reserve({ key: "k", scope, now }); L.allocate("k", [{ task: "a", max_nano: 10n ** 7n }]); L.dispatch("k", now);
  const receipt = await perfect(models[0]), priced = P.priceRun([receipt]);
  const s = L.settle("k", { nano: priced.nano, rate_revision: rev, attempts: [receipt], accepted_digest: "d", delivered: true, callback_id: "c" }, now);
  check("a delivered, accepted run settles at zero and gives the whole hold back", held.ok && s.ok && s.charged_nano === 0n && s.released_nano === 10n ** 7n && L.reconcile().ok && L.statement().total_usd === "0.00", { held, s });
  const st = buildStatement(L, { viewer: { payer_id: "p", role: "payer_owner" }, subscription: { plan: "pro" }, api_quota: {} });
  check("collection and top-up always refuse, and the statement says so", !collect().ok && !topUp().ok && /disabled/.test(JSON.stringify(st)), st);
  const stripe = source.filter(([f, t]) => /usage_records|billing\/meter|meter_events|usage_type/.test(t)).map(([f]) => f);
  check("no code reports usage to the payment provider", stripe.length === 0, stripe);
}
console.log(`\npaid-ai-locks: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
