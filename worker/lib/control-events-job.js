// Scheduled collection of protocol control events (#508) on D1.
//
// Contract: docs/data-contracts/control-events.md (control-events/1). Tables:
// migrations/0043_control_events.sql (CONTROL_EVENTS_SCHEMA, unchanged).
//
// This is the job body a cron tick calls. It is inert by default and refuses
// to guess: every precondition that is still an owner decision is checked,
// and each missing one returns a named `skipped` reason instead of running.
//
//   disabled               CONTROL_EVENTS_ENABLED is not "1" (the default).
//   no_catalogue           no deployments were given. The owner's choice is in
//                          docs/decisions/control-event-deployments.json (#508).
//   invalid_catalogue      a deployment entry is malformed (listed in problems).
//   no_binding             the D1 binding is missing.
//   migration_not_applied  one of the five 0043 tables is missing.
//   reader_off             the chain reader (worker/lib/chain/reader.js) does
//                          not serve family control_events; `reader` says why.
//
// When it runs, deployments are grouped by chain. A chain with no log source
// (adapterFor returns nothing) is not read: its deployments are recorded as
// not_monitored with reason `no_log_source`, so coverage stays explicit and a
// missing source never reads as "no events". The collector itself never
// deletes or rewrites an event (create-only, reorgs mark rows superseded).
//
// The job never throws into the scheduler: a collector error is returned with
// its message. The outcome is `ok` only when every deployment with a log source
// was read, so a source that does not answer shows in the job's own record too:
// `partial`, or `failed` when nothing could be read. It does not feed alerts; handing events
// to the alert scan (protocolEventsForAlerts) is the alert pipeline's change.

import { collectControlEvents } from "./control-events.js";
import { d1ControlEventStore } from "./control-events-d1.js";
import { CHAINS_BY_CHAINID } from "./chains.js";
import { chainReader } from "./chain/reader.js";

export const CONTROL_EVENTS_FLAG = "CONTROL_EVENTS_ENABLED";
export const CONTROL_EVENTS_TABLES = Object.freeze([
  "control_event_cursors", "control_events", "control_event_coverage", "control_event_runs", "control_event_consumers",
]);
export const SKIP_REASONS = Object.freeze(["disabled", "no_catalogue", "invalid_catalogue", "no_binding", "migration_not_applied", "reader_off"]);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const skipped = (reason, extra = {}) => ({ ok: true, outcome: "skipped", skipped: reason, ...extra });

/** Problems with a deployment catalogue; [] when every entry is usable. */
export function catalogueProblems(deployments) {
  if (!Array.isArray(deployments)) return ["catalogue: not an array"];
  const problems = [];
  const ids = new Set();
  deployments.forEach((d, i) => {
    const at = `deployments[${i}]`;
    if (!d || typeof d !== "object" || Array.isArray(d)) { problems.push(`${at}: not an object`); return; }
    if (typeof d.id !== "string" || !d.id) problems.push(`${at}.id: missing`);
    else if (ids.has(d.id)) problems.push(`${at}.id: duplicate ${d.id}`);
    else ids.add(d.id);
    if (typeof d.protocol !== "string" || !d.protocol) problems.push(`${at}.protocol: missing`);
    if (!Number.isSafeInteger(d.chain_id) || d.chain_id <= 0) problems.push(`${at}.chain_id: not a positive integer`);
    if (typeof d.address !== "string" || !ADDRESS.test(d.address)) problems.push(`${at}.address: not a 20-byte hex address`);
    if (!Number.isSafeInteger(d.start_block) || d.start_block < 0) problems.push(`${at}.start_block: not a non-negative integer`);
  });
  return problems;
}

