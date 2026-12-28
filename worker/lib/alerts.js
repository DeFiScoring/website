/* DeFiScoring – Alerts evaluation engine
 *
 * Pure functions that decide whether a given rule should fire given the
 * current on-chain state for the watched wallet. Side-effecting work
 * (fetching state, sending notifications, writing to D1) lives in the
 * cron handler — keeping this file pure makes it trivially testable.
 *
 * Rule shape (from D1 alert_rules):
 *   {
 *     id, user_id, wallet_address,
 *     kind: 'health_factor' | 'price' | 'score_change' | 'approval_change' | 'liquidation_risk' | 'protocol_event',
 *     params: { ... kind-specific ... },   // parsed from params_json
 *     channels: ['email', 'telegram', 'webhook'],
 *     cooldown_secs, last_fired_at, last_value
 *   }
 *
 * NOTE: protocol_event has an evaluator but no data source yet, so
 * UNSUPPORTED_KINDS in handlers/alerts.js refuses it at rule creation.
 *
 * Edge memory here is the single previous snapshot in `last_value`. A tick
 * with no data overwrites it, and there is no hysteresis or coverage-loss
 * signal (#221). The replacement state machine for the threshold and delta
 * kinds is worker/lib/alert-state.js; this evaluator stays in use until the
 * cron is wired to it.
 *
 * State shape (built by cron handler from existing handlers):
 *   {
 *     score: { value, breakdown },              // from /api/wallet-score
 *     health: { healthFactor, ... },            // from existing /api/health-score
 *     prices: { 'ethereum:0xa0b8...': 1.001 },  // from price oracle
 *     approvals: [{ token, spender, amount }],  // from approval scanner (T8, may be empty)
 *   }
 */

import { CHAINS_BY_ID } from "./chains.js";
import { healthText } from "./health-text.js";

const PARAM_DEFAULTS = {
  health_factor:    { threshold: 1.5,  direction: "below" },
  price:            { token: null, chain: "ethereum", threshold: null, direction: "below" },
  score_change:     { delta: 50, direction: "either" },
  approval_change:  { ignore_known_safe: true },
  liquidation_risk: { threshold: 1.1 },
  protocol_event:   { protocol: null, severity: "high" },
};

/**
 * A rule's settings under the names the evaluators read. The first alert form
 * and, until now, the first-run steps stored `lt` and `drop`; the evaluators
 * did not know them, so such a rule fired at the default and not at the value
 * its owner was told. A setting without a value counts as left out.
 */
function namedParams(rule) {
  const p = Object.fromEntries(Object.entries(rule.params || {}).filter(([, v]) => v != null));
  if (rule.kind === "health_factor" && p.lt != null) p.threshold ??= p.lt;
  if (rule.kind === "score_change" && p.drop != null) { p.delta ??= p.drop; p.direction ??= "down"; }
  return p;
}

/**
 * Evaluate a single rule. Returns:
 *   { fire: boolean, reason: string, snapshot: any }
 *
 * `snapshot` is a small JSON object describing what triggered the rule;
 * it's stored as `last_value` and embedded in delivery payloads.
 */
export function evaluateRule(rule, state) {
  const params = { ...(PARAM_DEFAULTS[rule.kind] || {}), ...namedParams(rule) };
  const previous = safeParseJson(rule.last_value) || {};
  const res = evaluateKind(rule.kind, params, state, previous);
  // #124: a tick whose input is unavailable, stale or withheld is not a
  // reading. Keep the last observed snapshot so the next real reading is
  // compared against it — not against null/zero, which would re-fire an
  // alert on recovery from an outage (or miss a real change).
  if (res && !res.fire && res.snapshot == null && /^not_ready:/.test(res.reason || "") &&
      previous && typeof previous === "object" && Object.keys(previous).length) {
    return { ...res, snapshot: previous, held: true };
  }
  return res;
}

