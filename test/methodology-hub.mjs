/* Methodology hub (#220): generated pages equal their sources.
 * Standalone: `node test/methodology-hub.mjs`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHub, pages, parseTitle, parseSections, parseGateStatus, inline, block, esc, overallText, internalReferences, readableBands, MAINTAINERS, PUBLIC_SECTIONS, OUT_DIR,
} from "../scripts/methodology-hub.mjs";
import { CLASS_TRACKS, BANNED_CARD_WORDS } from "../worker/lib/class-gate.js";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { SCORE_MODEL_VERSION } from "../worker/lib/score.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const hub = buildHub();
const want = pages(hub);

// ── drift: committed pages are exactly the generated ones ───────────────────
const committed = fs.readdirSync(path.join(root, OUT_DIR), { recursive: true }).filter((f) => f.endsWith(".html")).map((f) => `${OUT_DIR}/${f.split(path.sep).join("/")}`).sort();
check("committed pages are exactly the generated set", JSON.stringify(committed) === JSON.stringify(Object.keys(want).sort()), { committed, want: Object.keys(want) });
const differ = Object.keys(want).filter((f) => !fs.existsSync(path.join(root, f)) || fs.readFileSync(path.join(root, f), "utf8") !== want[f]);
check("every committed page equals its regeneration (run node scripts/methodology-hub.mjs)", differ.length === 0, differ);
check("generation is deterministic", JSON.stringify(pages(buildHub())) === JSON.stringify(want));

// ── coverage of the sources ─────────────────────────────────────────────────
const cardFiles = fs.readdirSync(path.join(root, "docs/models/cards")).filter((f) => f.endsWith(".md") && f !== "_template.md");
const legacyFiles = fs.readdirSync(path.join(root, "docs/models/cards/legacy")).filter((f) => f.endsWith(".md"));
check("every class and legacy model card has a page; only non-rating profiles are skipped", hub.cards.length + hub.skipped.length === cardFiles.length + legacyFiles.length && hub.skipped.every((s) => s.reason === "not_a_rating_model" && !CLASS_TRACKS.some((t) => t.class_label === s.class_label)), { cards: hub.cards.map((c) => c.slug), skipped: hub.skipped });
check("the network evidence profile is not published (class-network copy rule)", hub.skipped.some((s) => s.class_label === "network_profile") && !Object.keys(want).some((f) => f.includes("network-profile")));
check("every class track appears with its gate row", CLASS_TRACKS.every((t) => hub.classes.find((c) => c.class_label === t.class_label && c.gate && c.cards.length > 0)), hub.classes);
check("every registered legacy version is listed, with or without a card",
  LEGACY_MODELS.every((m) => hub.cards.some((c) => c.version_id === `${m.family.family_id}@${m.version}`) || hub.uncarded.some((u) => u.version_id === `${m.family.family_id}@${m.version}`)));
check("wallet card version equals SCORE_MODEL_VERSION", hub.cards.find((c) => c.family_id === "wallet-credit").version === SCORE_MODEL_VERSION);
const gate = parseGateStatus(fs.readFileSync(path.join(root, "docs/models/gate-status.md"), "utf8"));
check("passed count equals gate-status.md", hub.passed === Object.values(gate).filter((g) => g.gate_state === "passed").length);
for (const c of hub.cards.filter((x) => x.params_file)) {
  const p = JSON.parse(fs.readFileSync(path.join(root, c.params_file), "utf8"));
  check(`${c.slug}: card version equals its parameter document`, `${p.family_id}@${p.version}` === c.version_id);
}

// ── page content ────────────────────────────────────────────────────────────
const hubHtml = want[`${OUT_DIR}/index.html`];
for (const c of hub.cards) {
  const html = want[`${OUT_DIR}/${c.slug}/index.html`];
  check(`${c.slug}: hub links the card and shows its version`, hubHtml.includes(`href="/methodology/models/${c.slug}/"`) && hubHtml.includes(`<code>${c.version_id}</code>`));
  check(`${c.slug}: page shows version, overall-rating state and every public section`,
    html.includes(`data-version="${c.version_id}"`) && html.includes(esc(overallText(c))) && c.sections.every((s) => html.includes(`<h2 id="${s.id}">${esc(s.heading)}</h2>`)));
  check(`${c.slug}: limitations and prohibited uses are on the page`, html.includes(">Known limitations and failure modes<") && html.includes(">Uses it must not be put to<"));
  check(`${c.slug}: fixture summary and owner preamble are not published`, !html.includes(">Fixture summary<") && !/Owner: |Session \d+|lane \(models/.test(html));
  if (c.kind === "gated" && c.gate && c.gate.gate_state !== "passed")
    check(`${c.slug}: gate not passed → overall rating withheld, no severity value`, overallText(c) === "Withheld: class model not ready" && !/data-severity|class="rs-sev/.test(html));
}

// ── a reader can use what the page shows ────────────────────────────────────
const FOLDED = /<details class="mh-fold mh-maintainers">[\s\S]*?<\/details>/;
const openText = (html) => html.replace(/<link [^>]*>/g, "").replace(/\{%-? comment[\s\S]*?endcomment -?%\}/, "").replace(/&#\d+;/g, "").replace(FOLDED, "");
for (const [f, html] of Object.entries(want)) {
  const text = html.replace(/<code>[^<]*<\/code>/g, "");
  check(`${f}: no Markdown mark is left in the text`, !/\*\*|\]\(/.test(text), (text.match(/.{0,30}(?:\*\*|\]\().{0,30}/) || [])[0]);
  const refs = internalReferences(openText(html));
  check(`${f}: no repository file, issue number or record id outside "${MAINTAINERS}"`, refs.length === 0, refs);
}
check(`every card has its "${MAINTAINERS}" notes folded, after the last section and outside the list of sections`, hub.cards.every((c) => {
  const html = want[`${OUT_DIR}/${c.slug}/index.html`], at = html.search(FOLDED);
  return c.maintainers && at > html.lastIndexOf("</section>") && !/<details[^>]*\bopen\b/.test(html) && !c.sections.some((s) => s.heading === MAINTAINERS);
}));
check("the reference check knows each kind, and leaves percentages, versions and links to the site alone",
  internalReferences("see #118, DFS-20261218-S13, PR 265, `docs/a.md`, `score.js` and worker/lib/x.js").length === 6
  && internalReferences("80%, 2026.11, wallet-credit@2026.11, [bands](/methodology/#bands), GET /api/wallet-score").length === 0);
const order = ["Scores in use</h2>", "Asset class models: none published yet</h2>", "Older models</h2>"].map((t) => hubHtml.indexOf(t));
check("hub: live scores come first, then the class models, then the older ones", order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), order);
const livePart = hubHtml.slice(hubHtml.indexOf('id="mh-live"'), hubHtml.indexOf('id="mh-asset"')), olderPart = hubHtml.slice(hubHtml.indexOf('id="mh-older"'));
check("hub: the live scores are the wallet score and the protocol score, each with its scale and direction",
  [...livePart.matchAll(/data-model="([^"]+)"/g)].map((m) => m[1]).sort().join() === "protocol-safety,wallet-credit"
  && /300 to 850, higher is better/.test(livePart) && /0 to 100, higher is safer/.test(livePart));
check("hub: draft and older models are folded", [...hubHtml.matchAll(/<details class="mh-fold">/g)].length === 2 && !/<details[^>]*\bopen\b/.test(hubHtml));
{
  // The registry still lists it as active: the page says so, and that nothing computes it.
  const old = hub.cards.find((c) => c.family_id === "wallet-health-legacy"), text = overallText(old);
  check("the legacy health score is shown as registered and no longer computed, not as live or retired",
    old.registry_state === "active" && text === `Registered as active; not computed since ${old.not_computed_since}` && olderPart.includes(text) && !/\bLive\b|Retired/.test(text), text);
}
check("a model that the registry holds without a card is listed under the older models",
  hub.uncarded.length > 0 && hub.uncarded.every((u) => olderPart.includes(`data-model="${u.family_id}"`)));
check("readableBands: codes in words, floors as ranges up to the top of the scale",
  readableBands("`higher_is_safer`, horizon `P30D`.\n\n| Band | Floor |\n| :--- | ---: |\n| `green` | 80 |\n| `red` | 0 |\n\nEnd.", 100)
  === "Higher is safer, horizon 30 days.\n\n| Band | Range | Key in the API |\n| :--- | :--- | :--- |\n| Green | 80 – 100 | `green` |\n| Red | 0 – 79 | `red` |\n\nEnd.");
check("no card page shows a direction or horizon code in its direction section", hub.cards.every((c) => {
  const html = want[`${OUT_DIR}/${c.slug}/index.html`], s = html.slice(html.indexOf('<h2 id="direction-horizon-and-bands">'));
  return !/higher_is_|point_in_time|<code>P\d+D/.test(s.slice(0, s.indexOf("</section>")));
}));

// ── claims, privacy, safety ─────────────────────────────────────────────────
const all = Object.values(want).join("\n");
const generated = all.replace(/<section[\s\S]*?<\/section>/g, ""); // our own copy, outside card text
const banned = BANNED_CARD_WORDS.filter((w) => new RegExp(`\\b${w}\\b`, "i").test(generated));
check("generated copy uses none of the banned card words", banned.length === 0, banned);
check("no page names a 'safest' asset or claims accuracy", !/\bsafest\b|\baccurate\b|\baccuracy of\b/i.test(generated));
check("no email address or personal handle in any page", !/[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/.test(all.replace(/<code>[^<]*<\/code>/g, "")));
check("no links other than https, site-relative or in-page", [...all.matchAll(/href="([^"]+)"/g)].every((m) => /^(https:\/\/|\/|#|\{\{)/.test(m[1])), [...all.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((h) => !/^(https:\/\/|\/|#|\{\{)/.test(h)));
check("card text cannot inject Liquid or HTML", esc("{{ site.x }} <script>") === "&#123;&#123; site.x &#125;&#125; &lt;script&gt;" && !/<script/i.test(all));
check("inline: javascript: links render as text", inline("[x](javascript:void)", "docs/a.md") === "x" && inline("[y](data:text/html,1)", "f") === "y");
check("inline: repository-relative and repository links render as text", inline("[c](../classes/x.json)", "docs/models/cards/a.md") === "c" && inline("[r](https://github.com/DeFiScoring/website/x)", "f") === "r");
check("inline: an external https link stays a link", inline("[e](https://example.org/a)", "f") === '<a href="https://example.org/a">e</a>');
check("no page links to the DeFiScoring source repository", !/github\.com\/DeFiScoring/i.test(all));
check("inline: a page of this site is linked, another host written like a path is not",
  inline("[b](/methodology/#bands)", "f") === '<a href="/methodology/#bands">b</a>' && inline("[h](//example.org/a)", "f") === "h");
check("inline: bold and emphasis may contain code",
  inline("**No footprint (`a_b`):** *one* 2 * 3 * 4", "f") === "<strong>No footprint (<code>a_b</code>):</strong> <em>one</em> 2 * 3 * 4");
check("inline: code spans are escaped and not formatted", inline("`a **b** <c>`", "f") === "<code>a **b** &lt;c&gt;</code>");
check("block: pipe table gets caption and column headers", /<caption>Bands<\/caption><thead><tr><th scope="col">a<\/th><th scope="col">b<\/th>/.test(block("| a | b |\n|---|---|\n| 1 | 2 |", "f", "Bands")));
check("block: nested list", block("- a\n  - b\n- c", "f", "x") === "<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>");
check("parseTitle: peer group", JSON.stringify(parseTitle("# Model card: stablecoin (Fiat-backed) · stablecoin-risk@0.1.0-draft")) === JSON.stringify({ class_part: "stablecoin (Fiat-backed)", class_label: "stablecoin", peer_group: "Fiat-backed", family_id: "stablecoin-risk", version: "0.1.0-draft" }));
check("parseSections drops the preamble", JSON.stringify(parseSections("# T\nOwner: x\n## A\none\n## B\ntwo")) === JSON.stringify({ A: "one", B: "two" }));
check("public sections exclude the fixture summary only", PUBLIC_SECTIONS.length > 0 && !PUBLIC_SECTIONS.includes("Fixture summary"));

// ── sources that disagree cannot produce a page ─────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhub-"));
fs.cpSync(path.join(root, "docs/models"), path.join(tmp, "docs/models"), { recursive: true });
const pt = path.join(tmp, "docs/models/cards/protocol-token.md");
fs.writeFileSync(pt, fs.readFileSync(pt, "utf8").replace("protocol-token-risk@0.1.0-draft", "protocol-token-risk@9.9.9"));
let err = null; try { buildHub({ root: tmp }); } catch (e) { err = e; }
check("a card version that differs from its parameter document refuses to generate", err && err.problems.some((p) => /protocol-token\.md: card protocol-token-risk@9\.9\.9/.test(p)), err && err.message);
fs.cpSync(path.join(root, "docs/models"), path.join(tmp, "docs/models"), { recursive: true });
const wc = path.join(tmp, "docs/models/cards/legacy/wallet-credit.md");
fs.writeFileSync(wc, fs.readFileSync(wc, "utf8").replace("wallet-credit@2026.11", "wallet-credit@2099.01"));
err = null; try { buildHub({ root: tmp }); } catch (e) { err = e; }
check("a wallet card version that differs from the registry and SCORE_MODEL_VERSION refuses to generate", err && err.problems.some((p) => /registered 2026\.11/.test(p)) && err.problems.some((p) => /SCORE_MODEL_VERSION/.test(p)), err && err.message);
fs.cpSync(path.join(root, "docs/models"), path.join(tmp, "docs/models"), { recursive: true });
const named = path.join(tmp, "docs/models/cards/rwa.md");
fs.writeFileSync(named, fs.readFileSync(named, "utf8").replace("## Intended use\n", "## Intended use\nSee `docs/data-status.md` (#119). "));
err = null; try { buildHub({ root: tmp }); } catch (e) { err = e; }
check("a card that names a file or an issue in a public section refuses to generate", err && err.problems.length === 2 && err.problems.every((p) => /rwa\.md: "Intended use" names (docs\/data-status\.md|#119)/.test(p)), err && err.message);
fs.cpSync(path.join(root, "docs/models"), path.join(tmp, "docs/models"), { recursive: true });
const gs = path.join(tmp, "docs/models/gate-status.md");
fs.writeFileSync(gs, fs.readFileSync(gs, "utf8").replace(/^\| `rwa` .*\n/m, ""));
err = null; try { buildHub({ root: tmp }); } catch (e) { err = e; }
check("a class with no gate row refuses to generate", err && err.problems.some((p) => /class rwa has no row/.test(p)), err && err.message);
fs.cpSync(path.join(root, "docs/models"), path.join(tmp, "docs/models"), { recursive: true });
fs.writeFileSync(gs, fs.readFileSync(gs, "utf8").replace(/^(\| `rwa` \| [^|]+\| )not_started/m, "$1passed"));
const passedHub = buildHub({ root: tmp });
const rwa = passedHub.cards.find((c) => c.slug === "rwa");
check("a passed gate is reflected (1 of 6; rwa no longer withheld)", passedHub.passed === 1 && overallText(rwa) === "Published per snapshot" && !/No asset risk rating is published/.test(pages(passedHub)[`${OUT_DIR}/index.html`]));
fs.rmSync(tmp, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
