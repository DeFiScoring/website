// The dates of the workerd keyboard flow, offline (#565). test/workerd-flow.cjs
// seeds one intel aggregate two days before "now" and checks the exported CSV
// against that day; it used to accept only a fixed pattern of dates and went
// red nine days after it was written. Here the clock is an argument:
//
//   1. seedDay(now) at year, leap-day and month ends, and at 23:59:59.999Z
//      against 00:00:00.000Z, against dates written out by hand; then every
//      day of 2026-2032 against calendar arithmetic.
//   2. The CSV check on written-out files: what it accepts and what it refuses.
//   3. The real export handler (worker/index.js on the D1 shim) with the clock
//      stubbed at the same instants: the seeded row comes back once with its
//      totals, the check accepts the seeded day and refuses the day before and
//      after, and ?days= cuts on the UTC day, inclusive.
//   4. The same day arithmetic with the machine far from UTC (TZ set on a child).
//   5. The script itself: no literal date in its code, a refused --now, and one
//      line when there is no browser. Nothing here starts a browser or workerd.
//
//   node test/workerd-flow-util.mjs            everything
//   node test/workerd-flow-util.mjs --pure     sections 1 and 2 only (used by 4)
//
// A throw inside a case is that case's FAIL line; the rest and the summary still run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const U = createRequire(import.meta.url)("./lib/workerd-flow-util.cjs");
const PURE_ONLY = process.argv.includes("--pure");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
async function attempt(name, fn) {
  try { await fn(); } catch (e) { check(`${name} (threw)`, false, String((e && e.stack) || e).split("\n").slice(0, 3).join(" | ")); }
}
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

// now → the UTC day it falls on and the three days before it, written by hand.
// `seeded` is the day the flow seeds (two days back).
const BOUNDARIES = [
  // 31 December → 1 January
  ["2026-12-31T23:59:59.999Z", "2026-12-31", "2026-12-30", "2026-12-29", "2026-12-28"],
  ["2027-01-01T00:00:00.000Z", "2027-01-01", "2026-12-31", "2026-12-30", "2026-12-29"],
  ["2027-01-02T23:59:59.999Z", "2027-01-02", "2027-01-01", "2026-12-31", "2026-12-30"],
  ["2027-01-03T00:00:00.000Z", "2027-01-03", "2027-01-02", "2027-01-01", "2026-12-31"],
  // 28/29 February → 1 March, leap year
  ["2028-02-29T23:59:59.999Z", "2028-02-29", "2028-02-28", "2028-02-27", "2028-02-26"],
  ["2028-03-01T00:00:00.000Z", "2028-03-01", "2028-02-29", "2028-02-28", "2028-02-27"],
  ["2028-03-02T23:59:59.999Z", "2028-03-02", "2028-03-01", "2028-02-29", "2028-02-28"],
  ["2028-03-03T00:00:00.000Z", "2028-03-03", "2028-03-02", "2028-03-01", "2028-02-29"],
  // 28 February → 1 March, not a leap year
  ["2027-02-28T23:59:59.999Z", "2027-02-28", "2027-02-27", "2027-02-26", "2027-02-25"],
  ["2027-03-01T00:00:00.000Z", "2027-03-01", "2027-02-28", "2027-02-27", "2027-02-26"],
  ["2027-03-02T23:59:59.999Z", "2027-03-02", "2027-03-01", "2027-02-28", "2027-02-27"],
  ["2027-03-03T00:00:00.000Z", "2027-03-03", "2027-03-02", "2027-03-01", "2027-02-28"],
  // a century year that is not a leap year
  ["2100-03-01T00:00:00.000Z", "2100-03-01", "2100-02-28", "2100-02-27", "2100-02-26"],
  // month ends: 30 days, 31 days
  ["2027-05-01T00:00:00.000Z", "2027-05-01", "2027-04-30", "2027-04-29", "2027-04-28"],
  ["2027-05-02T23:59:59.999Z", "2027-05-02", "2027-05-01", "2027-04-30", "2027-04-29"],
  ["2027-08-01T00:00:00.000Z", "2027-08-01", "2027-07-31", "2027-07-30", "2027-07-29"],
  ["2027-08-02T23:59:59.999Z", "2027-08-02", "2027-08-01", "2027-07-31", "2027-07-30"],
].map(([now, today, minus1, seeded, minus3]) => ({ now, ms: Date.parse(now), today, minus1, seeded, minus3 }));

