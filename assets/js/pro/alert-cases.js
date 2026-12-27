// assets/js/pro/alert-cases.js
// ----------------------------------------------------------------------------
// Coverage-aware alert cases (#811). Keeps three records apart: rule
// evaluation (did the producer observe and evaluate?), notification (was a
// message due?) and delivery receipt (did a destination accept it?). A quiet
// market, an unavailable rule and a missed observation are different states.
//
//   RULE_CATALOG / offeredRules(protocol)   unsupported events disabled with a reason
//   createCaseBook()                         .ingest(event) .ack(id, who) .assign(id, who, by) .deliver(id, dest, opts) .reportSection(id)
// event = { rule_id, subject, kind: fired|recovered|interrupted|retracted|replaced, at, observed_at, evidence_id, replaces?, block? }
// ----------------------------------------------------------------------------

export const RULE_CATALOG = Object.freeze([
  { id: "hf_below", label: "Health factor below threshold", producer: "lending-position", protocols: ["aave-v3", "spark", "compound-v3", "morpho-blue"] },
  { id: "ltv_above", label: "LTV above limit", producer: "lending-position", protocols: ["aave-v3", "spark", "compound-v3", "morpho-blue"] },
  { id: "oracle_deviation", label: "Oracle deviation", producer: "oracle-monitor", protocols: ["aave-v3", "spark"] },
  { id: "governance_param_change", label: "Governance parameter change", producer: "control-events", protocols: ["aave-v3"] },
  { id: "depeg", label: "Stablecoin below peg", producer: "price-observations", protocols: ["*"] },
]);

export function offeredRules(protocol) {
  return RULE_CATALOG.map((r) => r.protocols.includes("*") || r.protocols.includes(protocol)
    ? { ...r, enabled: true }
    : { ...r, enabled: false, reason: `No producer covers ${protocol} for this rule, so it cannot fire. It is disabled rather than silently quiet.` });
}

/** Quiet hours as local minutes [start, end) in the given tz; may wrap midnight. */
export function inQuietHours(iso, quiet) {
  if (!quiet) return false;
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: quiet.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso));
  const mins = Number(p.find((x) => x.type === "hour").value) * 60 + Number(p.find((x) => x.type === "minute").value);
  return quiet.start <= quiet.end ? mins >= quiet.start && mins < quiet.end : mins >= quiet.start || mins < quiet.end;
}

export function createCaseBook({ falseRecoveryWindowMs = 15 * 60e3 } = {}) {
  const cases = new Map();
  const keyOf = (e) => `${e.rule_id}|${e.subject}`;

  function ingest(e) {
    const key = keyOf(e);
    let c = [...cases.values()].find((x) => x.key === key && x.state !== "closed");
    const evaluation = { kind: e.kind, at: e.at, observed_at: e.observed_at, evidence_id: e.evidence_id || null };
    if (!c) {
      if (e.kind !== "fired" && e.kind !== "interrupted") return { ok: false, reason: "no_open_case" };
      c = { id: `case_${cases.size + 1}`, key, rule_id: e.rule_id, subject: e.subject, state: e.kind === "fired" ? "open" : "interrupted",
        opened_at: e.at, original_event: { ...evaluation }, events: [], gaps: [], ack: null, assignee: null, assignments: [], deliveries: [], notifications: [] };
      cases.set(c.id, c);
    }
    const last = c.events[c.events.length - 1];
    c.events.push(evaluation);
    switch (e.kind) {
      case "fired":
        // The condition holds again, whatever the case said before: it is open.
        if (c.state === "recovering" || c.state === "retracted") {
          const soon = c.state === "recovering" && last && Date.parse(e.at) - Date.parse(last.at) <= falseRecoveryWindowMs;
          evaluation.note = soon ? "false recovery: condition returned inside the recovery window"
            : c.state === "retracted" ? "fired again after an earlier firing was retracted" : "fired again after recovery";
          // Someone acknowledged the earlier firing, not this one. Their acknowledgement stays in the record.
          if (!soon && c.ack) { (c.earlier_acks ||= []).push(c.ack); c.ack = null; }
        }
        c.state = "open";
        c.notifications.push({ at: e.at, due: true });
        break;
      case "recovered": c.state = "recovering"; c.recovered_at = e.at; break;
      case "interrupted":
        // Monitoring stopped: record the gap. It stays in the record after recovery.
        c.gaps.push({ from: e.at, to: null, reason: e.reason || "stale_source" });
        c.state = "interrupted";
        break;
      case "resumed": {
        const g = c.gaps.find((x) => x.to == null); if (g) g.to = e.at;
        c.state = "open"; break;
      }
      case "retracted": c.state = "retracted"; c.retraction = { at: e.at, evidence_id: e.evidence_id, reason: e.reason }; break;
      case "replaced": c.replacement = { at: e.at, replaces: e.replaces, evidence_id: e.evidence_id, reason: e.reason || "reorg" }; break;
      default: return { ok: false, reason: "unknown_kind" };
    }
    return { ok: true, case_id: c.id, state: c.state, duplicate: c.events.length > 1 && e.kind === "fired" };
  }

  const get = (id) => cases.get(id);
  function ack(id, who, at) { const c = get(id); if (!c) return { ok: false }; c.ack = { by: who, at }; return { ok: true }; }
  function assign(id, who, by, at) { const c = get(id); if (!c) return { ok: false }; c.assignments.push({ from: c.assignee, to: who, by, at }); c.assignee = who; return { ok: true }; }
  function close(id, at) { const c = get(id); if (!c) return { ok: false }; c.state = "closed"; c.closed_at = at; return { ok: true }; }

  /** dest = { id, blocked?: bool, send(): "accepted"|"rejected" }. Quiet hours suppress delivery, not the record. */
  async function deliver(id, dest, { at, quiet } = {}) {
    const c = get(id);
    if (!c) return { ok: false };
    let receipt;
    if (inQuietHours(at, quiet)) receipt = { at, destination: dest.id, outcome: "suppressed_quiet_hours" };
    else if (dest.blocked) receipt = { at, destination: dest.id, outcome: "blocked" };
    else {
      let r; try { r = await dest.send(); } catch { r = "error"; }
      receipt = { at, destination: dest.id, outcome: r === "accepted" ? "delivered" : "failed" };
    }
    c.deliveries.push(receipt);
    return { ok: true, receipt };
  }

  /** Report section: the original event, interruptions, retraction or replacement — gaps never dropped. */
  function reportSection(id) {
    const c = get(id);
    if (!c) return null;
    return {
      section: "incidents", case_id: c.id, rule_id: c.rule_id, subject: c.subject, state: c.state,
      original_event: c.original_event, opened_at: c.opened_at,
      timeline: c.events.map((e) => ({ ...e })), unreported_gaps: c.gaps.map((g) => ({ ...g, open: g.to == null })),
      retraction: c.retraction || null, replacement: c.replacement || null,
      acknowledgment: c.ack, assignments: c.assignments,
      deliveries: c.deliveries, delivered_count: c.deliveries.filter((d) => d.outcome === "delivered").length,
      explanation: [
        c.gaps.length ? `Monitoring was interrupted ${c.gaps.length} time(s); no conclusion is drawn for those intervals.` : null,
        c.retraction ? "The triggering evidence was retracted." : null,
        c.replacement ? `The event was replaced (${c.replacement.reason}).` : null,
      ].filter(Boolean),
    };
  }

  return { ingest, ack, assign, close, deliver, reportSection, get, all: () => [...cases.values()] };
}
