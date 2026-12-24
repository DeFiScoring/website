// #713 coverage register. Reads the Coverage3 board (the designers' 203-entry
// traceability table) and docs/design/issue-713/issue-map.json (which #716–#742
// design issue owns each U-ID, copied from each issue's "Coverage from #713"
// table) and writes docs/design/issue-713/coverage.json: one record per entry
// with its issue, its phone and desktop frames resolved to board pages, and
// what is still open. test/prototype-713.mjs fails while the file is stale.
//
//   node scripts/prototype-713-coverage.mjs           write coverage.json
//   node scripts/prototype-713-coverage.mjs --check   exit 1 if stale
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "docs/design/issue-713");
const OUT = path.join(DIR, "coverage.json");

// Board cells are design HTML. <br> is a separator. Tags are removed until none
// remain, so "<scr<script>ipt>" cannot leave "<script>". Entities are decoded
// in one pass, so "&amp;quot;" becomes "&quot;" and is not decoded again.
export function strip(s) {
  let out = String(s);
  let prev;
  do { prev = out; out = out.replace(/<br\s*\/?>/gi, " | "); } while (out !== prev);
  do { prev = out; out = out.replace(/<[^>]*>/g, ""); } while (out !== prev);
  out = out.replace(/&(?:amp|quot|#x27|rarr);/g, (entity) => {
    if (entity === "&amp;") return "&";
    if (entity === "&quot;") return '"';
    if (entity === "&#x27;") return "'";
    return "→";
  });
  return out.trim();
}

export function boards() {
  const out = new Map();
  for (const pass of ["pass1", "pass2", "pass3", "pass4", "pass5"])
    for (const f of fs.readdirSync(path.join(DIR, pass)))
      if (f.endsWith(".dc.html")) out.set(`${pass}/${f.replace(/\.dc\.html$/, "")}`, true);
  return out;
}

// "P1 · Overview", "P2 · DevDesk", "P4 · D10Phone", "P5 · P03_1440", "R13Desk · detail panel",
// "I20Desk". A name with no prefix is a pass 3 board.
// Pieces split on " | "; a piece whose first segment is not a bare name is
// continuation text of the previous frame's note.
export function frames(cell, known) {
  if (!cell || cell === "—") return { frames: [], unresolved: [] };
  const got = [], bad = [];
  for (const piece of cell.split(" | ")) {
    const m = /^(?:P([1245]) · )?([A-Z][A-Za-z0-9_]*)(?: · |$)/.exec(piece.trim());
    if (!m) continue;
    const rel = `pass${m[1] || 3}/${m[2]}`;
    if (known.has(rel)) { if (!got.includes(rel)) got.push(rel); } else bad.push(piece.trim());
  }
  return { frames: got, unresolved: bad };
}

// "Empty: … · Failure: … · → …" (the last part is the recovery). A part the
// board leaves out, or writes as "—", is null: not recorded, never assumed.
export function states(cell) {
  const val = (m) => { const v = m && m[1].trim(); return v && v !== "—" ? v : null; };
  return {
    empty: val(/^Empty: (.*?)(?= · Failure: |$)/.exec(cell)),
    failure: val(/(?:^| · )Failure: (.*?)(?= · → |$)/.exec(cell)),
    recovery: val(/ · → (.*)$/.exec(cell)),
  };
}
const backPath = (cell) => (!cell || cell === "—" || /\bnot recorded\b/i.test(cell) ? null : cell);

const STATUS = /^(Designed · (phone and desktop|desktop only|phone only)|Partial|Gap)$/;

const RECORDED = ["back", "empty", "failure", "recovery"];

export function register() {
  const html = fs.readFileSync(path.join(DIR, "pass3/Coverage3.dc.html"), "utf8");
  const map = JSON.parse(fs.readFileSync(path.join(DIR, "issue-map.json"), "utf8"));
  const owner = new Map();
  for (const [issue, v] of Object.entries(map)) for (const id of v.ids) owner.set(id, Number(issue));
  const known = boards();
  const rows = [];
  const re = /<tr><th scope="row"><div>(U\d{3})<\/div><\/th>((?:<td>.*?<\/td>){8})<\/tr>/g;
  for (let m; (m = re.exec(html));) {
    const td = [...m[2].matchAll(/<td>(.*?)<\/td>/g)].map((x) => strip(x[1]));
    // The board's "Blockers" table has rows of the same width; a traceability
    // row is the one whose status column is a coverage status.
    if (!STATUS.test(td[6])) continue;
    const phone = frames(td[2], known), desk = frames(td[3], known);
    const [role, entry] = td[0].split(" | ");
    const [surface] = td[1].split(" | ");
    const status = td[6];
    const issue = owner.get(m[1]) || null;
    const open = [];
    if (!phone.frames.length) open.push("no phone frame");
    if (!desk.frames.length) open.push("no desktop frame");
    if (status === "Partial") open.push("partial");
    if (status === "Gap") open.push("not designed");
    const back = backPath(td[4]), st = states(td[5]);
    if (!back) open.push("back path not recorded");
    for (const k of ["empty", "failure", "recovery"]) if (!st[k]) open.push(`${k} state not recorded`);
    if (td[7] === "Untested") open.push("untested with people or devices");
    rows.push({ id: m[1], issue, prompt: issue ? map[issue].prompt : null, role, entry: entry || null, surface,
      status, test: td[7], phone: phone.frames, desktop: desk.frames, back, ...st, unresolved: [...phone.unresolved, ...desk.unresolved], open });
  }
  const byIssue = {};
  for (const [issue, v] of Object.entries(map)) {
    const mine = rows.filter((r) => r.issue === Number(issue));
    const count = (f) => mine.filter(f).length;
    byIssue[issue] = { prompt: v.prompt, title: v.title, entries: mine.length,
      both: count((r) => r.status === "Designed · phone and desktop"), one_viewport: count((r) => /only$/.test(r.status)),
      partial: count((r) => r.status === "Partial"), gap: count((r) => r.status === "Gap"),
      no_phone: mine.filter((r) => !r.phone.length).map((r) => r.id), no_desktop: mine.filter((r) => !r.desktop.length).map((r) => r.id),
      tested: count((r) => r.test !== "Untested"),
      not_recorded: Object.fromEntries(RECORDED.map((k) => [k, mine.filter((r) => !r[k]).map((r) => r.id)])),
      boards: [...new Set([...mine.flatMap((r) => [...r.phone, ...r.desktop]), ...(v.shared_boards || [])])].sort() };
  }
  const tally = (f) => rows.filter(f).length;
  return {
    $comment: "Generated by scripts/prototype-713-coverage.mjs from pass3/Coverage3.dc.html and issue-map.json. Do not edit by hand. 'tested' counts entries tested with people or devices; the emulated browser sweep (qa/) is evidence about the pages, not a test with people.",
    totals: { entries: rows.length, both: tally((r) => r.status === "Designed · phone and desktop"),
      desktop_only: tally((r) => r.status === "Designed · desktop only"), phone_only: tally((r) => r.status === "Designed · phone only"),
      partial: tally((r) => r.status === "Partial"), gap: tally((r) => r.status === "Gap"),
      not_recorded: Object.fromEntries(RECORDED.map((k) => [k, tally((r) => !r[k])])),
      no_phone_frame: tally((r) => !r.phone.length), no_desktop_frame: tally((r) => !r.desktop.length),
      tested_with_people_or_devices: tally((r) => r.test !== "Untested") },
    issues: byIssue, entries: rows,
  };
}

export const serialize = (r) => JSON.stringify(r, null, 1) + "\n";

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const text = serialize(register());
  if (process.argv.includes("--check")) {
    const ok = fs.existsSync(OUT) && fs.readFileSync(OUT, "utf8") === text;
    console.log(ok ? "coverage.json is current" : "coverage.json is stale: run node scripts/prototype-713-coverage.mjs");
    process.exit(ok ? 0 : 1);
  }
  fs.writeFileSync(OUT, text);
  const r = JSON.parse(text);
  console.log("wrote", path.relative(ROOT, OUT), JSON.stringify(r.totals));
}
