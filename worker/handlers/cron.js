/* DeFiScoring – Scheduled cron: alert scanner + retention prune dispatcher
 *
 * Wired from worker/index.js scheduled() handler. Runs on the cron
 * triggers configured in wrangler.jsonc.
 *
 *   • Every 5 minutes: scanAlertRules() — evaluate all active rules,
 *     dispatch deliveries via email/telegram/webhook, write audit rows.
 *   • Daily 03:17 UTC: handled by the existing runRetentionPrune() in
 *     worker/index.js (we leave that one alone).
 *
 * Per-cron isolation: a single failing rule must not block the rest. We
 * catch and log per-rule errors and continue.
 */

import { holdBackCurrentScore, scoreInScale } from "../lib/legacy-row-class.js";
import {
  approvalKey, evaluateRule, waitingApprovals,
  alertSubject, formatAlertHtml, formatAlertText, formatAlertTelegram, formatAlertWebhook,
} from "../lib/alerts.js";
import { CHAINS, CHAINS_BY_ID } from "../lib/chains.js";
import { AAVE_V3_POOLS } from "../lib/defi-protocols.js";
import { ethCall, abiEncodeSingleAddr, abiHexWord, getLatestBlockNumber } from "../lib/providers.js";
import { getCompoundV3Positions } from "../lib/defi.js";
import { priceTokensWithFallback } from "../lib/prices.js";
import { approvalTopics, readApprovalLogs, scanApprovalLogs } from "../lib/approvals.js";
import { backTo, finalApprovals, finalHead, finalPolicy, headIsFresh, keepIds, readFinalRow, sameBlock, writeFinalRow } from "../lib/approval-final.js";
import { chainReader } from "../lib/chain/reader.js";
import { send as sendEmail, isConfigured as emailConfigured } from "../lib/email.js";
import { send as sendTelegram, isConfigured as telegramConfigured } from "../lib/telegram.js";
import { send as sendWebhook, validateWebhookUrl, NO_ANSWER_BEHIND } from "../lib/webhook.js";
import { newId } from "../lib/auth.js";
import { sha256Hex } from "../lib/audit.js";
import { DEFAULT_POLICY } from "../lib/alert-delivery.js";
import { readPrefs, heldUntil, sendHeld } from "../lib/held-alerts.js";
import { onPlanSql } from "../lib/tiers.js";
import { meteredFetch, withScoringBudget } from "../lib/scoring-fetch.js";
import { readCheckpoint, advanceCheckpoint } from "../lib/jobs.js";
import { walletRef, redactAddresses } from "../lib/log-redact.js";

const RULE_BATCH = 100;          // process up to 100 rules per scan
// D1 call accounting for an explicit per-tick budget (#757). Estimates of
// the most each step can spend; test/alert-claim-cron.mjs checks that a
// budgeted tick never exceeds its budget.
const D1_RESERVE = 4;      // checkpoint write (up to 2) + oldest-waiting read + slack
const RULE_MIN_D1 = 3;     // channel lookup, quiet hours, reference/cooldown write
const STATE_MAX_D1 = 1;    // stored score read
const CURSOR_READ_D1 = 3;  // approval cursor of one chain: read, or taken over from KV
const CURSOR_WRITE_D1 = 2; // its write, and one more read when another run was first
const FINAL_ROW_D1 = 3;    // the second approval row of a chain read up to a final block (#1720): read, write, and the read after a lost race
const CHANNEL_MAX_D1 = 3;  // claim insert, held-claim check, completion write

/** Counts D1 calls made through the wrapped binding against a budget. */
export function d1Meter(budget) {
  const n = Number(budget);
  const limit = budget != null && budget !== "" && Number.isFinite(n) && n >= 0 ? n : Infinity;
  let used = 0, held = 0;
  const count = (fn) => (...a) => { used++; return fn(...a); };
  // batch() needs the binding's own statements, not the counting wrappers.
  const inner = new WeakMap();
  const stmt = (st) => { const w = wrapStmt(st); inner.set(w, st); return w; };
  const wrapStmt = (st) => ({
    bind: (...a) => stmt(st.bind(...a)),
    run: count((...a) => st.run(...a)),
    all: count((...a) => st.all(...a)),
    first: count((...a) => st.first(...a)),
    raw: count((...a) => st.raw(...a)),
  });
  return {
    limit,
    used: () => used,
    left: () => limit - used - held,
    // Keeps calls back for later (n > 0), or lets them go again (n < 0).
    hold: (n) => { held += n; },
    wrap: (db) => db && new Proxy(db, {
      get(t, k) {
        if (k === "prepare") return (sql) => stmt(t.prepare(sql));
        if (k === "batch") return count((list) => t.batch(list.map((x) => inner.get(x) ?? x)));
        const v = t[k];
        return typeof v === "function" ? v.bind(t) : v;
      },
    }),
  };
}
// A suspended account's rules are neither checked nor sent. They run again when the suspension ends.
const NOT_SUSPENDED = "user_id IN (SELECT id FROM users WHERE suspended_at IS NULL)";
// The rule names a kind of channel of which one is confirmed.
const HAS_CHANNEL = `EXISTS (SELECT 1 FROM alert_channels WHERE user_id = alert_rules.user_id AND is_verified = 1
  AND kind IN (SELECT value FROM json_each(alert_rules.channels_json)))`;
// Whether a rule may send now. Asked again with every claim, because minutes can
// lie between the page that a run read and the turn of a rule.
const ALLOWED = `alert_rules.is_active = 1 AND alert_rules.${NOT_SUSPENDED} AND ${onPlanSql("alert_rules.user_id", "pro")}`;
const MAX_RULES_PER_RUN = 1000;  // hard cap to bound CPU per cron tick
const MAX_RUN_MS = 4 * 60_000;   // ends before the next run starts; the next one goes on from there
const SENDS_AT_ONCE = 5;         // a Worker has at most six requests open at a time
const CHAIN_READ_MS = 8_000;     // for one answer from a node, a block explorer or a price source
const ENDPOINT_MS = 20_000;      // what one account's webhooks on one host may take of a run, over all rules
const ACCOUNT_MS = 60_000;       // and all of its webhooks together
const RETRIES = 12;              // how many runs try again after a refusal that may pass, about an hour

const TIER1 = CHAINS.filter((c) => c.tier === 1);
const SEL_GET_USER_ACCOUNT_DATA = "0xbf92857c"; // Aave V3 Pool: getUserAccountData(address)

// Where a wallet's lending positions were last seen, so per-tick reads touch
// only those chains instead of sweeping all five. Positions rarely appear on
// a new chain, so 6h between rediscoveries is generous; an empty result gets
// a shorter TTL so a wallet's FIRST borrow is picked up within the hour.
const HF_POS_TTL = 6 * 3600;
const HF_POS_EMPTY_TTL = 3600;

/**
 * Outbound-fetch budget for one cron tick. Workers cap subrequests per
 * invocation (50 on the free plan), and the tick also has to send emails,
 * Telegram messages and webhooks out of the same pool — so live reads get an
 * explicit allowance and everything beyond it degrades to the persisted
 * snapshot rather than starving deliveries. Numbers are estimates per fetch
 * we're about to make, not measurements.
 */
function makeBudget(env) {
  const n = Number(env.ALERT_LIVE_BUDGET);
  return {
    left: Number.isFinite(n) ? n : 30,
    refused: false, // set by any refusal; the scan clears it before each read
    take(cost) {
      if (this.left < cost) { this.refused = true; return false; }
      this.left -= cost;
      return true;
    },
  };
}

// The chain reader asks a node about three times for each value: a wallet with loans on five chains took
// 76 to 91 requests in test/chain-reader-alerts.mjs. With the usual allowance of 30, fewer wallets would be
// looked at in a tick, so such a scan keeps its present path.
export const READER_MIN_ALERT_BUDGET = 300;

/**
 * One chain reader for the tick (family `alerts`, #1720). Its requests come out
 * of the tick's own allowance, and its D1 reads stop before the rules' reserve:
 * then the reader fails, and the present path answers.
 */
