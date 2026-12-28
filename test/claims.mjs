// Pins public marketing claims to what the code actually does.
//
// A licensing customer tests the pricing page bullet by bullet. Every claim
// below is checked against the implementation, so a feature can never be sold
// on the site before it exists — and, just as important, a feature marked
// "Planned" gets un-marked when it ships (the reverse checks catch that too).
import fs from "node:fs";
import { sourceFiles } from "./lib/source-files.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TIERS } from "../worker/lib/tiers.js";
import { CHAINS } from "../worker/lib/chains.js";
import { PILLAR_WEIGHTS } from "../worker/lib/score.js";
import { Liquid } from "liquidjs";
import { builtSite } from "./lib/built-site.mjs";
import { compileClasses, findHits } from "./lib/claims-lint.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const pricing = read("pricing/index.html");
const landing = read("index.html");
// The entry file with the handlers that were moved out of it (#532), so a
// feature is still found after its handler moves.
const workerIndex = ["worker/index.js", ...["profile", "onchain", "protocol-score", "exposure", "contract-review", "health-score", "chatbot", "account-data"].map((n) => `worker/handlers/${n}.js`)].map(read).join("\n");
const adminLib = read("worker/lib/admin.js");

// --- claims that must stay marked "Planned" until the feature exists --------
// Each entry: [label on the page, predicate that says "it is implemented"].
const PLANNED = [
  ["SSO &amp; user roles", () => /\brole\b/.test(adminLib)],
  ["White-label embeds", () => /white[- ]?label/i.test(workerIndex)],
  ["Custom scoring weights", () => /custom_weights|customWeights/.test(workerIndex + read("worker/lib/score.js"))],
];
for (const [label, isImplemented] of PLANNED) {
  const idx = pricing.indexOf(label);
  check(`pricing lists "${label}"`, idx >= 0, label);
  if (idx < 0) continue;
  const line = pricing.slice(pricing.lastIndexOf("<li", idx), pricing.indexOf("</li>", idx));
  const marked = line.includes("is-soon") && line.includes("Planned");
  check(`"${label}" is marked Planned while unimplemented`, marked || isImplemented(),
    { marked, implemented: isImplemented() });
  // The reverse: once it IS implemented, the Planned marker must come off.
  check(`"${label}" is not marked Planned once implemented`, !(marked && isImplemented()), label);
}

// --- API docs must describe the auth scheme that actually exists -----------
const apiDocs = read("api.md");
const apiKeysLib = read("worker/lib/api-keys.js");
check("API docs do not advertise a header the worker never reads",
  !/X-API-Key/i.test(apiDocs) || /x-api-key/i.test(read("worker/index.js")), "X-API-Key documented but unimplemented");
check("API docs document the Bearer scheme the worker implements",
  /Authorization:\s*Bearer/i.test(apiDocs) && /readBearerKey/.test(apiKeysLib), null);
check("API docs state the key is shown only once",
  /shown \*\*once\*\*|shown once/i.test(apiDocs), null);
check("API docs state the public endpoint needs no key",
  /No key is required/i.test(apiDocs), null);