/** Which 0043 tables are missing from the database (all five when it cannot be read). */
export async function missingControlEventTables(db) {
  try {
    const marks = CONTROL_EVENTS_TABLES.map(() => "?").join(",");
    const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${marks})`).bind(...CONTROL_EVENTS_TABLES).all();
    const have = new Set((results || []).map((r) => r.name));
    return CONTROL_EVENTS_TABLES.filter((t) => !have.has(t));
  } catch {
    return [...CONTROL_EVENTS_TABLES];
  }
}

/**
 * The catalogue from the CONTROL_EVENTS_CATALOGUE var (a JSON array), for the
 * scheduled hook. Unset gives null (skipped `no_catalogue`); text that is not
 * JSON gives a marker the job refuses as `invalid_catalogue`. scripts/control-event-catalogue.mjs
 * prints it for the deployments the owner chose (#508); nothing is assumed here.
 */
export function catalogueFromEnv(env) {
  const raw = env && env.CONTROL_EVENTS_CATALOGUE;
  if (raw == null || String(raw).trim() === "") return null;
  try { return JSON.parse(String(raw)); } catch { return { unreadable: true }; }
}

/**
 * Run one collection pass.
 *
 * @param env  Worker env; reads CONTROL_EVENTS_ENABLED and the D1 binding.
 * @param opts.deployments  catalogue: [{ id, protocol, chain_id, address, start_block }]
 * @param opts.adapterFor   (chain_id) => #205 chain adapter (or a promise of one), or null when the chain has no log source
 * @param opts.openReader   () => a chain reader, opened only once the checks above have passed; its adapters
 *                          replace adapterFor
 * @param opts.db           D1 binding (default env.HEALTH_DB)
 * @param opts.now          ms clock for the run
 * @param opts.source_id    recorded on every event envelope; by default the id of the endpoint that was read
 * @param opts.licence_id   recorded on every event envelope
 */
export async function runControlEventCollection(env, {
  deployments, adapterFor = () => null, db = env && env.HEALTH_DB, now = Date.now(),
  source_id = null, licence_id = "unregistered", collect = collectControlEvents, openReader = null,
} = {}) {
  if (String((env && env[CONTROL_EVENTS_FLAG]) ?? "0") !== "1") return skipped("disabled");
  if (deployments == null || (Array.isArray(deployments) && deployments.length === 0)) return skipped("no_catalogue");
  const problems = catalogueProblems(deployments);
  if (problems.length) return skipped("invalid_catalogue", { problems });
  if (!db || typeof db.prepare !== "function") return skipped("no_binding");
  const missing = await missingControlEventTables(db);
  if (missing.length) return skipped("migration_not_applied", { missing });

  if (openReader) {
    const reader = await openReader();
    if (reader.mode === "off") return skipped("reader_off", { reader: reader.reason });
    // One adapter per chain and run: head, blocks and logs come from one endpoint. In shadow there is none.
    adapterFor = (chain_id) => { const c = CHAINS_BY_CHAINID[chain_id]; return c ? reader.adapterFor(c.id, "logs") : null; };
  }

  const store = d1ControlEventStore(db, { now: () => new Date(now).toISOString() });
  const byChain = new Map();
  for (const d of deployments) {
    if (!byChain.has(d.chain_id)) byChain.set(d.chain_id, []);
    byChain.get(d.chain_id).push(d);
  }
  const chains = [];
  for (const [chain_id, list] of [...byChain].sort((a, b) => a[0] - b[0])) {
    let adapter = null;
    try { adapter = (await adapterFor(chain_id)) || null; } catch { adapter = null; }
    const input = adapter ? list : list.map((d) => ({ ...d, monitored: false, reason: "no_log_source" }));
    try {
      const run = await collect({ deployments: input, adapter, store, now, source_id: source_id ?? adapter?.id ?? "node:unnamed", licence_id });
      chains.push({ chain_id, log_source: !!adapter, run });
    } catch (e) {
      chains.push({ chain_id, log_source: !!adapter, error: String((e && e.message) || e) });
    }
  }
  const states = (c) => Object.values(c.run?.coverage || {});
  const unread = chains.filter((c) => c.error || states(c).includes("source_unavailable"));
  const nothing = unread.filter((c) => !states(c).some((s) => s === "monitored" || s === "lagging"));
  const outcome = !unread.length ? "ok" : nothing.length === chains.length ? "failed" : "partial";
  return {
    ok: outcome === "ok", outcome, chains,
    new_events: chains.reduce((n, c) => n + ((c.run && c.run.new_events) || 0), 0),
    deployments: deployments.length,
  };
}

/** The half-hourly tick (worker/index.js): the catalogue of the environment, read through the chain reader. `readerOptions` is for tests. */
export function runScheduledControlEvents(env, { readerOptions = {}, ...opts } = {}) {
  return runControlEventCollection(env, { deployments: catalogueFromEnv(env), openReader: () => chainReader(env, { ...readerOptions, family: "control_events" }), ...opts });
}