function evaluateKind(kind, params, state, previous) {
  switch (kind) {
    case "health_factor":     return evalHealthFactor(params, state, previous);
    case "price":             return evalPrice(params, state, previous);
    case "score_change":      return evalScoreChange(params, state, previous);
    case "approval_change":   return evalApprovalChange(params, state, previous);
    case "liquidation_risk":  return evalLiquidationRisk(params, state);
    case "protocol_event":    return evalProtocolEvent(params, state);
    default:                  return { fire: false, reason: "unknown_rule_kind", snapshot: null };
  }
}

/* ---------- per-kind evaluators ---------- */

function evalHealthFactor(params, state, previous) {
  const hf = state?.health?.healthFactor;
  // Every position was read and none has debt: "below" is over, so a later loan
  // under the threshold is a new crossing. "Above" keeps its last figure.
  if (state?.health?.noDebt && params.direction !== "above") return { fire: false, reason: "no_debt", snapshot: { hf: null, no_debt: true } };
  if (hf == null || !Number.isFinite(hf)) return notReady("missing_health_factor");

  const crossed = params.direction === "above"
    ? hf > params.threshold
    : hf < params.threshold;
  // Some positions could not be read, so the real figure may be lower. That
  // can prove "below", never "above" or "back to normal".
  if (state.health.partial && (params.direction === "above" || !crossed)) return notReady("partial_health_factor");

  // Edge-trigger: only fire when we cross the threshold, not while we sit on
  // the wrong side of it.
  if (!crossed) return { fire: false, reason: "below_or_above_threshold_no_cross", snapshot: { hf } };

  const previousHf = previous?.hf;
  if (previousHf != null) {
    const wasCrossed = params.direction === "above"
      ? previousHf > params.threshold
      : previousHf < params.threshold;
    if (wasCrossed) return { fire: false, reason: "still_on_wrong_side", snapshot: { hf } };
  }

  return {
    fire: true,
    reason: `health_factor_${params.direction}_${params.threshold}`,
    snapshot: { hf, threshold: params.threshold, direction: params.direction },
  };
}

function evalPrice(params, state, previous) {
  const key = `${params.chain}:${(params.token || "").toLowerCase()}`;
  const price = state?.prices?.[key];
  if (price == null) return notReady("missing_price");

  const crossed = params.direction === "above"
    ? price > params.threshold
    : price < params.threshold;
  if (!crossed) return { fire: false, reason: "no_cross", snapshot: { price } };

  const previousPrice = previous?.price;
  if (previousPrice != null) {
    const wasCrossed = params.direction === "above"
      ? previousPrice > params.threshold
      : previousPrice < params.threshold;
    if (wasCrossed) return { fire: false, reason: "still_on_wrong_side", snapshot: { price } };
  }

  return {
    fire: true,
    reason: `price_${params.direction}_${params.threshold}`,
    snapshot: { price, threshold: params.threshold, direction: params.direction, token: params.token },
  };
}

function evalScoreChange(params, state, previous) {
  const score = state?.score?.value;
  if (score == null) return notReady("missing_score");
  const previousScore = previous?.score;
  if (previousScore == null) {
    // Bootstrap — record current value but don't fire.
    return { fire: false, reason: "bootstrap", snapshot: { score } };
  }
  const delta = score - previousScore;
  if (Math.abs(delta) < params.delta) return { fire: false, reason: "below_delta", snapshot: { score, delta } };
  if (params.direction === "down" && delta >= 0) return { fire: false, reason: "wrong_direction", snapshot: { score, delta } };
  if (params.direction === "up"   && delta <= 0) return { fire: false, reason: "wrong_direction", snapshot: { score, delta } };
  return {
    fire: true,
    reason: `score_changed_by_${delta}`,
    snapshot: { score, previous: previousScore, delta },
  };
}

/** Which approval it is: a later one for the same token and spender replaces it. */
export const approvalPair = (a) => `${a.chain || "ethereum"}:${(a.token || "").toLowerCase()}:${(a.spender || "").toLowerCase()}`;
/** Which event it was. */
export const approvalKey = (a) => `${approvalPair(a)}:${a.blockNumber ?? ""}`;

