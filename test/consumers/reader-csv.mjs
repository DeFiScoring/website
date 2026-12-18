// Consumer B for #803: written only from validation/reconstruction/contract.md.
// Reads the CSV export with its own RFC 4180 tokenizer. It shares no code with consumer A.
import fs from "node:fs";

function tokenize(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export function readCsv(file) {
  const [head, ...body] = tokenize(fs.readFileSync(file, "utf8"));
  return body.filter((r) => r.length > 1).map((r) => {
    const o = {};
    head.forEach((h, i) => { o[h] = r[i] === "" ? null : r[i]; });
    // A block is an integer; anything else is flagged and withheld, never truncated by parseInt (S18-F04).
    if (o.block != null) { if (/^\d+$/.test(o.block)) o.block = Number(o.block); else { o.block = null; o.block_error = "not_integer"; } }
    if (o.revision != null) o.revision = parseInt(o.revision, 10);
    if (o.amount != null && !/^-?\d+(\.\d+)?$/.test(o.amount)) o.amount_error = "not_decimal";
    // Never pass on a restricted or withheld amount: a delivered "0" must not read as zero (S18-F02).
    if ((o.rights === "restricted" || o.state === "withheld") && o.amount != null) { o.amount = null; o.amount_error = "restricted_amount_withheld"; }
    return o;
  });
}

export function majorOf(versionString) { const m = /^(\d+)\./.exec(versionString); return m ? +m[1] : NaN; }

export function replayNotifications(records, file) {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const cur = {}, hist = {}, dead = {};
  for (const r of records) { cur[r.record] = r.revision; hist[r.record] = new Set([r.revision]); dead[r.record] = new Set(); }
  const done = new Set(), acked = new Set(), acks = [], ignored = [];
  lines.sort((p, q) => Date.parse(p.at) - Date.parse(q.at) || (p.event > q.event) - (p.event < q.event));
  for (const ev of lines) {
    if (done.has(ev.event) || !(ev.record in cur)) continue;
    done.add(ev.event);
    // A kind outside correction/withdrawal is reported and never applied (S18-F01).
    if (ev.kind !== "correction" && ev.kind !== "withdrawal") { ignored.push({ event: ev.event, kind: ev.kind }); continue; }
    hist[ev.record].add(ev.revision);
    if (ev.kind === "withdrawal") {
      dead[ev.record].add(ev.revision);
      // With every revision withdrawn there is no current revision: null, not Math.max() of nothing (-Infinity) (S18-F03).
      const live = [...hist[ev.record]].filter((v) => !dead[ev.record].has(v));
      cur[ev.record] = live.length ? Math.max(...live) : null;
    } else if (!dead[ev.record].has(ev.revision) && ev.revision >= cur[ev.record] && !acked.has(ev.record + "#" + ev.revision)) {
      acked.add(ev.record + "#" + ev.revision); acks.push([ev.record, ev.revision]); cur[ev.record] = ev.revision;
    }
  }
  return { acks, ignored, current: cur, history: Object.fromEntries(Object.entries(hist).map(([k, v]) => [k, [...v].sort((a, b) => a - b)])) };
}

export function snapshotClass(c) {
  return !c.snapshot_retained ? "unavailable" : (!c.sources_retained || !c.method_retained) ? "reference_only" : "full_replay";
}