const HEADER = "date,chain,total_events,unique_wallets,avg_defi_score,aggressive_count,conservative_count,moderate_count,unlimited_approvals_count";
const csvOf = (...rows) => [HEADER, ...rows].join("\n") + "\n";
const SEEDED_CELLS = "ethereum,42,7,600,0,0,0,0";

// ---- 1. the seeded day ------------------------------------------------------
async function pure() {
  await attempt("seeded day at boundaries", () => {
    for (const b of BOUNDARIES) {
      check(`seedDay(${b.now}) is ${b.seeded}`, U.seedDay(b.ms) === b.seeded && U.utcDay(b.ms) === b.today &&
        U.shiftDay(b.seeded, 1) === b.minus1 && U.shiftDay(b.seeded, -1) === b.minus3, { got: U.seedDay(b.ms), today: U.utcDay(b.ms) });
    }
    const last = Date.parse("2027-06-15T23:59:59.999Z");
    check("23:59:59.999Z and the 00:00:00.000Z one millisecond later seed consecutive days", U.seedDay(last) === "2027-06-13" && U.seedDay(last + 1) === "2027-06-14");
    check("every instant of one UTC day seeds the same day", ["00:00:00.000", "00:00:00.001", "11:59:59.999", "12:00:00.000", "23:59:59.999"]
      .every((t) => U.seedDay(Date.parse(`2028-03-02T${t}Z`)) === "2028-02-29"));
  });

  // A second method, on calendar fields, where the helper subtracts milliseconds.
  await attempt("seeded day sweep", () => {
    const wrong = [];
    let days = 0;
    for (let ms = Date.UTC(2026, 0, 1); ms < Date.UTC(2033, 0, 1); ms += U.DAY_MS, days++) {
      const d = new Date(ms);
      const want = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - U.SEED_DAYS_BACK));
      const text = `${want.getUTCFullYear()}-${String(want.getUTCMonth() + 1).padStart(2, "0")}-${String(want.getUTCDate()).padStart(2, "0")}`;
      for (const at of [ms, ms + U.DAY_MS - 1]) if (U.seedDay(at) !== text) wrong.push(`${new Date(at).toISOString()} → ${U.seedDay(at)}, want ${text}`);
    }
    check(`seedDay agrees with calendar arithmetic at the first and last millisecond of each of ${days} days (2026-2032)`, days === 2557 && wrong.length === 0, wrong.slice(0, 3));
  });

  await attempt("clock argument", () => {
    check("seedDay refuses a clock value that is not a finite number", [undefined, null, "1798761600000", NaN, Infinity, new Date(0)].every((v) => throws(() => U.seedDay(v))));
    check("parseUtcInstant reads a full UTC instant, with or without milliseconds",
      U.parseUtcInstant("2027-01-01T00:00:00Z") === Date.UTC(2027, 0, 1) && U.parseUtcInstant("2028-02-29T23:59:59.999Z") === Date.UTC(2028, 1, 29, 23, 59, 59, 999));
    const refused = ["2027-01-01", "2027-01-01T00:00:00", "2027-01-01T00:00:00+02:00", "2027-02-29T00:00:00Z", "2027-02-30T00:00:00Z", "2027-13-01T00:00:00Z",
      "2027-01-01T24:00:00Z", "1798761600000", "", undefined, "yesterday"];
    check("parseUtcInstant refuses a date without a time, a time without Z, an offset, and a day the calendar does not have",
      refused.every((v) => throws(() => U.parseUtcInstant(v))), refused.filter((v) => !throws(() => U.parseUtcInstant(v))));
  });

  // ---- 2. the CSV check on written-out files --------------------------------
  await attempt("csv check", () => {
    const day = "2028-02-29";
    const good = csvOf(`${day},${SEEDED_CELLS}`);
    const none = (csv, d = day) => U.checkIntelCsv(csv, d).length === 0;
    const says = (csv, re, d = day) => { const p = U.checkIntelCsv(csv, d); return p.length > 0 && re.test(p.join("; ")); };
    check("the seeded row under the nine columns is accepted", none(good), U.checkIntelCsv(good, day));
    check("the header is exactly the handler's nine columns, in order", U.INTEL_CSV_HEADER.join(",") === HEADER && U.INTEL_CSV_HEADER.length === 9);
    check("the same file is refused for the day before and the day after", says(good, /0 data rows for 2028-02-28 ethereum/, "2028-02-28") && says(good, /0 data rows for 2028-03-01 ethereum/, "2028-03-01"));
    check("other days and other chains beside the seeded row do not matter", none(csvOf(`2028-03-01,ethereum,1,1,500,0,0,0,0`, `${day},arbitrum,9,9,9,9,9,9,9`, `${day},${SEEDED_CELLS}`, `2028-02-28,ethereum,3,2,400,0,0,0,0`)));
    check("a header that only starts like the real one is refused", says(good.replace(",unlimited_approvals_count", ""), /header is/) && says(good.replace("date,chain", "chain,date"), /header is/) &&
      says(good.replace("avg_defi_score", "avg_score"), /header is/));
    check("a wrong total_events, unique_wallets or avg_defi_score is refused, each by name",
      says(csvOf(`${day},ethereum,43,7,600,0,0,0,0`), /^total_events is "43", expected "42"$/) && says(csvOf(`${day},ethereum,42,8,600,0,0,0,0`), /^unique_wallets is "8", expected "7"$/) &&
      says(csvOf(`${day},ethereum,42,7,601,0,0,0,0`), /^avg_defi_score is "601", expected "600"$/) && says(csvOf(`${day},ethereum,42,7,,0,0,0,0`), /^avg_defi_score is "", expected "600"$/));
    check("a count the seed left at zero is refused when it is not zero", says(csvOf(`${day},ethereum,42,7,600,0,0,0,1`), /unlimited_approvals_count is "1"/));
    check("two rows for the seeded day and chain are refused", says(csvOf(`${day},${SEEDED_CELLS}`, `${day},${SEEDED_CELLS}`), /2 data rows for 2028-02-29 ethereum, expected exactly one/));
    check("the seeded totals on another chain, or on a neighbouring day, are refused", says(csvOf(`${day},base,42,7,600,0,0,0,0`), /0 data rows/) && says(csvOf(`2028-02-28,${SEEDED_CELLS}`, `2028-03-01,${SEEDED_CELLS}`), /0 data rows/));
    check("a header alone, an empty body, an HTML page and a JSON error are refused", says(csvOf(), /0 data rows/) && says("", /no CSV text/) && says(undefined, /no CSV text/) &&
      says("<!doctype html><title>Sign in</title>\n", /header is/) && says('{"success":false,"error":"Unauthorized"}', /quoted cell|header is/));
    check("a row with a missing or an extra cell is refused", says(csvOf(`${day},ethereum,42,7,600,0,0,0`), /8 cells, expected 9/) && says(csvOf(`${day},${SEEDED_CELLS},0`), /10 cells, expected 9/));
    check("a date that is not YYYY-MM-DD is refused", says(csvOf(`29/02/2028,${SEEDED_CELLS}`), /no YYYY-MM-DD date/) && says(csvOf(`2028-2-29,${SEEDED_CELLS}`), /no YYYY-MM-DD date/));
    check("the check itself refuses a day that is not YYYY-MM-DD", throws(() => U.checkIntelCsv(good, "2028-02-2")) && throws(() => U.checkIntelCsv(good, undefined)) && throws(() => U.checkIntelCsv(good, Date.UTC(2028, 1, 29))));
  });
}