// --- api.md's webhook section must name the tier the gate enforces ---------
// The section was headed "Webhooks (Pro feature)" while handlers/alerts.js
// refuses a webhook channel below WEBHOOK_MIN_TIER = "plus", so a Pro customer
// who bought on the docs' word got a 402. The tier is read from the gate
// itself rather than restated here.
const alertsHandler = read("worker/handlers/alerts.js");
const webhookTier = (/const WEBHOOK_MIN_TIER = "(\w+)"/.exec(alertsHandler) || [])[1];
const tierOrder = ["free", "pro", "plus", "enterprise"];
const cap = (t) => t[0].toUpperCase() + t.slice(1);
const webhookSection = (/^## \d+\. Webhooks[\s\S]*?(?=^## )/m.exec(apiDocs) || [""])[0];
check("api.md has a Webhooks section", webhookSection.length > 0, null);
check("handlers/alerts.js still declares WEBHOOK_MIN_TIER", tierOrder.includes(webhookTier), webhookTier);
check(`api.md's Webhooks heading names ${webhookTier}, the tier the gate enforces`,
  new RegExp(`^## \\d+\\. Webhooks.*\\b${cap(webhookTier || "x")}\\b`, "m").test(webhookSection), webhookSection.split("\n")[0]);
for (const below of tierOrder.slice(0, tierOrder.indexOf(webhookTier))) {
  check(`api.md does not offer webhooks to ${cap(below)}, which the gate refuses`,
    !new RegExp(`Webhooks?[^\\n]{0,40}\\(${cap(below)}\\b|\\b${cap(below)} feature`).test(webhookSection),
    webhookSection.split("\n")[0]);
}
// The delivery headers the docs tell a receiver to read must be ones sent.
const webhookLib = read("worker/lib/webhook.js").toLowerCase();
const docHeaders = [...new Set([...webhookSection.matchAll(/X-DeFiScoring-[A-Za-z]+/g)].map((m) => m[0]))];
check("api.md documents the webhook signature header", docHeaders.includes("X-DeFiScoring-Signature"), docHeaders);
for (const h of docHeaders) {
  check(`api.md's ${h} header is one worker/lib/webhook.js sends`, webhookLib.includes(`"${h.toLowerCase()}"`), h);
}
check("api.md states the signed string the worker MACs (`${t}.${rawBody}`)",
  webhookSection.includes("${t}.${rawBody}") && read("worker/lib/webhook.js").includes("`${t}.${rawBody}`"), null);

// --- no tier may be sold a rate-limit advantage nothing grants -------------
// rateLimit() and rateLimitByAddress() in worker/index.js key on (path, IP)
// and (path, address). Neither reads a tier. Pro's card carried "Higher scan
// rate limits" for months: a Pro subscriber gets exactly the anonymous limit,
// and cannot buy out of it with a key either, because TIERS.pro's
// bulk_api.requests.day is 0 and chargeApiRequest answers 402. The compare
// table was honest ("Fair-use rate limit" in all four columns) while the
// bullet above it was not, which is why checking only the table missed it.
const tierAwareLimiter = /rateLimit\([^)]*\btier\b|\btier\b[^)]*rateLimit\(/.test(workerIndex);
// Match on tag-stripped text: the offending bullet was
// "<strong>Higher</strong> scan rate limits", so any pattern that treats "<"
// as a boundary walks straight past it.
const pricingText = pricing.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
check("no tier bullet claims a rate-limit advantage the limiter cannot give",
  tierAwareLimiter || !/(higher|increased|raised|priority)[^.]{0,40}rate limit/i.test(pricingText),
  "pricing sells a rate-limit tier the worker does not implement");

// --- API quota figures on the page must be the ones tiers.js enforces ------
const apiDay = (t) => TIERS[t].limits["bulk_api.requests.day"];
for (const tier of ["free", "pro"]) {
  check(`${tier} advertises no API/day figure while its budget is ${apiDay(tier)}`,
    apiDay(tier) > 0 || !new RegExp(`data-tier-label="${tier[0].toUpperCase()}${tier.slice(1)}"[^<]*>\\s*\\d+\\s*<`, "i")
      .test(pricing.slice(pricing.indexOf("API requests"), pricing.indexOf("API requests") + 400)),
    { tier, limit: apiDay(tier) });
}
// When the page does print a Plus figure, it must be the enforced one.
const plusApiClaim = pricing.match(/(\d+)\s*API requests\s*\/\s*day/i);
check("any advertised Plus API/day figure equals tiers.js",
  !plusApiClaim || Number(plusApiClaim[1]) === apiDay("plus"),
  { advertised: plusApiClaim && plusApiClaim[1], enforced: apiDay("plus") });

// "Dedicated" reads as per-customer provisioning. Enterprise is the same
// tier_quotas row and the same shared worker as Plus with a larger literal;
// changing one contract's budget means editing tiers.js and redeploying,
// which moves every Enterprise account at once.
check("Enterprise does not call its API budget dedicated while it is a shared code path",
  !/dedicated api quota/i.test(pricing), "Enterprise claims a dedicated quota");

// --- api.md may not invent a rate limit -----------------------------------
// api.md claimed "100 requests/minute on the free tier" and a matching 429
// row. No route in the worker uses 100/min. Every per-minute figure the docs
// print must appear as a literal in the limiter's call sites.
for (const m of apiDocs.matchAll(/(\d+)\s*(?:requests?|req)\s*\/\s*min/gi)) {
  check(`api.md's ${m[1]}/min limit exists in worker/index.js`,
    new RegExp(`rateLimit(?:ByAddress)?\\([^)]*,\\s*${m[1]},\\s*60\\s*\\)`).test(workerIndex), m[0]);
}

// --- the ◷ glyph must always be explained ----------------------------------
check("comparison table explains the ◷ planned marker",
  !pricing.includes("◷") || /pr-table__legend/.test(pricing), null);

// --- no claim of a per-day scan cap that nothing enforces -------------------
check("pricing does not advertise a per-day scan cap",
  !/Scans\s*\/\s*day/i.test(pricing), "Scans / day row still present");
check("scan limiting is described as a rate limit, matching rateLimit() in the worker",
  !/<th>Scans<\/th>/.test(pricing) || /Fair-use rate limit/.test(pricing), null);

// Tier bullet lists must not contradict the comparison table beneath them.
check("no tier bullet advertises unlimited scans",
  !/<strong>Unlimited<\/strong>\s*scans/.test(pricing), "Unlimited scans bullet present");
check("RWA bullet matches the table's open-beta status",
  !/<li>RWA scoring suite<\/li>/.test(pricing), "RWA sold as a gated tier feature");

// --- the table under the cards covers what the cards promise ----------------
// A reader who looks up a promise in "Compare every feature" must find it. The
// list below says where each line of a card is answered, so a new line fails
// until it has an answer. The service level in the Enterprise strip has none: what
// it may promise is not decided. The cards are read with the reports switch off and on.
{
  const ANSWERED = [
    [/linked wallets?$|^Unlimited wallets$/, "Linked wallets"], [/^Live credit score/, "Wallet score"], [/score history$/, "Score history"],
    [/heatmap/, "Portfolio risk heatmap"], [/^Wallet scans/, "Scans"], [/^Public API access/, "Public API access"], [/email support$/i, "Support"],
    [/^Alerts \(email \+ Telegram\)/, "Email alerts"], [/^Alerts \(email \+ Telegram\)/, "Telegram alerts"],
    [/^Health-factor/, "Health-factor &amp; liquidation alerts"], [/^Score-change/, "Score-change alerts"], [/^Token-approval/, "Token-approval risk alerts"], [/^Price-threshold/, "Price-threshold alerts"],
    [/^AI Risk Profiler/, "AI Risk Profiler"], [/watchlists/, "Watchlists"], [/tags/, "Tags"], [/^PDF report exports$/, "PDF report export"], [/^Personal reports/, "Personal reports"], [/^Webhook/, "Webhook delivery"],
    [/API budget/, "Daily requests with your own API key"], [/^Dedicated CSM/, "Support"], [/^Annual invoicing/, "Annual billing"],
    [/^OFAC/, "OFAC screening"], [/^Custom scoring/, "Custom scoring weights"], [/^SSO/, "SSO &amp; user roles"], [/^White-label/, "White-label embeds"],
  ];
  // The text between the tags of a piece of our own page.
  const words = (html) => [...`>${html}<`.matchAll(/>([^<>]+)</g)].map((m) => m[1]);
  for (const on of [false, true]) {
    const page = await new Liquid().parseAndRender(pricing.replace(/^---[\s\S]*?\n---\n/, "").replace(/\{\{[^}]*relative_url[^}]*\}\}|\{\{[^}]*date:[^}]*\}\}/g, ""), { site: { pro_reports: on } });
    const rows = [...page.matchAll(/<tr><th>([\s\S]*?)<\/th>([\s\S]*?)<\/tr>/g)];
    const cell = (label, tier) => { const row = rows.find((r) => r[1].startsWith(label)); return row && new RegExp(`data-tier-label="${tier}"[^>]*>([^<]*)<`).exec(row[2])?.[1]; };
    const open = [];
    for (const card of page.split('<article class="pr-tier').slice(1)) {
      const tier = cap(/data-tier="(\w+)"/.exec(card)[1]);
      for (const [, li] of card.slice(0, card.indexOf("</ul>")).matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)) {
        const text = words(li).join("").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
        if (/^Everything in/.test(text)) continue;
        const where = ANSWERED.filter(([re]) => re.test(text)).map(([, label]) => cell(label, tier));
        if (!where.length || where.some((v) => !v || v === "—")) open.push([tier, text, where]);
      }
    }
    check(`pricing: every line of a card is answered in the table for that plan (reports switch ${on ? "on" : "off"})`, rows.length > 20 && !open.length, open);
    const plus = page.slice(page.indexOf('data-tier="plus"'), page.indexOf('class="pr-grid__note"'));
    check(`pricing: Plus lists nothing under "Everything in Pro, plus" that Pro has as well (reports switch ${on ? "on" : "off"})`,
      !/RWA/.test(plus) && /PDF report exports/.test(plus) === !on && cell("RWA research suite", "Free") === "✓" && /The RWA research suite \(open beta\) is part of every plan\./.test(page), plus);
  }
  const strip = pricing.slice(pricing.indexOf('class="pr-ent"'), pricing.indexOf('class="pr-compare"'));
  check("pricing: the Enterprise strip promises nothing about scans, whose limit is the same for every plan", !/scan/i.test(words(strip).join(" ")), strip);
  const figure = (label, tier) => new RegExp(`<tr><th>${label}[\\s\\S]*?data-tier-label="${tier}">([^<]*)<`).exec(pricing)?.[1];
  check("pricing: the watchlist and API key figures are the ones tiers.js enforces",
    ["free", "pro", "plus"].every((t) => figure("Watchlists", cap(t)) === String(TIERS[t].limits["watchlist.size"]) && figure("Daily requests with your own API key", cap(t)) === (String(apiDay(t) || "—"))),
    ["Free", "Pro", "Plus"].map((t) => [figure("Watchlists", t), figure("Daily requests with your own API key", t)]));
}

// --- tier numbers on the page must match tiers.js --------------------------
for (const [tier, expected] of [["free", 1], ["pro", 3], ["plus", 10]]) {
  check(`tiers.js ${tier} wallets.linked is ${expected} as advertised`,
    TIERS[tier].limits["wallets.linked"] === expected, TIERS[tier].limits["wallets.linked"]);
}
for (const [tier, expected] of [["free", 7], ["pro", 30], ["plus", 365]]) {
  check(`tiers.js ${tier} history.days is ${expected} as advertised`,
    TIERS[tier].limits["history.days"] === expected, TIERS[tier].limits["history.days"]);
}
check("pricing advertises the history windows tiers.js enforces",
  pricing.includes("7 days") && pricing.includes("30 days") && pricing.includes("365 days"), null);

// --- the landing page may not sell a product we stopped being --------------
// index.html shipped for months claiming a "private beta" in which "every
// feature — including the public API — is free" with "no signups", while
// Pro at $15 and Plus at $49 were live through Stripe Checkout and SIWE
// sign-in gated history, alerts and linked wallets. One of those claims sat
// in the FAQ JSON-LD, which search engines republish as a rich result, so a
// stale sentence there is repeated by Google long after the page changes.
//
// The check is driven from the tier table rather than a word list: the day
// someone genuinely makes everything free again, price_usd_month goes to 0
// and this stops complaining on its own.
const paidTiers = ["pro", "plus"].filter((t) => TIERS[t].price_usd_month > 0);
const sellsPaidPlans = paidTiers.length > 0;
for (const [label, re] of [
  ["a private beta", /private beta/i],
  ["that there are no signups", /\bno signups\b|\bno signup,|>0<\/b>\s*signups/i],
  ["that every feature is free", /every feature[^.]*is free/i],
]) {
  check(`landing does not claim ${label} while ${paidTiers.join(" and ")} are sold`,
    !sellsPaidPlans || !re.test(landing), label);
}

