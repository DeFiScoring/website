// The monthly statement of one payer, from the movements in the ledger (#1883)
//
// It lists what changed the balance: credits bought, answers charged, charges
// given back. A refused request is free, so it has no line. A charge is never
// edited: its reversal is a line of its own, in the month it happened.
// A statement that does not add up is refused, never shown. So is one from a
// ledger that is stopped, or whose full audit finds a difference.
//
// It is not a tax invoice. Who issues invoices, and with which tax, is open.

const TYPE = Object.freeze({ fund: "credits_bought", refund: "credits_refunded", chargeback: "payment_disputed", chargeback_won: "dispute_won", capture: "answer", reverse: "charge_reversed" });
const INSIDE = new Set(["hold", "release"]);   // moves credits between free and held, not in or out
const fail = (code) => ({ ok: false, code });

/** read(page) is ledger.movements. */
export async function buildStatement(read, period) {
  let after = 0, first = null; const lines = [], groups = new Map(), totals = { bought: 0, charged: 0, reversed: 0, refunded: 0, disputed: 0 };
  do {
    const p = await read({ period, after, limit: 500 });
    if (!p?.ok) return fail(p?.code ?? "ledger_unavailable");
    if (p.stopped !== false) return fail("ledger_stopped");
    if (!first && p.differences?.length !== 0) return fail("books_differ");
    first ??= p;
    // A movement between two pages would give a list and a balance that do not belong together.
    if (p.closing.available !== first.closing.available || p.closing.held !== first.closing.held) return fail("changed_while_reading");
    for (const e of p.entries) {
      if (INSIDE.has(e.kind)) continue;
      const type = TYPE[e.kind], credits = e.funded - e.captured, note = e.note ? JSON.parse(e.note) : {};
      if (!type) return fail("unknown_movement");
      lines.push({ line: e.seq, at: new Date(e.at).toISOString(), type, project: e.project ?? null, method: e.method ?? null, units: type === "answer" ? (e.captured > 0 ? e.units : 0) : null, credits, tariff_version: e.tariff_version ?? null,
        reference: e.ref, payment_minor: note.minor ?? null, currency: note.currency ?? null, reason: note.reason ?? null });
      if (type === "credits_bought") totals.bought += credits;
      else if (type === "credits_refunded") totals.refunded += credits;
      else if (type === "payment_disputed" || type === "dispute_won") totals.disputed += credits;
      else {
        totals[type === "answer" ? "charged" : "reversed"] += credits;
        const k = JSON.stringify([e.project, e.method, e.tariff_version]), g = groups.get(k) ?? { project: e.project, method: e.method, tariff_version: e.tariff_version, answers: 0, units: 0, charged: 0, reversed: 0 };
        if (type === "answer") { g.answers++; g.units += e.captured > 0 ? e.units : 0; g.charged += credits; } else g.reversed += credits;
        groups.set(k, g);
      }
    }
    after = p.next;
  } while (after !== null);
  const sum = (b) => b.available + b.held, opening = sum(first.opening), closing = sum(first.closing);
  if (opening + lines.reduce((t, l) => t + l.credits, 0) !== closing) return fail("does_not_add_up");
  return { ok: true, payer: first.payer, test: first.mode === "test", period, closed: first.closed, opening, closing, held: first.closing.held, totals, lines,
    groups: [...groups.values()].sort((a, b) => (JSON.stringify([a.project, a.method, a.tariff_version]) < JSON.stringify([b.project, b.method, b.tariff_version]) ? -1 : 1)) };
}

const COLUMNS = ["month", "line", "at", "type", "project", "method", "units", "credits", "tariff_version", "reference", "payment_minor", "currency", "reason", "test"];
/** A spreadsheet runs text that starts like a formula, and names and references come from customers. */
function cell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = /^[\s]*[=+\-@]/.test(v) || /^[\t\r\n]/.test(v) ? "'" + v : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** RFC 4180. The first and the last row carry the balance, so the file adds up by itself. */
export function statementCsv(s) {
  const row = (o) => COLUMNS.map((c) => cell({ month: s.period, test: s.test, ...o }[c])).join(",");
  return [COLUMNS.join(","), row({ type: "opening_balance", credits: s.opening }), ...s.lines.map(row), row({ type: s.closed ? "closing_balance" : "balance_so_far", credits: s.closing })].join("\r\n") + "\r\n";
}
