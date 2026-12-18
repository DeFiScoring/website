/* Methodology hub (#220): generated pages equal their sources.
 * Standalone: `node test/methodology-hub.mjs`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHub, pages, parseTitle, parseSections, parseGateStatus, inline, block, esc, overallText, PUBLIC_SECTIONS, OUT_DIR,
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