// --- the API the landing page documents must be the one the worker serves --
// The FAQ answered "Does DeFiScore have a public API?" with an endpoint that
// does not exist (GET /api/score?wallet=…, which is the *protocol* score
// route) and a field the response has never carried ("LTV recommendation").
// A wrong path in JSON-LD is worse than no path: it is the copy a developer
// pastes into curl before deciding we are broken.
const landingApiPaths = [...landing.matchAll(/GET (\/api\/[a-z0-9/{}-]+)/gi)].map((m) => m[1]);
for (const p of landingApiPaths) {
  check(`landing documents "${p}", which worker/index.js routes`,
    workerIndex.includes(`"${p}"`) || workerIndex.includes(`"${p}/"`), p);
}
check("landing does not advertise an LTV recommendation the score never returns",
  !/LTV recommendation/i.test(landing) || /ltv_recommendation|ltvRecommendation/.test(workerIndex),
  "LTV recommendation claimed but never returned");

// --- chain coverage claim must match the registry --------------------------
const tier1 = CHAINS.filter((c) => c.tier === 1).map((c) => c.name);
const total = CHAINS.length;
check(`landing states the real chain total (${total})`,
  landing.includes(`${total} chains supported`), { total });
for (const n of tier1) {
  const short = n.split(" ")[0]; // "Arbitrum One" -> "Arbitrum"
  check(`landing names default-scanned chain ${short}`, landing.includes(short), n);
}

// --- RWA suite is not sold as tier-gated while it is open to everyone ------
const rwaGated = /requireTier\([^)]*rwa|rwa[^)]*requireTier/i.test(workerIndex);
check("RWA suite gating claim matches enforcement",
  rwaGated || /open beta/.test(pricing), "table claims gating that nothing enforces");

// --- freshness must be real, not stamped at response time -----------------
const protoHandler = read("worker/handlers/protocols.js");
const protoLib = read("worker/lib/protocols.js");
check("protocol catalog reports when TVL was actually fetched",
  /fetched_at/.test(protoHandler) && /fetched_at/.test(protoLib), null);
check("...and says whether the response came from cache",
  /cached/.test(protoHandler), null);
check("a cached payload written before fetched_at existed reports unknown, not now",
  /Array\.isArray\(cached\)/.test(protoLib) && /fetched_at: null/.test(protoLib), null);

// --- badge/share URLs use same-origin paths on the unified deployment -------
const badgePage = read("badge/index.html"), badgeScript = read("assets/js/badge.js");
const config = read("_config.yml");
check("badge page does not reference the unprovisioned api.defiscoring.com host",
  !/api\.defiscoring\.com/.test(badgePage + badgeScript), null);
check("API docs do not reference the unprovisioned api.defiscoring.com host",
  !/api\.defiscoring\.com/.test(read("api.md")), null);
check("API docs state the apex as the base URL",
  /Base URL[\s\S]{0,40}https:\/\/defiscoring\.com/.test(read("api.md")), null);

/* --- the site does not link to its own source repository ------------------
 *
 * The repo link used to sit in the Contact sections of privacy.md and
 * terms.md and in api.md's Status section. It is off the site by decision.
 *
 * This matches the ORG, not the host: github.com links to third-party audit
 * reports (Aave, Uniswap, Trail of Bits, Spearbit) are citations the audit
 * and RWA surfaces exist to show, and must keep working.
 */
{
  // Paths in _config.yml's `exclude:` are never published (README.md,
  // SECURITY.md, worker/, test/ ...), so they may link to the repo.
  const excludeBlock = (config.match(/^exclude:\n((?:[ \t]+-[^\n]*\n?)+)/m) || [, ""])[1];
  const EXCLUDED = new Set(
    [...excludeBlock.matchAll(/-\s*["']?([^"'\n#]+?)["']?\s*$/gm)].map((m) => m[1].replace(/\/$/, "")));
  check("_config.yml excludes are read (README.md is among them)", EXCLUDED.has("README.md"), [...EXCLUDED]);
  const PUBLIC = sourceFiles(root, [".md", ".html"]).filter((rel) =>
    !rel.split("/").some((p) => p.startsWith(".")) &&
    ![...EXCLUDED].some((p) => rel === p || rel.startsWith(p + "/")));
  const linking = PUBLIC.filter((f) => /github\.com\/DeFiScoring/i.test(read(f)));
  check("no public page links to the DeFiScoring source repository",
    linking.length === 0, linking);
}
/* The badge page has two kinds of URL and they are not interchangeable.
 *
 * Its previews are same-origin, so relative is right for those. Its SNIPPETS
 * are the product — the whole page exists so someone can paste one into a
 * GitHub README, a forum signature, another site — and there a relative
 * "/badge/0x….svg" resolves against THEIR host and 404s.
 *
 * The unified-deployment change made everything relative, snippets included,
 * and the check here was rewritten to require exactly that: it asserted
 * `var BADGE_BASE = "/badge/"` and so pinned the bug in place. These replace
 * it with the distinction the code got wrong.
 */
check("badge previews load same-origin",
  /img\.src = badgePath/.test(badgeScript) && /shareImg\.src = "\/card\/"/.test(badgeScript), null);
// Every copyable string is built from ORIGIN. Catching this by construction
// rather than by matching a literal host keeps it true if the domain changes.
for (const snip of ["snipMd", "snipHtml", "snipBb", "snipShare"]) {
  const line = (badgeScript.match(new RegExp(snip + "\\.textContent[^;]*;")) || [""])[0];
  check(`${snip} emits an absolute URL`,
    /\bbadgeUrl\b|\bprofileUrl\b|\bORIGIN\b/.test(line) && !/\bbadgePath\b/.test(line), line.slice(0, 90));
}
check("the badge page's ORIGIN comes from site.url, not a typed-out host",
  /data-origin="\{\{ site\.url \}\}"/.test(badgePage) && /var ORIGIN = [^;]*\.dataset\.origin/.test(badgeScript), null);
check("badge page does not hardcode the apex anywhere",
  !/https:\/\/defiscoring\.com/.test(badgePage + badgeScript), "hardcoded origin — use site.url");
check("site.webmanifest exists for the link in _includes/head.html",
  fs.existsSync(path.join(root, "assets/favicon/site.webmanifest")), null);
check("_config.yml worker_url is empty for same-origin API calls",
  /worker_url:\s*""/.test(config), null);

/* --- no browser file may read the empty worker URL as "no backend" ---------
 *
 * worker_url is "" because the worker serves this site and its /api/* routes
 * from one origin: "" IS the origin. A guard of the form `if (!base) return`
 * reads that default as "unconfigured" and routes around the backend — the
 * Phase 0 bug, which cost the dashboard its five-pillar score for months.
 *
 * The unified-deployment change fixed nine files of this and missed
 * community-votes.js, where it surfaced as every vote widget on
 * /dashboard/risk-profiler/ rendering "Worker URL not set on this page."
 * Nothing caught that, because the checks named files rather than the shape.
 * This names the shape: any early return or user-visible error keyed on the
 * falsiness of a worker-URL variable, in any assets/js file.
 */
const JS_DIR = path.join(root, "assets/js");
const JS_FILES = sourceFiles(root, [".js"]).filter((f) => /^assets\/js\/[^/]+\.js$/.test(f)).map((f) => path.posix.basename(f));

