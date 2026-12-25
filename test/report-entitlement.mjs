// One switch decides personal reports (#1019): capabilities, plan rights, the
// Worker route and the rendered pricing row give one answer for every plan,
// action and flag state. Synthetic accounts; no price, subscription or network.
import { readFileSync } from "node:fs";
import { Liquid } from "liquidjs";
import * as CAP from "../assets/js/pro/capabilities.js";
import * as PR from "../worker/lib/plan-rights.js";
import { personalReportsReleased, PERSONAL_REPORTS_FLAG } from "../assets/js/pro/personal-report-rights.js";
import { handleReportsV2, flagsOf } from "../worker/handlers/reports-v2.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

const ACTIONS = { report_save: "local_save", report_export_pdf: "export_pdf", report_export_csv: "export_csv", report_export_json: "export_json" };
const TIERS = ["free", "pro", "plus", "enterprise"];
const NOW = "2026-12-23T12:00:00Z", DAY = 86400e3;
const row = (tier, status, end = Date.parse(NOW) + DAY, cancel = 0) => ({ tier, status, current_period_end: end, cancel_at_period_end: cancel });
const route = async (sub, flags) => {
  const env = { HEALTH_DB: { prepare: (sql) => ({ bind: () => ({ first: async () => (/FROM subscriptions/.test(sql) ? sub : null), all: async () => ({ results: [] }) }) }) },
    ...(flags === undefined ? {} : { PRO_REPORT_FLAGS: typeof flags === "string" ? flags : JSON.stringify(flags) }) };
  const res = await handleReportsV2(new Request("https://x.test/api/v2/reports/capabilities"), env, { session: async () => ({ user: { id: "u1" } }), now: () => NOW });
  return res.json();
};
const pricing = read("pricing/index.html").match(/<tbody>[\s\S]*?<\/tbody>/)[0];
const published = async (released) => {
  const html = await new Liquid().parseAndRender(pricing, { site: { pro_reports: released } });
  const line = html.match(/<tr><th>(?:Personal reports: create|PDF report export)[\s\S]*?<\/tr>/g) ?? [];
  const cells = new Map([...(line[0] ?? "").matchAll(/data-tier-label="([^"]+)">([✓—])</g)].map(([, t, v]) => [t.toLowerCase(), v === "✓"]));
  return { rows: line.length, offers: (tier, action) => (released || action === "report_export_pdf") && cells.get(tier) === true };
};

for (const released of [false, true]) {
  console.log(`pro_reports ${released ? "on" : "off"}`);
  const flags = { pro_reports: released }, table = await published(released), wrong = [];
  let compared = 0;
  for (const tier of TIERS) for (const status of ["active", "trialing", "past_due"]) {
    const server = await route(row(tier, status), flags);
    for (const [right, action] of Object.entries(ACTIONS)) {
      const want = table.offers(tier, right);
      const got = { plan_rights: PR.decide(tier, right, { flags }).allowed, capabilities: CAP.can({ account: { id: "u1", plan: tier, plan_status: status }, flags }, action).ok, route: server.allowed.includes(action) };
      compared++;
      if (Object.values(got).some((v) => v !== want)) wrong.push({ tier, status, right, want, got });
    }
  }
  check(`the pricing row, plan rights, capabilities and the Worker route agree (${compared} plan, status and action cases)`, table.rows === 1 && compared === 48 && !wrong.length, wrong);
  const lapsed = [];
  for (const tier of ["pro", "plus", "enterprise"]) for (const [name, sub, plan_status] of [["canceled", row(tier, "canceled"), "canceled"], ["unpaid after the period", row(tier, "past_due", Date.parse(NOW) - 1), "expired"], ["cancelled at period end", row(tier, "active", Date.parse(NOW) - 1, 1), "expired"]]) {
    const server = await route(sub, flags);
    for (const [right, action] of Object.entries(ACTIONS)) {
      const cap = CAP.can({ account: { id: "u1", plan: tier, plan_status }, flags }, action);
      if (server.allowed.includes(action) || cap.ok || server.denied[action] !== "plan_expired" || PR.decide("expired", right, { flags }).allowed) lapsed.push({ tier, name, right });
    }
  }
  check("a lapsed plan starts nothing new anywhere, and is told why", !lapsed.length, lapsed);
  const kept = { account: { id: "u1", plan: "pro", plan_status: "expired" }, flags, revision_digest: "sha256:aa", authorized_local: ["sha256:aa"] };
  check("a report already previewed can still be exported after the plan lapses", CAP.can(kept, "export_pdf").preserved === true && PR.decide("expired", "report_export_pdf", { flags, existing_report: true }).allowed, null);
  if (!released) {
    const back = { account: { id: "u1", plan: "pro", plan_status: "active" }, flags, revision_digest: "sha256:aa", authorized_local: ["sha256:aa"] };
    check("turning the switch back off keeps reports a member already previewed, and starts nothing new",
      ["reopen", "export_pdf", "export_csv", "export_json"].every((a) => CAP.can(back, a).preserved === true) && ["create", "edit", "local_save", "render_preview"].every((a) => !CAP.can(back, a).ok)
      && !CAP.can({ ...back, revision_digest: "sha256:bb" }, "export_pdf").ok, null);
  }
  check("an unknown plan or tier is refused by both deciders", CAP.can({ account: { id: "u1", plan: "constructor" }, flags }, "create").reason === "plan_unknown" && PR.decide("constructor", "report_save", { flags }).reason === "unknown_account", null);
  check("every denial has a message", TIERS.every((plan) => Object.values(CAP.resolveCapabilities({ account: { id: "u1", plan }, flags }).denied).every((r) => CAP.DENIAL_REASONS[r])), null);
}

console.log("one name for the top plan");
check("wallet limits, capacity changes and rights read enterprise and organization as the same plan",
  JSON.stringify(PR.capacityLimits("enterprise")) === JSON.stringify(PR.capacityLimits("organization")) && PR.capacityLimits("enterprise") !== null
  && PR.capacityChange({ linked: ["a"], watched: [], scheduled: [] }, "enterprise").ok === true && PR.capacityLimits("constructor") === null, null);

console.log("the switch itself");
const pro = row("pro", "active");
check("only the value true releases reports", [undefined, null, {}, { pro_reports: "true" }, { pro_reports: 1 }, { pro_reports: null }].every((f) => !personalReportsReleased(f)), null);
const shut = [];
for (const [name, f] of [["unset", undefined], ["not JSON", "{pro_reports:true"], ["a string", { pro_reports: "true" }], ["only the hosted AI switch", { plan_rights_v2: true }], ["other report switches", { report_sync: true, report_issuance: true, client_books: true, report_sharing: true }]]) {
  const r = await route(pro, f);
  if (["create", ...Object.values(ACTIONS)].some((a) => r.allowed.includes(a))) shut.push(name);
}
check("the Worker keeps Pro reports off when its flags are unset, broken or about something else", !shut.length, shut);
check("the hosted AI switch does not release reports, and the reports switch does not release hosted AI",
  !PR.decide("pro", "report_save", { flag: true }).allowed
  && PR.decide("pro", "hosted_specialist_run", { flags: { pro_reports: true }, hosted_opt_in: true, reservation_ok: true }).reason === "not_offered_before_flag", null);
check("releasing personal reports releases no separate permission", CAP.RESTRICTED_ACTIONS.every((a) => CAP.can({ account: { id: "u1", plan: "enterprise" }, flags: { pro_reports: true }, grants: { sync: true, issuance: true } }, a).reason === "feature_disabled"), null);

const site = new RegExp(`^${PERSONAL_REPORTS_FLAG}:\\s*(\\S+)`, "m").exec(read("_config.yml"))?.[1] === "true";
const workerVar = /"PRO_REPORT_FLAGS"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const deployed = [...read("wrangler.jsonc").matchAll(workerVar)].map((m) => personalReportsReleased(flagsOf({ PRO_REPORT_FLAGS: JSON.parse(`"${m[1]}"`) })));
check("the committed site and Worker values of the switch are the same", (deployed.length ? deployed : [false]).every((v) => v === site), { site, deployed });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