async function addReader(env, shared, meter, options = {}) {
  const log = options.log || ((line) => console.log(JSON.stringify(line)));
  Object.assign(shared, { reader: null, finalHeads: new Map(), fallbacks: {}, log });
  shared.fallback = (chain, reason) => {
    const seen = shared.fallbacks[chain] ??= {};
    seen[reason] = (seen[reason] || 0) + 1;
    if (seen[reason] === 1) log({ event: "chain_reader_fallback", family: "alerts", chain, input: "approvals", label: "getLogs", reason });
  };
  const fresh = new Map();
  shared.isFresh = async (chainId) => {
    if (!fresh.has(chainId)) {
      fresh.set(chainId, await headIsFresh(shared.reader, chainId));
      if (fresh.get(chainId)) log({ event: "chain_reader_fallback", family: "alerts", chain: chainId, input: "lending_health", label: "getHead", reason: fresh.get(chainId) });
    }
    return !fresh.get(chainId);
  };
  if (env.CHAIN_READER_MODE !== "on" && env.CHAIN_READER_MODE !== "shadow") return;
  if (env.CHAIN_READER_MODE === "on" && shared.budget.left < READER_MIN_ALERT_BUDGET) { log({ event: "chain_reader_skipped", family: "alerts", reason: "live_budget_too_small" }); return; }
  const { budget } = shared, floor = D1_RESERVE + RULE_MIN_D1 + CHANNEL_MAX_D1 + STATE_MAX_D1 + CURSOR_READ_D1 + CURSOR_WRITE_D1 + FINAL_ROW_D1;
  const db = env.HEALTH_DB;
  const guarded = new Proxy(db, { get(t, k) {
    if (k === "prepare" && meter.left() <= floor + 4) throw new Error("d1_budget");
    const v = t[k];
    return typeof v === "function" ? v.bind(t) : v;
  } });
  const metered = meteredFetch(() => {
    if (budget.left < 1 + PRESENT_SCAN) throw new Error("live_budget");
    budget.left -= 1;
  });
  const reader = await chainReader({ ...env, HEALTH_DB: guarded }, { family: "alerts", fetch: metered, ...options });
  if (reader.mode !== "off") shared.reader = reader;
}
const PRESENT_SCAN = 2; // the newest block and one log request of the present path

/**
 * Entry point for the 5-minute alerts cron.
 */
// Where the previous tick stopped, so a backlog larger than the per-run cap
// is worked through in rotation instead of re-scanning the same first 1000
// rules forever (#148). The same goes for wallets, when there are more than one
// tick can read from the chain. D1 is authoritative (job_checkpoints, migration
// 0016); without it every tick starts from the beginning, as before.
const CURSOR_JOB = "alert-scan";
const CURSOR_PARTITION = "rules";

export async function scanAlertRules(rawEnv, ctx, opts = {}) {
  if (!rawEnv.HEALTH_DB) return { ok: false, error: "db_unavailable" };
  // One node that hardly answers must not use up the time of everybody's
  // alerts. What was not read in time counts as not read.
  return withScoringBudget({ used: 0, limit: Infinity, timeoutMs: CHAIN_READ_MS }, () => scanRules(rawEnv, opts));
}

