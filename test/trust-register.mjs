// Security and trust page register (#541): the live register passes, the
// confirmation record is current, and each rule fails on its fixture.
//
//   node test/trust-register.mjs
//   TRUST_TODAY=YYYY-MM-DD node test/trust-register.mjs   (evaluate expiries at another date)
//
// Several checks below are cited by name from _data/trust_register.json as
// the confirmation of a page statement. Renaming one breaks that
// confirmation, which the register check then reports.

import fs from "node:fs";
import path from "node:path";
import {
  ROOT, REGISTER, RECORD, loadContext, checkRegister, renderRecord,
  lintText, cspOrigins, footerEmptyLinks, privacyProcessorNames, workerHosts,
} from "../scripts/trust-register.mjs";
import { applySecurityHeaders, CSP } from "../worker/lib/edge-headers.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const codes = (r) => r.problems.map((p) => p.code);

const TODAY = process.env.TRUST_TODAY || new Date().toISOString().slice(0, 10);
const reg = JSON.parse(fs.readFileSync(path.join(ROOT, REGISTER), "utf8"));
const ctx = await loadContext();

/* ---------- the live register ---------- */

const live = checkRegister(reg, ctx, { today: TODAY });
check(`register has no problems as of ${TODAY}`, live.problems.length === 0, live.problems);
check("the page is not marked publishable without owner approval and a security review",
  live.page.publishable === !!(reg.owner_review.approved_at && reg.owner_review.security_review_at), live.page);
check("every statement with text is confirmed or waiting only on an owner attestation",
  live.statements.every((s) => s.text == null ? s.status === "pending-decision" : ["confirmed", "pending-owner"].includes(s.status)),
  live.statements.filter((s) => !["confirmed", "pending-owner", "pending-decision"].includes(s.status)).map((s) => s.id));
check("the vulnerability contact and incident sections stay out until the owner decides",
  ["vulnerability-contact", "incidents"].every((id) => live.statements.find((s) => s.id === id)?.status === "pending-decision"), null);

const record = renderRecord(reg, checkRegister(reg, ctx, { today: reg.reviewed_at }), ctx);
const onDisk = fs.existsSync(path.join(ROOT, RECORD)) ? fs.readFileSync(path.join(ROOT, RECORD), "utf8") : null;
check(`${RECORD} is current (run: node scripts/trust-register.mjs --record)`, onDisk === record, onDisk == null ? "missing" : "stale");

{
  const f = clone(reg); f.statements[0].text = "trailing backslash \\| then a pipe";
  const row = renderRecord(f, checkRegister(f, ctx, { today: reg.reviewed_at }), ctx).split("\n").find((l) => l.startsWith("| received-wallets |"));
  const cells = row.replace(/\\\\/g, "").split(/(?<!\\)\|/).length - 2;
  check("record: a backslash before a pipe in published text cannot add a table column", cells === 5, row);
}

/* ---------- egress: cited by the register ---------- */

check("every outbound call site in worker/ maps to a processor row",
  !codes(live).some((c) => c === "egress-undisclosed" || c === "egress-stale") && ctx.callSites.length > 30,
  live.problems.filter((p) => p.code.startsWith("egress")));
check("every external origin in the browser Content-Security-Policy maps to a processor row",
  !codes(live).includes("browser-egress-undisclosed") && cspOrigins(CSP).origins.size >= 8,
  live.problems.filter((p) => p.code === "browser-egress-undisclosed"));
check("every literal https host in worker/ code is a processor host or a listed link-only host",
  !codes(live).some((c) => c === "host-undisclosed" || c === "host-stale"), live.problems.filter((p) => p.code.startsWith("host")));
check("no outside AI provider is called: no processor other than Cloudflare does inference",
  !reg.processors.some((p) => p.id !== "cloudflare" && /\b(ai|inference|llm|model)\b/i.test(p.purpose)) &&
  ![...ctx.hosts.keys()].some((h) => /openai|anthropic|cohere|mistral|groq|together\.ai|replicate|huggingface|generativelanguage/.test(h)), null);