// An approval is read from the chain once. Besides `approvals`, what was read
// now, the snapshot therefore keeps
//   new      what the alert is about
//   waiting  what was found while the rule was cooling down (waitingApprovals)
//   dropped  how many more were found than `waiting` holds
//   told     what this rule has reported and the run has read again, because
//            the reading had to be kept for another rule (handlers/cron.js)
function evalApprovalChange(params, state, previous) {
  // null: no chain could be read. That is not "no approvals", so what was read
  // before stays, and only what is already waiting can still be sent.
  const unread = state?.approvals === null;
  const current = state?.approvals || [];
  if (!Array.isArray(current) || (unread && !previous.waiting?.length)) return notReady("missing_approvals");

  const told = new Set([...(previous.told || []), ...(previous.new || []).map(approvalKey)]);
  const again = unread ? [...told] : current.map(approvalKey).filter((key) => told.has(key));
  const seen = unread ? previous.approvals : current.map(approvalPair);
  const snapshot = { ...(seen ? { approvals: seen } : {}), ...(again.length ? { told: again } : {}) };

  const gone = new Set(state.revoked || []);
  const open = new Map((previous.waiting || []).filter((a) => !gone.has(approvalPair(a))).map((a) => [approvalPair(a), a]));
  for (const a of current) open.set(approvalPair(a), a);
  const added = [...open.values()].filter((a) => !told.has(approvalKey(a)));
  if (!added.length) return unread ? notReady("missing_approvals") : { fire: false, reason: "no_new_approvals", snapshot };
  // Filter unlimited / risky-spender additions. The scanner (T8) tags these
  // with `risk: 'high' | 'medium' | 'low'`; we surface high+medium by default.
  const noteworthy = added.filter((a) => !params.ignore_known_safe || a.risk !== "low");
  if (!noteworthy.length) return { fire: false, reason: "all_added_are_safe", snapshot };
  return {
    fire: true,
    reason: `${noteworthy.length}_new_approval(s)`,
    snapshot: { ...snapshot, new: noteworthy, ...(previous.waiting && previous.dropped ? { dropped: previous.dropped } : {}) },
  };
}

const MAX_WAITING = 100; // any token contract can write such events, so the list has an end

/** The snapshot of an approval rule that fired in its cooldown: the approvals wait for its end. */
export function waitingApprovals({ new: found, ...snapshot }) {
  const dropped = (snapshot.dropped || 0) + Math.max(0, found.length - MAX_WAITING);
  return { ...snapshot, waiting: found.slice(-MAX_WAITING), ...(dropped ? { dropped } : {}) };
}

function evalLiquidationRisk(params, state) {
  const hf = state?.health?.healthFactor;
  if (hf == null) return notReady("missing_health_factor");
  if (hf >= params.threshold && state.health.partial) return notReady("partial_health_factor");
  if (hf >= params.threshold) return { fire: false, reason: "safe", snapshot: { hf } };
  return {
    fire: true,
    reason: `liquidation_risk_hf_${healthText(hf, 3, params.threshold)}`,
    snapshot: { hf, threshold: params.threshold },
  };
}

function evalProtocolEvent(params, state) {
  const events = state?.protocol_events || [];
  const matching = events.filter((e) =>
    (!params.protocol || e.protocol === params.protocol) &&
    (severityRank(e.severity || "low") >= severityRank(params.severity)),
  );
  if (!matching.length) return { fire: false, reason: "no_event", snapshot: null };
  return {
    fire: true,
    reason: `protocol_event_${matching[0].kind || "unknown"}`,
    snapshot: { events: matching.slice(0, 5) },
  };
}

function severityRank(s) {
  return { low: 1, medium: 2, high: 3, critical: 4 }[s] || 0;
}
function notReady(reason) {
  return { fire: false, reason: `not_ready:${reason}`, snapshot: null };
}
function safeParseJson(s) { try { return JSON.parse(s); } catch { return null; } }

/* ---------- what an alert says ----------
 *
 * One sentence for each kind of rule, made from the reading that the
 * evaluators above store. The mail, the Telegram message and the list of
 * recent triggers on the Alerts page all use it. Raw JSON is for webhooks only.
 *
 * Token names and labels are written by strangers, so none is ever repeated
 * here: tokens and spenders are shown by their address.
 */
