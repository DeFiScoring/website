/* Data-plane architecture decision record (#193): facts test.
 *
 * Reads docs/architecture/data-plane.json (the tables) and data-plane.md
 * (the prose), plus wrangler.jsonc. It fails when:
 *   - a binding type in wrangler.jsonc is not listed for the current phase;
 *   - a component, phase, data class or retention row is missing;
 *   - a confirmed limit cell lacks a value, plan, Cloudflare docs link or
 *     date read;
 *   - the record says "accepted" while any limit cell is unconfirmed;
 *   - an M1 component reads "unconfirmed", or reads "available" without
 *     naming a confirmed limit id of its own component;
 *   - the cost model's ceiling disagrees with load-prices.json;
 *   - limits-confirmation stays open while every limit cell is confirmed.
 * While the record is "proposed", unconfirmed limit cells are reported but
 * do not fail.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/** JSONC → JSON: drops // and /* *\/ comments outside strings, and trailing commas. */
export function parseJsonc(text) {
  let out = "", i = 0, str = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (str) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === '"') str = false; i++; continue; }
    if (c === '"') { str = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i = text.indexOf("*/", i + 2) + 2; continue; }
    out += c; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const rec = JSON.parse(read("docs/architecture/data-plane.json"));
const md = read("docs/architecture/data-plane.md");
const wrangler = parseJsonc(read("wrangler.jsonc"));

const COMPONENTS = ["pages", "workers_api", "scheduled_triggers", "queues", "d1", "r2", "kv"];
const PHASES = ["M0", "M1", "M2", "M3"];
const CLASSES = ["registry and configuration", "indexed snapshots", "raw evidence", "model artifacts", "replay datasets", "hot reads"];
const RETENTION = ["raw evidence", "normalized observations", "published snapshots", "model artifacts", "replay datasets", "job logs", "caches"];
// wrangler.jsonc keys that are configuration, not bindings or deployed surface.
const NOT_BINDINGS = new Set(["$schema", "name", "compatibility_date", "compatibility_flags", "account_id", "workers_dev", "build", "vars"]);

check("status is proposed, accepted or superseded", ["proposed", "accepted", "superseded"].includes(rec.status), rec.status);
check("all four phases are described", PHASES.every((p) => rec.phases?.[p]));
check("all seven components are present", COMPONENTS.every((c) => rec.components?.[c]), Object.keys(rec.components || {}));
const empty = COMPONENTS.flatMap((c) => PHASES.filter((p) => !String(rec.components[c]?.by_phase?.[p] || "").trim()).map((p) => `${c}.${p}`));
check("no component × phase cell is empty", empty.length === 0, empty);
check("every component states responsibility, data classes and the phase it is introduced",
  COMPONENTS.every((c) => rec.components[c].responsibility && rec.components[c].data_classes?.length && PHASES.includes(rec.components[c].introduced)));
check("#79, #80 and #81 are the frontend and API baseline, in the record and the prose",
  ["#79", "#80", "#81"].every((i) => rec.frontend_api_baseline.includes(i) && md.includes(i)));

// --- bindings in wrangler.jsonc vs the current phase -----------------------
const present = Object.keys(wrangler).filter((k) => !NOT_BINDINGS.has(k));
const allowed = new Set(rec.binding_types_by_phase?.[rec.current_phase] || []);
const unlisted = present.filter((k) => !allowed.has(k));
check(`every wrangler.jsonc binding type is listed for the current phase (${rec.current_phase})`, unlisted.length === 0, unlisted);
const owned = new Set(COMPONENTS.flatMap((c) => rec.components[c].binding_types || []));
check("every binding type listed for any phase belongs to a component",
  PHASES.every((p) => (rec.binding_types_by_phase[p] || []).every((b) => owned.has(b))));
check("phases only add binding types", PHASES.slice(1).every((p, i) => rec.binding_types_by_phase[PHASES[i]].every((b) => rec.binding_types_by_phase[p].includes(b))));