/* ---------- statements confirmed by this suite ---------- */

{
  const r = applySecurityHeaders(new Response("x", { headers: { "content-type": "text/html" } }));
  const hsts = r.headers.get("strict-transport-security") || "";
  const csp = r.headers.get("content-security-policy") || "";
  check("every response carries HSTS and frame-ancestors none",
    /max-age=\d{7,}/.test(hsts) && /(^|;)\s*frame-ancestors 'none'/.test(csp) && r.headers.get("x-frame-options") === "DENY", { hsts, csp });
}

function walk(dir, skip, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    // Another suite may be building into its own test-dist-* directory right now.
    if (skip.has(e.name) || /^test-dist-/.test(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, skip, out); else out.push(p);
  }
  return out;
}
const SKIP = new Set(["node_modules", ".git", "dist", "_site", "docs", "test", "scripts", "migrations", ".github"]);
const siteFiles = walk(ROOT, SKIP).filter((f) => /\.(html|md)$/.test(f) && !f.startsWith(path.join(ROOT, "worker")));
const siteJs = walk(path.join(ROOT, "assets"), new Set()).filter((f) => /\.m?js$/.test(f));
const workerFiles = walk(path.join(ROOT, "worker"), new Set()).filter((f) => /\.m?js$/.test(f));

const SECRET_FIELD = /private[\s_-]?key|seed[\s_-]?phrase|mnemonic|recovery[\s_-]?phrase|secret[\s_-]?phrase/i;
const CARD_FIELD = /\bcc-(number|csc|exp)|card[\s_-]?(number|num)\b|\bcvc\b|\bcvv\b/i;
function formFields(text) {
  const out = [];
  for (const m of text.matchAll(/<(input|textarea|select)\b[^>]*>/gi)) {
    const attrs = [...m[0].matchAll(/\b(name|id|placeholder|aria-label|autocomplete)\s*=\s*(["'])(.*?)\2/gi)].map((a) => a[3]).join(" ");
    out.push(attrs);
  }
  return out;
}
const REQUEST_SECRET = /\b(body|data|payload|json|input|params|req\w*|form)\s*(?:\??\.\s*|\[\s*["'])(private_?key|privateKey|mnemonic|seed(?:_?phrase)?|seedPhrase|recovery_?phrase)\b|searchParams\.get\(\s*["'](private_?key|privateKey|mnemonic|seed\w*)["']/;
function secretAsks(files) {
  const hits = [];
  for (const f of files) {
    const t = fs.readFileSync(f, "utf8");
    if (/\.(html|md)$/.test(f)) for (const a of formFields(t)) if (SECRET_FIELD.test(a)) hits.push(`${path.relative(ROOT, f)}: ${a}`);
    if (/\.m?js$/.test(f)) { const m = REQUEST_SECRET.exec(t); if (m) hits.push(`${path.relative(ROOT, f)}: ${m[0]}`); }
  }
  return hits;
}
function cardAsks(files) {
  const hits = [];
  for (const f of files) for (const a of formFields(fs.readFileSync(f, "utf8"))) if (CARD_FIELD.test(a)) hits.push(`${path.relative(ROOT, f)}: ${a}`);
  return hits;
}

{
  const hits = secretAsks([...siteFiles, ...workerFiles]);
  check("no request handler or form field asks for a private key or seed phrase", hits.length === 0 && siteFiles.length > 40 && workerFiles.length > 40, hits);
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync((await import("node:os")).tmpdir()), "trust-"));
  fs.writeFileSync(path.join(tmp, "a.html"), '<form><input name="mnemonic" placeholder="12-word seed phrase"></form>');
  fs.writeFileSync(path.join(tmp, "b.js"), "export default async (req) => { const { privateKey } = 0; return (await req.json()), body.privateKey; };");
  fs.writeFileSync(path.join(tmp, "c.html"), '<input autocomplete="cc-number" id="card-number">');
  check("negative control: the private-key and seed-phrase scan finds a planted field and a planted handler read",
    secretAsks([path.join(tmp, "a.html"), path.join(tmp, "b.js")]).length === 2, null);
  check("negative control: the card scan finds a planted card-number field", cardAsks([path.join(tmp, "c.html")]).length === 1, null);
  fs.rmSync(tmp, { recursive: true, force: true });
}
{
  const hits = cardAsks(siteFiles);
  const jsHits = siteJs.filter((f) => /autocomplete\s*[=:]\s*["']cc-/i.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(ROOT, f));
  check("no form on the site collects card numbers", hits.length === 0 && jsHits.length === 0, [...hits, ...jsHits]);
}

/* ---------- #541 fixtures ---------- */

{
  const f = clone(reg); delete f.processors.find((p) => p.id === "stripe").purpose;
  check("fixture: a processor entry missing a purpose fails", codes(checkRegister(f, ctx, { today: TODAY })).includes("processor-incomplete"), null);
}
{
  const f = clone(reg); f.statements.push({ id: "fx-unconfirmed", section: "What we receive", text: "Your favourite colour.", confirmations: [] });
  const r = checkRegister(f, ctx, { today: TODAY });
  check("fixture: a statement with no confirmation row fails", codes(r).includes("statement-unconfirmed") && r.statements.at(-1).status === "unconfirmed", null);
}
{
  const f = clone(reg);
  const own = f.statements.find((s) => s.id === "auth-methods").confirmations.find((c) => c.kind === "owner");
  Object.assign(own, { attested_at: "2026-01-05", review_by: "2026-06-30" });
  const r = checkRegister(f, ctx, { today: "2026-12-17" });
  check("fixture: an expired owner attestation fails and the statement is not confirmed",
    codes(r).includes("attestation-expired") && r.statements.find((s) => s.id === "auth-methods").status === "failed", r.problems);
  Object.assign(own, { attested_at: "2026-12-10", review_by: "2027-03-31" });
  const ok = checkRegister(f, ctx, { today: "2026-12-17" });
  check("an owner attestation inside its review window confirms the statement", ok.statements.find((s) => s.id === "auth-methods").status === "confirmed", ok.problems);
  Object.assign(own, { attested_at: "2026-12-10", review_by: "2027-12-31" });
  check("fixture: an attestation reviewed more than attestation_max_days later fails",
    codes(checkRegister(f, ctx, { today: "2026-12-17" })).includes("attestation-too-long"), null);
  const p = clone(reg); p.processors[0].owner_attested = "2026-01-02";
  check("fixture: an expired processor attestation fails", codes(checkRegister(p, ctx, { today: "2026-12-17" })).includes("attestation-expired"), null);
}
{
  const footer = "legal:\n  - name: Privacy Policy\n    link: /privacy/\ndevelopers:\n  - name: System Status\n    link: \"\"\n  - name: Changelog\n";
  check("fixture: a footer entry with an empty link fails (and one with no link at all)",
    JSON.stringify(footerEmptyLinks(footer)) === JSON.stringify(["developers: System Status", "developers: Changelog"]) &&
    codes(checkRegister(reg, { ...ctx, footer }, { today: TODAY })).includes("footer-empty-link"), footerEmptyLinks(footer));
  check("the live footer has no empty link", footerEmptyLinks(ctx.footer).length === 0, footerEmptyLinks(ctx.footer));
}

/* ---------- confirmations are re-checked ---------- */

{
  const f = clone(reg); f.statements.find((s) => s.id === "transport").confirmations[0].ref = "worker/lib/edge-headers.js#Public-Key-Pins";
  check("fixture: a confirmation whose text is gone from its file fails", codes(checkRegister(f, ctx, { today: TODAY })).includes("confirmation-ref-missing"), null);
  const g = clone(reg); g.statements[0].confirmations[0].ref = "worker/handlers/no-such-file.js";
  check("fixture: a confirmation naming a missing file fails", codes(checkRegister(g, ctx, { today: TODAY })).includes("confirmation-ref-missing"), null);
  const h = clone(reg); h.statements[0].confirmations[0].kind = "vibes";
  check("fixture: an unknown confirmation kind fails", codes(checkRegister(h, ctx, { today: TODAY })).includes("confirmation-kind"), null);
}

/* ---------- wording ---------- */

const BAD = [
  ["We are SOC 2 certified.", "wording-certification"],
  ["Independently audited every year.", "wording-audit"],
  ["99.9% availability.", "wording-uptime"],
  ["GDPR compliant by design.", "wording-compliance"],
  ["Bank-grade protection.", "wording-strength"],
  ["All data is encrypted at rest.", "wording-unconfirmed"],
  ["Each tenant is isolated.", "wording-unconfirmed"],
  ["Stored in HEALTH_DB.", "internal-name"],
  ["Served from api.defiscoring.workers.dev.", "internal-name"],
  ["See worker/lib/auth.js for details.", "internal-name"],
];
for (const [text, code] of BAD) {
  const f = clone(reg); f.statements[0].text = text;
  check(`fixture: published text ${JSON.stringify(text)} fails with ${code}`, codes(checkRegister(f, ctx, { today: TODAY })).includes(code), lintText(text));
}
{
  const f = clone(reg); f.processors.find((p) => p.id === "github").data = "Reports, protected by penetration-tested controls";
  check("fixture: processor text is linted too", codes(checkRegister(f, ctx, { today: TODAY })).includes("wording-certification"), null);
  check("live published text has no lint hit",
    [...reg.statements.map((s) => s.text || ""), ...reg.processors.flatMap((p) => [p.name, p.purpose, p.data])].every((t) => lintText(t).length === 0), null);
}

/* ---------- egress fixtures ---------- */

{
  const r = checkRegister(reg, { ...ctx, callSites: [...ctx.callSites, "worker/lib/new-analytics.js#beacon"] }, { today: TODAY });
  check("fixture: a new outbound call site with no processor row fails", r.problems.some((p) => p.code === "egress-undisclosed" && p.where === "worker/lib/new-analytics.js#beacon"), null);
  const gone = (c) => c !== "worker/lib/telegram.js#getMe";
  const s = checkRegister(reg, { ...ctx, callSites: ctx.callSites.filter(gone), scannedSites: ctx.scannedSites.filter(gone) }, { today: TODAY });
  check("fixture: a mapped call site that no longer exists fails as stale", codes(s).includes("egress-stale"), null);
  const c = checkRegister(reg, { ...ctx, csp: CSP.replace("connect-src 'self' ", "connect-src 'self' https://collector.example-analytics.com ") }, { today: TODAY });
  check("fixture: a new browser origin in the CSP with no processor row fails", c.problems.some((p) => p.code === "browser-egress-undisclosed" && p.where === "collector.example-analytics.com"), null);
  const hosts = new Map(ctx.hosts); hosts.set("api.example-llm.com", "worker/lib/x.js:1");
  check("fixture: a new literal host in worker/ fails", codes(checkRegister(reg, { ...ctx, hosts }, { today: TODAY })).includes("host-undisclosed"), null);
  const d = clone(reg); d.not_processors.push({ call_site: "worker/lib/stripe.js#stripeRequest", reason: "x" });
  check("fixture: a call site listed twice fails", codes(checkRegister(d, ctx, { today: TODAY })).includes("egress-duplicate"), null);
}

/* ---------- egress: injected fetchImpl() call sites ---------- */
{
  const procOf = (cs) => (reg.processors.find((p) => (p.call_sites || []).includes(cs)) || {}).id;
  check("the scan feeds the register and finds both injected fetchImpl() sites",
    ctx.scannedSites.includes("worker/lib/ingest-market-sink.js#fetchTransport") && ctx.scannedSites.includes("worker/lib/chain/egress.js#rpcCall"), null);
  check("ingest-market-sink.js#fetchTransport (market_feed) maps to the configured-feeds processor",
    procOf("worker/lib/ingest-market-sink.js#fetchTransport") === "configured-feeds", procOf("worker/lib/ingest-market-sink.js#fetchTransport"));
  check("chain/egress.js#rpcCall (chain RPC) maps to the public-rpc processor",
    procOf("worker/lib/chain/egress.js#rpcCall") === "public-rpc", procOf("worker/lib/chain/egress.js#rpcCall"));
  const SYN = "worker/lib/synthetic-feed.js#readFeed";
  const r = checkRegister(reg, { ...ctx, scannedSites: [...ctx.scannedSites, SYN] }, { today: TODAY });
  check("fixture: a new fetchImpl() site the scan finds but CALL_SITES lacks fails as unclassified and undisclosed",
    r.problems.some((p) => p.code === "egress-unclassified" && p.where === SYN) && r.problems.some((p) => p.code === "egress-undisclosed" && p.where === SYN), r.problems);
  check("the live scan has no unclassified site", !codes(live).includes("egress-unclassified"), live.problems.filter((p) => p.code === "egress-unclassified"));
}
{
  const { origins, wildcards } = cspOrigins("default-src 'self'; img-src 'self' https:; connect-src 'self' https://a.example wss:");
  check("CSP parsing separates named origins from wildcard sources",
    origins.get("a.example") === "connect-src" && wildcards.join() === "img-src https:,connect-src wss:", { origins: [...origins], wildcards });
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync((await import("node:os")).tmpdir()), "trust-h-"));
  fs.mkdirSync(path.join(tmp, "worker"));
  fs.writeFileSync(path.join(tmp, "worker", "a.js"), "// https://comment.example.com\nconst u = `https://${net}.g.alchemy.com/v2`;\nfetch('https://api.example.org/x');\n");
  const hs = workerHosts(tmp);
  check("host scan reads template prefixes and skips comment lines",
    hs.has("g.alchemy.com") && hs.has("api.example.org") && !hs.has("comment.example.com"), [...hs.keys()]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ---------- privacy policy ratchet ---------- */

{
  const names = privacyProcessorNames(ctx.privacy);
  check("privacy.md section 5 names are read", Array.isArray(names) && names.includes("Etherscan") && names.includes("Cloudflare"), names);
  const added = ctx.privacy.replace("Etherscan, DeFiLlama", "Etherscan, Stripe, DeFiLlama");
  const f = clone(reg); f.processors.find((p) => p.id === "stripe").privacy_names = ["Stripe"];
  check("fixture: when privacy.md adds a processor, the recorded drift must shrink",
    codes(checkRegister(f, { ...ctx, privacy: added }, { today: TODAY })).includes("privacy-drift-resolved"), null);
  const g = clone(reg); g.privacy_policy_drift.called_but_not_listed = g.privacy_policy_drift.called_but_not_listed.filter((x) => x !== "telegram");
  check("fixture: an unrecorded difference between privacy.md and the processor list fails",
    codes(checkRegister(g, ctx, { today: TODAY })).includes("privacy-drift-new"), null);
}

/* ---------- page approval ---------- */

{
  const f = clone(reg); f.owner_review.approved_at = "2026-12-17";
  check("fixture: approval without a recorded security review fails", codes(checkRegister(f, ctx, { today: TODAY })).includes("approval-without-security-review"), null);
  f.owner_review.security_review_at = "2026-12-16";
  check("an approved page with unattested processors is still not publishable", !checkRegister(f, ctx, { today: TODAY }).page.publishable, null);
  for (const p of f.processors) p.owner_attested = TODAY;
  const r = checkRegister(f, ctx, { today: TODAY });
  check("with approval and a security review recorded, the page becomes publishable", r.page.publishable && r.page.approved_at === "2026-12-17", r.problems);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