// ---- 3. the export handler under a stubbed clock ------------------------------
const RealDate = Date;
// Both Date.now() and `new Date()` answer `ms` while fn runs.
async function at(ms, fn) {
  class FixedDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(ms); }
    static now() { return ms; }
  }
  globalThis.Date = FixedDate;
  try { return await fn(); } finally { globalThis.Date = RealDate; }
}

async function handler() {
  const { D1, KV } = await import("./d1.mjs");
  const worker = (await import("../worker/index.js")).default;
  const ADMIN = "local-fixture-admin-token"; // synthetic
  const env = { HEALTH_DB: new D1(path.join(root, "migrations")), DEFI_CACHE: new KV(), ADMIN_TOKEN: ADMIN };
  const db = env.HEALTH_DB;
  const ctx = { waitUntil() {} };
  const insert = (day, s) => db.prepare("INSERT INTO intel_daily_aggregates (date, chain, total_events, unique_wallets, score_sum, score_count) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(day, s.chain, s.total_events, s.unique_wallets, s.score_sum, s.score_count).run();
  const clear = () => db.prepare("DELETE FROM intel_daily_aggregates").run();
  const OTHER = { chain: "ethereum", total_events: 5, unique_wallets: 3, score_sum: 900, score_count: 3 };
  async function exportAt(ms, query = "", token = ADMIN) {
    const res = await at(ms, () => worker.fetch(new Request(`https://defiscoring.com/api/intel/export${query}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), env, ctx));
    const text = await res.text();
    return { status: res.status, type: res.headers.get("content-type") || "", file: (/filename="([^"]+)"/.exec(res.headers.get("content-disposition") || "") || [])[1], text,
      dates: res.status === 200 ? U.parseCsv(text).rows.map((r) => r[0]) : [] };
  }

  await attempt("export auth", async () => {
    await clear();
    const ms = Date.parse("2027-01-01T00:00:00.000Z");
    const [none, wrong, right] = [await exportAt(ms, "", null), await exportAt(ms, "", "wrong-token-of-equal-len-xx"), await exportAt(ms)];
    check("export: refused without the admin token and with a wrong one; with it, the header alone when nothing is stored",
      none.status === 401 && wrong.status === 401 && right.status === 200 && /^text\/csv/.test(right.type) && right.text === HEADER + "\n" &&
      U.checkIntelCsv(none.text, "2026-12-30").length > 0, { none: none.status, wrong: wrong.status, right: right.status, text: right.text });
  });

  for (const b of BOUNDARIES) await attempt(`export at ${b.now}`, async () => {
    // As the flow does: one row, on the day seedDay() gives for this clock.
    await clear();
    await insert(U.seedDay(b.ms), U.SEED.stored);
    const flow = await exportAt(b.ms, "?days=30");
    const problems = U.checkIntelCsv(flow.text, b.seeded);
    check(`export at ${b.now}: the row seeded for ${b.seeded} comes back once with its totals; the check accepts ${b.seeded} and refuses ${b.minus3} and ${b.minus1}`,
      flow.status === 200 && problems.length === 0 && flow.text === csvOf(`${b.seeded},${SEEDED_CELLS}`) &&
      U.checkIntelCsv(flow.text, b.minus3).length > 0 && U.checkIntelCsv(flow.text, b.minus1).length > 0, { status: flow.status, problems, text: flow.text });

    // The cutoff: a row on each of the four days, and windows that end on each.
    for (const day of [b.today, b.minus1, b.minus3]) await insert(day, OTHER);
    const [d1, d2, d3] = [await exportAt(b.ms, "?days=1"), await exportAt(b.ms, "?days=2"), await exportAt(b.ms, "?days=3")];
    check(`export at ${b.now}: ?days=1 starts on ${b.minus1}, ?days=2 on ${b.seeded}, ?days=3 on ${b.minus3}, each day included, newest first, file named for the cutoff`,
      d1.dates.join() === [b.today, b.minus1].join() && d2.dates.join() === [b.today, b.minus1, b.seeded].join() && d3.dates.join() === [b.today, b.minus1, b.seeded, b.minus3].join() &&
      d1.file === `defiscoring-intel-${b.minus1}.csv` && d2.file === `defiscoring-intel-${b.seeded}.csv` && d3.file === `defiscoring-intel-${b.minus3}.csv` &&
      U.checkIntelCsv(d1.text, b.seeded).length > 0 && U.checkIntelCsv(d2.text, b.seeded).length === 0 && U.checkIntelCsv(d3.text, b.seeded).length === 0,
      { d1: d1.dates, d2: d2.dates, d3: d3.dates, files: [d1.file, d2.file, d3.file] });
  });

  await attempt("export default window", async () => {
    // The same calendar date, 90 days back, across a leap February and a plain one.
    const cases = [["2028-03-31T00:00:00.000Z", "2028-01-01", "2027-12-31"], ["2027-03-31T00:00:00.000Z", "2026-12-31", "2026-12-30"], ["2027-01-01T00:00:00.000Z", "2026-10-03", "2026-10-02"]];
    for (const [now, first, before] of cases) {
      await clear();
      await insert(first, OTHER);
      await insert(before, OTHER);
      const r = await exportAt(Date.parse(now));
      check(`export at ${now} with no ?days=: 90 days, from ${first}; ${before} is left out`, r.status === 200 && r.dates.join() === first && r.file === `defiscoring-intel-${first}.csv`, { dates: r.dates, file: r.file });
    }
    await clear();
    for (const day of ["2027-06-30", "2026-07-01", "2026-06-30"]) await insert(day, OTHER);
    const ms = Date.parse("2027-07-01T00:00:00.000Z");
    const [big, zero, junk] = [await exportAt(ms, "?days=9999"), await exportAt(ms, "?days=0"), await exportAt(ms, "?days=abc")];
    check("export: ?days= above 365 is 365 days (from 2026-07-01); 0 and a non-number fall back to 90 (from 2027-04-02)",
      big.dates.join() === "2027-06-30,2026-07-01" && big.file === "defiscoring-intel-2026-07-01.csv" &&
      zero.file === "defiscoring-intel-2027-04-02.csv" && junk.file === "defiscoring-intel-2027-04-02.csv" && zero.dates.join() === "2027-06-30", { big: big.dates, files: [big.file, zero.file, junk.file] });
  });

  await attempt("export average", async () => {
    await clear();
    await insert("2027-01-01", { chain: "ethereum", total_events: 3, unique_wallets: 2, score_sum: 1201, score_count: 2 }); // 600.5 → 601
    await insert("2027-01-01", { chain: "base", total_events: 1, unique_wallets: 1, score_sum: 0, score_count: 0 });         // no scores → empty cell
    const r = await exportAt(Date.parse("2027-01-02T00:00:00.000Z"));
    check("export: the average is score_sum over score_count, rounded; empty when nothing was scored; chains in order within a day",
      r.text === csvOf("2027-01-01,base,1,1,,0,0,0,0", "2027-01-01,ethereum,3,2,601,0,0,0,0"), r.text);
  });
}

// ---- 4. far from UTC ------------------------------------------------------------
async function zones() {
  await attempt("time zones", () => {
    for (const TZ of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "America/St_Johns"]) {
      const r = spawnSync(process.execPath, ["--no-warnings", fileURLToPath(import.meta.url), "--pure"], { cwd: root, env: { ...process.env, TZ }, encoding: "utf8" });
      const offset = spawnSync(process.execPath, ["-e", "process.stdout.write(String(new Date(Date.UTC(2027, 0, 1)).getTimezoneOffset()))"], { env: { ...process.env, TZ }, encoding: "utf8" }).stdout;
      check(`sections 1 and 2 pass with TZ=${TZ} (${offset} minutes from UTC)`, r.status === 0 && /\b(\d+)\/\1 passed/.test(r.stdout) && !/^FAIL/m.test(r.stdout) && offset !== "0",
        { status: r.status, tail: r.stdout.split("\n").filter((l) => /^FAIL/.test(l)).slice(0, 3), stderr: r.stderr.slice(0, 200) });
    }
  });
}

// ---- 5. the script ----------------------------------------------------------------
async function script() {
  const file = path.join(here, "workerd-flow.cjs");
  await attempt("script source", () => {
    const code = fs.readFileSync(file, "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    const dates = code.match(/\b(19|20|21)\d\d-[\d\\]/g) || [];
    check("test/workerd-flow.cjs: no literal date in its code; the day comes from seedDay(now) and the CSV goes through checkIntelCsv",
      dates.length === 0 && /U\.seedDay\(now\)/.test(code) && /U\.checkIntelCsv\(csv, day\)/.test(code), dates);
    check("test/workerd-flow.cjs: the browser comes from the shared launcher; no bare launch()", /chromium\.launch\(BH\.chromiumLaunchOptions\(\)\)/.test(code) && !/\.launch\(\s*\)/.test(code));
    check("test/workerd-flow.cjs: compare is a step, and the only flow reported as unimplemented names #566",
      /\/research\/compare\//.test(code) && (code.match(/unimplemented\.push\(/g) || []).length === 1 && /unimplemented\.push\(\{[^}]*issue: 566/.test(code));
  });

  const run = (args, env = {}) => spawnSync(process.execPath, [file, ...args], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000 });
  const oneLine = (r) => r.stderr.trim().split("\n").length === 1 && !/\n\s+at /.test(r.stderr) && r.stdout === "";
  await attempt("script --now", () => {
    const bad = [["--now", "2027-01-01"], ["--now"], ["--now", "2027-02-30T00:00:00Z"]].map((a) => run(a));
    check("test/workerd-flow.cjs: a --now that is not a UTC instant exits 2 with one line and runs nothing", bad.every((r) => r.status === 2 && oneLine(r) && /^--now: not a UTC instant/.test(r.stderr)),
      bad.map((r) => [r.status, r.stderr.slice(0, 160)]));
    const old = run(["--now", "2020-01-01T00:00:00Z"]);
    check("test/workerd-flow.cjs: a --now outside the page's 30-day export window exits 2 and says the Worker keeps its own clock",
      old.status === 2 && oneLine(old) && /seeded day 2019-12-30 is before \d{4}-\d{2}-\d{2}, outside the export page's 30-day window/.test(old.stderr), [old.status, old.stderr.slice(0, 300)]);
  });
  await attempt("script without a browser", () => {
    const site = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-flow-util-"));
    try {
      fs.mkdirSync(path.join(site, "audits"));
      fs.writeFileSync(path.join(site, "audits", "index.html"), "<!doctype html><title>fixture</title>\n");
      const missing = run(["--site", site], { CHROMIUM_PATH: path.join(site, "no-such-chromium") });
      check("test/workerd-flow.cjs: a CHROMIUM_PATH that does not exist exits 1 with one line naming it, before the runtime starts",
        missing.status === 1 && oneLine(missing) && /^No Chromium to run the flow in: CHROMIUM_PATH does not exist: /.test(missing.stderr) && /npx playwright install chromium/.test(missing.stderr),
        [missing.status, missing.stderr.slice(0, 300), missing.stdout.slice(0, 100)]);
      const notBrowser = run(["--site", site], { CHROMIUM_PATH: path.join(site, "audits", "index.html") });
      check("test/workerd-flow.cjs: a browser that cannot be launched exits 1 with one line, no stack trace",
        notBrowser.status === 1 && oneLine(notBrowser) && /^No Chromium to run the flow in: /.test(notBrowser.stderr), [notBrowser.status, notBrowser.stderr.slice(0, 300), notBrowser.stdout.slice(0, 100)]);
      const noSite = run(["--site", path.join(site, "nowhere")]);
      check("test/workerd-flow.cjs: no built site exits 1 and says to build it", noSite.status === 1 && oneLine(noSite) && /build the site first/.test(noSite.stderr), [noSite.status, noSite.stderr.slice(0, 200)]);
    } finally { fs.rmSync(site, { recursive: true, force: true }); }
  });
}

await pure();
if (!PURE_ONLY) {
  await handler();
  await zones();
  await script();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
