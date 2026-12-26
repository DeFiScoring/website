// Source activation gate: reachability is not permission (#195, #712, #785–#787).
//
// Three independent axes decide whether data from a source may be used:
//
//   reachability   can the endpoint be read at all (measured, or unverified)
//   permission     may this use, and this channel, rely on the data: the
//                  licence register (#195) for redistribution, and the
//                  Gateway rights gate for the use (#786)
//   activation     may live ingestion start: the network's admission
//                  decision (#785), every Gateway gate passed and unexpired
//                  (#786), and each owner decision in the packet answered
//                  in a way that permits it
//
// Reachability is reported and never consulted for the other two: a source
// that answers is not thereby licensed, and a licensed source that is
// unreachable is still licensed. Nothing here enables a source; it only says
// which owner decisions are still missing. Silence is never approval: an
// absent, undated, future-dated or repeated record blocks.
import { fieldDecision } from "./licence-register.js";
import { gateById, RIGHTS_GATE, USE_GATES } from "./gateway-eligibility.js";

export const USES = Object.freeze(["private_review", "exported_report", "public_rating", "institutional_api", "connected_assistant"]);
// The licence channel each use publishes through (private review publishes nothing).
export const USE_CHANNEL = Object.freeze({ private_review: null, exported_report: "export", public_rating: "page", institutional_api: "api", connected_assistant: "api" });
export const REACHABILITY = Object.freeze(["reachable", "unreachable", "unverified"]);

// The owner decisions live activation needs. They are named here as well as in
// the packet, so a packet that is missing, empty or short of one cannot pass.
export const REQUIRED_DECISIONS = Object.freeze([
  "D02-strict-mode-adoption", "D03-network-decisions-signed", "D05-gateway-gates",
  "D07-finality-policy", "D10-budget-and-fx", "D11-live-ingest-switch",
]);

const dayOf = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s ? NaN : t;
};
/** Why one owner decision does not clear the gate, or null when it does. */
function decisionProblem(d, slug, now) {
  if (!d.decided_on) return "";
  const day = dayOf(d.decided_on);
  if (Number.isNaN(day)) return "_date_invalid";
  if (day > now) return "_date_in_future";
  // A date says the owner answered, not that the answer was yes.
  if (d.effect !== "permits") return d.effect === "withholds" ? "_withholds" : "_effect_unrecorded";
  // A finality rule belongs to one chain (#208): one that names none covers none.
  if (d.id === "D07-finality-policy" && d.networks == null) return "_networks_unstated";
  if (d.networks != null && !(Array.isArray(d.networks) && d.networks.includes(slug))) return "_other_network";
  return null;
}

/**
 * ctx: { register, licence_id, reachability, admission: { decision }, gates: [...],
 *        packet: { decisions: [{ id, required_for: [...], decided_on,
 *        effect: "permits" | "withholds", networks? }] } }
 * q:   { use, now }
 */
export function evaluateSource(ctx, { use, now }) {
  if (!USES.includes(use)) throw new TypeError(`use ${use}`);
  // Without a time, an expired gate or a decision dated ahead cannot be told apart from a current one.
  if (!Number.isFinite(now)) throw new TypeError("now must be a time in milliseconds");
  const reach = REACHABILITY.includes(ctx.reachability?.status) ? ctx.reachability.status : "unverified";

  // ---- permission (never reads reachability) ----
  const gates = Array.isArray(ctx.gates) ? ctx.gates : [];
  const own = gateById(gates, RIGHTS_GATE[use], now);
  const rights = { status: own.status, ...(own.reason === "pass" ? {} : { reason: own.reason === "no_record" ? "no_rights_gate" : own.reason === "lapsed" ? "rights_gate_lapsed" : own.reason }) };
  const channel = USE_CHANNEL[use];
  const licence = channel ? fieldDecision(ctx.register, ctx.licence_id, channel, now) : { decision: "not_redistributed" };
  const permitted = rights.status === "pass" && licence.decision !== "withheld";

  // ---- activation ----
  const blockers = [];
  if (ctx.admission?.decision !== "admitted") blockers.push(`network_${ctx.admission?.decision ?? "undecided"}`);
  // Every gate this use needs, present or not, plus any other recorded gate
  // that is not another use's right (that one is not inherited, and does not block this one).
  const others = gates.map((g) => g?.id).filter((id) => typeof id === "string" && !id.startsWith("rights."));
  for (const id of new Set([...USE_GATES[use], ...others])) {
    const g = gateById(gates, id, now);
    if (g.status !== "pass") blockers.push(`gate_${id}_${g.reason === "lapsed" ? "lapsed" : g.status}`);
  }
  if (licence.decision === "withheld") blockers.push(`licence_${licence.reason}`);
  const decisions = Array.isArray(ctx.packet?.decisions) ? ctx.packet.decisions : [];
  // Exactly one record per required decision: two that both permit are still an ambiguous packet.
  for (const id of REQUIRED_DECISIONS) {
    const same = decisions.filter((d) => d?.id === id);
    if (!same.length) blockers.push(`owner_decision_${id}_missing`);
    else if (same.length > 1 && same.every((d) => decisionProblem(d, ctx.admission?.slug, now) === null)) blockers.push(`owner_decision_${id}_duplicate`);
  }
  // "d11-…", "D11" or "D11-… " is a second record of D11 under a misspelt id. It is never skipped.
  const numberOf = (id) => /^\s*(D\d{2})(?!\d)/i.exec(String(id ?? ""))?.[1].toUpperCase();
  for (const id of REQUIRED_DECISIONS) if (decisions.some((d) => d?.id !== id && numberOf(d?.id) === numberOf(id))) blockers.push(`owner_decision_${id}_ambiguous_id`);
  for (const d of decisions) {
    if (!REQUIRED_DECISIONS.includes(d?.id) && !(d?.required_for ?? []).includes("live_activation")) continue;
    const why = decisionProblem(d, ctx.admission?.slug, now);
    if (why !== null) blockers.push(`owner_decision_${d.id}${why}`);
  }
  if (!permitted) blockers.push("not_permitted");
  return {
    use, reachability: reach,
    permission: { permitted, rights, licence, channel },
    activation: { allowed: blockers.length === 0, blockers },
  };
}

/** The owner decisions still open, grouped by the issue that records them. */
export function openDecisions(packet) {
  const out = {};
  for (const d of packet.decisions) if (!d.decided_on) (out[d.record_on] ??= []).push(d.id);
  return out;
}
