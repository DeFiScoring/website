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
// which owner decisions are still missing.
import { fieldDecision } from "./licence-register.js";

export const USES = Object.freeze(["private_review", "exported_report", "public_rating", "institutional_api", "connected_assistant"]);
// The licence channel each use publishes through (private review publishes nothing).
export const USE_CHANNEL = Object.freeze({ private_review: null, exported_report: "export", public_rating: "page", institutional_api: "api", connected_assistant: "api" });
export const REACHABILITY = Object.freeze(["reachable", "unreachable", "unverified"]);

const expired = (g, now) => g.expires_on != null && Date.parse(g.expires_on + "T23:59:59Z") < now;

/**
 * ctx: { register, licence_id, reachability, admission: { decision }, gates: [...],
 *        packet: { decisions: [{ id, required_for: [...], decided_on,
 *        effect: "permits" | "withholds", networks? }] } }
 * q:   { use, now }
 */
export function evaluateSource(ctx, { use, now }) {
  if (!USES.includes(use)) throw new TypeError(`use ${use}`);
  const reach = REACHABILITY.includes(ctx.reachability?.status) ? ctx.reachability.status : "unverified";

  // ---- permission (never reads reachability) ----
  const rightsGate = (ctx.gates ?? []).find((g) => g.id === `rights.${use}`);
  const rights = !rightsGate ? { status: "unresolved", reason: "no_rights_gate" }
    : expired(rightsGate, now) ? { status: "blocked", reason: "rights_gate_lapsed" }
    : { status: rightsGate.status };
  const channel = USE_CHANNEL[use];
  const licence = channel ? fieldDecision(ctx.register, ctx.licence_id, channel, now) : { decision: "not_redistributed" };
  const permitted = rights.status === "pass" && licence.decision !== "withheld";

  // ---- activation ----
  const blockers = [];
  if (ctx.admission?.decision !== "admitted") blockers.push(`network_${ctx.admission?.decision ?? "undecided"}`);
  for (const g of ctx.gates ?? []) {
    if (g.id.startsWith("rights.") && g.id !== `rights.${use}`) continue;   // another use's right is not inherited, and does not block this one
    if (g.status !== "pass") blockers.push(`gate_${g.id}_${g.status}`);
    else if (expired(g, now)) blockers.push(`gate_${g.id}_lapsed`);
  }
  if (licence.decision === "withheld") blockers.push(`licence_${licence.reason}`);
  for (const d of ctx.packet?.decisions ?? []) {
    if (!(d.required_for ?? []).includes("live_activation")) continue;
    // A date says the owner answered, not that the answer was yes.
    if (!d.decided_on) blockers.push(`owner_decision_${d.id}`);
    else if (d.effect !== "permits") blockers.push(`owner_decision_${d.id}_${d.effect === "withholds" ? "withholds" : "effect_unrecorded"}`);
    else if (d.networks && !d.networks.includes(ctx.admission?.slug)) blockers.push(`owner_decision_${d.id}_other_network`);
  }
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