async function scanRules(rawEnv, opts) {
  const maxRules = opts.maxRules ?? MAX_RULES_PER_RUN;
  // #757: an explicit D1 call budget for the tick (opts.d1Budget, else the
  // optional ALERT_SCAN_D1_BUDGET variable; unset = unbounded, as before).
  // Every D1 call the scan makes is metered; pages are sized to what is
  // left after the reserve, and a channel that would overrun is deferred.
  const meter = d1Meter(opts.d1Budget ?? rawEnv.ALERT_SCAN_D1_BUDGET);
  const env = { ...rawEnv, HEALTH_DB: meter.wrap(rawEnv.HEALTH_DB) };
  const tickStart = Date.now();

  let processed = 0;
  let fired = 0;
  let deferredRules = 0;
  let capped = false;

  const checkpoint = await readCheckpoint(env, CURSOR_JOB, CURSOR_PARTITION).catch(() => ({ available: false }));
  const start = checkpoint.available && checkpoint.state === "present" ? checkpoint.cursor : "";
  // Two passes: rules after the stored cursor, then (wrapping) rules up to it.
  const passes = start ? [{ after: start, upTo: null }, { after: "", upTo: start }] : [{ after: "", upTo: null }];
  let lastId = start;

  // Shared across every wallet in this tick: one fetch budget, one price map
  // (prices are global, not per-wallet), one block-tip cache per chain.
  const shared = { budget: makeBudget(env), prices: {}, blockNums: new Map() };
  shared.waited = new Map(); // account, and account and host → how long its webhooks have kept this run waiting
  shared.prefs = new Map(); // account → its notification settings
  await addReader(env, shared, meter, opts.readerOptions);
  // What the approvals of one wallet can take from D1, all chains together.
  const approvalsD1 = TIER1.reduce((n, c) => n + CURSOR_READ_D1 + CURSOR_WRITE_D1 + (finalPolicy(shared.reader, c.id) ? FINAL_ROW_D1 : 0), 0);
  shared.approvals = new Map(); // wallet → its new approvals, for every rule of this run
  // Alerts belong to the paid plans. Without one, like during a suspension,
  // rules are neither checked nor sent, and go on when there is a plan again.
  const served = `${NOT_SUSPENDED} AND ${onPlanSql("alert_rules.user_id", "pro")}`;
  // Rules whose live read the fetch budget refused. The next tick starts at
  // the first of them, or the same wallets would go unread every time.
  let unread = 0, firstUnread = null, previousId = null;

  // Alerts held for quiet hours that are over go out first, one message for each channel (#228).
  const held = await sendHeld(env.HEALTH_DB, { now: tickStart, send: (ch, m, id) => sendMessage(env, ch, m, id), known: knownRejection, mayPass, left: meter.left, reserve: D1_RESERVE + RULE_MIN_D1 + CHANNEL_MAX_D1 + STATE_MAX_D1 })
    .catch((e) => { console.warn("[cron] held alerts could not be sent:", redactAddresses(e.message)); return null; });

  let budgetStop = false, timeStop = false;
  for (const pass of passes) {
    let cursor = pass.after;
    while (true) {
      // Size the page to the allowance left after the reserve (#757).
      const allowance = meter.left() - D1_RESERVE - 1;
      if (allowance < RULE_MIN_D1 + CHANNEL_MAX_D1 + STATE_MAX_D1) { capped = true; budgetStop = true; break; }
      const pageLimit = Math.max(1, Math.min(RULE_BATCH, Math.floor(allowance / RULE_MIN_D1)));
      const { results } = await env.HEALTH_DB.prepare(
        `SELECT id, user_id, wallet_address, kind, params_json, channels_json,
                cooldown_secs, last_fired_at, last_value
         FROM alert_rules WHERE is_active = 1 AND ${served} AND id > ? AND (? IS NULL OR id <= ?)
         ORDER BY id ASC LIMIT ?`
      ).bind(String(cursor), pass.upTo, pass.upTo, pageLimit).all();

      const rows = results || [];
      if (!rows.length) break;
      // Cap reached with rules still waiting: stop before this batch.
      if (processed >= maxRules) { capped = true; break; }
      cursor = rows[rows.length - 1].id;

      let pricesRead = false, pricesRefused = false;

      // Rules are handled in id order so a budget stop leaves a clean
      // prefix for the cursor; wallet state is still fetched once per
      // wallet per page (kinds = every kind that wallet's rules need here).
      // New approvals are read at the first rule that is about them.
      const kindsByWallet = new Map();
      for (const r of rows) {
        const k = kindsByWallet.get(r.wallet_address) || new Set();
        k.add(r.kind);
        kindsByWallet.set(r.wallet_address, k);
      }
      const stateByWallet = new Map();

      for (const row of rows) {
        const wallet = row.wallet_address;
        // Room for the rule, its wallet state if not fetched yet, and one
        // channel, so a firing rule is not routinely deferred at the edge.
        // The first rule of a run starts in any case: with a small budget it
        // reads the approvals of fewer chains (fetchNewApprovals).
        const need = RULE_MIN_D1 + CHANNEL_MAX_D1 + (stateByWallet.has(wallet) ? 0 : STATE_MAX_D1) +
          (row.kind === "approval_change" && lastId !== start && !shared.approvals.has(wallet) ? approvalsD1 : 0);
        if (meter.left() < D1_RESERVE + need) { capped = true; budgetStop = true; break; }
        if (Date.now() - tickStart >= MAX_RUN_MS) { capped = true; timeStop = true; break; }
        lastId = row.id;
        if (!stateByWallet.has(wallet)) {
          try {
            stateByWallet.set(wallet, await fetchWalletState(env, wallet, kindsByWallet.get(wallet), shared));
          } catch (e) {
            // can't fetch state — skip this wallet's rules this tick
            console.warn(`[cron] state fetch failed for ${walletRef(wallet)}:`, redactAddresses(e && e.message));
            stateByWallet.set(wallet, null);
          }
        }
        const before = previousId;
        previousId = row.id;
        // An approval rule needs nothing of the wallet's stored state, so it
        // has its turn also when that could not be read.
        const state = stateByWallet.get(wallet) || (row.kind === "approval_change" ? { refused: new Set() } : null);
        if (state == null) continue;
        if (row.kind === "price" && !pricesRead) {
          pricesRead = true;
          shared.budget.refused = false;
          await prefetchPrices(env, rows, shared);
          pricesRefused = shared.budget.refused;
        }
        {
          processed++;
          // Set when this rule could not make use of the approvals that were
          // read: they are then read again in the next run.
          let approvals = null;
          try {
            if (row.kind === "approval_change") {
              if (!shared.approvals.has(wallet)) shared.approvals.set(wallet, await fetchNewApprovals(env, wallet, shared, meter));
              approvals = shared.approvals.get(wallet);
              Object.assign(state, { approvals: approvals.list, revoked: approvals.revoked });
            }
            const rule = {
              ...row,
              params:    safeJson(row.params_json) || {},
              channels:  safeJson(row.channels_json) || [],
              last_value: row.last_value,
            };
            const evalRes = evaluateRule(rule, state);
            if (approvals?.refused || state.refused.has(row.kind) ||
                (row.kind === "price" && pricesRefused && /^not_ready:/.test(evalRes.reason || ""))) {
              unread++;
              // Start at this rule, unless this tick already did: then after
              // it, so one wallet that needs too much cannot hold up the rest.
              if (firstUnread == null) firstUnread = before ?? row.id;
              // Not evaluated: its reference and time stay. A stored figure is
              // only taken by a rule that has none. Approvals of the chains
              // that were read count.
              if (!evalRes.fire && !approvals && (row.last_value != null || !evalRes.snapshot)) continue;
            }
            // Without a reading an empty reference stays empty: the text "null"
            // in its place would give a deferred event another claim key.
            const reading = datedReading(rule, state, evalRes);
            let snapshot = reading ? JSON.stringify(reading) : null;
            // Update last_value so the next tick has a reference — except
            // for a fired rule that ends up deferred (below): its reference
            // must stay where it was, or the next tick would see no change
            // and the event would be lost (#757). A rule that was set back
            // since it was read is left alone: its channel has just been
            // confirmed (lib/channel-code.js).
            const writeReference = () => env.HEALTH_DB.prepare(
              "UPDATE alert_rules SET last_value = ?, updated_at = ? WHERE id = ? AND last_fired_at IS ?"
            ).bind(snapshot, Date.now(), row.id, row.last_fired_at).run().catch(() => null);

            if (!evalRes.fire) { await writeReference(); continue; }

            // Cooldown
            const now = Date.now();
            if (row.last_fired_at && now - row.last_fired_at < (row.cooldown_secs || 3600) * 1000) {
              // Not sent, so not dealt with: the reference stays, and a limit
              // that is still crossed when the cooldown ends is sent then. An
              // approval is read only once, so those are kept with the rule.
              if (approvals) {
                snapshot = JSON.stringify(waitingApprovals(reading));
                if (!(await writeReference())?.meta.changes) approvals.hold = true;
              } else await env.HEALTH_DB.prepare("UPDATE alert_rules SET updated_at = ? WHERE id = ?").bind(now, row.id).run().catch(() => {});
              continue;
            }

            fired++;
            const dispatch = await dispatchRule(env, rule, evalRes, meter, shared);

            // #757: the cooldown starts only when every eligible channel
            // reached a durable claim. An unclaimed channel (failed insert,
            // a claim another tick holds, an in-flight claim from an
            // interrupted tick) leaves the rule due, so the next tick tries
            // again; channels already claimed refuse a second claim, so the
            // retry cannot send twice.
            if (dispatch.deferred.length) {
              deferredRules++;
              if (approvals) approvals.hold = true;
              console.warn(`[cron] rule ${row.id}: ${dispatch.deferred.length} channel(s) deferred before claim`);
              continue;
            }
            await env.HEALTH_DB.prepare(
              "UPDATE alert_rules SET last_value = ?, updated_at = ?, last_fired_at = ? WHERE id = ?" +
                (dispatch.nobody ? ` AND NOT ${HAS_CHANNEL}` : "") // confirmed just now: the next tick sends it
            ).bind(snapshot, Date.now(), now, row.id).run().catch(() => {});
          } catch (e) {
            if (approvals) approvals.hold = true;
            console.warn(`[cron] rule ${row.id} failed:`, redactAddresses(e.message));
          }
        }
      }

      if (capped || rows.length < pageLimit) break;
    }
    if (capped) break;
  }

  // The approvals count as read only now that every rule about them had its
  // turn: a run that is cut off before this reads them again.
  // The same goes for a wallet of which a rule did not have its turn because the
  // run stopped. A full answer of the explorer moves on in any case, or events
  // that others write could keep the scan in one place.
  let missed = [];
  if (capped && shared.approvals.size) {
    missed = await env.HEALTH_DB.prepare(
      `SELECT DISTINCT wallet_address FROM alert_rules WHERE kind = 'approval_change' AND is_active = 1 AND ${served}
         AND updated_at < ? AND wallet_address IN (SELECT value FROM json_each(?))`
    ).bind(tickStart, JSON.stringify([...shared.approvals.keys()])).all()
      .then((r) => r.results.map((x) => x.wallet_address), () => [...shared.approvals.keys()]);
  }
  for (const [wallet, read] of shared.approvals) {
    if (missed.includes(wallet) && !read.full) read.hold = true;
    meter.hold(-read.held);
    if (!read.hold) for (const commit of read.commits) await commit();
  }

  // A refused live read: resume there. Capped: resume after the last rule
  // handled. Full cycle: start over.
  if (checkpoint.available) {
    const next = firstUnread ?? (capped ? lastId : "");
    if (next !== start) {
      if (next) {
        await advanceCheckpoint(env, CURSOR_JOB, CURSOR_PARTITION, {
          expectedVersion: checkpoint.state === "present" ? checkpoint.version : null, cursor: next, asOf: Date.now(),
        }).catch((e) => console.warn("[cron] could not store the rule cursor:", redactAddresses(e.message)));
      } else {
        await env.HEALTH_DB.prepare("DELETE FROM job_checkpoints WHERE job = ? AND partition_key = ? AND version = ?")
          .bind(CURSOR_JOB, CURSOR_PARTITION, checkpoint.version).run()
          .catch((e) => console.warn("[cron] could not reset the rule cursor:", redactAddresses(e.message)));
      }
    }
  }

  if (shared.reader) {
    // Shadow comparisons, from what the tick left of its budget, after every alert was sent.
    await shared.reader.settle();
    if (shared.reader.mode === "on") {
      const health = shared.reader.input("lending_health");
      shared.log({ event: "chain_reader_alert_scan", chains: Object.fromEntries(TIER1.filter((c) => shared.reader.modeOf(c.id) === "on").map(({ id }) => [id, {
        lending_health: { ...health.sourceOf(id), read_status: health.readStatus(id), block: health.blockOf(id) },
        approvals: { final_block: shared.finalHeads.get(id) || null, fallbacks: shared.fallbacks[id] || {} },
      }])) });
    }
  }

  // Oldest waiting rule (#757): active rules this tick did not evaluate,
  // by the time they were last evaluated or edited (updated_at).
  let waiting = null;
  try {
    const w = await env.HEALTH_DB.prepare(
      "SELECT COUNT(*) AS n, MIN(updated_at) AS t FROM alert_rules WHERE is_active = 1 AND " + served + " AND updated_at < ?"
    ).bind(tickStart).first();
    waiting = { not_evaluated_this_tick: Number(w?.n || 0), oldest_waiting_ms: w?.t != null ? Math.max(0, Date.now() - Number(w.t)) : null };
  } catch (e) {
    console.warn("[cron] could not read the waiting backlog:", redactAddresses(e.message));
  }

  // A capped tick reports `aborted` (budget exhausted, carried to the next
  // tick) so the lag view shows `capped` instead of a silent success.
  return {
    ok: true, processed, fired, deferred: deferredRules, capped, live_read_refused: unread,
    ...(budgetStop ? { stopped_on: "d1_budget" } : {}), ...(timeStop ? { stopped_on: "time" } : {}),
    d1_calls: meter.used(), ...(Number.isFinite(meter.limit) ? { d1_budget: meter.limit } : {}),
    waiting,
    ...(held?.messages || held?.waiting || held?.expired || held?.removed ? { held } : {}),
    outcome: capped ? "aborted" : "ok",
    attempted: processed, succeeded: processed,
    ...(firstUnread != null || capped ? { resume_after: firstUnread ?? lastId } : {}),
  };
}