// --- cron count (#82): the M0 schedule cell names every configured cron ------
// The record said "Three crons" after #144 added the */30 ingest trigger.
{
  const crons = wrangler.triggers?.crons || [];
  const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  const cell = String(rec.components.scheduled_triggers?.by_phase?.M0 || "");
  const m = cell.match(/^(\w+) crons?\b/i);
  const stated = m ? (/^\d+$/.test(m[1]) ? Number(m[1]) : WORDS.indexOf(m[1].toLowerCase())) : null;
  check(`scheduled_triggers M0 states the number of crons in wrangler.jsonc (${crons.length})`, stated === crons.length, { stated: m?.[1], crons });
  const cadence = { "17 3 * * *": /daily/i, "*/5 * * * *": /5-minute/, "*/15 * * * *": /15-minute/, "*/30 * * * *": /30-minute/ };
  const unnamed = crons.filter((c) => !(cadence[c] && cadence[c].test(cell)));
  check("scheduled_triggers M0 names each configured cron's cadence", unnamed.length === 0, unnamed);
  check("the prose renders the same M0 schedule cell", md.includes(cell));
}

// --- M1 availability ---------------------------------------------------------
const m1 = COMPONENTS.filter((c) => rec.components[c].introduced === "M1");
check("every component introduced in M1 states plan availability and, unless available, an interim path on existing bindings",
  m1.length > 0 && m1.every((c) => {
    const x = rec.components[c];
    return ["available", "owner action needed"].includes(x.m1_availability) && (x.m1_availability === "available" || String(x.m1_interim_path || "").length > 20);
  }), m1.map((c) => [c, rec.components[c].m1_availability]));
check("no M1 component is left \"unconfirmed\" now that its limits have been read",
  m1.every((c) => rec.components[c].m1_availability !== "unconfirmed"), m1.map((c) => [c, rec.components[c].m1_availability]));
const badAvailable = m1.filter((c) => rec.components[c].m1_availability === "available").filter((c) => {
  const cell = (rec.limits || []).find((l) => l.id === rec.components[c].m1_availability_limit);
  return !(cell && cell.status === "confirmed" && cell.component === c);
});
check("an M1 component marked available cites a confirmed limit id of its own component (m1_availability_limit)",
  badAvailable.length === 0, badAvailable.map((c) => [c, rec.components[c].m1_availability_limit]));
check("the prose states each M1 component's availability", m1.every((c) => md.includes(`\`${c}\`: availability on the current plan is **${rec.components[c].m1_availability}**`)));