/** assets/js files loaded only from admin/ pages, directly or through imports. */
function adminOnlyScripts() {
  const SKIP = new Set(["node_modules", "_site", "test", "docs", "worker", "scripts", ".git", "vendor"]);
  const pages = sourceFiles(root, [".html", ".md"], [...SKIP]);
  const scripts = JS_FILES.map((f) => `assets/js/${f}`);
  const loaders = new Map(scripts.map((s) => [s, new Set()]));
  for (const pg of pages) for (const m of read(pg).matchAll(/assets\/js\/([\w.-]+\.js)/g)) loaders.get(`assets/js/${m[1]}`)?.add(pg);
  for (const js of scripts) {
    for (const m of read(js).matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']\.\/([\w.-]+\.js)["']/g)) loaders.get(`assets/js/${m[1]}`)?.add(js);
  }
  const admin = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const [js, by] of loaders) {
      if (admin.has(js) || by.size === 0) continue;
      if ([...by].every((l) => l.startsWith("admin/") || admin.has(l))) { admin.add(js); changed = true; }
    }
  }
  return admin;
}
const WORKER_VAR = /^(base|WORKER|url|workerUrl|root|origin|ORIGIN|b)$/;
// Scan CODE, not prose. The comment in community-votes.js that warns against
// this very pattern quotes it verbatim ("Guards of the form `if (!base) bail`"),
// and a raw substring scan reports the warning as the offence.
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
const offenders = [];
for (const file of JS_FILES) {
  const src = stripComments(fs.readFileSync(path.join(JS_DIR, file), "utf8"));
  // Only files that actually derive a base from the worker URL can offend.
  if (!/DEFI_RISK_WORKER_URL/.test(src)) continue;
  // Every operand of the condition, not just the first. The defect this exists
  // to catch was `if (!slug || !base)`, where the worker base is the SECOND
  // term — a pattern anchored to the start of the condition sails past it.
  for (const cond of src.matchAll(/\bif\s*\(([^)]*)\)/g)) {
    for (const neg of cond[1].matchAll(/!\s*([A-Za-z_$][\w$]*)/g)) {
      if (!WORKER_VAR.test(neg[1])) continue;
      // Is this the worker base, or an unrelated local that shares its name?
      const decl = new RegExp("\\b" + neg[1] + "\\s*=\\s*[^;]*(DEFI_RISK_WORKER_URL|workerBase\\(\\))");
      if (!decl.test(src)) continue;
      offenders.push(`${file}: if (${cond[1].trim().slice(0, 40)}…`);
    }
  }
}
check("no assets/js file bails when the worker URL is the empty same origin",
  offenders.length === 0, offenders);

/* ---------------------------------------------------------------------------
 * The in-product upsell has to obey the same arithmetic as the pricing page.
 *
 * assets/js/onboarding.js renders a soft upgrade nudge after the user's fifth
 * scan, and it advertised "25 alert rules" on Pro while TIERS.pro enforces 10.
 * Every guard in this file read *.md and *.html, so a false claim living in a
 * JavaScript string was invisible to all of them — and this one sat in the
 * highest-intent surface on the site, the banner shown to a user immediately
 * before they are asked to pay.
 *
 * Parse the numbers the banner actually states and hold each against the
 * entitlement it names, so the copy cannot drift from TIERS again.
 * ------------------------------------------------------------------------- */
{
  const onboarding = fs.readFileSync(path.join(root, "assets/js/onboarding.js"), "utf8");
  const sub = (onboarding.match(/defi-nudge__sub">([^<]+)</) || [])[1] || "";
  check("the upgrade nudge still states what Pro gives you", sub.length > 0, { sub });

  // The first-run tour states the same plan twice more: in its third step, to
  // someone on Free, and in its last one, beside Plus.
  const inTour = (re) => (onboarding.match(re) || [])[1] || "";
  const step3 = inTour(/<h4>Alerts unlock with Pro[^<]*<\/h4>([\s\S]*?)<\/ul>/);
  const step4 = inTour(/<strong>Pro \$\d+\/mo<\/strong>([^<]*)</), plus = inTour(/<strong>Plus \$\d+\/mo<\/strong>([^<]*)</);
  const claims = [
    ["history.days", /(\d+)-day (?:score )?history/],
    ["wallets.linked", /(\d+) wallets?/],
    ["alerts.rules", /(\d+) (?:alert|active) rules?/],
  ];
  // "1-year history" is the same figure as 365 days.
  const inDays = (text) => text.replace(/(\d+)-year/, (_, n) => `${n * 365}-day`);
  for (const [where, text, keys, plan] of [["the nudge", sub, claims, "pro"], ["the tour's third step", step3, [claims[0], claims[2]], "pro"], ["the tour's last step", step4, claims, "pro"], ["the tour's last step, on Plus,", inDays(plus), claims, "plus"]]) for (const [key, re] of keys) {
    const m = text.match(re);
    check(`${where} names a ${key} figure`, !!m, { text });
    if (!m) continue;
    check(`${where}'s ${key} figure is what TIERS.${plan} enforces`,
      Number(m[1]) === TIERS[plan].limits[key],
      { claimed: Number(m[1]), enforced: TIERS[plan].limits[key] });
  }
  // Every price and every plan name with figures is in one of the places above.
  const prices = [...onboarding.matchAll(/(Pro|Plus)[ (]+\$(\d+)\/mo/g)];
  check("the tour's prices are the ones charged", prices.length === 3 && prices.every(([, plan, usd]) => Number(usd) === TIERS[plan.toLowerCase()].price_usd_month), prices.map((m) => m[0]));
  const figures = onboarding.match(/\d+(?:-(?:day|year)[a-z ]* history| wallets| (?:alert|active) rules)/g) || [];
  check("no other line of the tour states a plan figure", figures.length === 11, figures);
  check("the tour says what a rule does in words, not in code", !/health_factor\s*(?:&lt;|<)/.test(onboarding), null);
  check("the tour sells webhooks with the plan that has them, and not what Pro has too", webhookTier === "plus" && /webhook/i.test(plus) && !/webhook/i.test(step3 + step4) && !/telegram|email/i.test(plus), { plus, step4 });
}

/* What one page says that another one is for has to be there. */
{
  const account = read("account/index.html"), alerts = read("dashboard/alerts.html"), settings = read("dashboard/settings.html");
  const signedOut = alerts.slice(alerts.indexOf('id="alerts-signin-required"'), alerts.indexOf('id="alerts-paywall"'));
  check("the Alerts page does not say that signing in takes a wallet, because an email address is enough",
    account.includes('id="account-email"') && signedOut.includes("Sign in") && !/wallet/i.test(signedOut), signedOut);
  const card = (settings.match(/<h2[^>]*>Account<\/h2>([\s\S]*?)<\/div>/) || [])[1] || "";
  check("the account card in Settings leads to the Alerts page for the addresses that alerts go to, which the account page does not have",
    /alerts are on the <a href="\/dashboard\/alerts\/">/.test(card) && !/<label[^>]*>[^<]*alert/i.test(account) && alerts.includes('id="channel-destination"'), card);
}

/* ---------------------------------------------------------------------------
 * No blocking dialog may run inside the task that handles a click.
 *
 * Cloudflare measured INP 100% Poor, with "html.translated-ltr" at 1,000ms.
 * Attribution to the ROOT element is the tell: it means a document-level
 * delegate handled the click. wallet-picker.js has one, and it called
 * window.prompt() synchronously to ask for a wallet label -- and prompt()
 * holds the main thread for as long as the human reads and types. INP runs to
 * the next paint after the handler finishes, so the user's own dwell time was
 * being charged to their own click. Measured in Chromium: 904ms, versus 16ms
 * once the handler yields a frame first.
 *
 * So: any file that opens a blocking dialog must yield before it. The check is
 * deliberately shallow -- it asks whether the file knows about yielding at all,
 * not where -- because the precise call graph is not statically decidable here
 * and a guard that overreaches gets deleted by the next person it annoys.
 * ------------------------------------------------------------------------- */
{
  const stripped = (src) =>
    src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const offenders = [];
  for (const file of JS_FILES) {
    // admin.js is a staff-only console behind auth, not a measured user surface.
    if (file === "admin.js") continue;
    const src = stripped(fs.readFileSync(path.join(JS_DIR, file), "utf8"));
    if (!/\bwindow\.(confirm|prompt)\s*\(/.test(src)) continue;
    if (/yieldToPaint/.test(src)) continue;
    offenders.push(file);
  }
  check("no click handler opens a blocking dialog without yielding a frame first",
    offenders.length === 0, offenders);
}

/* ---------------------------------------------------------------------------
 * The landing page names the scoring pillars three times, and they must agree.
 *
 * The hero said "loan reliability, portfolio health, liquidity provision,
 * account age, governance", which is the engine. The feature card and the FAQ
 * JSON-LD said "payment history, utilization, account age, activity
 * diversity, and sybil signals", which is a FICO pitch: there is no sybil
 * pillar, no diversity pillar, and the JSON-LD copy is the one Google
 * republishes as a rich result. Derive the names from PILLAR_WEIGHTS and
 * require every surface to list exactly those five, in the engine's order.
 * ------------------------------------------------------------------------- */
{
  const PILLAR_NAMES = Object.keys(PILLAR_WEIGHTS).map((k) => k.replace(/_/g, " "));
  const flat = (s) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").toLowerCase();
  // The order the names appear in, so a surface that drops one, adds a stale
  // one alongside, or shuffles them reads differently from the engine.
  const sequence = (text) => PILLAR_NAMES
    .map((n) => [flat(text).indexOf(n), n]).filter(([i]) => i >= 0)
    .sort((a, b) => a[0] - b[0]).map(([, n]) => n);

  const ld = [...landing.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1]));
  const faq = ld.find((b) => b["@type"] === "FAQPage");
  const whatIs = faq && faq.mainEntity.find((q) => /what is an on-chain credit score/i.test(q.name));
  const surfaces = [
    ["hero", (landing.match(/<p class="ds-hero__sub">([\s\S]*?)<\/p>/) || [])[1] || ""],
    ["score feature card", (landing.match(/<h3>Credit Score 300–850<\/h3>\s*<p>([\s\S]*?)<\/p>/) || [])[1] || ""],
    ["FAQ JSON-LD", (whatIs && whatIs.acceptedAnswer.text) || ""],
  ];
  for (const [where, text] of surfaces) {
    check(`the ${where} still describes the score`, text.length > 0, where);
    const seq = sequence(text);
    check(`the ${where} names the five PILLAR_WEIGHTS pillars in engine order`,
      seq.join("|") === PILLAR_NAMES.join("|"), { found: seq, engine: PILLAR_NAMES });
  }
  // The stale list named factors no pillar measures. Catch them returning
  // next to the right five, which the sequence check alone would allow.
  for (const [where, text] of surfaces) {
    check(`the ${where} names no factor the engine does not weigh`,
      !/payment history|activity diversity|sybil/i.test(text), flat(text));
  }
}

/* ---------------------------------------------------------------------------
 * No "simulator" is sold until a page for it exists.
 *
 * The landing page carried a "What-if Simulator" card ("model a new borrow,
 * supply, or repayment and see your projected score and health factor") for
 * a feature with no dashboard page, no nav entry, no route and no handler.
 * The only trace of it is the simulator.runs.day quota in tiers.js, which
 * nothing consumes. The predicate is a real route: a nav.yml entry and the
 * dashboard page whose permalink it points at.
 * ------------------------------------------------------------------------- */
{
  const nav = read("_data/nav.yml");
  const simPath = (nav.match(/path:\s*(\/dashboard\/[^,\s}]*simulat[^,\s}]*)/i) || [])[1];
  const dashFiles = sourceFiles(root, [".html"]).filter((f) => /^dashboard\/[^/]+\.html$/.test(f)).map((f) => path.posix.basename(f));
  const simShipped = !!simPath &&
    dashFiles.some((f) => read(`dashboard/${f}`).includes(`permalink: ${simPath}`));

  const stripCode = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const surfaces = [
    "index.html", "pricing/index.html", "_config.yml",
    ...sourceFiles(root, [".yml", ".yaml"]).filter((f) => /^_data\/[^/]+$/.test(f)),
    ...dashFiles.map((f) => `dashboard/${f}`),
    ...JS_FILES.map((f) => `assets/js/${f}`),
  ];
  // The quota KEY is plumbing, not a claim; quota-widget.js maps it to a label
  // it never features. Anything else naming a simulator is copy.
  // Admin-only scripts are not customer copy: an admin renderer may name a
  // simulator *source* (e.g. "not eligible in production") without selling a
  // feature. A script is admin-only when something loads it and every loader
  // is an admin page or another admin-only script; a script loaded by any
  // other page or layout, or by nothing at all, stays in scope.
  const adminOnly = adminOnlyScripts();
  const selling = surfaces.filter((f) => !adminOnly.has(f)).filter((f) => {
    let s = read(f);
    if (f.endsWith(".js")) s = stripCode(s);
    return /simulat|what-if/i.test(s.replace(/simulator\.runs\.day/g, ""));
  });
  check("no page sells a simulator while no dashboard route for one exists",
    simShipped || selling.length === 0, { selling, simPath: simPath || null });
  const layoutScripts = ["_layouts/default.html", "_layouts/dashboard.html"].filter((f) => fs.existsSync(path.join(root, f)))
    .flatMap((f) => [...read(f).matchAll(/assets\/js\/([\w.-]+\.js)/g)].map((m) => `assets/js/${m[1]}`));
  check("the admin-only exemption covers admin/ scripts only: nothing a layout or customer page loads is exempt",
    layoutScripts.length > 0 && layoutScripts.every((f) => !adminOnly.has(f)) && [...adminOnly].every((f) => !read("index.html").includes(f) && !read("pricing/index.html").includes(f)),
    { adminOnly: [...adminOnly], layoutScripts });
}