/** One rendered message to one channel. */
async function sendMessage(env, ch, m, id) {
  if (ch.kind === "email") return emailConfigured(env) ? sendEmail(env, { to: ch.destination, subject: m.subject, html: m.html, text: m.text }) : { ok: false, error: "email_not_configured" };
  if (ch.kind === "telegram") return telegramConfigured(env) ? sendTelegram(env, { chatId: ch.destination, text: m.telegram }) : { ok: false, error: "telegram_not_configured" };
  // Checks the address again and needs the channel's secret.
  return sendWebhook(env, { url: ch.destination, secret: ch.secret, deliveryId: id, payload: m.webhook });
}

// What is stored as the rule's last reading. `at` is when the value was read, so
// that the Alerts page does not show an old one as new: a reading that is kept
// because nothing answered keeps its time, and one taken from a stored score has
// the time of that score.
function datedReading(rule, state, { snapshot, held }) {
  if (!snapshot || held) return snapshot || null;
  // No chain was read: the approvals in it are the ones of the last reading.
  if (rule.kind === "approval_change" && state.approvals === null) return { ...snapshot, at: safeJson(rule.last_value)?.at };
  const from = { score_change: state.score, health_factor: state.health, liquidation_risk: state.health, approval_change: state.approvals }[rule.kind];
  return { ...snapshot, at: from && "readAt" in from ? from.readAt : Date.now() };
}

/* ---------- per-rule dispatch ---------- */

/**
 * Sends a fired rule to its verified channels. Returns
 * { sent, rejected, unknown, deferred, skipped } lists of channel ids, and
 * `later`: channel → claim, for the refusals that may pass (mayPass).
 *
 * #757: no channel is sent without a durable claim. The claim is a row
 * whose primary key is derived from (rule, channel, the cooldown anchor and
 * the stored reading the tick read), so two overlapping ticks, or a retry after an interrupted
 * tick, compute the same key and only one INSERT can succeed. A failed or
 * rejected claim defers the channel: zero sends, and the caller keeps the
 * rule's cooldown where it was.
 *
 * The channels are sent to side by side, so that one that does not answer does
 * not hold up the others. `nobody` is set when no channel is confirmed.
 */