// --- limits -----------------------------------------------------------------
const limits = rec.limits || [];
check("limits cover every component that has a platform limit", ["workers_api", "scheduled_triggers", "queues", "d1", "r2", "kv"].every((c) => limits.some((l) => l.component === c)));
check("limit ids are unique", new Set(limits.map((l) => l.id)).size === limits.length);
check("every limit cell links to current Cloudflare docs", limits.every((l) => /^https:\/\/developers\.cloudflare\.com\//.test(l.url)), limits.filter((l) => !/^https:\/\/developers\.cloudflare\.com\//.test(l.url)).map((l) => l.id));
const badConfirmed = limits.filter((l) => l.status === "confirmed" && !(l.value != null && l.value !== "" && l.plan && /^\d{4}-\d{2}-\d{2}$/.test(l.read_on || ""))).map((l) => l.id);
check("every confirmed limit cell has a value, plan and date read", badConfirmed.length === 0, badConfirmed);
check("limit status is confirmed, unconfirmed or not applicable", limits.every((l) => ["confirmed", "unconfirmed", "not applicable"].includes(l.status)));
check("no unconfirmed cell carries a value (nothing from memory or code comments)", limits.every((l) => l.status !== "unconfirmed" || l.value == null));
const unconfirmed = limits.filter((l) => l.status === "unconfirmed").map((l) => l.id);
check("an accepted record has no unconfirmed limit cell", rec.status !== "accepted" || unconfirmed.length === 0, unconfirmed);
check("limits-confirmation is not open once every limit cell is confirmed",
  unconfirmed.length > 0 || (rec.open_decisions || []).find((o) => o.id === "limits-confirmation")?.status !== "open",
  (rec.open_decisions || []).find((o) => o.id === "limits-confirmation"));
if (unconfirmed.length) console.log(`NOTE  ${unconfirmed.length}/${limits.length} limit cells unconfirmed; the record stays "proposed" until each is read from the linked page`);

// --- data classes, retention, cost, nodes -----------------------------------
check("each data class has exactly one system of record, and it is a component",
  CLASSES.every((k) => COMPONENTS.includes(rec.system_of_record?.[k])) && Object.keys(rec.system_of_record).length === CLASSES.length);
check("no irreplaceable class has KV as its system of record", CLASSES.filter((k) => k !== "hot reads").every((k) => rec.system_of_record[k] !== "kv"));
check("retention is stated for all seven data classes", RETENTION.every((k) => rec.retention?.[k]?.rule && COMPONENTS.includes(rec.retention[k].store)), RETENTION.filter((k) => !rec.retention?.[k]));
const cm = rec.cost_model || {};
check("the cost ceiling is owner-approved, or explicitly to be set after a linked baseline measurement",
  (cm.approved_by && cm.ceiling) || (cm.ceiling === "to be set after baseline measurement" && /^#\d+$/.test(cm.measurement_issue || "")));
const prices = JSON.parse(read("docs/architecture/load-prices.json"));
check("the cost model's ceiling equals the owner-approved ceiling in load-prices.json (value, date, approver)",
  prices.ceiling?.approved_monthly_usd != null && cm.ceiling_monthly_usd === prices.ceiling.approved_monthly_usd
    && cm.approved_on === prices.ceiling.decided_on && cm.approved_by === prices.ceiling.decided_by,
  { record: [cm.ceiling_monthly_usd, cm.approved_on, cm.approved_by], prices: prices.ceiling });
check("the prose states the approved ceiling and its date", md.includes(`$${cm.ceiling_monthly_usd} per month`) && md.includes(cm.approved_on || "no date"));
check("the ceiling verdict stays not_computed until the #203 live run", cm.verdict === "not_computed");
check("the cost model names its five inputs and the alarm action reduces crawl frequency before evidence",
  ["assets", "sources", "observations per day", "evidence bytes per observation", "reads per day"].every((i) => cm.inputs?.includes(i)) && /crawl frequency/.test(cm.alarm_action || ""));
check("M0-M2 depend on no owner-operated node, and the later attachment point is #115",
  ["M0", "M1", "M2"].every((p) => rec.node_independence?.[p] && !/own(er)?[- ]operated node/i.test(rec.node_independence[p])) && /#115/.test(rec.node_independence?.attachment_point || ""));
check("rejected alternatives include Durable Objects, Analytics Engine and a second D1 database",
  ["Durable Objects", "Analytics Engine", "second D1"].every((o) => rec.rejected_alternatives?.some((r) => r.option.includes(o) && r.reason)));

const od = rec.open_decisions || [];
check("every open decision has an id, a question, an owner, a status, options and the issues it blocks",
  od.length > 0 && od.every((o) => o.id && o.question && o.owner && ["open", "decided"].includes(o.status) && o.options?.length && o.blocking?.every((b) => /^#\d+$/.test(b))), od.filter((o) => !o.owner || !o.options?.length).map((o) => o.id));
check("the R2 interim-path conflict (#341 vs #369) and #195 licensing stay open decisions until the owner decides",
  ["r2-interim-path", "source-licensing"].every((id) => od.some((o) => o.id === id && (o.status === "open" || o.decided_by))));
check("a decided entry records who decided, when, and the decision, and the prose shows it",
  od.filter((o) => o.status === "decided").every((o) => o.decided_by && /^\d{4}-\d{2}-\d{2}$/.test(o.decided_at || "") && o.decision && md.includes(o.decision)),
  od.filter((o) => o.status === "decided" && !(o.decided_by && o.decision)).map((o) => o.id));
check("the R2 interim path agrees with its decision: no raw_ref-null publishing once it is decided as unavailable",
  od.find((o) => o.id === "r2-interim-path")?.status !== "decided" || !/raw_ref null/.test(rec.components.r2.m1_interim_path));
check("the prose lists every open decision", od.every((o) => md.includes("`" + o.id + "`")));

// --- prose agrees with the tables ------------------------------------------
check("the prose states the same status", md.includes(`Status: **${rec.status}**`));
check("the prose names every component and every limit id", COMPONENTS.every((c) => md.includes(`\`${c}\``)) && limits.every((l) => md.includes(`\`${l.id}\``)));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} data-plane checks passed`);
process.exit(failed.length ? 1 : 0);