/* ---------------------------------------------------------------------------
 * Alert copy states the cadence the cron actually runs at.
 *
 * Alerts were sold as "real-time", "the moment something material changes"
 * and "the second yours hits 1.3". Rules are evaluated by scanAlertRules on a
 * Cron Trigger, so a rule can fire no sooner than a pass that reads it, and a
 * pass is capped (see below). The cadence below is read from the dispatch in worker/index.js and
 * must be one wrangler.jsonc actually schedules.
 * ------------------------------------------------------------------------- */
{
  const wrangler = read("wrangler.jsonc");
  const alertCron = (workerIndex.match(/event\.cron === "([^"]+)"\)\s*\{\s*track\("alert-scan"/) || [])[1];
  check("worker/index.js dispatches the alert scan from a named cron", !!alertCron, null);
  check("wrangler.jsonc schedules the alert-scan cron",
    !!alertCron && wrangler.includes(`"${alertCron}"`), alertCron);
  const every = Number(((alertCron || "").match(/^\*\/(\d+) \* \* \* \*$/) || [])[1]);
  check("the alert cron is a fixed every-N-minutes schedule", every > 0, alertCron);

  // Every surface that talks about alerts. Split into sentences, with block
  // tags as boundaries so a table row does not run into the next paragraph.
  //
  // api.md is not in this list: main's copy still sells webhooks as
  // "real-time", and that line is being removed on the API docs branch. Add
  // it here once that lands.
  const ALERT_SURFACES = [
    "index.html", "_config.yml", "_data/footer.yml", "pricing/index.html",
    "dashboard/alerts.html", "assets/js/onboarding.js", "assets/js/onboarding-rule.js",
  ];
  const sentences = (s) => s
    .replace(/<\/(p|li|td|th|tr|h\d|div|ul)>/gi, " . ").replace(/<[^>]+>/g, " ")
    .replace(/\\'/g, "'")
    .replace(/\s+/g, " ").split(/[.!?;](?:\s|$)|"\s*[,}]/);

  // A sentence is alert copy if it names any delivery channel, not only the
  // word "alert": the landing card once read "Get an email the moment your
  // score drops", which says neither "alert" nor "email you".
  const alertSubject = /alert|e-?mail|telegram|notif|message|\brules?\b|\bping|\bwarn/i;
  // A speed promise about the thing being watched is alert copy too, channel
  // or not: "Know the minute your health factor drops" names no channel. This
  // wider subject gates only the immediacy check; the cadence-phrasing check
  // keeps the narrow one, since "every position" is not a schedule.
  const watchSubject = new RegExp(alertSubject.source + /|\bdrops?\b|\bfires?\b|\btrigger|health factor|\bHF\b|liquidat|\bpositions?\b|\bwatch|\bmonitor|\btrack/.source, "i");
  // Pages that are wholly about alerts: every sentence there is alert copy.
  const ALL_ALERT_COPY = new Set(["dashboard/alerts.html"]);
  // Words that promise delivery faster than, or tied to, one cron pass.
  const immediate = new RegExp([
    "real[- ]?time", "the moment", "the second\\b", "the minute\\b", "instant", "immediate",
    "as soon as", "right away", "straight away", "without delay", "in no time",
    "within (?:\\d+|an?|one|a few|\\w+) (?:min|sec|minute|second)",
    "(?:very |the )?(?:next|following|upcoming|first) (?:\\d+-minute )?(?:check|pass|scan|run|tick|cycle|evaluation|sweep|refresh|poll|update)",
    "\\blive (?:alerts?|monitoring|updates?|tracking)\\b", "\\b(?:tracked|monitored|watched) live\\b",
    "24/7", "round[- ]the[- ]clock", "around the clock", "continuous", "constantly", "every second",
  ].join("|"), "i");
  // Anything that speaks to timing at all. A sentence that is about alerts
  // and does this is a cadence sentence, and must use an approved phrasing.
  const cadenceWord = /\bminutes?\b|\bmins?\b|\bhourly\b|\bschedule\b|\bcron\b|(?<!last )\bpass(?:es)?\b|\bticks?\b|\bcycles?\b|\bevery\b|\bnext (?:check|pass|scan|run)|\bperiodic/i;
  // The cron's cadence is fixed, but what one pass covers is not: it reads at
  // most MAX_RULES_PER_RUN rules, live reads share one fetch budget across all
  // wallets (makeBudget), and past that budget a rule is judged against the
  // last persisted snapshot. So copy may state the SCHEDULE, in one of these
  // phrasings built from the cron, and nothing about what a given pass does
  // for a given rule. Paraphrase is not tested against a deny-list; it fails
  // because it is not on the allow-list.
  const approved = new RegExp(
    `\\b(?:alert rules|rules|alerts)(?: \\([^)]*\\))?,? \\(?(?:are )?evaluated on an? ${every}-minute schedule\\b`, "gi");
  const perRule = /\b(?:every|each|all)\b(?: of)?(?: your| the)? (?:alert )?rules?\b/i;
  const judge = (sen, allAlert = false) => {
    if ((allAlert || watchSubject.test(sen)) && immediate.test(sen)) return "promises immediacy";
    if (!alertSubject.test(sen)) return null;
    if (!cadenceWord.test(sen)) return null;
    if (perRule.test(sen)) return "promises every rule is covered";
    if (cadenceWord.test(sen.replace(approved, " "))) return "cadence not in an approved phrasing";
    return null;
  };

  // The reviewer's paraphrases, which the previous word-list check passed.
  // If this list stops failing, the judge has been loosened.
  for (const bad of [
    "We check each rule every 5 minutes and email you when one fires.",
    "Every rule is re-evaluated each 5-minute pass and we email you.",
    "Alerts go out on the very next check.",
    "We'll email you on the following 5-minute pass.",
    "Get an email within 5 minutes when your health factor drops.",
    "We email you right away when your score drops.",
    "Telegram ping the minute your HF drops.",
    "On Pro and Plus, your rules are checked every 5 minutes.",
    "We check alert rules every 5 minutes.",
    "Every alert rule is evaluated on a 5-minute schedule.",
    // Speed promises that name no channel, and synonyms for "next pass".
    "Know the minute your health factor drops.",
    "Your positions are watched 24/7.",
    "We monitor your wallet continuously.",
    "The first evaluation after you save covers your new rule.",
    "Your health factor is tracked live.",
    "Liquidation risk is flagged within 5 minutes.",
  ]) {
    check(`the cadence judge rejects "${bad}"`, sentences(bad).some((s) => judge(s)), bad);
  }
  for (const good of [
    `Alert rules are evaluated on a ${every}-minute schedule.`,
    `Rules are evaluated on a ${every}-minute schedule, and we email you when one fires.`,
    `<li><strong>Alerts</strong> (email + Telegram), evaluated on a ${every}-minute schedule</li>`,
    `<th>Email alerts (evaluated on a ${every}-minute schedule)</th>`,
  ]) {
    check(`the cadence judge accepts "${good}"`, !sentences(good).some((s) => judge(s)), good);
  }

  const offenders = [];
  for (const f of ALERT_SURFACES) {
    for (const sen of sentences(read(f))) {
      const why = judge(sen, ALL_ALERT_COPY.has(f));
      if (why) offenders.push(`${f}: ${why}: ${sen.trim().slice(0, 100)}`);
    }
  }
  check("every alert cadence sentence uses an approved phrasing and promises no immediacy",
    offenders.length === 0, offenders);

  // ...and the places that sell alerts say what the cadence is, in the same
  // words, so the landing page, its HowTo JSON-LD and onboarding cannot drift
  // apart again.
  const states = (text) => sentences(text).some((s) => new RegExp(approved.source, "i").test(s));
  const alertCard = (landing.match(/<h3>[^<]*Alerts<\/h3>\s*<p>([\s\S]*?)<\/p>/) || [])[1] || "";
  const ld = [...landing.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1]));
  const howTo = ld.find((b) => b["@type"] === "HowTo");
  const ldMonitor = ((howTo && howTo.step) || []).find((s) => s.name === "Monitor");
  const visibleMonitor = (landing.match(/<h3>Monitor<\/h3>\s*<p>([\s\S]*?)<\/p>/) || [])[1] || "";
  for (const [where, text] of [
    ["landing alerts card", alertCard],
    ["landing Monitor step", visibleMonitor],
    ["HowTo JSON-LD Monitor step", (ldMonitor && ldMonitor.text) || ""],
    ["pricing page", pricing],
    ["dashboard alerts page", read("dashboard/alerts.html")],
    ["onboarding", read("assets/js/onboarding.js")],
  ]) {
    check(`the ${where} states the ${every}-minute alert schedule`, states(text), where);
  }
  check("the visible Monitor step and its HowTo JSON-LD say the same thing",
    !!ldMonitor && visibleMonitor.replace(/\s+/g, " ").trim() === ldMonitor.text,
    { visible: visibleMonitor, ld: ldMonitor && ldMonitor.text });
}

/* ---------------------------------------------------------------------------
 * The approvals checker describes revocation as it works.
 *
 * dashboard/approvals.html promised "Revoke in one click". The checker sends
 * no transaction: every row is a link to revoke.cash, where the user signs the
 * revocation with their own wallet. The page also said "Ethereum mainnet"
 * while the checker scans whichever of its configured chains the wallet is
 * on. Pin both to approvals-checker.js.
 * ------------------------------------------------------------------------- */
{
  const page = read("dashboard/approvals.html");
  const checkerSrc = read("assets/js/approvals-checker.js");
  const checkerCode = checkerSrc.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const revokesInApp = /eth_sendTransaction|\.sendTransaction\(|\.approve\(/.test(checkerCode);
  // Copy, not code: the page, and the strings the checker renders.
  const copy = page + "\n" + (checkerCode.match(/"[^"\n]*"|'[^'\n]*'/g) || []).join(" ");
  check("approvals copy claims no one-click or in-app revocation the checker does not perform",
    revokesInApp || !/one[- ]click|revoke in (?:one|a single)|revoke (?:it |them )?here/i.test(copy),
    "page promises in-app revocation; the checker only links out");
  check("approvals page says revocation happens on revoke.cash",
    revokesInApp || /revoke\.cash/.test(page), null);

  const cfg = (checkerSrc.match(/const CHAIN_CONFIG = \{([\s\S]*?)\n  \};/) || [])[1] || "";
  const chainNames = [...cfg.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1]);
  check("approvals-checker.js configures at least one chain", chainNames.length > 0, null);
  for (const n of chainNames) {
    check(`approvals page names supported chain "${n}"`, page.includes(n), n);
  }
}

// --- the wallet score (#545, decided 2026-12-26): the name stays, the comparison and the lending claims do not ---
{
  // A sentence may say what the score is not for; it may not offer the score for that use.
  const BANNED = /\bFICO\b|\bcreditworthy\b|\bunderwrit\w*|\blenders?\b[^.<]{0,40}\brisk|better LTVs?|loan approval|lending table/i;
  const files = ["_config.yml", "index.html", "pricing/index.html", "api.md", "api/migration.md", "methodology.md", "badge/index.html",
    "dashboard/score.html", "audits/index.html", "assets/js/api-keys.js", "assets/js/onboarding.js", "assets/js/score-breakdown.js"];
  const hits = files.flatMap((f) => { const m = read(f).match(BANNED); return m ? [`${f}: ${m[0]}`] : []; });
  check("no page compares the wallet score with a consumer score or offers it for lending", !hits.length, hits);
  check("the check catches the wording that was removed", ["A familiar FICO-style score", "higher means more creditworthy", "before you underwrite", "Lenders pricing risk", "Unlock better LTVs"].every((x) => BANNED.test(x))
    && !BANNED.test("The index has not been validated against outcomes and is not a basis for a lending decision."), null);
  check("home, API and method pages say that the score is not validated against outcomes", ["index.html", "api.md", "methodology.md"].every((f) => /not been validated against outcomes/.test(read(f))), null);
}

// --- RWA pages (#129): no FICO comparison, no audit or guarantee wording ----
{
  const rwaFiles = ["dashboard/rwa-asset-score.html", "dashboard/audit-toolkit.html", "dashboard/portfolio-rwa-exposure.html",
    "assets/data/rwa-provenance.json"];
  for (const f of rwaFiles) {
    const t = read(f).replace(/This is a research export, not an audit\.|It is a research export, not an audit\./g, "");
    check(`${f}: no FICO comparison`, !/FICO/.test(t), f);
    check(`${f}: no audit, institutional-report or data-resale claim`, !/audit report|institutional|resale/i.test(t), f);
    check(`${f}: no guarantee, eligibility or suitability claim`, !/guarantee|eligib|suitable for|suitability/i.test(t), f);
  }
}

/* ---------------------------------------------------------------------------
 * The same claims on the generated HTML (#79).
 *
 * Everything above reads templates. A visitor reads the build: a claim that
 * only exists once Liquid has filled in _data/ or _config.yml, or that a
 * layout adds to every page, is invisible to a source check. These rerun the
 * load-bearing checks on scripts/build-site.mjs output (built once into a
 * temp directory; BUILT_SITE_DIR reads an existing build).
 * ------------------------------------------------------------------------- */
{
  const site = await builtSite();
  try {
    const pricingOut = site.read("pricing/index.html");
    for (const [label, isImplemented] of PLANNED) {
      const idx = pricingOut.indexOf(label);
      const line = idx < 0 ? "" : pricingOut.slice(pricingOut.lastIndexOf("<li", idx), pricingOut.indexOf("</li>", idx));
      const marked = line.includes("is-soon") && line.includes("Planned");
      check(`generated: pricing shows "${label}" marked Planned exactly while unimplemented`,
        idx >= 0 && marked === !isImplemented(), { found: idx >= 0, marked, implemented: isImplemented() });
    }
    check("generated: no tier bullet claims a rate-limit advantage the limiter cannot give",
      tierAwareLimiter || !/(higher|increased|raised|priority)[^.]{0,40}rate limit/i.test(site.text("pricing/index.html")), null);
    check(`generated: the home page states the real chain total (${total})`, site.read("index.html").includes(`${total} chains supported`));
    const badgeOut = site.read("badge/index.html");
    const cfgUrl = (config.match(/^url:\s*"?([^"\s]+)"?/m) || [])[1];
    check("generated: the badge page's ORIGIN is site.url, rendered", !!cfgUrl && badgeOut.includes(`data-origin="${cfgUrl}"`), cfgUrl);
    const apiHost = site.html().filter((f) => /api\.defiscoring\.com/.test(site.read(f)));
    check("generated: no page references the unprovisioned api.defiscoring.com host", apiHost.length === 0, apiHost);
    const repoLinks = site.html().filter((f) => /github\.com\/DeFiScoring/i.test(site.read(f)));
    check("generated: no page links to the DeFiScoring source repository", repoLinks.length === 0, repoLinks);
    check("generated: api.md renders the apex as the base URL",
      /Base URL[\s\S]{0,80}https:\/\/defiscoring\.com/.test(site.text("api/index.html")), null);

    // Claims register (#540, PROPOSED): every claim-class phrase a visitor can
    // read must be one the register already covers for that class in some
    // source file. A phrase assembled by Liquid (from _data/ or _config.yml)
    // that no source file spells out is caught here and nowhere else.
    const REG = JSON.parse(read("docs/claims-register.json"));
    const current = JSON.parse(read("docs/claims/register.json"));
    const compiled = compileClasses(REG.classes);
    const known = new Set((REG.entries || []).map((e) => `${e.class}\u0000${e.match.toLowerCase()}`));
    // docs/claims/register.json is the current register (main's rows). A served
    // hit it already covers, on a surface that row names, is not a new phrase.
    const globToReg = (g) => new RegExp("^" + g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*") + "$");
    const coveredNow = (file, h) => (current.rows || []).some((row) => row.class === h.class && String(row.phrase || "").toLowerCase() === h.match.toLowerCase()
      && (row.surfaces || []).some((g) => globToReg(g).test(file)));
    const unregistered = [];
    let servedHits = 0;
    const unregisteredIn = (text, f) => findHits(text, compiled)
      .filter((h) => !known.has(`${h.class}\u0000${h.match.toLowerCase()}`) && !coveredNow(f, h)).map((h) => `${h.class} "${h.match}" in ${f}`);
    for (const f of site.html().filter((x) => !x.startsWith("admin/"))) {
      servedHits += findHits(site.text(f), compiled).length;
      unregistered.push(...unregisteredIn(site.text(f), f));
    }
    check("generated: the register walk sees the claim phrases the served pages carry", servedHits > 0, servedHits);
    check("generated: a phrase no register entry covers would be caught (synthetic page text)",
      unregisteredIn(site.text("index.html") + " Bank-grade, fully audited scoring.", "fixture").length -
        unregisteredIn(site.text("index.html"), "fixture").length === 2, null);
    check("generated: every claim-class phrase in the served HTML is one the claims register covers",
      unregistered.length === 0, [...new Set(unregistered)].slice(0, 10));
  } finally { site.cleanup(); }
}

// --- Curated stress figures (#231): no uncaptioned VaR or "stress test" ----
// The RWA yield module held per-issuer drawdown constants described as a
// "95% VaR" and drawn as "Stress-test scenarios". They are curated research
// values with no horizon, assumptions or uncertainty. They may be shown only
// with the illustrative caption, the record date and its source; nothing on
// a published page or in a browser script may call a figure a VaR, a value at
// risk, a projected drawdown or a stress-test result without that caption.
// Real scenario runs (worker/lib/scenarios.js) are covered by test/scenarios.mjs.
{
  const CAPTION = 'data-caption="illustrative-curated"';
  // "VaR" is matched case-sensitively (JavaScript is full of `var`); the rest in any case.
  const VAR_RE = /\bVaR\b/;
  const WORDS_RE = /value[- ]at[- ]risk|projected (?:max(?:imum)? )?drawdown|drawdown projection|stress[- ]test (?:scenario|result)s?|\d-scenario stress test|modell?ed fire-sale stress/i;
  const RISK_CLAIM = { test: (t) => VAR_RE.test(t) || WORDS_RE.test(t), exec: (t) => VAR_RE.exec(t) || WORDS_RE.exec(t) };
  const jsCopy = (f) => {
    const code = read(f).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
    return (code.match(/`[^`]*`|"[^"\n]*"|'[^'\n]*'/g) || []).join("\n");
  };
  const published = [];
  for (const dir of ["dashboard", "research"]) {
    (function walk(d) {
      for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
        const rel = `${d}/${e.name}`;
        if (e.isDirectory()) walk(rel); else if (/\.(html|md)$/.test(e.name)) published.push(rel);
      }
    })(dir);
  }
  const scripts = fs.readdirSync(path.join(root, "assets/js")).filter((f) => f.endsWith(".js")).map((f) => `assets/js/${f}`);
  const offenders = [];
  for (const f of [...published, "index.html", ...scripts]) {
    const text = f.endsWith(".js") ? jsCopy(f) : read(f);
    const m = RISK_CLAIM.exec(text);
    if (m && !text.includes(CAPTION)) offenders.push(`${f}: "${m[0]}"`);
  }
  check("no published page or browser script presents a VaR, projected drawdown or stress-test figure without the illustrative caption (#231)",
    offenders.length === 0, offenders);
  // The curated modules themselves: the risk words are gone, not merely captioned.
  for (const f of ["assets/js/yield-risk-adjusted.js", "assets/js/liquidity-redemption.js", "dashboard/yield-risk-adjusted.html",
    "dashboard/liquidity-redemption.html", "dashboard/index.html"]) {
    const text = f.endsWith(".js") ? jsCopy(f) : read(f);
    check(`${f}: curated values are not called a VaR, a projection or a stress-test result (#231)`, !RISK_CLAIM.test(text), RISK_CLAIM.exec(text)?.[0]);
  }

  // Rendered: a dated fixture record shows every drawdown figure with the caption, date and source.
  const vm = await import("node:vm");
  const els = {};
  const el = (id) => (els[id] = els[id] || { innerHTML: "", addEventListener() {}, querySelector: () => null });
  const win = {
    console: { warn() {}, log() {} },
    document: { readyState: "complete", getElementById: (id) => el(id), addEventListener() {} },
    addEventListener() {}, dispatchEvent() { return true; }, DefiRWAScore: { activeIssuer: null },
    Date, Promise, Object, Array, Math, JSON, Number, String, RegExp, Error, isNaN, isFinite, parseInt,
  };
  win.window = win;
  for (const f of ["rwa-grade-bands.js", "rwa-report-snapshot.js", "rwa-research-record.js", "yield-risk-adjusted.js"]) vm.runInNewContext(read(`assets/js/${f}`), win);
  const api = win.DefiYieldRiskAdjusted;
  const first = api.records[Object.keys(api.records)[0]];
  api.records["Fixture Dated Issuer"] = Object.assign({}, first, { as_of: "2026-10-01", review_by: "2099-01-01", source: "fixture://research/yield" });
  await api.setIssuer("Fixture Dated Issuer");
  const h = els["yield-risk-adjusted-container"].innerHTML;
  const captions = h.split(CAPTION).length - 1;
  check("yield module: rendered with a dated record, both drawdown cards carry the caption with the record date and source (#231)",
    captions === 2 && /Illustrative curated values from fixture:\/\/research\/yield, as of 2026-10-01/.test(h), { captions, h: h.slice(0, 300) });
  check("yield module: rendered copy has no VaR, projection or stress-test wording (#231)", !RISK_CLAIM.test(h), RISK_CLAIM.exec(h)?.[0]);
  check("yield module: the drawdown chart has a text equivalent naming each curated value",
    /role="img" aria-label="Illustrative curated drawdowns: Mild [\d.]+%, Moderate/.test(h));
  // Negative fixture: the old wording, uncaptioned, is what the lint catches.
  const old = '<div class="defi-card__title">Stress-test scenarios</div> penalizes 95% VaR drawdown';
  check("fixture: the pre-#231 uncaptioned wording fails the lint", RISK_CLAIM.test(old) && !old.includes(CAPTION));
}

// --- claims register over the published output (#540) ----------------------
// Builds the site into a scratch directory and lints every published page,
// <meta>, JSON-LD block, feed and non-admin script/data file against
// docs/claims/register.json. Policy: docs/claims/policy.md.
{
  const { build } = await import("../scripts/build-site.mjs");
  const L = await import("../scripts/claims-lint.mjs");
  const reg = L.loadRegister(root);
  const today = process.env.CLAIMS_TODAY || new Date().toISOString().slice(0, 10);
  const out = `test-dist-claims-${process.pid}`; // a build output name build-site.mjs accepts
  try {
    await build({ out, time: "2026-12-14T00:00:00Z" });
    const r = L.lintTree(path.join(root, out), reg, today);
    check("claims register is well-formed (reasons, evidence links, expiries)", r.problems.length === 0, r.problems);
    check("claims lint walks a derived file list of the built site (>100 files)", r.files > 100, r.files);
    check(`every claim-class phrase in the published output has a current register row (${r.hits.length} hits)`,
      r.failures.length === 0, r.failures.slice(0, 10).map((h) => `${h.file}:${h.line} ${h.text}: ${h.why}`));
    for (const cls of ["meta", "jsonld", "script"]) {
      check(`claims lint sees ${cls} context in the built site`, r.hits.some((h) => h.context === cls), cls);
    }
  } finally {
    fs.rmSync(path.join(root, out), { recursive: true, force: true });
  }

  // Fixtures: a clean page; one phrase per class; an expired row; JSON-LD; a script string.
  const fx = { schema: L.REGISTER_SCHEMA, rows: [
    { id: "ok", class: "immediacy", phrase: "real-time", surfaces: ["ok.html"], status: "registered",
      evidence: { kind: "measurement", ref: "fixture" }, reason: "fixture", review_by: "2027-01-01" },
    { id: "old", class: "uptime", phrase: "uptime", surfaces: ["old.html"], status: "exception",
      reason: "fixture", review_by: "2027-01-01", expires: "2026-12-01" },
  ] };
  const T = "2026-12-14";
  check("fixture: a clean page has no hits", L.lint([["clean.html", "<p>Scores for protocols and assets.</p>"]], fx, T).hits.length === 0, null);
  const perClass = {
    immediacy: "Real-time prices", probability: "a probability of default", credit_rating: "a FICO-style rating",
    ai_quality: "AI-powered insight", grade_audit: "institutional-grade data", compliance: "a compliance score",
    coverage: "supports all chains", lending_use: "built for underwriting loans", customer_count: "trusted by 5,000 customers", uptime: "99.99% uptime",
    certification: "SOC 2 certified",
  };
  check("fixture covers every claim class", Object.keys(perClass).sort().join() === Object.keys(L.CLASSES).sort().join(), Object.keys(L.CLASSES));
  for (const [cls, text] of Object.entries(perClass)) {
    const r = L.lint([["neg.html", `<p>${text}</p>`]], fx, T);
    check(`fixture: unregistered ${cls} phrase fails`, r.failures.some((h) => h.class === cls), r.failures);
  }
  check("fixture: a registered phrase on its allowed surface passes", L.lint([["ok.html", "Real-time"]], fx, T).failures.length === 0, null);
  check("fixture: the same phrase on another surface fails", L.lint([["other.html", "real-time"]], fx, T).failures.length === 1, null);
  const exp = L.lint([["old.html", "uptime"]], fx, T).failures;
  check("fixture: an expired exception row fails", exp.length === 1 && /expired/.test(exp[0].why), exp);
  const ld = L.lint([["p.html", '<script type="application/ld+json">{"text":"a FICO-style rating"}</script>']], fx, T).failures;
  check("fixture: a JSON-LD claim fails and is located as jsonld", ld.length === 1 && ld[0].context === "jsonld", ld);
  const js = L.lint([["assets/js/x.js", 'const s = "AI-powered scores";']], fx, T).failures;
  check("fixture: a script-string claim fails and is located as script", js.length === 1 && js[0].context === "script", js);
  const bad = L.registerProblems({ schema: L.REGISTER_SCHEMA, rows: [{ id: "x", class: "uptime", phrase: "uptime", surfaces: ["a"], status: "exception", reason: "r", review_by: "2027-01-01" }] });
  check("fixture: an exception without an expiry is a register problem", bad.some((p) => /expiry/.test(p)), bad);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