async function dispatchRule(env, rule, evalRes, meter, shared) {
  const out = { sent: [], rejected: [], unknown: [], deferred: [], skipped: [], held: [], later: new Map() };
  // Load this user's verified channels matching the rule's channel kinds
  const placeholders = rule.channels.map(() => "?").join(",");
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT id, kind, destination, secret, (kind <> 'webhook' OR ${onPlanSql("alert_channels.user_id", "plus")}) AS in_plan FROM alert_channels
     WHERE user_id = ? AND ${NOT_SUSPENDED} AND is_verified = 1 AND kind IN (${placeholders})`
  ).bind(rule.user_id, ...rule.channels).all();

  if (!results || !results.length) {
    // Suspended, or without a plan, since the page was read: the rule waits.
    // Otherwise there is no verified channel: a suppressed delivery for audit.
    const { served } = await env.HEALTH_DB.prepare(`SELECT EXISTS (SELECT 1 FROM alert_rules WHERE id = ? AND ${ALLOWED}) AS served`).bind(rule.id).first();
    if (!served) { out.deferred.push({ channel: null, reason: "not_allowed" }); return out; }
    await logDelivery(env, rule, null, "suppressed", evalRes, "no_verified_channel");
    out.nobody = true;
    return out;
  }

  if (!shared.prefs.has(rule.user_id)) shared.prefs.set(rule.user_id, await readPrefs(env.HEALTH_DB, rule.user_id));

  // With a D1 budget that may not be enough for all of them they go one after
  // another, so that each one sees what is left.
  const enough = meter.left() >= D1_RESERVE + CHANNEL_MAX_D1 * results.length + 1;
  const lanes = Array.from({ length: enough ? Math.min(SENDS_AT_ONCE, results.length) : 1 }, () => []);
  results.forEach((ch, i) => lanes[i % lanes.length].push(ch));
  const at = Date.now(); // every message about this alert names the same time
  await Promise.all(lanes.map((lane) => sendInTurn(env, rule, evalRes, meter, shared, lane, out, at)));

  // An endpoint that is too slow for this run must not keep the rule due once
  // another channel has the alert: that channel would get it again whenever the
  // reading moves, or never again while the claim on it stands.
  const reached = out.sent.length || out.unknown.length || out.held.length || out.skipped.some((s) => s.reason === "claim_done");
  // Nobody has the alert, and a provider only said "not now": the next run
  // tries again. Its row stays as a failed try, under another id than the claim.
  if (!reached) {
    for (const id of out.rejected.filter((ch) => out.later.has(ch))) {
      if (meter.left() <= D1_RESERVE + 1) break;
      if (await releaseClaim(env, rule, id, out.later.get(id))) out.deferred.push({ channel: id, reason: "provider_busy" });
    }
  }
  // A channel that may no longer have the alert is not one to wait for.
  if (reached) out.deferred = out.deferred.filter((d) => d.reason !== "not_allowed");
  if (reached && out.deferred.every((d) => d.reason === "endpoint_slow") && meter.left() > D1_RESERVE + out.deferred.length) {
    for (const d of out.deferred.splice(0)) {
      await logDelivery(env, rule, results.find((ch) => ch.id === d.channel), "failed", evalRes, "endpoint_slow");
    }
  }
  return out;
}

/** Sends a fired rule to some of its channels, one after another, and adds to the lists in `out`. */
async function sendInTurn(env, rule, evalRes, meter, shared, results, out, at) {
  const html  = formatAlertHtml(rule, evalRes, at);
  const text  = formatAlertText(rule, evalRes, at);
  const tgMsg = formatAlertTelegram(rule, evalRes, at);
  const subject = alertSubject(rule, evalRes);

  for (const ch of results) {
    let delivery;
    let deliveryId = null;
    // #757: a channel costs up to CHANNEL_MAX_D1 calls (claim, claim check,
    // completion) plus the rule's cooldown write. Without that allowance it
    // is deferred, unclaimed, rather than overrunning the reserve.
    if (meter.left() < D1_RESERVE + CHANNEL_MAX_D1 + 1) {
      out.deferred.push({ channel: ch.id, reason: "d1_budget" });
      continue;
    }
    try {
      const until = ch.in_plan ? heldUntil(shared.prefs.get(rule.user_id), ch.id, rule, Date.now()) : null;
      if (until != null) {
        const claim = await startDelivery(env, rule, ch, evalRes, until);
        if (claim.id || claim.done) out.held.push(ch.id); else out.deferred.push({ channel: ch.id, reason: claim.reason });
        continue;
      }
      if (ch.kind === "email") {
        if (!emailConfigured(env)) {
          await logDelivery(env, rule, ch, "failed", evalRes, "email_not_configured");
          out.skipped.push(ch.id);
          continue;
        }
        // Audit-first: write a 'pending' row BEFORE the network call so a
        // worker timeout / crash mid-send still leaves a recoverable trail.
        const claim = await startDelivery(env, rule, ch, evalRes);
        if (!claim.id) { if (claim.unknown) out.unknown.push(ch.id); else (claim.done ? out.skipped : out.deferred).push({ channel: ch.id, reason: claim.reason }); continue; }
        deliveryId = claim.id;
        delivery = await sendEmail(env, { to: ch.destination, subject, html, text });
      } else if (ch.kind === "telegram") {
        if (!telegramConfigured(env)) {
          await logDelivery(env, rule, ch, "failed", evalRes, "telegram_not_configured");
          out.skipped.push(ch.id);
          continue;
        }
        const claim = await startDelivery(env, rule, ch, evalRes);
        if (!claim.id) { if (claim.unknown) out.unknown.push(ch.id); else (claim.done ? out.skipped : out.deferred).push({ channel: ch.id, reason: claim.reason }); continue; }
        deliveryId = claim.id;
        delivery = await sendTelegram(env, { chatId: ch.destination, text: tgMsg });
      } else if (ch.kind === "webhook") {
        if (!ch.in_plan) {
          await logDelivery(env, rule, ch, "suppressed", evalRes, "webhook_not_in_plan");
          out.skipped.push(ch.id);
          continue;
        }
        // It did not answer, or has had its share: waiting for it again would
        // hold up everybody's alerts. The rule stays due for the next run,
        // unless another channel has the alert (dispatchRule). An approval is
        // recorded as not sent.
        // The share belongs to the account, so that nobody uses up another's on
        // the same host, and to the host, so that other addresses there are no
        // way around it.
        const mine = rule.user_id, there = `${mine} ${hostOf(ch.destination)}`, from = Date.now();
        const waited = (key) => shared.waited.get(key) || 0;
        if (waited(there) >= ENDPOINT_MS || waited(mine) >= ACCOUNT_MS) {
          if (rule.kind === "approval_change") {
            await logDelivery(env, rule, ch, "failed", evalRes, "endpoint_slow");
            out.skipped.push(ch.id);
          } else out.deferred.push({ channel: ch.id, reason: "endpoint_slow" });
          continue;
        }
        // Re-validate at send time: the row could predate the creation-time
        // guard, and a stored URL is still attacker-supplied input.
        const guard = validateWebhookUrl(ch.destination);
        if (!guard.ok) {
          await logDelivery(env, rule, ch, "failed", evalRes, `unsafe_webhook_url:${guard.error}`);
          out.skipped.push(ch.id);
          continue;
        }
        if (!ch.secret) {
          await logDelivery(env, rule, ch, "failed", evalRes, "webhook_secret_missing");
          out.skipped.push(ch.id);
          continue;
        }
        const claim = await startDelivery(env, rule, ch, evalRes);
        if (!claim.id) { if (claim.unknown) out.unknown.push(ch.id); else (claim.done ? out.skipped : out.deferred).push({ channel: ch.id, reason: claim.reason }); continue; }
        deliveryId = claim.id;
        delivery = await sendWebhook(env, {
          url: guard.url,
          secret: ch.secret,
          deliveryId,
          payload: formatAlertWebhook(rule, evalRes),
        });
        const took = Date.now() - from;
        shared.waited.set(there, delivery.error === "timeout" ? Infinity : waited(there) + took);
        shared.waited.set(mine, waited(mine) + took);
      } else {
        continue;
      }
      // Status determined by the actual delivery result. The crash-safe
      // path (see startDelivery) wrote a "pending" row first, so even an
      // exception below leaves an auditable trail.
      if (!delivery.ok && !knownRejection(delivery)) {
        // A timeout or a connection error after the request left: the
        // receiver may have acted on it. Not a known failure (#757).
        await markOutcomeUnknown(env, deliveryId, delivery.error);
        out.unknown.push(ch.id);
        continue;
      }
      await finishDelivery(env, deliveryId, delivery.ok ? "sent" : "failed", delivery.error || null);
      (delivery.ok ? out.sent : out.rejected).push(ch.id);
      if (!delivery.ok && mayPass(delivery)) out.later.set(ch.id, deliveryId);
    } catch (e) {
      if (deliveryId) {
        // Claimed, then the send threw: the provider may or may not have
        // accepted it. Leave the claim in 'sending' marked outcome_unknown
        // for reconciliation; its key refuses an automatic resend.
        await markOutcomeUnknown(env, deliveryId, e.message);
        out.unknown.push(ch.id);
      } else {
        await logDeliveryDirect(env, rule, ch, "failed", evalRes, withoutUrls(e.message));
        out.skipped.push(ch.id);
      }
    }
  }
}

/**
 * The durable claim (#757). Inserts the delivery row BEFORE the network
 * call, in status 'sending' with claimed_at set, under a deterministic
 * primary key: sha256 of (rule, channel, the rule's last_fired_at and its
 * reference as this tick read them). A retry of the same event reads the same
 * reference. Once the figure recovers the reference changes, so a later event
 * is not taken for the one already sent. The reference of an approval rule says
 * nothing of the approvals that came after it, so they are part of its key.
 * Returns { id } when this tick holds the claim, otherwise
 * { id: null, reason } with reason
 *   claim_exists        another tick (or an interrupted earlier one) holds it
 *   claim_done          an earlier tick finished it (sent or failed); no resend
 *   outcome_unknown     an earlier tick was stopped in the middle of the send
 *                       and its lease is over: no resend, but the cooldown
 *                       starts, or this rule would never fire again
 *   not_allowed         since the run read them the rule was switched off or no
 *                       longer names this kind, the channel is not confirmed or
 *                       is gone, or the account is suspended or without the plan
 *   claim_insert_failed D1 refused or failed the insert
 *   db_unavailable      no binding
 * The caller sends nothing without an id. (Before #757 a null id fell
 * through to the send: a fire-and-log branch.)
 */
export function claimKey(rule, channel, approvals = []) {
  const anchor = rule.last_fired_at == null ? 0 : Number(rule.last_fired_at);
  const about = approvals.length ? "|" + approvals.map(approvalKey).sort().join() : "";
  return "alc_" + sha256Hex(`alert-claim/2|${rule.id}|${channel?.id ?? ""}|${anchor}|${rule.last_value ?? ""}${about}`).slice(0, 32);
}

const eventId = (rule) => `${rule.id}:${rule.last_fired_at == null ? 0 : Number(rule.last_fired_at)}`;

async function startDelivery(env, rule, channel, evalRes, until = null) {
  if (!env.HEALTH_DB) return { id: null, reason: "db_unavailable" };
  const id = claimKey(rule, channel, rule.kind === "approval_change" ? evalRes.snapshot.new : []);
  const now = Date.now();
  try {
    const res = await env.HEALTH_DB.prepare(
      `INSERT INTO alert_deliveries
         (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at,
          event_id, claimed_at, until_at, reason)
       SELECT ?, ?, ?, ?, ?, ${until == null ? "'sending'" : "'deferred'"}, ?, NULL, NULL, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM alert_rules JOIN alert_channels ch ON ch.id = ? AND ch.user_id = alert_rules.user_id
         WHERE alert_rules.id = ? AND ${ALLOWED} AND ch.is_verified = 1
           AND ch.kind IN (SELECT value FROM json_each(alert_rules.channels_json))
           AND (ch.kind <> 'webhook' OR ${onPlanSql("alert_rules.user_id", "plus")}))`
    ).bind(
      // NULL, not a 'none' sentinel — the FK would reject a fabricated id and
      // the row (a suppression, usually) would be lost. See 0011.
      id, rule.id, channel?.id ?? null, rule.user_id, now,
      JSON.stringify({ kind: rule.kind, reason: evalRes.reason, snapshot: evalRes.snapshot }),
      eventId(rule), until == null ? now : null, until, until == null ? null : "quiet_period", channel.id, rule.id,
    ).run();
    return res.meta.changes ? { id } : { id: null, reason: "not_allowed" };
  } catch (e) {
    // Distinguish "someone holds this claim" from "the write failed": both
    // defer, but only the first is expected under overlapping ticks.
    const held = await env.HEALTH_DB.prepare("SELECT status, claimed_at FROM alert_deliveries WHERE id = ?")
      .bind(id).first().catch(() => null);
    // A terminal claim (sent, failed), or one held for quiet hours, means this logical event already had
    // its known outcome on this channel, e.g. the cooldown write after it
    // was lost: nothing to send, and nothing left to wait for.
    if (held && ["sent", "failed", "deferred", "suppressed"].includes(held.status)) return { id: null, reason: "claim_done", done: true };
    if (held && held.status === "sending" && held.claimed_at != null && now - held.claimed_at >= DEFAULT_POLICY.sending_lease_ms) {
      await markOutcomeUnknown(env, id, "interrupted");
      return { id: null, reason: "outcome_unknown", unknown: true };
    }
    if (held) return { id: null, reason: "claim_exists" };
    console.warn("[cron] claim insert failed:", redactAddresses(e.message));
    return { id: null, reason: "claim_insert_failed" };
  }
}

/**
 * A transport result is a known rejection when the receiver answered (an
 * HTTP status, a provider error body) or the message never left: refused
 * here, or no access to the mail provider. Anything else (timeout, reset,
 * DNS) is outcome unknown. So is a gateway that did not get an answer in time:
 * the endpoint behind it may have acted on the request.
 */
export function knownRejection(delivery) {
  if (delivery.status != null) return !NO_ANSWER_BEHIND.has(delivery.status);
  return /^(gmail_send_failed|gmail_token_failed|telegram_send_failed|telegram_api_error|unsafe_url|missing_|signing_failed|[a-z]+_not_configured)/
    .test(String(delivery.error || ""));
}

/** A refusal that says "not now": busy, too many requests, or no access to the mail provider. The message was not taken. */
function mayPass({ status, error }) {
  return status === 429 || status === 503 || /^gmail_(token_failed|send_failed: (429|503)\b)/.test(String(error || ""));
}

// Lets go of a refused claim, so that the next run can make it again. False when it has been tried often enough.
async function releaseClaim(env, rule, channelId, id) {
  const res = await env.HEALTH_DB.prepare(
    `UPDATE alert_deliveries SET id = ? WHERE id = ? AND status = 'failed'
       AND (SELECT COUNT(*) FROM alert_deliveries WHERE event_id = ? AND channel_id = ?) < ?`
  ).bind(newId(), id, eventId(rule), channelId, RETRIES).run().catch(() => null);
  return res?.meta.changes === 1;
}

const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ""; } };
// The owner of a rule reads these texts. An address in one can hold a key of ours.
const withoutUrls = (text) => String(text || "").replace(/\b[a-z]+:\/\/\S+/gi, "(address)");

async function markOutcomeUnknown(env, id, error) {
  try {
    await env.HEALTH_DB.prepare(
      `UPDATE alert_deliveries SET reason = 'outcome_unknown', error_message = COALESCE(error_message, ?) WHERE id = ? AND status = 'sending'`
    ).bind(`outcome_unknown:${withoutUrls(error).slice(0, 200)}`, id).run();
  } catch (e) {
    console.warn("[cron] could not mark outcome unknown:", redactAddresses(e.message));
  }
}

async function finishDelivery(env, id, status, error) {
  if (!env.HEALTH_DB || !id) return;
  const now = Date.now();
  try {
    await env.HEALTH_DB.prepare(
      `UPDATE alert_deliveries SET status = ?, error_message = ?, delivered_at = ? WHERE id = ?`
    ).bind(status, error || null, status === "sent" ? now : null, id).run();
  } catch (e) {
    console.warn("[cron] finishDelivery failed:", redactAddresses(e.message));
  }
}

// Last-resort write when we never managed to insert a pending row (e.g.
// D1 unavailable on the way in). Used only by the catch path.
async function logDeliveryDirect(env, rule, channel, status, evalRes, error) {
  const id = newId();
  const now = Date.now();
  try {
    await env.HEALTH_DB.prepare(
      `INSERT INTO alert_deliveries
         (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, rule.id, channel?.id ?? null, rule.user_id, now, status,
      JSON.stringify({ kind: rule.kind, reason: evalRes.reason, snapshot: evalRes.snapshot }),
      error || null,
      status === "sent" ? now : null,
    ).run();
  } catch (e) {
    console.warn("[cron] logDeliveryDirect failed:", redactAddresses(e.message));
  }
}

