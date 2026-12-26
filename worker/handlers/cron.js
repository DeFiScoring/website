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
  approvalKey, evaluateRule,
  alertSubject, formatAlertHtml, formatAlertText, formatAlertTelegram, formatAlertWebhook,
} from "../lib/alerts.js";
import { CHAINS, CHAINS_BY_ID } from "../lib/chains.js";
import { AAVE_V3_POOLS } from "../lib/defi-protocols.js";
import { ethCall, abiEncodeSingleAddr, abiHexWord, getLatestBlockNumber } from "../lib/providers.js";
import { getCompoundV3Positions } from "../lib/defi.js";
import { priceTokensWithFallback } from "../lib/prices.js";
import { scanApprovalLogs } from "../lib/approvals.js";
import { send as sendEmail, isConfigured as emailConfigured } from "../lib/email.js";
import { send as sendTelegram, isConfigured as telegramConfigured } from "../lib/telegram.js";
import { send as sendWebhook, validateWebhookUrl } from "../lib/webhook.js";
import { newId } from "../lib/auth.js";
import { sha256Hex } from "../lib/audit.js";
import { DEFAULT_POLICY } from "../lib/alert-delivery.js";
import { onPlanSql } from "../lib/tiers.js";
import { withScoringBudget } from "../lib/scoring-fetch.js";
import { readCheckpoint, advanceCheckpoint } from "../lib/jobs.js";
import { walletRef, redactAddresses } from "../lib/log-redact.js";

const RULE_BATCH = 100;          // process up to 100 rules per scan
// D1 call accounting for an explicit per-tick budget (#757). Estimates of
// the most each step can spend; test/alert-claim-cron.mjs checks that a
// budgeted tick never exceeds its budget.
const D1_RESERVE = 4;      // checkpoint write (up to 2) + oldest-waiting read + slack
const RULE_MIN_D1 = 2;     // channel lookup, reference/cooldown write
const STATE_MAX_D1 = 1;    // stored score read
const CURSOR_READ_D1 = 3;  // approval cursor of one chain: read, or taken over from KV
const CURSOR_WRITE_D1 = 2; // its write, and one more read when another run was first
const CHANNEL_MAX_D1 = 3;  // claim insert, held-claim check, completion write

