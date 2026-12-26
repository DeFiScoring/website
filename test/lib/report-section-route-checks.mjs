// POST /api/v1/report-sections (#783, #784) through the /api/v1 dispatcher: access, input refusals, figures, retry,
// correction and the shared report export. Synthetic figures only. Called by test/risk-pro-report-sections.mjs.
import { D1 } from "../d1.mjs";
import { handleV1 } from "../../worker/handlers/v1/index.js";
import { handleReportsV2 } from "../../worker/handlers/reports-v2.js";
import { SECTION_LIMITS } from "../../worker/handlers/report-sections.js";
import { createSession, signSessionToken } from "../../worker/lib/auth.js";
import { treasuryAttachment, performanceAttachment } from "../../assets/js/pro/risk-sections.js";
import { parseCSV } from "../../assets/js/pro/export.js";

export async function reportSectionRouteChecks(check) {
  const db = new D1("./migrations"), T = Date.parse("2026-12-10T12:00:00Z"), DAY = 864e5;
  const sql = [];
  const spy = new Proxy(db, { get(t, p) { if (p === "prepare") return (q) => { sql.push(q); return t.prepare(q); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
  const env = { HEALTH_DB: spy, SESSION_HMAC_KEY: "k", REPORT_SECTIONS_ENABLED: "true", PRO_REPORT_FLAGS: '{"pro_reports":true}' };
  const cookies = {};
  const plans = { pro: ["pro", "active", null, 0], free: null, canceled: ["pro", "canceled", null, 0], ended: ["pro", "active", Date.now() - DAY, 1], unpaid: ["pro", "past_due", Date.now() - DAY, 0] };
  for (const [uid, p] of Object.entries(plans)) {
    db.db.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)").run(uid, T, T);
    if (p) db.db.prepare("INSERT INTO subscriptions (user_id, tier, status, current_period_end, cancel_at_period_end, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run(uid, ...p, T, T);
    const s = await createSession(env, { userId: uid, walletAddress: null, request: new Request("https://x.test/") });
    cookies[uid] = "ds_session=" + signSessionToken(s.id, "k");
  }
  const call = async (uid, body, { q = "", e = env, method = "POST" } = {}) => {
    const res = await handleV1(new Request("https://x.test/api/v1/report-sections" + q, { method, headers: uid ? { cookie: cookies[uid] } : {}, body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined }), e, { now: () => T });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* CSV */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  const evidence = [{ id: "ev_1", as_of: "2026-12-10T09:00:00Z" }];
  const at = (d, h = 22) => `2026-12-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00Z`;
  const TRE = { kind: "treasury_schedule", as_of: at(10, 10), evidence, policy_version: "policy_1", settlement_tz: "America/New_York", currency: "USD",
    sources: [
      { id: "restricted", kind: "cash", amount: "50000", uses: ["payroll"] }, { id: "free", kind: "cash", amount: "60000" },
      { id: "receipt", kind: "receipt", amount: "30000", bank_credit_at: at(14) }, { id: "receipt_moved", kind: "receipt", amount: "30000", bank_credit_at: at(12), scenario: "moved" },
    ],
    bills: [{ id: "payroll", category: "payroll", amount: "80000", due_at: at(11) }, { id: "debt", category: "debt", amount: "60000", due_at: at(13) }] };
  const PERF = { kind: "performance_attribution", as_of: at(10, 10), evidence, window: { from: "2026-11-01", to: "2026-11-30" }, reporting_ccy: "USD", benchmark_version: null, fx_version: "fx_1",
    opening: "100", periods: [{ end_value: "120", flow_after: "900" }, { end_value: "918", flow_after: "0" }], lp: { owed: "107", collected: "60" } };
  const row = (r, id) => r.body.section.rows.find((x) => x.bill_id === id || x.line === id);

  // ── access ──
  const off = [];
  for (const v of [undefined, "", "1", "TRUE"]) off.push((await call("pro", TRE, { e: { ...env, REPORT_SECTIONS_ENABLED: v } })).status);
  check("route: off unless the variable is exactly \"true\"", off.every((s) => s === 404), off);
  check("route: no session → 401, before the body is judged", (await call(null, TRE)).status === 401 && (await call(null, "{")).status === 401);
  // The plan right is released by one switch (#1019); the capabilities route is asked with the same configuration.
  const wrongSwitch = [];
  for (const flags of [undefined, "", "{", "null", '{"pro_reports":false}', '{"pro_reports":"true"}', '{"pro_reports":1}', '{"report_issuance":true}']) {
    const e = { ...env, PRO_REPORT_FLAGS: flags };
    for (const uid of ["pro", "free"]) {
      const caps = await (await handleReportsV2(new Request("https://x.test/api/v2/reports/capabilities"), e, { session: async () => ({ user: { id: uid } }) })).json();
      for (const [q, action] of [["", "export_json"], ["?format=csv", "export_csv"]]) {
        const r = await call(uid, TRE, { q, e });
        if (r.status !== 403 || r.body?.error !== "feature_disabled" || r.body.error !== caps.denied[action] || r.body.message !== caps.messages[action] || /80000|50000|payroll|section_hash/.test(r.text)) wrongSwitch.push([flags, uid, q, r.status, r.body?.error, caps.denied[action]]);
      }
    }
  }
  check("route: with pro_reports off, no plan gets JSON or CSV, for the reason the capabilities route gives", wrongSwitch.length === 0, wrongSwitch);
  const shut = { e: { ...env, PRO_REPORT_FLAGS: undefined } };
  const over = [];
  for (const e of [shut.e, env]) for (const uid of ["canceled", "ended", "unpaid"]) {
    const caps = await (await handleReportsV2(new Request("https://x.test/api/v2/reports/capabilities"), e, { session: async () => ({ user: { id: uid } }) })).json();
    for (const [q, action] of [["", "export_json"], ["?format=csv", "export_csv"]]) {
      const r = await call(uid, TRE, { q, e });
      if (r.status !== 402 || r.body?.error !== "entitlement_expired" || caps.denied[action] !== "plan_expired") over.push([uid, q, r.status, r.body?.error, caps.denied[action]]);
    }
  }
  check("route: a cancelled, ended or unpaid plan is named as expired with the switch off and on, as in the capabilities route", over.length === 0, over);
  const first = await Promise.all([call(null, TRE, shut), call("canceled", TRE, shut), call("pro", "{", shut), call("pro", { kind: "constructor" }, shut), call("pro", { ...TRE, bills: "x" }, shut)]);
  check("route: with pro_reports off, session, ended plan and unreadable body keep their own answer, and figures are not read",
    first.map((r) => `${r.status} ${r.body.error}`).join() === `401 ${first[0].body.error},402 entitlement_expired,400 invalid_json,400 unknown_section_kind,403 feature_disabled`, first.map((r) => [r.status, r.body]));
  const free = await call("free", TRE);
  check("route: a free user gets 402 and a preview with no amount", free.status === 402 && free.body.error === "upgrade_required" && free.body.preview.export === false && !/80000|50000|payroll/.test(free.text), free.body);
  check("route: a free user cannot get the CSV either", (await call("free", TRE, { q: "?format=csv" })).status === 402 && (await call("free", PERF, { q: "?format=csv" })).status === 402);
  const ended = await Promise.all(["canceled", "ended", "unpaid"].map((u) => call(u, TRE)));
  check("route: a cancelled, ended or unpaid plan → 402, no figures", ended.every((r) => r.status === 402 && !r.body.section), ended.map((r) => r.body));
  check("route: a cancelled or unpaid plan is named as expired", ended[0].body.error === "entitlement_expired" && ended[2].body.error === "entitlement_expired");
  const broken = new Proxy(db, { get(t, p) { if (p === "prepare") return (q) => { if (/FROM subscriptions/.test(q)) throw new Error("down"); return t.prepare(q); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
  check("route: a plan that cannot be read → 503, never access", (await call("pro", TRE, { e: { ...env, HEALTH_DB: broken } })).status === 503 && (await call("pro", TRE, { e: { ...env, HEALTH_DB: undefined } })).status === 503);
  const other = await call("pro", TRE, { method: "GET" });
  check("route: only POST", other.status === 405 && other.headers.get("allow") === "POST");

  // ── figures ──
  const tre = await call("pro", TRE);
  check("route: payroll is covered, debt is short 30,000", tre.status === 200 && row(tre, "payroll").shortfall === "0" && row(tre, "debt").shortfall === "30000" && tre.body.basis === "stated_by_caller", tre.body);
  check("route: UTC and local cutoffs are on each row", row(tre, "payroll").cutoff_utc === at(11).replace("Z", ".000Z") || row(tre, "payroll").cutoff_utc === at(11), row(tre, "payroll"));
  check("route: the local cutoff is in the stated zone", row(tre, "payroll").cutoff_local === "2026-12-11 17:00 America/New_York", row(tre, "payroll"));
  const moved = await call("pro", { ...TRE, scenarios: ["moved"] });
  check("route: the scenario covers the debt, is labelled, and leaves the baseline alone", row(moved, "debt").shortfall === "0" && moved.body.section.is_scenario && row(moved, "debt").scenario === "moved" && (await call("pro", TRE)).text === tre.text);
  const perf = await call("pro", PERF);
  check("route: closing 918, investor loss 82, strategy +8%, LP 47 outstanding", row(perf, "closing").amount === "918" && row(perf, "investor_pnl").amount === "-82" && row(perf, "strategy_return_twr").amount === "2/25" && row(perf, "lp_outstanding").amount === "47" && perf.body.section.reconciles, perf.body);
  check("route: the bridge lists +20, +900 and -102", ["20", "900", "-102"].every((a) => perf.body.section.rows.some((r) => r.amount === a)));
  const gap = await call("pro", { ...PERF, periods: [{ end_value: null, flow_after: "900" }, { end_value: "918", flow_after: "0" }], rankings_suspended: ["strategy_table"] });
  check("route: a missing mark gives no closing, no result and a reason", gap.status === 200 && ["closing", "investor_pnl", "strategy_return_twr"].every((l) => row(gap, l).amount === null) && gap.body.section.withheld.includes("missing_flow_mark") && !gap.body.section.rows.some((r) => /investment/.test(r.line)), gap.body);
  check("route: a zero opening gives no return", (await call("pro", { ...PERF, opening: "0" })).body.section.withheld.includes("zero_starting_capital"));

  // ── CSV, retry, correction, shared export ──
  const csv = await call("pro", TRE, { q: "?format=csv" });
  const parsed = parseCSV(csv.text);
  check("route: the CSV holds the same rows under the same hash", csv.headers.get("x-section-hash") === tre.body.section.section_hash && JSON.stringify(parsed).includes('"30000"') && csv.text.trim().split("\n").length === 3 && /attachment/.test(csv.headers.get("content-disposition")), csv.text);
  check("route: a retry gives the same bytes", (await call("pro", TRE, { q: "?format=csv" })).text === csv.text && (await call("pro", PERF)).text === perf.text);
  const fixed = await call("pro", { ...PERF, fx_version: "fx_2", corrects: perf.body.section.section_hash });
  check("route: a revised FX rate makes a new section that names the old one", fixed.body.section.revises.section_hash === perf.body.section.section_hash && fixed.body.section.section_hash !== perf.body.section.section_hash);
  const a = treasuryAttachment(tre.body.section, { book_id: "book_sample", report_currency: "USD" }), p = performanceAttachment(perf.body.section, { book_id: "book_sample", report_currency: "USD", as_of: at(10, 10) });
  check("route: both sections are accepted by the shared report export", a.ok !== false && p.ok !== false, [a, p]);
  check("route: the performance section carries its cutoff and evidence", perf.body.section.as_of === at(10, 10) && perf.body.section.evidence_ids.join() === "ev_1");
  check("route: answers are private and never cached", [tre, csv, free].every((r) => /no-store/.test(r.headers.get("cache-control"))));
  check("route: nothing is written", !sql.some((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q) && !/sessions/i.test(q)), sql.filter((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q)));

  // ── refusals: each names the field ──
  const edit = (base, f) => { const c = structuredClone(base); f(c); return c; };
  const wrong = [
    ["bills[0].due_at", TRE, (b) => { delete b.bills[0].due_at; }], ["bills[0].due_at", TRE, (b) => { b.bills[0].due_at = "2026-12-11T22:00:00"; }], ["bills[0].due_at", TRE, (b) => { b.bills[0].due_at = "2026-02-30T22:00:00Z"; }],
    ["bills[0].amount", TRE, (b) => { b.bills[0].amount = 80000; }], ["bills[0].amount", TRE, (b) => { b.bills[0].amount = "-1"; }], ["bills[0].amount", TRE, (b) => { b.bills[0].amount = null; }], ["bills[0].amount", TRE, (b) => { b.bills[0].amount = "1/3"; }],
    ["bills[0].covered", TRE, (b) => { b.bills[0].covered = "80000"; }], ["bills[1].id", TRE, (b) => { b.bills[1].id = "payroll"; }], ["bills", TRE, (b) => { b.bills = []; }],
    ["sources[0].amount", TRE, (b) => { delete b.sources[0].amount; }], ["sources[0].amount", TRE, (b) => { b.sources[0].amount = { low: "2", high: "1" }; }], ["sources[0].fee", TRE, (b) => { b.sources[0].fee = "-5"; }],
    ["sources[0].kind", TRE, (b) => { b.sources[0].kind = "loan"; }], ["sources[1].id", TRE, (b) => { b.sources[1].id = "restricted"; }], ["sources[0].reviewed", TRE, (b) => { b.sources[0].reviewed = true; }],
    ["sources[2].bank_credit_at", TRE, (b) => { b.sources[2].bank_credit_at = "pending"; }], ["scenarios[0]", TRE, (b) => { b.scenarios = ["movd"]; }], ["settlement_tz", TRE, (b) => { b.settlement_tz = "Mars/Base"; }],
    ["shortfall", TRE, (b) => { b.shortfall = "0"; }], ["as_of", TRE, (b) => { b.as_of = at(11); }], ["evidence", TRE, (b) => { b.evidence = []; }], ["evidence[0].as_of", TRE, (b) => { b.evidence[0].as_of = at(10, 11); }],
    ["corrects", TRE, (b) => { b.corrects = "sha256:x"; }], ["bills", TRE, (b) => { b.bills = Array.from({ length: SECTION_LIMITS.bills + 1 }, (_, i) => ({ ...b.bills[0], id: "b" + i })); }],
    ["periods[0].flow_after", PERF, (b) => { delete b.periods[0].flow_after; }], ["periods[0].end_value", PERF, (b) => { delete b.periods[0].end_value; }], ["periods[0].end_value", PERF, (b) => { b.periods[0].end_value = "-5"; }],
    ["strategy_return", PERF, (b) => { b.strategy_return = "0.5"; }], ["lp.collected", PERF, (b) => { b.lp.collected = "108"; }], ["window", PERF, (b) => { b.window.to = "2026-10-01"; }], ["window.to", PERF, (b) => { b.window.to = "2026-12-31"; }],
    ["window.from", PERF, (b) => { b.window.from = "2026-11-31"; }], ["benchmark_version", PERF, (b) => { delete b.benchmark_version; }], ["fx_version", PERF, (b) => { b.fx_version = ""; }],
  ];
  const missed = [];
  for (const [field, base, f] of wrong) { const r = await call("pro", edit(base, f)); if (r.status !== 400 || r.body.field !== field) missed.push([field, r.status, r.body]); }
  check(`route: ${wrong.length} malformed requests are refused, each naming its field`, missed.length === 0, missed);
  const stale = await call("pro", { ...TRE, evidence: [{ id: "ev_old", as_of: "2026-12-08T00:00:00Z" }] });
  check("route: evidence older than a day → 409 with its id", stale.status === 409 && stale.body.stale.join() === "ev_old", stale.body);
  const odd = await Promise.all([call("pro", "{"), call("pro", "[]"), call("pro", { kind: "constructor" }), call("pro", TRE, { q: "?format=pdf" }), call("pro", `{"kind":"${"x".repeat(SECTION_LIMITS.body)}"}`)]);
  check("route: not JSON, a list, an unknown kind or format, and an oversized body are refused", odd.map((r) => r.status).join() === "400,400,400,400,413", odd.map((r) => [r.status, r.body]));

  // ── the largest request allowed ──
  const n = SECTION_LIMITS.bills, big = { ...TRE, sources: Array.from({ length: SECTION_LIMITS.sources }, (_, i) => ({ id: "s" + i, kind: "cash", amount: `${1000 + i}.${"3".repeat(18)}`, resource_id: "r" + (i % 7) })), bills: Array.from({ length: n }, (_, i) => ({ id: "b" + i, category: "ops", amount: `${900 + i}.${"7".repeat(18)}`, due_at: at(11 + (i % 9)) })) };
  // One claim behind each facility, sources with different fees and no shared cap: the most separate routes.
  const wide = { ...big, sources: big.sources.map((s, i) => (i % 2 ? { id: s.id, kind: "facility", limit: null, secured_by: ["s" + (i - 1)], available_at: at(10, 1) } : { id: s.id, kind: "claim", reviewed: true, amount: s.amount, fee: `0.${"1".repeat(17)}${i % 9 + 1}`, available_at: at(10, 1) })) };
  let t0 = performance.now(); const r1 = await call("pro", big), r3 = await call("pro", wide); const treMs = performance.now() - t0;
  t0 = performance.now(); const r2 = await call("pro", { ...PERF, periods: Array.from({ length: SECTION_LIMITS.periods }, (_, i) => ({ end_value: `${10 ** 15 + i}.${"3".repeat(17)}1`, flow_after: "1.000000000000000007" })) }); const perfMs = performance.now() - t0;
  check("route: the largest requests are answered, exactly and in a bounded time", r1.status === 200 && r3.status === 200 && r1.body.section.rows.length === n && r2.status === 200 && r2.body.section.reconciles && treMs < 5000 && perfMs < 5000, { treMs, perfMs, wide: [r3.status, r3.body?.error, r3.body?.field] });
  console.log(`two largest treasury requests ${treMs.toFixed(0)} ms, largest performance request ${perfMs.toFixed(0)} ms, ${(r2.text.length / 1024).toFixed(0)} KB`);
}