const SITE = "https://defiscoring.com";
const LISTED = 5; // approvals or events named one by one

const shortAddress = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const isNumber = (n) => typeof n === "number" && Number.isFinite(n);
// Without `digits` a limit is shown as it was typed; a reading brings its own.
const number = (n, digits = 20, least = 0) => n.toLocaleString("en-US", { minimumFractionDigits: least, maximumFractionDigits: digits });
const dollars = (n, digits) => `$${number(n, digits, n % 1 ? 2 : 0)}`;

// How many decimals a reading needs beside its limit: rounded, but never so
// far that it seems to be on the other side of it.
function decimals(value, limit) {
  let digits = value > 0 && value < 1 ? 2 - Math.floor(Math.log10(value)) : 2;
  while (digits < 12 && (Number(value.toFixed(digits)) - limit) * (value - limit) <= 0) digits++;
  return digits;
}
// Below 1 the loan can already be liquidated, so 0.9997 never reads 1 either.
const health = (hf, limit) => number(hf, Math.max(decimals(hf, limit), decimals(hf, 1)));

/**
 * What a rule fired on. Without the numbers only the kind of rule is named.
 * "Was below", not "fell below": the first reading of a new rule fires too.
 */
export function whatFired(kind, snapshot) {
  const s = snapshot || {};
  const side = s.direction === "above" ? "above" : "below";
  if (kind === "health_factor" && isNumber(s.hf) && isNumber(s.threshold)) {
    return `Health factor was ${health(s.hf, s.threshold)}, ${side} ${number(s.threshold)}`;
  }
  if (kind === "liquidation_risk" && isNumber(s.hf) && isNumber(s.threshold)) {
    return `Liquidation risk: health factor was ${health(s.hf, s.threshold)}, below ${number(s.threshold)}`;
  }
  if (kind === "price" && isNumber(s.price) && isNumber(s.threshold)) {
    return `Token price was ${dollars(s.price, decimals(s.price, s.threshold))}, ${side} ${dollars(s.threshold)}${s.token ? ` (token ${shortAddress(s.token)})` : ""}`;
  }
  if (kind === "score_change" && isNumber(s.delta) && isNumber(s.score)) {
    const points = number(Math.abs(s.delta), 2);
    return `Score ${s.delta < 0 ? "fell" : "rose"} ${points} ${points === "1" ? "point" : "points"}` +
      `${isNumber(s.previous) ? `, from ${number(s.previous, 2)}` : ""} to ${number(s.score, 2)}`;
  }
  if (kind === "approval_change" && Array.isArray(s.new) && s.new.length) {
    return s.new.length === 1 ? "1 new token approval" : `${s.new.length} new token approvals`;
  }
  return titleFor(kind);
}

// The single approvals or events behind the sentence, one line each.
function details(kind, snapshot) {
  const list = kind === "approval_change" ? snapshot?.new : kind === "protocol_event" ? snapshot?.events : null;
  if (!Array.isArray(list)) return [];
  const lines = list.slice(0, LISTED).map((x) => (kind === "approval_change"
    ? `${x.spender} may spend ${x.unlimited ? "any amount" : "a limited amount"} of token ${x.token} on ${CHAINS_BY_ID[x.chain]?.name || x.chain || "Ethereum"}`
    : [x.protocol, String(x.kind || "event").replace(/_/g, " "), x.class, x.evidence_ref && `reference ${x.evidence_ref}`].filter(Boolean).join(", ")));
  if (list.length > LISTED) lines.push(`and ${list.length - LISTED} more`);
  if (snapshot.dropped) lines.push(`and ${snapshot.dropped} earlier ones that are not listed anywhere: check all approvals of this wallet`);
  return lines;
}

const LIQUIDATION = "Below 1, the lending protocol may liquidate the position. More collateral or less debt raises the number.";
// How the thing works, no advice.
const NOTE = {
  health_factor: LIQUIDATION,
  liquidation_risk: LIQUIDATION,
  approval_change: "A spender can move the token until the approval is revoked.",
};