/** Counts D1 calls made through the wrapped binding against a budget. */
export function d1Meter(budget) {
  const n = Number(budget);
  const limit = budget != null && budget !== "" && Number.isFinite(n) && n >= 0 ? n : Infinity;
  let used = 0;
  const count = (fn) => (...a) => { used++; return fn(...a); };
  const stmt = (st) => ({
    bind: (...a) => stmt(st.bind(...a)),
    run: count((...a) => st.run(...a)),
    all: count((...a) => st.all(...a)),
    first: count((...a) => st.first(...a)),
    raw: count((...a) => st.raw(...a)),
  });
  return {
    limit,
    used: () => used,
    left: () => limit - used,
    wrap: (db) => db && new Proxy(db, {
      get(t, k) {
        if (k === "prepare") return (sql) => stmt(t.prepare(sql));
        if (k === "batch") return count((...a) => t.batch(...a));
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
const MAX_RULES_PER_RUN = 1000;  // hard cap to bound CPU per cron tick
const MAX_RUN_MS = 4 * 60_000;   // ends before the next run starts; the next one goes on from there
const SENDS_AT_ONCE = 5;         // a Worker has at most six requests open at a time
const CHAIN_READ_MS = 8_000;     // for one answer from a node, a block explorer or a price source
const ENDPOINT_MS = 20_000;      // what one webhook endpoint may take of a run, over all rules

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
  const shared = { budget: makeBudget(env), prices: {}, blockNums: new Map(), approvalScans: new Map() };
  shared.waited = new Map(); // webhook address → how long it has kept this run waiting
  // Rules whose live read the fetch budget refused. The next tick starts at
  // the first of them, or the same wallets would go unread every time.
  let unread = 0, firstUnread = null, previousId = null;
  // Alerts belong to the paid plans. Without one, like during a suspension,
  // rules are neither checked nor sent, and go on when there is a plan again.
  const served = `${NOT_SUSPENDED} AND ${onPlanSql("alert_rules.user_id", "pro")}`;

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
      const kindsByWallet = new Map(), approvalRules = new Map();
      for (const r of rows) {
        const k = kindsByWallet.get(r.wallet_address) || new Set();
        k.add(r.kind);
        kindsByWallet.set(r.wallet_address, k);
        if (r.kind === "approval_change") approvalRules.set(r.wallet_address, [...(approvalRules.get(r.wallet_address) || []), r]);
      }
      const stateByWallet = new Map();

      for (const row of rows) {
        const wallet = row.wallet_address;
        // Room for the rule, its wallet state if not fetched yet, and one
        // channel, so a firing rule is not routinely deferred at the edge.
        // The first rule of a run starts in any case: with a small budget it
        // reads the approvals of fewer chains (readApprovals).
        const need = RULE_MIN_D1 + CHANNEL_MAX_D1 + (stateByWallet.has(wallet) ? 0 : STATE_MAX_D1 +
          (approvalRules.has(wallet) && lastId !== start ? TIER1.length * (CURSOR_READ_D1 + CURSOR_WRITE_D1) : 0));
        if (meter.left() < D1_RESERVE + need) { capped = true; budgetStop = true; break; }
        if (Date.now() - tickStart >= MAX_RUN_MS) { capped = true; timeStop = true; break; }
        lastId = row.id;
        if (!stateByWallet.has(wallet)) {
          try {
            stateByWallet.set(wallet, await fetchWalletState(env, wallet, kindsByWallet.get(wallet), shared, approvalRules.get(wallet), meter));
          } catch (e) {
            // can't fetch state — skip this wallet's rules this tick
            console.warn(`[cron] state fetch failed for ${walletRef(wallet)}:`, redactAddresses(e && e.message));
            stateByWallet.set(wallet, null);
          }
        }
        const before = previousId;
        previousId = row.id;
        const walletState = stateByWallet.get(wallet);
        if (walletState == null) continue;
        if (row.kind === "price" && !pricesRead) {
          pricesRead = true;
          shared.budget.refused = false;
          await prefetchPrices(env, rows, shared);
          pricesRefused = shared.budget.refused;
        }
        {
          processed++;
          try {
            const rule = {
              ...row,
              params:    safeJson(row.params_json) || {},
              channels:  safeJson(row.channels_json) || [],
              last_value: row.last_value,
            };
            const seen = row.kind === "approval_change" ? approvalsFor(row, shared) : null;
            const state = seen ? { ...walletState, approvals: seen.approvals } : walletState;
            // Approvals up to `blocks` were already dealt with, so everything
            // read now is new, also a second grant to the same spender.
            const evalRes = evaluateRule(seen ? { ...rule, last_value: null } : rule, state);
            // Without a reading an empty reference stays empty: anything in its
            // place would give a deferred event another claim key. Where no chain
            // answered about approvals the last reading stays with its time: an
            // empty list would read as "no approvals".
            const nothingRead = seen && seen.approvals.readAt == null;
            const reading = nothingRead ? safeJson(row.last_value) : datedReading(rule, state, seen ? { ...evalRes, snapshot: { approvals: [], ...evalRes.snapshot, blocks: seen.blocks } } : evalRes);
            const snapshot = reading ? JSON.stringify(reading) : null;
            const refused = walletState.refused.has(row.kind) ||
              (row.kind === "price" && pricesRefused && /^not_ready:/.test(evalRes.reason || ""));
            if (refused) {
              unread++;
              // Start at this rule, unless this tick already did: then after
              // it, so one wallet that needs too much cannot hold up the rest.
              if (firstUnread == null) firstUnread = before ?? row.id;
              if (!evalRes.fire && !seen) continue; // not evaluated: its reference and time stay
            }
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
              // that is still crossed when the cooldown ends is sent then.
              await env.HEALTH_DB.prepare("UPDATE alert_rules SET updated_at = ? WHERE id = ?").bind(now, row.id).run().catch(() => {});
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
              console.warn(`[cron] rule ${row.id}: ${dispatch.deferred.length} channel(s) deferred before claim`);
              continue;
            }
            await env.HEALTH_DB.prepare(
              "UPDATE alert_rules SET last_value = ?, updated_at = ?, last_fired_at = ? WHERE id = ?" +
                (dispatch.nobody ? ` AND NOT ${HAS_CHANNEL}` : "") // confirmed just now: the next tick sends it
            ).bind(snapshot, Date.now(), now, row.id).run().catch(() => {});
          } catch (e) {
            console.warn(`[cron] rule ${row.id} failed:`, redactAddresses(e.message));
          }
        }
      }

      if (capped || rows.length < pageLimit) break;
    }
    if (capped) break;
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
    outcome: capped ? "aborted" : "ok",
    attempted: processed, succeeded: processed,
    ...(firstUnread != null || capped ? { resume_after: firstUnread ?? lastId } : {}),
  };
}

// What is stored as the rule's last reading. `at` is when the value was read, so
// that the Alerts page does not show an old one as new: a reading that is kept
// because nothing answered keeps its time, and one taken from a stored score has
// the time of that score.
function datedReading(rule, state, { snapshot, held }) {
  if (!snapshot || held) return snapshot || null;
  const from = { score_change: state.score, health_factor: state.health, liquidation_risk: state.health, approval_change: state.approvals }[rule.kind];
  return { ...snapshot, at: from && "readAt" in from ? from.readAt : Date.now() };
}

/* ---------- per-rule dispatch ---------- */

/**
 * Sends a fired rule to its verified channels. Returns
 * { sent, rejected, unknown, deferred, skipped } lists of channel ids.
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
  const out = { sent: [], rejected: [], unknown: [], deferred: [], skipped: [] };
  // Load this user's verified channels matching the rule's channel kinds
  const placeholders = rule.channels.map(() => "?").join(",");
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT id, kind, destination, secret, (kind <> 'webhook' OR ${onPlanSql("alert_channels.user_id", "plus")}) AS in_plan FROM alert_channels
     WHERE user_id = ? AND ${NOT_SUSPENDED} AND is_verified = 1 AND kind IN (${placeholders})`
  ).bind(rule.user_id, ...rule.channels).all();

  if (!results || !results.length) {
    // No verified channel — record a suppressed delivery for audit
    await logDelivery(env, rule, null, "suppressed", evalRes, "no_verified_channel");
    out.nobody = true;
    return out;
  }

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
  const reached = out.sent.length || out.unknown.length || out.skipped.some((s) => s.reason === "claim_done");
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
        // unless another channel has the alert (dispatchRule).
        const waited = shared.waited.get(ch.destination) || 0, from = Date.now();
        if (waited >= ENDPOINT_MS) {
          out.deferred.push({ channel: ch.id, reason: "endpoint_slow" });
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
        shared.waited.set(ch.destination, delivery.error === "timeout" ? Infinity : waited + Date.now() - from);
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
    } catch (e) {
      if (deliveryId) {
        // Claimed, then the send threw: the provider may or may not have
        // accepted it. Leave the claim in 'sending' marked outcome_unknown
        // for reconciliation; its key refuses an automatic resend.
        await markOutcomeUnknown(env, deliveryId, e.message);
        out.unknown.push(ch.id);
      } else {
        await logDeliveryDirect(env, rule, ch, "failed", evalRes, e.message);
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

async function startDelivery(env, rule, channel, evalRes) {
  if (!env.HEALTH_DB) return { id: null, reason: "db_unavailable" };
  const id = claimKey(rule, channel, rule.kind === "approval_change" ? evalRes.snapshot.new : []);
  const now = Date.now();
  try {
    await env.HEALTH_DB.prepare(
      `INSERT INTO alert_deliveries
         (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at,
          event_id, claimed_at)
       VALUES (?, ?, ?, ?, ?, 'sending', ?, NULL, NULL, ?, ?)`
    ).bind(
      // NULL, not a 'none' sentinel — the FK would reject a fabricated id and
      // the row (a suppression, usually) would be lost. See 0011.
      id, rule.id, channel?.id ?? null, rule.user_id, now,
      JSON.stringify({ kind: rule.kind, reason: evalRes.reason, snapshot: evalRes.snapshot }),
      `${rule.id}:${rule.last_fired_at == null ? 0 : Number(rule.last_fired_at)}`, now,
    ).run();
    return { id };
  } catch (e) {
    // Distinguish "someone holds this claim" from "the write failed": both
    // defer, but only the first is expected under overlapping ticks.
    const held = await env.HEALTH_DB.prepare("SELECT status, claimed_at FROM alert_deliveries WHERE id = ?")
      .bind(id).first().catch(() => null);
    // A terminal claim (sent, failed) means this logical event already had
    // its known outcome on this channel, e.g. the cooldown write after it
    // was lost: nothing to send, and nothing left to wait for.
    if (held && (held.status === "sent" || held.status === "failed")) return { id: null, reason: "claim_done", done: true };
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
 * DNS) is outcome unknown.
 */
export function knownRejection(delivery) {
  if (delivery.status != null) return true;
  return /^(gmail_send_failed|gmail_token_failed|telegram_send_failed|telegram_api_error|unsafe_url|missing_|signing_failed|[a-z]+_not_configured)/
    .test(String(delivery.error || ""));
}

async function markOutcomeUnknown(env, id, error) {
  try {
    await env.HEALTH_DB.prepare(
      `UPDATE alert_deliveries SET reason = 'outcome_unknown', error_message = COALESCE(error_message, ?) WHERE id = ? AND status = 'sending'`
    ).bind(`outcome_unknown:${String(error || "").slice(0, 200)}`, id).run();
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
async function readAaveHealth(chain, env, wallet) {
  const pool = AAVE_V3_POOLS[chain.id];
  if (!pool) return { status: "none" };
  const r = await ethCall(chain, env, pool, abiEncodeSingleAddr(SEL_GET_USER_ACCOUNT_DATA, wallet));
  if (!r || r === "0x") return { status: "unknown" };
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
 *                        (positions exist but carry no debt, or none exist)
 *   'unknown'          — nothing answered; caller should use the snapshot
 *   'budget_exhausted' — tick ran out of fetch allowance; ditto
 */
async function liveLendingHealth(env, wallet, budget) {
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

  let lowest = null;
  let sawUnknown = false;
  const found = [];
  for (const t of targets) {
    if (t.protocol === "aave-v3") {
      const a = await readAaveHealth(t.chain, env, wallet);
      if (a.status === "unknown") sawUnknown = true;
      else if (a.status === "position") {
        found.push({ chain: t.chain.id, protocol: "aave-v3" });
        if (a.hf != null) lowest = lowest == null ? a.hf : Math.min(lowest, a.hf);
      }
    } else {
      try {
        const rows = await getCompoundV3Positions(t.chain, env, wallet);
        for (const c of rows) {
          // A failed balance read, or a debt without a health factor.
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

  // A failed read may hide a position: never cache the list as complete (it
  // would hide that chain for hours). What was read is a partial figure.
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
 * Reads new approvals for a wallet's rules, per Tier-1 chain, into
 * shared.approvalScans: { from, to, base, approvals } covering (from, to].
 *
 * Each rule keeps, in its reference, the last block it has dealt with
 * (`blocks`). Several rules, also of different members, can watch one wallet,
 * and a rule in its cooldown has not reported anything yet: neither may use up
 * an approval for another. The wallet's own cursor is only the starting point
 * of a rule that has none.
 *
 * The first tick a wallet is seen, the cursor is set to the chain tip and
 * nothing is reported — alerting on the wallet's entire approval history the
 * moment a rule is created would be noise, not news. A failed scan leaves
 * every cursor where it was, so the same range is read again.
 */
async function readApprovals(env, wallet, shared, rules, meter) {
  for (const chain of TIER1) {
    if (meter.left() < D1_RESERVE + RULE_MIN_D1 + CHANNEL_MAX_D1 + CURSOR_READ_D1 + CURSOR_WRITE_D1) break;
    let tip = shared.blockNums.get(chain.id);
    if (tip === undefined) {
      tip = shared.budget.take(1) ? await getLatestBlockNumber(chain, env) : null;
      shared.blockNums.set(chain.id, tip);
    }
    if (!tip) { if (shared.budget.left < 1) shared.budget.refused = true; continue; }

    const key = `${chain.id}:${wallet}`;
    const had = shared.approvalScans.get(key); // another page of this tick
    let c = null, base = had?.base;
    if (base === undefined) {
      c = await readApprovalCursor(env, chain.id, wallet);
      base = Number.isFinite(c.value) && c.value > 0 ? c.value : tip;
      if (base === tip && c.value !== tip) await writeApprovalCursor(env, chain.id, wallet, tip, c);
    }
    const from = Math.min(tip, ...rules.map((r) => ruleBlocks(r)[chain.id] ?? base));
    if (had && had.from <= from) continue;
    if (from >= tip) { shared.approvalScans.set(key, { from: tip, to: tip, base, approvals: [], at: Date.now() }); continue; }
    if (!shared.budget.take(1)) continue;

    const res = await scanApprovalLogs(chain, env, wallet, from + 1, tip);
    if (!res.ok) continue; // every cursor stays; retry this range next tick
    shared.approvalScans.set(key, { from, to: tip, base, approvals: res.approvals, at: Date.now() });
    // Not before every rule here has its own block: a new one whose alert could
    // not be sent yet would start behind the approval.
    if (c && tip > base && rules.every((r) => ruleBlocks(r)[chain.id] != null)) await writeApprovalCursor(env, chain.id, wallet, tip, c);
  }
}

function ruleBlocks(row) {
  const b = safeJson(row.last_value)?.blocks;
  return b && typeof b === "object" ? b : {};
}

/**
 * What one rule has not dealt with yet, and its blocks once it has. `readAt` on
 * the list is when it was read; undefined when no chain answered.
 */
function approvalsFor(row, shared) {
  const blocks = { ...ruleBlocks(row) }, approvals = [];
  approvals.readAt = undefined;
  for (const chain of TIER1) {
    const scan = shared.approvalScans.get(`${chain.id}:${row.wallet_address}`);
    if (!scan) continue;
    const done = blocks[chain.id] ?? scan.base;
    if (scan.from > done) continue; // not covered this tick
    approvals.push(...scan.approvals.filter((a) => a.blockNumber == null || a.blockNumber > done));
    blocks[chain.id] = Math.max(done, scan.to);
    approvals.readAt = Math.max(approvals.readAt ?? 0, scan.at);
  }
  return { approvals, blocks };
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

async function fetchWalletState(env, wallet, kinds, shared, approvalRules = [], meter = d1Meter()) {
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
    const live = await liveLendingHealth(env, wallet, shared.budget);
    if (live.source === "budget_exhausted") { state.refused.add("health_factor"); state.refused.add("liquidation_risk"); }
    if (live.source === "live") {
      state.health = live.healthFactor != null
        ? { healthFactor: live.healthFactor, source: "live", ...(live.partial ? { partial: true } : {}) }
        : null; // no leveraged positions — nothing to alert on, honestly
    } else {
      const snap = src.health_factor ?? src.healthFactor;
      if (snap != null) state.health = { healthFactor: Number(snap), source: "snapshot", readAt: row.computed_at };
      console.warn(`[cron] live HF unavailable for ${walletRef(wallet)} (${live.source}); ` +
        (snap != null ? "using persisted snapshot" : "no snapshot either — rules stay quiet"));
    }
  }

  if (kinds.has("approval_change")) {
    shared.budget.refused = false;
    await readApprovals(env, wallet, shared, approvalRules, meter);
    if (shared.budget.refused) state.refused.add("approval_change");
  }

  return state;
}

function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }
