// Pure helpers of test/workerd-flow.cjs: the day it seeds and the check of the
// CSV it downloads. Kept apart from the browser script so that
// test/workerd-flow-util.mjs can exercise them offline, with the clock passed
// in, at month, year and leap-day boundaries (#565).
//
// Every day here is a UTC calendar day, as the Worker's export cutoff is
// (handleIntelExport, worker/handlers/intel-telemetry.js). No function reads the clock.
"use strict";

const DAY_MS = 86400000;

// The flow seeds one aggregate row this many days before "now".
const SEED_DAYS_BACK = 2;

// The columns of GET /api/intel/export, in order.
const INTEL_CSV_HEADER = [
  "date", "chain", "total_events", "unique_wallets",
  "avg_defi_score", "aggressive_count", "conservative_count", "moderate_count",
  "unlimited_approvals_count",
];

// The row the flow seeds. `stored` is what goes into intel_daily_aggregates
// (the four counts are left to the column defaults); `exported` is what the
// CSV must then say: score_sum 4200 over score_count 7 is an average of 600.
const SEED = {
  stored: { chain: "ethereum", total_events: 42, unique_wallets: 7, score_sum: 4200, score_count: 7 },
  exported: {
    chain: "ethereum", total_events: 42, unique_wallets: 7, avg_defi_score: 600,
    aggressive_count: 0, conservative_count: 0, moderate_count: 0, unlimited_approvals_count: 0,
  },
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

// "2027-01-01T00:00:00Z" → epoch milliseconds. Only a full UTC instant is
// accepted: a date without a time, or a time without Z, would be read in the
// machine's zone or guessed at. A date the calendar does not have is refused.
function parseUtcInstant(text) {
  const s = String(text == null ? "" : text);
  const ms = INSTANT.test(s) ? Date.parse(s) : NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== s.slice(0, 19)) {
    throw new Error(`not a UTC instant (want e.g. 2027-01-01T00:00:00Z): ${JSON.stringify(text)}`);
  }
  return ms;
}

// The UTC calendar day of an instant.
function utcDay(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) throw new Error(`not a clock value in milliseconds: ${String(ms)}`);
  return new Date(ms).toISOString().slice(0, 10);
}

// The day the flow seeds, for a given "now".
function seedDay(nowMs, daysBack = SEED_DAYS_BACK) {
  if (!Number.isInteger(daysBack)) throw new Error(`daysBack must be a whole number of days: ${String(daysBack)}`);
  utcDay(nowMs); // refuses anything that is not a clock value before the subtraction coerces it
  return utcDay(nowMs - daysBack * DAY_MS);
}

// A calendar day `n` days after `day` (before it when n is negative).
function shiftDay(day, n) {
  if (!DAY.test(String(day))) throw new Error(`not a YYYY-MM-DD day: ${String(day)}`);
  return utcDay(parseUtcInstant(`${day}T00:00:00Z`) + n * DAY_MS);
}

// The export joins plain cells with commas and never quotes, so a quote means
// the format changed and this reader no longer applies.
function parseCsv(text) {
  if (typeof text !== "string" || text === "") return { header: [], rows: [], problems: ["no CSV text"] };
  const problems = [];
  if (text.includes('"')) problems.push("the CSV has a quoted cell, which this reader does not parse");
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  if (lines[lines.length - 1] === "") lines.pop();
  else problems.push("the last line has no line end");
  const [head, ...rest] = lines;
  return { header: head.split(","), rows: rest.map((l) => l.split(",")), problems };
}

// Problems with an exported CSV, given the day that was seeded. An empty list
// means: the header is the nine columns, and exactly one data row has the
// seeded day and chain, carrying the seeded totals and average.
function checkIntelCsv(csv, day, expected = SEED.exported) {
  if (!DAY.test(String(day))) throw new Error(`not a YYYY-MM-DD day: ${String(day)}`);
  const { header, rows, problems } = parseCsv(csv);
  if (problems.length && !header.length) return problems;
  const out = [...problems];
  if (header.join(",") !== INTEL_CSV_HEADER.join(",")) out.push(`header is ${JSON.stringify(header.join(","))}, expected ${JSON.stringify(INTEL_CSV_HEADER.join(","))}`);
  rows.forEach((r, i) => {
    if (r.length !== INTEL_CSV_HEADER.length) out.push(`data row ${i + 1} has ${r.length} cells, expected ${INTEL_CSV_HEADER.length}`);
    else if (!DAY.test(r[0])) out.push(`data row ${i + 1} has no YYYY-MM-DD date: ${JSON.stringify(r[0])}`);
  });
  const mine = rows.filter((r) => r[0] === day && r[1] === expected.chain);
  if (mine.length !== 1) {
    const have = rows.map((r) => `${r[0]} ${r[1]}`).join(", ") || "none";
    out.push(`${mine.length} data rows for ${day} ${expected.chain}, expected exactly one (rows present: ${have})`);
    return out;
  }
  INTEL_CSV_HEADER.forEach((col, i) => {
    if (col === "date") return;
    if (mine[0][i] !== String(expected[col])) out.push(`${col} is ${JSON.stringify(mine[0][i])}, expected ${JSON.stringify(String(expected[col]))}`);
  });
  return out;
}

module.exports = { DAY_MS, SEED_DAYS_BACK, INTEL_CSV_HEADER, SEED, parseUtcInstant, utcDay, seedDay, shiftDay, parseCsv, checkIntelCsv };