// Everything a message holds. `at` is when the reading was made; without it
// the message names no time.
function message(rule, evaluation, at) {
  const { kind, wallet_address: wallet } = rule, s = evaluation.snapshot;
  const links = [["Change or stop this alert", `${SITE}/dashboard/alerts/`]];
  if (kind === "approval_change") links.unshift(["Check your token approvals", `${SITE}/dashboard/approvals/`]);
  else if (kind !== "price" && kind !== "protocol_event") links.unshift(["See the score of this wallet", `${SITE}/dashboard/score/?wallet=${encodeURIComponent(wallet)}`]);
  return {
    title: whatFired(kind, s), wallet, links, lines: details(kind, s),
    checked: at ? `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` : null,
    note: s?.direction === "above" ? null : NOTE[kind] || null,
  };
}

/** Plain ASCII, so that no mail program has to decode it. */
export function alertSubject(rule, evaluation) {
  return `[DeFi Scoring] ${whatFired(rule.kind, evaluation.snapshot)}, wallet ${shortAddress(rule.wallet_address)}`.replace(/…/g, "...");
}

const PARAGRAPH = "margin:0 0 14px;font:400 15px/1.5 Arial,sans-serif;color:#222222";

export function formatAlertHtml(rule, evaluation, at) {
  const m = message(rule, evaluation, at);
  return [
    `<h2 style="margin:0 0 14px;font:700 20px/1.3 Arial,sans-serif;color:#111111">${escapeHtml(m.title)}</h2>`,
    `<p style="${PARAGRAPH}">Wallet <span style="word-break:break-all">${escapeHtml(m.wallet)}</span>${m.checked ? `<br>Checked ${m.checked}` : ""}</p>`,
    m.lines.length && `<ul style="${PARAGRAPH};padding-left:20px;word-break:break-word">${m.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>`,
    m.note && `<p style="${PARAGRAPH}">${m.note}</p>`,
    `<p style="${PARAGRAPH}">${m.links.map(([label, url]) => `<a href="${url}" style="color:#5b21b6">${label}</a>`).join("<br>")}</p>`,
  ].filter(Boolean).join("\n");
}

export function formatAlertText(rule, evaluation, at) {
  const m = message(rule, evaluation, at);
  return [
    `${m.title}\n\nWallet: ${m.wallet}${m.checked ? `\nChecked: ${m.checked}` : ""}`,
    m.lines.map((l) => `- ${l}`).join("\n"),
    m.note,
    m.links.map(([label, url]) => `${label}: ${url}`).join("\n"),
  ].filter(Boolean).join("\n\n");
}

export function formatAlertTelegram(rule, evaluation, at) {
  const m = message(rule, evaluation, at);
  return [
    `<b>${escapeHtml(m.title)}</b>`,
    `Wallet <code>${escapeHtml(m.wallet)}</code>`,
    m.checked && `Checked ${m.checked}`,
    ...m.lines.map((l) => `• ${escapeHtml(l)}`),
    m.note,
    ...m.links.map(([label, url]) => `<a href="${url}">${label}</a>`),
  ].filter(Boolean).join("\n");
}

/* ---------- webhook payload ---------- */

/**
 * Machine-readable payload for webhook channels. Unlike the email/telegram
 * messages this is a plain object, not a string — the delivery path
 * serialises it once and signs those exact bytes, so nothing may re-stringify
 * it downstream or the receiver's MAC check will fail.
 */
export function formatAlertWebhook(rule, evaluation) {
  return {
    event: "alert.fired",
    fired_at: Date.now(),
    rule: {
      id: rule.id,
      kind: rule.kind,
      wallet_address: rule.wallet_address,
    },
    reason: evaluation.reason,
    snapshot: evaluation.snapshot,
    dashboard_url: `${SITE}/dashboard/score/?wallet=${rule.wallet_address}`,
  };
}

export function titleFor(kind) {
  return {
    health_factor:    "Health Factor alert",
    price:            "Price alert",
    score_change:     "Score change alert",
    approval_change:  "New token approval",
    liquidation_risk: "Liquidation risk",
    protocol_event:   "Protocol event",
  }[kind] || "DeFi Scoring alert";
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