// Backwards-compat shim — older code paths in this file still call
// logDelivery() for non-send branches (e.g. "channel not configured").
async function logDelivery(env, rule, channel, status, evalRes, error) {
  return logDeliveryDirect(env, rule, channel, status, evalRes, error);
}

/* ---------- state assembly ----------
 *
 * Live-first, snapshot-fallback. The old version read the health factor out
 * of the last persisted health_scores row — but nothing ever wrote a health
 * factor into that row's source_json, so state.health was always null and
 * the health_factor / liquidation_risk kinds could never fire at all. Even
 * had the field existed, a 5-minute cron re-reading the user's last manual
 * scan is not monitoring; positions decay between scans.
 *
 * Now each tick reads the chain directly for the data a wallet's rules
 * actually need, under an explicit fetch budget (see makeBudget). When live
 * data can't be had — budget exhausted, RPC unreachable — the evaluator gets
 * the persisted snapshot if one exists, or nothing, and `not_ready` keeps
 * false alerts from firing. Prices are fetched once per tick and shared;
 * approvals are incremental log scans behind a per-wallet block cursor.
 */

/**
 * Tri-state Aave read: 'position' (with hf, or null hf when no debt),
 * 'none' (chain answered: no position), 'unknown' (couldn't ask). The
 * distinction matters because "no position anywhere" is an observation that
 * should override a stale snapshot, while "couldn't ask" must fall back to
 * it. lib/defi.js's reader collapses the last two, which is fine for
 * scoring (coverage flags carry the doubt) but not for deciding whether a
 * liquidation alert should stay quiet.
 */
async function readAaveHealth(chain, env, wallet, reader) {
  const pool = AAVE_V3_POOLS[chain.id];
  if (!pool) return { status: "none" };
  const r = await ethCall(chain, env, pool, abiEncodeSingleAddr(SEL_GET_USER_ACCOUNT_DATA, wallet), { reader });
  // An answer too short for its six words decodes to zeros, which would read as "no debt".
  if (typeof r !== "string" || r.length < 2 + 6 * 64) return { status: "unknown" };
  const collateral = abiHexWord(r, 0);
  const debt = abiHexWord(r, 1);
  if (collateral === 0n && debt === 0n) return { status: "none" };
  if (debt === 0n) return { status: "position", hf: null }; // supplying, nothing at risk
  return { status: "position", hf: Number(abiHexWord(r, 5)) / 1e18 };
}

/**
 * Live lowest health factor across Aave V3 and Compound V3 on the Tier-1
 * chains. Returns { source, healthFactor }:
 *   'live'             — the chain answered; healthFactor may be null
 *                        (positions exist but carry no debt, or none exist).
 *                        `partial` says that another position was not read,
 *                        so the lowest factor may be lower than this one
 *   'unknown'          — no factor, and a read failed: that is not "no debt";
 *                        caller should use the snapshot
 *   'budget_exhausted' — tick ran out of fetch allowance; ditto
 */
async function liveLendingHealth(env, wallet, { budget, reader: via, isFresh }) {
  const kv = env.DEFI_CACHE;
  const key = `hfpos:v1:${wallet.toLowerCase()}`;
  let cached = null;
  if (kv) {
    const hit = await kv.get(key, "json").catch(() => null);
    if (hit && Array.isArray(hit.positions)) cached = hit.positions;
  }

  const targets = cached
    ? cached
        .map((p) => ({ chain: CHAINS_BY_ID[p.chain], protocol: p.protocol }))
        .filter((t) => t.chain)
    : TIER1.flatMap((chain) => [
        { chain, protocol: "aave-v3" },
        { chain, protocol: "compound-v3" },
      ]);

  // Aave: one eth_call. Comet: supply+borrow, plus collateral reads when
  // borrowing (asset metadata is KV-cached by lib/defi.js).
  const cost = targets.reduce((n, t) => n + (t.protocol === "aave-v3" ? 1 : 4), 0);
  if (!budget.take(cost)) return { source: "budget_exhausted" };

  // The present path is paid for before the reader asks anything, so a node that
  // fails late cannot leave a loan unread. What the reader answered is given back.
  let paid = 0;
  const readers = new Map();
  for (const t of targets) {
    if (!via || via.modeOf(t.chain.id) === "off") continue;
    if (via.modeOf(t.chain.id) === "shadow") { readers.set(t.chain.id, via); continue; }
    if (!(await isFresh(t.chain.id))) continue;
    paid += t.protocol === "aave-v3" ? 1 : 4;
    const count = (legacy) => (served) => { paid--; return legacy(served); };
    readers.set(t.chain.id, {
      call: (chainId, to, data, legacy) => via.call(chainId, to, data, count(legacy)),
      callMany: (chainId, calls, legacy) => via.callMany(chainId, calls, count(legacy)),
    });
  }
  try { return await lowestHealth(env, wallet, { targets, cached, key, readers }); } finally { budget.left += Math.max(0, paid); }
}

async function lowestHealth(env, wallet, { targets, cached, key, readers }) {
  const kv = env.DEFI_CACHE;

  let lowest = null;
  let sawUnknown = false;
  const found = [];
  for (const t of targets) {
    if (t.protocol === "aave-v3") {
      const a = await readAaveHealth(t.chain, env, wallet, readers.get(t.chain.id));
      if (a.status === "unknown") sawUnknown = true;
      else if (a.status === "position") {
        found.push({ chain: t.chain.id, protocol: "aave-v3" });
        if (a.hf != null) lowest = lowest == null ? a.hf : Math.min(lowest, a.hf);
      }
    } else {
      try {
        const rows = await getCompoundV3Positions(t.chain, env, wallet, { reader: readers.get(t.chain.id) });
        for (const c of rows) {
          // A failed read comes back as a row without a position, and a debt whose collateral or
          // price was not read as a position without a factor. Neither says that nothing is at risk.
          if (c.readFailed || (c.borrowAmount > 0 && c.healthFactor == null)) sawUnknown = true;
          if (!c.hasPosition) continue;
          found.push({ chain: t.chain.id, protocol: "compound-v3" });
          if (typeof c.healthFactor === "number" && Number.isFinite(c.healthFactor)) {
            lowest = lowest == null ? c.healthFactor : Math.min(lowest, c.healthFactor);
          }
        }
      } catch {
        sawUnknown = true;
      }
    }
  }

  // No factor AND at least one read failed: we cannot distinguish "nothing at
  // risk" from "couldn't look", so report unknown. The list is kept only when
  // everything answered: a later tick looks at nothing that is not on it.
  if (sawUnknown) return lowest == null ? { source: "unknown" } : { source: "live", healthFactor: lowest, partial: true };

  if (!cached && kv) {
    await kv
      .put(key, JSON.stringify({ positions: found }), {
        expirationTtl: found.length ? HF_POS_TTL : HF_POS_EMPTY_TTL,
      })
      .catch(() => {});
  }
  return { source: "live", healthFactor: lowest };
}

/**
 * Resolve prices once per rule batch for every (chain, token) named by a
 * price rule. Global by nature — two wallets watching the same token share
 * one lookup — and the price lib's own 60s KV cache absorbs the 5-minute
 * cron cadence.
 */
async function prefetchPrices(env, rows, shared) {
  const byChain = new Map();
  for (const r of rows) {
    if (r.kind !== "price") continue;
    const p = safeJson(r.params_json) || {};
    const chainId = p.chain || "ethereum";
    const token = String(p.token || "").toLowerCase();
    if (!token || !CHAINS_BY_ID[chainId]) continue;
    if (shared.prices[`${chainId}:${token}`] !== undefined) continue;
    const set = byChain.get(chainId) || new Set();
    set.add(token);
    byChain.set(chainId, set);
  }
  for (const [chainId, tokens] of byChain) {
    if (!shared.budget.take(2)) break;
    const chain = CHAINS_BY_ID[chainId];
    const priced = await priceTokensWithFallback(
      chain, env, [...tokens].map((t) => ({ contract: t })), "USD",
    ).catch(() => ({}));
    for (const t of tokens) {
      const v = priced[t] && Number(priced[t].usd);
      if (Number.isFinite(v) && v > 0) shared.prices[`${chainId}:${t}`] = v;
    }
  }
}

/**
 * Approvals granted since the wallet's last scanned block, per Tier-1 chain.
 *
 * The first tick a wallet is seen, the cursor is set to the chain tip and
 * nothing is reported — alerting on the wallet's entire approval history the
 * moment a rule is created would be noise, not news. After that, each tick
 * scans (cursor, tip] and advances the cursor only when the scan succeeded,
 * so a failed scan retries the same range instead of skipping it.
 *
 * On a chain that the chain reader serves with an approved finality rule, the
 * scan goes up to the final block instead (scanFinal). When that cannot be read,
 * the present path answers.
 *
 * Returns { list, revoked, commits, held, hold, refused, full }. The caller runs the `commits`,
 * which advance the cursors, once the rules have used the list, and lets go of the `held`
 * D1 calls. `readAt` on the list is when it was read; the list is null when no chain answered.
 */
async function fetchNewApprovals(env, wallet, shared, meter) {
  const out = { list: [], revoked: [], commits: [], held: 0, hold: false, refused: false, full: false, answered: 0 };
  shared.budget.refused = false;
  for (const chain of TIER1) {
    const policy = finalPolicy(shared.reader, chain.id);
    const writes = CURSOR_WRITE_D1 + (policy ? FINAL_ROW_D1 - 1 : 0);
    if (meter.left() < D1_RESERVE + RULE_MIN_D1 + CHANNEL_MAX_D1 + CURSOR_READ_D1 + writes + (policy ? 1 : 0)) break;
    const ctx = { env, chain, wallet, shared, meter, policy, writes, out };
    if (policy) {
      const failed = await scanFinal(ctx);
      if (!failed) continue;
      shared.fallback(chain.id, failed);
    } else if (shared.reader?.modeOf(chain.id) === "on") shared.fallback(chain.id, "no_approved_finality_rule");
    await scanPresent(ctx);
  }
  // Nobody answered: null, never an empty list, which would read as "no approvals".
  if (out.answered) out.list.readAt = Date.now(); else out.list = null;
  out.refused = shared.budget.refused;
  return out;
}

/** The cursor of a chain and, where approvals are read up to a final block, the second row beside it. Read once. */
async function approvalStart(ctx) {
  const { env, chain, wallet, policy } = ctx;
  ctx.cursor ??= await readApprovalCursor(env, chain.id, wallet);
  // Without a place for the second row, an approval that was sent could be sent again.
  if (policy && ctx.cursor.durable) ctx.final ??= await readFinalRow(env, chain.id, wallet);
  return ctx.cursor.value;
}

/** The first look at a wallet: only where the next scan starts. */
async function firstLook(ctx, tip, row) {
  const { env, chain, wallet, cursor, final, out } = ctx;
  if (final && !(await writeFinalRow(env, chain.id, wallet, final, { block: tip, logs: [], ...row }))) return;
  await writeApprovalCursor(env, chain.id, wallet, tip, cursor);
  out.answered++;
}

/**
 * What a scan up to `to` found, for the rules, and how it is kept once they had their
 * turn. The second row goes first: a cursor that moves without it would forget which
 * approvals were dealt with.
 */
function keepScan(ctx, to, res, row) {
  const { env, chain, wallet, meter, cursor, final, writes, out } = ctx;
  const known = new Set((final?.row?.logs || []).map((l) => l.id));
  out.answered++;
  out.list.push(...res.approvals.filter((_, i) => !known.has(res.ids[i])));
  out.revoked.push(...res.revoked);
  out.commits.push(async () => {
    if (final && !(await writeFinalRow(env, chain.id, wallet, final, { block: to, ...row, logs: keepIds(final.row?.logs || [], res, to) }))) return;
    await writeApprovalCursor(env, chain.id, wallet, to, cursor);
  });
  meter.hold(writes);
  out.held += writes;
}

/** The present path: up to the newest block, from Etherscan. */
async function scanPresent(ctx) {
  const { env, chain, wallet, shared, out } = ctx;
  let tip = shared.blockNums.get(chain.id);
  if (tip === undefined) {
    tip = shared.budget.take(1) ? await getLatestBlockNumber(chain, env) : null;
    shared.blockNums.set(chain.id, tip);
  }
  if (!tip) { if (shared.budget.left < 1) shared.budget.refused = true; return; }

  const cur = await approvalStart(ctx);
  // It names no hash, so a scan up to a final block does not trust this cursor (sameBlock).
  if (!Number.isFinite(cur) || cur <= 0) return firstLook(ctx, tip, { hash: null, final: null });
  if (tip <= cur) { out.answered++; return; }
  if (!shared.budget.take(1)) return;

  let res = null;
  const scan = async () => { res = await scanApprovalLogs(chain, env, wallet, cur + 1, tip); return res.ok ? res.approvals : null; };
  if (shared.reader?.modeOf(chain.id) === "shadow") {
    await shared.reader.input("approvals").readAs(chain.id, "getLogs", { fromBlock: cur + 1, toBlock: tip, topics: approvalTopics(wallet) },
      (logs) => readApprovalLogs(chain, logs.filter((l) => l.blockNumber <= res.readTo)).approvals, scan);
  } else await scan();
  if (!res.ok) return; // keep the cursor; retry this range next tick
  if (res.readTo < tip) out.full = true;
  keepScan(ctx, res.readTo, res, { hash: null, final: ctx.final?.row?.final ?? null });
}

/**
 * Through the chain reader, up to the final block. Returns why it could not, and
 * then nothing was changed that the present path does not also change.
 */
async function scanFinal(ctx) {
  const { chain, wallet, shared, policy, out } = ctx, { reader } = shared;
  if (!shared.finalHeads.has(chain.id)) shared.finalHeads.set(chain.id, await finalHead(reader, chain.id, policy));
  const { number: tip, hash, reason } = shared.finalHeads.get(chain.id);
  if (reason) return reason;

  const cur = await approvalStart(ctx), row = { hash, final: tip };
  if (!ctx.final) return "no_second_row";
  if (!Number.isFinite(cur) || cur <= 0) { await firstLook(ctx, tip, row); return null; }
  if (tip <= cur) { out.answered++; return null; }

  let from = cur;
  const known = await sameBlock(reader, chain.id, ctx.final.row, cur);
  if (known.reason) return known.reason;
  if (!known.same) {
    // The block at the cursor was replaced, or the present path set it.
    const back = await backTo(reader, chain.id, ctx.final.row, cur, tip);
    if (back.reason) return back.reason;
    from = back.block;
  }
  const res = await finalApprovals(reader, chain, wallet, from + 1, tip);
  if (res.reason) return res.reason;
  keepScan(ctx, tip, res, row);
  return null;
}

// The approval-scan cursor is durable in D1 (#145): job_checkpoints, job
// "approval-scan", partition "<chainId>:<wallet>". KV keeps a write-through
// copy under the old key, as a cache only. Before this, KV was the only
// copy, so an evicted or lost key re-bootstrapped the wallet at the chain
// tip and silently skipped every approval since the last scan.
// Migration: read D1 first; if D1 has no row, take a legacy KV value once
// and write it to D1. Without the job-state tables (migration 0016 not
// applied), behaviour is the old KV-only path.
export const APPROVAL_CURSOR_JOB = "approval-scan";
const approvalKvKey = (chainId, wallet) => `apprcur:v1:${chainId}:${wallet.toLowerCase()}`;

export async function readApprovalCursor(env, chainId, wallet) {
  const part = `${chainId}:${wallet.toLowerCase()}`;
  const cp = await readCheckpoint(env, APPROVAL_CURSOR_JOB, part).catch(() => ({ available: false }));
  if (cp.available && cp.state === "present") return { value: Number(cp.cursor), version: cp.version, source: "d1", durable: true };
  const kv = env.DEFI_CACHE ? Number(await env.DEFI_CACHE.get(approvalKvKey(chainId, wallet)).catch(() => null)) : NaN;
  if (!cp.available) return { value: kv, version: null, source: "kv", durable: false };
  if (Number.isFinite(kv) && kv > 0) {
    const m = await advanceCheckpoint(env, APPROVAL_CURSOR_JOB, part, { expectedVersion: null, cursor: String(kv), asOf: Date.now() }).catch(() => null);
    if (m && m.ok) return { value: kv, version: m.version, source: "kv_migrated", durable: true };
    const again = await readCheckpoint(env, APPROVAL_CURSOR_JOB, part).catch(() => ({ available: false }));
    if (again.available && again.state === "present") return { value: Number(again.cursor), version: again.version, source: "d1", durable: true };
  }
  return { value: NaN, version: null, source: "none", durable: cp.available };
}

export async function writeApprovalCursor(env, chainId, wallet, block, prev = {}) {
  const part = `${chainId}:${wallet.toLowerCase()}`;
  let ok = true;
  if (prev.durable) {
    const r = await advanceCheckpoint(env, APPROVAL_CURSOR_JOB, part, { expectedVersion: prev.version ?? null, cursor: String(block), asOf: Date.now() })
      .catch((e) => { console.warn("[cron] could not store the approval cursor:", redactAddresses(e.message)); return { ok: false }; });
    ok = !!r.ok; // a lost race keeps the other writer's cursor
  }
  if (ok && env.DEFI_CACHE) await env.DEFI_CACHE.put(approvalKvKey(chainId, wallet), String(block)).catch(() => {});
  return ok;
}

async function fetchWalletState(env, wallet, kinds, shared) {
  const state = {
    refused: new Set(), // kinds whose live read the fetch budget refused
    score: null, health: null,
    prices: shared.prices, protocol_events: [],
  };

  // Last persisted score row — score_change compares persisted scans by
  // design, and the row doubles as the health-factor fallback.
  const row = await env.HEALTH_DB.prepare(
    `SELECT score, source_json, computed_at FROM health_scores
     WHERE wallet = ? ORDER BY computed_at DESC LIMIT 1`
  ).bind(wallet.toLowerCase()).first();
  const usable = row && !holdBackCurrentScore(row) && scoreInScale(row.score);
  const src = usable ? safeJson(row.source_json) || {} : {};
  if (usable) state.score = { value: row.score, readAt: row.computed_at };

  if (kinds.has("health_factor") || kinds.has("liquidation_risk")) {
    const live = await liveLendingHealth(env, wallet, { budget: shared.budget, reader: shared.reader?.input("lending_health"), isFresh: shared.isFresh });
    if (live.source === "budget_exhausted") { state.refused.add("health_factor"); state.refused.add("liquidation_risk"); }
    const snap = src.health_factor ?? src.healthFactor;
    if (live.partial && snap != null && Number(snap) < live.healthFactor) {
      // The position behind the stored factor may be the one that was not read.
      state.health = { healthFactor: Number(snap), source: "snapshot", readAt: row.computed_at };
    } else if (live.source === "live") {
      state.health = live.healthFactor != null
        ? { healthFactor: live.healthFactor, source: "live", ...(live.partial ? { partial: true } : {}) }
        : { healthFactor: null, noDebt: true, source: "live" }; // read completely: no debt, so no figure
    } else {
      if (snap != null) state.health = { healthFactor: Number(snap), source: "snapshot", readAt: row.computed_at };
      console.warn(`[cron] live HF unavailable for ${walletRef(wallet)} (${live.source}); ` +
        (snap != null ? "using persisted snapshot" : "no snapshot either — rules stay quiet"));
    }
  }

  return state;
}

function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }
