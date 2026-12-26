// Pins the "Audits for tracked protocols" table on dashboard/audits.html
// to what the repository can actually substantiate.
//
// The table used to print a severity rating beside every row, while most rows
// linked to a protocol's whole audit folder rather than to the report being
// rated: both Aave rows to one folder, both Uniswap rows to another. A reader
// could not get from "Medium" to the finding it summarised. These checks make
// the rule structural: a rating is only shown next to a link to that report,
// and a folder link is labelled as one.
//
// The _audits collection is the one place the repo records per-report data
// (report_url, severity_breakdown), so the table and the collection are held in
// step both ways: every entry in it must surface in the table with the rating
// its own breakdown implies, and every rated row must link to one of its
// report_urls. The archive-shape check is only a backstop to the second rule.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

// --- parse the table ---------------------------------------------------------
const page = read("dashboard/audits.html");
const table = (page.match(/<table class="recent-audits defi-cards"[^>]*>([\s\S]*?)<\/table>/) || [])[1] || "";
// Tags may carry attributes (<tr class="...">, <td class="...">). Matching only
// the bare forms would drop such a row from every check below, so a rating
// could be published beside any link at all as long as its <tr> had a class.
// Every row outside <thead> is read, so a rated row in a second <tbody> or a
// <tfoot> is held to the same checks as one in the first body.
const tbody = table.replace(/<thead\b[^>]*>[\s\S]*?<\/thead>/g, "");
const rows = [...tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => {
  const cells = [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]);
  const link = m[1].match(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/) || [];
  const badge = m[1].match(/class="recent-audits__severity sev-[a-z]+"[^>]*>([^<]*)</);
  return {
    protocol: text(cells[0] || ""),
    auditor: text(cells[1] || ""),
    scope: text(cells[2] || ""),
    severityCell: text(cells[3] || ""),
    date: text(cells[4] || ""),
    href: link[1] || "",
    linkText: text(link[2] || ""),
    severity: badge ? badge[1].trim() : null,
    links: [...m[1].matchAll(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((a) => ({ href: a[1], text: text(a[2]) })),
    labels: [...m[1].matchAll(/<td role="cell" data-label="([^"]+)"/g)].map((l) => l[1]),
  };
});
const isArchiveLabelled = (r) => /audit archive/i.test(r.linkText);
// A link to a directory listing or a firm's report index is an archive whatever
// its label says. Catching it by shape keeps a mislabelled folder link from
// passing as a specific report.
const looksLikeArchive = (href) => /\/tree\/[^/]+\/(?:.*\/)?audits?\/?$|\/audits\/?$|\/reports\/?$/i.test(href);

// Without this an empty or unparsable table would pass every check below.
check("the recent-audits table parses into rows", rows.length >= 6, rows.length);
// Every severity badge in the body must belong to a parsed row that carries
// it. If the row parser or the badge pattern misses markup (a new attribute, a
// reordered class list), the badge is still on the page but no check sees it;
// counting the raw class name catches that drift.
const badgeCount = (table.match(/recent-audits__severity/g) || []).length;
const ratedRows = rows.filter((r) => r.severity !== null).length;
check("every severity badge in the table belongs to a parsed, rated row",
  badgeCount === ratedRows, { badges: badgeCount, ratedRows });

// --- the _audits collection -------------------------------------------------
// The collection's front matter is flat key: value plus one nested map, so a
// small reader is enough and keeps the suite dependency-free.
function frontMatter(src) {
  const fm = (src.match(/^---\n([\s\S]*?)\n---/) || [])[1] || "";
  const out = {};
  let parent = null;
  for (const line of fm.split("\n")) {
    const nested = line.match(/^\s+([a-z_]+):\s*(.*)$/);
    const top = line.match(/^([a-z_]+):\s*(.*)$/);
    if (nested && parent) out[parent][nested[1]] = nested[2];
    else if (top) {
      if (top[2] === "") { parent = top[1]; out[parent] = {}; }
      else { parent = null; out[top[1]] = top[2]; }
    }
  }
  return out;
}
const SEVERITY_ORDER = ["critical", "high", "medium", "low", "informational"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function highest(breakdown) {
  for (const k of SEVERITY_ORDER) if (Number(breakdown?.[k] || 0) > 0) return k;
  return "clean";
}
const auditFiles = fs.readdirSync(path.join(root, "_audits")).filter((f) => f.endsWith(".md"));
const audits = auditFiles.map((f) => ({ file: f, ...frontMatter(read(path.join("_audits", f))) }));

// --- links ------------------------------------------------------------------
const byHref = new Map();
for (const r of rows) byHref.set(r.href, [...(byHref.get(r.href) || []), r]);
for (const [href, rs] of byHref) {
  if (rs.length < 2) continue;
  check(`rows sharing ${href} are all labelled as an archive`,
    rs.every(isArchiveLabelled), rs.map((r) => `${r.protocol} / ${r.auditor}: "${r.linkText}"`));
}
for (const r of rows) {
  const id = `${r.protocol} / ${r.auditor}`;
  check(`${id}: has a link`, /^https:\/\//.test(r.href), r.href);
  check(`${id}: shows scope and date`, r.scope.length > 0 && /\b(19|20)\d{2}\b/.test(r.date),
    { scope: r.scope, date: r.date });
  check(`${id}: a folder/index link is labelled as an archive`,
    !looksLikeArchive(r.href) || isArchiveLabelled(r), { href: r.href, label: r.linkText });
  if (r.severity !== null) {
    check(`${id}: a severity rating sits beside a report-specific link`,
      !isArchiveLabelled(r) && !looksLikeArchive(r.href), { href: r.href, label: r.linkText, severity: r.severity });
    // The archive-shape test above only catches folder-like links. A rating
    // beside a press release, a blog post or a report the repo has no findings
    // for would slip past it, so every rated row must also be backed by an
    // _audits entry for exactly that link.
    check(`${id}: a severity rating is backed by an _audits report_url`,
      audits.some((a) => a.report_url === r.href), { href: r.href, severity: r.severity });
  } else {
    check(`${id}: a withheld rating says so`, /not verified/i.test(r.severityCell), r.severityCell);
  }
}

// --- every _audits report is reflected ---------------------------------------
check("the _audits collection is non-empty", audits.length > 0, auditFiles);
for (const a of audits) {
  const f = a.file;
  check(`${f}: front matter has a report_url and a severity_breakdown`,
    /^https:\/\//.test(a.report_url || "") && a.severity_breakdown && typeof a.severity_breakdown === "object", a);
  const row = rows.find((r) => r.href === a.report_url);
  check(`${f}: report_url appears in the table`, !!row, a.report_url);
  if (!row) continue;
  check(`${f}: row names the same auditor`, row.auditor === a.auditor, { table: row.auditor, file: a.auditor });
  const [y, m] = String(a.date).split("-");
  const month = MONTHS[Number(m) - 1];
  check(`${f}: row carries the report's month and year`, row.date === `${month} ${y}`,
    { table: row.date, file: a.date });
  check(`${f}: row is not labelled as an archive`, !isArchiveLabelled(row), row.linkText);
  check(`${f}: row's severity matches its severity_breakdown`,
    (row.severity || "").toLowerCase() === highest(a.severity_breakdown),
    { table: row.severity, breakdown: a.severity_breakdown });
}

// --- our own summaries ---------------------------------------------------------
// The directory is the page the navigation opens, so each write-up is linked
// from the row of its report, after the report itself, and from no other row.
for (const a of audits) {
  const own = `/audits/${a.file.replace(/\.md$/, "")}/`;
  const at = rows.filter((r) => r.links.some((l) => l.href === own));
  check(`${a.file}: "Our summary" is the second link of its report's row, and of no other`,
    at.length === 1 && at[0].href === a.report_url && at[0].links.length === 2 && at[0].links[1].href === own && at[0].links[1].text === "Our summary",
    at.map((r) => r.links));
}
check("a row without a write-up offers no summary",
  rows.every((r) => r.links.length === 1 || audits.some((a) => a.report_url === r.href)), rows.map((r) => r.links.length));
const heads = [...table.matchAll(/<th\b[^>]*>([^<]*)</g)].map((m) => m[1]);
check("on a phone every cell is named by its column", heads.length === 6 && rows.every((r) => r.labels.join() === heads.join()), rows.map((r) => r.labels));
check("the tracked protocols come before the firm cards and can be linked to",
  page.indexOf('id="tracked"') > 0 && page.indexOf('id="tracked"') < page.indexOf('<table class="recent-audits') && page.indexOf("</table>") < page.indexOf('class="audit-grid"'));
{
  const list = read("audits/index.html"), report = read("_layouts/audit.html");
  check("/audits/ has a name of its own and leads to the directory",
    /^title: Audit summaries$/m.test(list) && /^dashboard_title: Audit summaries$/m.test(list) && list.includes('href="/dashboard/audits/#tracked"'));
  check("a write-up leads back to the page that lists the write-ups, by its name",
    /<a href="\/audits\/"[^>]*>← Back to audit summaries<\/a>/.test(report));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
