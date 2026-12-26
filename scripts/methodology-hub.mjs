#!/usr/bin/env node
/**
 * Public methodology hub (#220): /methodology/models/ and one page per model
 * card, generated from committed records so that no version, gate state or
 * limitation on the page is typed by hand.
 *
 * Sources (read-only):
 *   docs/models/cards/*.md, docs/models/cards/legacy/*.md  model cards
 *   docs/models/gate-status.md        class readiness gate (test/class-gate.mjs keeps it equal to the registry)
 *   docs/models/classes/<dir>/params.draft.json  registered draft parameter documents
 *   worker/lib/model-registry.js LEGACY_MODELS   versions registered outside the gate
 *   worker/lib/score.js SCORE_MODEL_VERSION      the live wallet model version
 *
 * Output: methodology/models/index.html and methodology/models/<slug>/index.html.
 *
 *   node scripts/methodology-hub.mjs           write the pages
 *   node scripts/methodology-hub.mjs --check   exit 1 if a committed page differs
 *
 * Card links to repository files render as text: the site does not link its
 * source repository (test/claims.mjs). A reader cannot open a file or an issue,
 * so those stand only in a card's "For maintainers" section, which the page
 * folds; buildHub() refuses a card that names one anywhere else. The pages are plain HTML under `layout: default`, so the Jekyll build and
 * the Pages build (scripts/build-site.mjs) render the same output.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { CLASS_TRACKS, CARD_HEADINGS } from "../worker/lib/class-gate.js";
import { SCORE_MODEL_VERSION } from "../worker/lib/score.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const OUT_DIR = "methodology/models";
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

/** Card sections shown on a public page, in card order. Fixture summary is a test record and stays in the card. */
export const PUBLIC_SECTIONS = Object.freeze(CARD_HEADINGS.filter((h) => h !== "Fixture summary"));

/** Class label → docs/models/classes/<dir>. */
export const CLASS_DIRS = Object.freeze({
  native_crypto: "native", protocol_token: "protocol-token", stablecoin: "stablecoin",
  rwa: "rwa", derivative_position: "derivative", nft_collection: "nft",
});

/** The card's last, optional section: what only somebody with the repository can use. */
export const MAINTAINERS = "For maintainers";

/** Issue numbers, record ids, commit ids and repository files, as a card writes them. */
const INTERNAL_REFERENCE = /#\d+|\bDFS-\d+\S*|\bPR \d+|\b(?:docs|test|worker|scripts|assets|migrations|validation)\/[\w./-]+|\b[\w-]+\.(?:mjs|cjs|js|py|json|md|sql)\b/g;
export const internalReferences = (text) => [...String(text).matchAll(INTERNAL_REFERENCE)].map((m) => m[0]);

/** Registry codes for direction and horizon, in words. */
const CODE_WORDS = Object.freeze({
  higher_is_more_risk: "Higher means more risk", higher_is_safer: "Higher is safer", higher_is_more_creditworthy: "Higher is better",
  point_in_time: "point in time",
});
const inWords = (code) => CODE_WORDS[code] || (/^P\d+D$/.test(code) ? `${code.slice(1, -1)} days` : null);

export const GATE_LABELS = Object.freeze({
  not_started: "Not started", in_research: "In research", artifacts_incomplete: "Artifacts incomplete",
  in_review: "In review", passed: "Passed", suspended: "Suspended",
});

export const STATE_LABELS = Object.freeze({
  draft: "Draft", shadow: "Shadow", canary: "Canary", active: "Active", retired: "Retired", rolled_back: "Rolled back",
});

// ── parsing ─────────────────────────────────────────────────────────────────

/** `# Model card: <class part> · <family>@<version>` */
export function parseTitle(md) {
  const m = /^# Model card: (.+?) · ([a-z0-9-]+)@([0-9A-Za-z.-]+)\s*$/m.exec(md);
  if (!m) return null;
  const classPart = m[1].trim();
  const pm = /^([a-z_]+)(?: \((.+)\))?$/.exec(classPart);
  return { class_part: classPart, class_label: pm ? pm[1] : classPart, peer_group: pm && pm[2] ? pm[2] : null, family_id: m[2], version: m[3] };
}

/** Split a card into its `## ` sections (the preamble before the first one is dropped). */
export function parseSections(md) {
  const out = {};
  let cur = null;
  for (const line of md.split("\n")) {
    const h = /^## (.+?)\s*$/.exec(line);
    if (h) { cur = h[1]; out[cur] = []; continue; }
    if (cur) out[cur].push(line);
  }
  for (const k of Object.keys(out)) out[k] = out[k].join("\n").trim();
  return out;
}

/** Rows of the gate table in docs/models/gate-status.md. */
export function parseGateStatus(md) {
  const rows = {};
  for (const line of md.split("\n")) {
    const m = /^\| `([a-z_]+)` \| (.+?) \| ([a-z_]+) \| (.+?) \| (.+?) \| (.+?) \|$/.exec(line.trim());
    if (m) rows[m[1]] = { class_label: m[1], track: m[2], gate_state: m[3], version: m[4] === "—" ? null : m[4], since: m[5] === "—" ? null : m[5], overall: m[6] };
  }
  return rows;
}

// ── rendering ───────────────────────────────────────────────────────────────

export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");

/** Inline markdown: code, bold, emphasis, links to this site's pages and to other https sites. */
export function inline(text, fromFile) {
  // Code is set aside first, so that bold text may contain it and nothing in it is formatted.
  const code = [];
  let s = esc(String(text).replace(/\u0000/g, "").replace(/`([^`]*)`/g, (_, c) => `\u0000${code.push(c) - 1}\u0000`));
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\s](?:[^*]*[^*\s])?)\*(?![*\w])/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const raw = href.replace(/&amp;/g, "&");
    // Repository files are not on the site, and the site does not link its
    // source repository (test/claims.mjs).
    if ((/^https:\/\//.test(raw) && !/github\.com\/DeFiScoring/i.test(raw)) || /^\/(?!\/)/.test(raw)) return `<a href="${esc(raw)}">${label}</a>`;
    return label;
  });
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(code[i])}</code>`);
}

/**
 * The "Direction, horizon and bands" section for a reader: codes in words, and
 * the table of floors (the registry's form, which test/legacy-model-cards.mjs
 * compares) as named ranges up to the top of the scale.
 */
export function readableBands(md, max) {
  const lines = md.replace(/`([^`]+)`/g, (all, c) => inWords(c) || all).split("\n");
  const out = [];
  let above = null;
  for (const line of lines) {
    if (/^\| Band \| Floor \|$/.test(line)) { out.push("| Band | Range | Key in the API |"); above = max; continue; }
    if (above !== null && /^\|[\s:|-]+\|$/.test(line)) { out.push("| :--- | :--- | :--- |"); continue; }
    const row = above === null ? null : /^\| `([a-z_]+)` \| (\d+) \|$/.exec(line);
    if (row) { out.push(`| ${row[1].replace(/^./, (x) => x.toUpperCase())} | ${row[2]} – ${above} | \`${row[1]}\` |`); above = Number(row[2]) - 1; continue; }
    if (above !== null) above = null;
    out.push(line);
  }
  return out.join("\n");
}

/** Block markdown subset used by the cards: paragraphs, nested `-` lists, pipe tables. */
export function block(md, fromFile, caption) {
  const lines = md.split("\n");
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (/^\s*\|/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = cells(rows[0]);
      const body = rows.slice(1).filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r)).map(cells);
      html.push(`<div class="mh-scroll" tabindex="0" role="region" aria-label="${esc(caption)} table"><table class="mh-table"><caption>${esc(caption)}</caption><thead><tr>${head.map((h) => `<th scope="col">${inline(h, fromFile)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c, fromFile)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s*- /.test(line)) {
      const items = [];
      while (i < lines.length && (/^\s*- /.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const l = lines[i++];
        const m = /^(\s*)- (.*)$/.exec(l);
        if (m) items.push({ depth: Math.floor(m[1].length / 2), text: m[2] });
        else items[items.length - 1].text += " " + l.trim();
      }
      html.push(renderList(items, 0, fromFile));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^\s*[-|]/.test(lines[i])) para.push(lines[i++].trim());
    html.push(`<p>${inline(para.join(" "), fromFile)}</p>`);
  }
  return html.join("\n");
}

function renderList(items, depth, fromFile) {
  let out = "<ul>";
  let i = 0;
  while (i < items.length) {
    const it = items[i];
    const children = [];
    let j = i + 1;
    while (j < items.length && items[j].depth > it.depth) children.push(items[j++]);
    out += `<li>${inline(it.text, fromFile)}${children.length ? renderList(children.map((c) => ({ ...c, depth: c.depth })), depth + 1, fromFile) : ""}</li>`;
    i = j;
  }
  return out + "</ul>";
}

const slugOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ── model ───────────────────────────────────────────────────────────────────

/**
 * Everything the pages show, derived from the sources. Throws when the sources
 * disagree (a card version that is not the registered one), so a drifted page
 * cannot be generated.
 */
export function buildHub({ root = ROOT } = {}) {
  const rd = (p) => fs.readFileSync(path.join(root, p), "utf8");
  const gate = parseGateStatus(rd("docs/models/gate-status.md"));
  const problems = [];
  const cards = [];
  const skipped = [];
  const cardFiles = [
    ...fs.readdirSync(path.join(root, "docs/models/cards")).filter((f) => f.endsWith(".md") && f !== "_template.md").sort().map((f) => ["gated", `docs/models/cards/${f}`]),
    ...fs.readdirSync(path.join(root, "docs/models/cards/legacy")).filter((f) => f.endsWith(".md")).sort().map((f) => ["legacy", `docs/models/cards/legacy/${f}`]),
  ];
  for (const [kind, file] of cardFiles) {
    const md = rd(file);
    const title = parseTitle(md);
    if (!title) { problems.push(`${file}: no "# Model card: <class> · <family>@<version>" title`); continue; }
    // Only rating models are published here: the gated class tracks and the
    // scores registered outside the gate. Evidence profiles (network_profile)
    // produce no rating and stay in the repository (test/class-network.mjs
    // forbids network score/rating/rank wording in site copy, negations included).
    if (kind === "gated" && !CLASS_TRACKS.some((t) => t.class_label === title.class_label)) { skipped.push({ file, class_label: title.class_label, reason: "not_a_rating_model" }); continue; }
    const sections = parseSections(md);
    const missing = PUBLIC_SECTIONS.filter((h) => !(h in sections));
    if (missing.length) problems.push(`${file}: missing sections ${missing.join(", ")}`);
    // Fixture summary is a test record and stays in the card, so it may name files.
    for (const h of PUBLIC_SECTIONS) for (const ref of internalReferences(sections[h] || "")) problems.push(`${file}: "${h}" names ${ref}, which a reader cannot open; say what it is, and keep the reference under "${MAINTAINERS}"`);
    const slug = path.basename(file, ".md");
    const entry = {
      slug, file, kind, ...title,
      version_id: `${title.family_id}@${title.version}`,
      sections: PUBLIC_SECTIONS.filter((h) => sections[h]).map((h) => ({ heading: h, id: slugOf(h), markdown: sections[h] })),
      maintainers: sections[MAINTAINERS] || null,
    };
    if (kind === "legacy") {
      const reg = LEGACY_MODELS.find((m) => m.family.family_id === title.family_id);
      if (!reg) problems.push(`${file}: family ${title.family_id} is not in LEGACY_MODELS`);
      else if (reg.version !== title.version) problems.push(`${file}: card version ${title.version} ≠ registered ${reg.version}`);
      if (title.family_id === "wallet-credit" && title.version !== SCORE_MODEL_VERSION) problems.push(`${file}: card version ${title.version} ≠ SCORE_MODEL_VERSION ${SCORE_MODEL_VERSION}`);
      entry.registry_state = reg ? reg.target_state : null;
      entry.subject = reg ? reg.class_label.replace(/^_/, "") : title.class_label;
      entry.gate = null;
      entry.scale = reg ? reg.params.scale : null;
      entry.direction = reg ? reg.params.direction : null;
      // The registry says which version is registered, and the card says whether
      // anything still computes it. Only a card that says so is shown as not live.
      entry.not_computed_since = null;
      if (/\*\*No route computes it any more\.\*\*/.test(sections.Coverage || "")) {
        const since = /Until (\d{4}-\d{2}-\d{2}) it was/.exec(sections.Coverage);
        if (since) entry.not_computed_since = since[1];
        else problems.push(`${file}: says that no route computes the model, but not since when ("Until <date> it was")`);
      }
    } else {
      const track = CLASS_TRACKS.find((t) => t.class_label === title.class_label);
      entry.track = track ? track.name : null;
      entry.gate = track ? (gate[title.class_label] || null) : null;
      if (track && !entry.gate) problems.push(`${file}: class ${title.class_label} has no row in gate-status.md`);
      const dir = CLASS_DIRS[title.class_label];
      const paramsFile = dir ? `docs/models/classes/${dir}/params.draft.json` : null;
      if (paramsFile && fs.existsSync(path.join(root, paramsFile))) {
        const p = JSON.parse(rd(paramsFile));
        if (p.family_id !== title.family_id || p.version !== title.version) problems.push(`${file}: card ${entry.version_id} ≠ ${paramsFile} ${p.family_id}@${p.version}`);
        entry.params_file = paramsFile;
      }
      entry.registry_state = "draft";
      entry.subject = title.class_label;
    }
    cards.push(entry);
  }
  // Registered legacy versions without a card are listed, not invented.
  const uncarded = LEGACY_MODELS.filter((m) => !cards.some((c) => c.family_id === m.family.family_id))
    .map((m) => ({ family_id: m.family.family_id, version: m.version, version_id: `${m.family.family_id}@${m.version}`, registry_state: m.target_state, class_label: m.class_label }));
  const classes = CLASS_TRACKS.map((t) => ({ ...t, gate: gate[t.class_label] || null, cards: cards.filter((c) => c.kind === "gated" && c.class_label === t.class_label).map((c) => c.slug) }));
  if (problems.length) { const e = new Error("methodology hub sources disagree:\n  " + problems.join("\n  ")); e.problems = problems; throw e; }
  return { cards, uncarded, skipped, classes, passed: classes.filter((c) => c.gate && c.gate.gate_state === "passed").length };
}

// ── pages ───────────────────────────────────────────────────────────────────

const HEAD = (fm) => `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n")}\n---\n` +
  `{%- comment -%} Generated by scripts/methodology-hub.mjs from the model cards, gate-status.md and the model registry. Do not edit; run the script. {%- endcomment -%}\n` +
  `<link rel="stylesheet" href="{{ '/assets/css/research.css' | relative_url }}">\n<link rel="stylesheet" href="{{ '/assets/css/methodology-hub.css' | relative_url }}">\n`;

const gateCell = (c) => c.gate ? `<span class="mh-gate" data-gate="${esc(c.gate.gate_state)}">${esc(GATE_LABELS[c.gate.gate_state] || c.gate.gate_state)}</span>` : `<span class="mh-na">Not applicable</span>`;

export function overallText(c) {
  if (c.kind === "legacy") {
    if (c.registry_state !== "active") return "Retired";
    return c.not_computed_since ? `Registered as active; not computed since ${c.not_computed_since}` : "Live (predates the readiness review)";
  }
  if (!c.gate) return "No overall rating (evidence profile)";
  return c.gate.gate_state === "passed" ? "Published per snapshot" : "Withheld: class model not ready";
}

function cardLabel(c) {
  if (c.kind === "legacy") return { "wallet-credit": "Wallet score", "wallet-health-legacy": "Wallet health score (legacy)", "protocol-safety": "Protocol Safety Score" }[c.family_id] || c.family_id;
  const track = c.track || c.class_label.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
  return c.peer_group ? `${track}: ${c.peer_group}` : track;
}

const scaleText = (c) => c.scale ? `${c.scale.min} to ${c.scale.max}, ${(CODE_WORDS[c.direction] || "").replace(/^H/, "h")}` : "";
const UNCARDED_LABELS = Object.freeze({ "rwa-asset-heuristic": "Real-world asset rule (first version)" });
const REVIEW_LINK = `<a href="/methodology/#readiness-review">readiness review</a>`;

export function renderHub(hub) {
  const gated = hub.cards.filter((c) => c.kind === "gated" && c.gate);
  const legacy = hub.cards.filter((c) => c.kind === "legacy");
  const live = legacy.filter((c) => c.registry_state === "active" && !c.not_computed_since)
    .sort((a, b) => (b.subject === "wallet") - (a.subject === "wallet"));
  const older = legacy.filter((c) => !live.includes(c));
  const nClasses = hub.classes.length;
  const drafts = gated.every((c) => c.gate.gate_state !== "passed");
  const table = (caption, cols, rows) => `<div class="mh-scroll" tabindex="0" role="region" aria-label="${esc(caption)} table"><table class="mh-table mh-index">
      <caption>${esc(caption)}</caption><thead><tr>${["Model", ...cols].map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table></div>`;
  const tr = (slug, label, cells, href) => `<tr data-model="${esc(slug)}"><th scope="row">${href ? `<a href="${esc(href)}">${esc(label)}</a>` : esc(label)}</th>${cells.map(([h, v]) => `<td data-label="${esc(h)}">${v}</td>`).join("")}</tr>`;
  const version = (c) => ["Version", `<code>${esc(c.version_id)}</code>`];
  const card = (c, cells) => tr(c.slug, cardLabel(c), cells, `/methodology/models/${c.slug}/`);
  const state = (c) => ["Registry state", esc(STATE_LABELS[c.registry_state] || c.registry_state)];
  const classRow = (c) => card(c, [version(c), state(c), ["Readiness review", gateCell(c)], ["Overall ratings", esc(overallText(c))]]);
  const liveRow = (c) => card(c, [["Scale", esc(scaleText(c))], ["Status", "Live"], version(c)]);
  const olderRow = (c) => card(c, [["Status", esc(overallText(c))], version(c)]);
  const uncardedRow = (u) => tr(u.family_id, UNCARDED_LABELS[u.family_id] || u.family_id, [["Status", `${u.registry_state === "retired" ? "Retired" : esc(STATE_LABELS[u.registry_state] || u.registry_state)}. No model card.`], version(u)]);
  const classTable = table("Asset class models, by class and peer group", ["Version", "Registry state", "Readiness review", "Overall ratings"], gated.map(classRow));
  return HEAD({
    layout: "default", title: "Model methodology", permalink: "/methodology/models/",
    description: "Every DeFi Scoring model: the scores that are live, the asset class models that are being prepared, and what is no longer computed, each with its version, intended use and limitations.",
  }) + `
<div class="rs-page mh-page" id="methodology-hub">
  <nav class="rs-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <span aria-hidden="true">›</span> <a href="/methodology/">Methodology</a> <span aria-hidden="true">›</span> <span aria-current="page">Models</span></nav>
  <h1>Model methodology</h1>
  <p class="rs-lede">Each model has a card. It says what question the model answers, which inputs it needs, what its result may and may not be used for, and its known limitations. Versions and states come from the model registry.</p>

  <section aria-labelledby="mh-live">
    <h2 id="mh-live">Scores in use</h2>
    <p>The wallet score rates one wallet, and the Protocol Safety Score rates one protocol. The <a href="/methodology/#what-the-numbers-mean">methodology</a> says what their numbers and bands mean.</p>
    ${table("Scores in use", ["Scale", "Status", "Version"], live.map(liveRow))}
    <p>They were live before the ${REVIEW_LINK} existed, so they did not go through it.</p>
  </section>

  <section aria-labelledby="mh-asset">
    <h2 id="mh-asset">Asset class models${hub.passed === 0 ? ": none published yet" : ""}</h2>
    <p>These will rate the risk of single assets from 0 to 100, where a higher number means more risk.</p>
    <div class="mh-status" data-gate-summary data-passed="${hub.passed}" data-classes="${nClasses}">
      <p><strong>${hub.passed} of ${nClasses} asset classes</strong> have passed the ${REVIEW_LINK}, which checks a model's documents and test cases before anything is published.${hub.passed === 0 ? " No asset risk rating is published: every asset's overall rating is withheld." : ""}</p>
    </div>
    ${drafts ? `<details class="mh-fold">
      <summary>Show the ${gated.length} draft models</summary>
      ${classTable}
    </details>` : classTable}
  </section>

  <section aria-labelledby="mh-older">
    <h2 id="mh-older">Older models</h2>
    <p>Kept on record so that an old result can be traced to the calculation behind it.</p>
    <details class="mh-fold">
      <summary>Show the ${older.length + hub.uncarded.length} older models</summary>
      ${table("Older models", ["Status", "Version"], [...older.map(olderRow), ...hub.uncarded.map(uncardedRow)])}
    </details>
  </section>

  <section aria-labelledby="mh-changes">
    <h2 id="mh-changes">Changes</h2>
    <p>Each card ends with its change history. The public changelog of model, data-source, coverage and policy changes opens with the first published snapshot. Until then no change has affected a published asset rating. See the <a href="/methodology/history/">model and coverage history</a> and the <a href="/methodology/validation/">validation results</a>.</p>
  </section>
</div>
`;
}

export function renderCard(hub, c) {
  const label = cardLabel(c);
  const facts = c.kind === "legacy" ? [
    ["Subject", c.subject.replace(/^./, (x) => x.toUpperCase())],
    ["Scale", scaleText(c)],
    ["Version", `<code>${esc(c.version_id)}</code>`, true],
    ["Status", overallText(c)],
  ] : [
    ["Subject", `${c.track || c.class_label}${c.peer_group ? ` (${c.peer_group})` : ""}`],
    ["Version", `<code>${esc(c.version_id)}</code>`, true],
    ["Registry state", STATE_LABELS[c.registry_state] || c.registry_state],
    ["Readiness review", gateCell(c), true],
    ["Overall ratings", overallText(c)],
  ];
  if (c.gate && c.gate.since) facts.push(["In this state since", c.gate.since]);
  const body = (s) => block(s.heading === "Direction, horizon and bands" ? readableBands(s.markdown, c.scale ? c.scale.max : 100) : s.markdown, c.file, s.heading);
  return HEAD({
    layout: "default", title: `${label}: model card`, permalink: `/methodology/models/${c.slug}/`,
    description: `How DeFi Scoring's ${c.version_id} model works: question, quantity, inputs, intended use, limitations and exclusions.`,
  }) + `
<div class="rs-page mh-page" id="methodology-card" data-model="${esc(c.slug)}" data-version="${esc(c.version_id)}">
  <nav class="rs-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <span aria-hidden="true">›</span> <a href="/methodology/">Methodology</a> <span aria-hidden="true">›</span> <a href="/methodology/models/">Models</a> <span aria-hidden="true">›</span> <span aria-current="page">${esc(label)}</span></nav>
  <h1>${esc(label)}</h1>
  <dl class="mh-facts">${facts.map(([k, v, raw]) => `<div><dt>${esc(k)}</dt><dd>${raw ? v : esc(v)}</dd></div>`).join("")}</dl>
${c.kind === "gated" && c.gate && c.gate.gate_state !== "passed" ? `  <p class="mh-note" role="note">This model has not passed its ${REVIEW_LINK}, so it publishes no overall rating. The card describes what it will measure and why it withholds. Thresholds are set only after they are measured.</p>\n` : ""}${c.family_id === "wallet-credit" ? `  <p class="mh-note" role="note">The full wallet score methodology, with pillar weights and bands, is on the <a href="/methodology/">methodology page</a>.</p>\n` : ""}
  <nav class="mh-toc" aria-label="On this page"><ul>${c.sections.map((s) => `<li><a href="#${s.id}">${esc(s.heading)}</a></li>`).join("")}</ul></nav>
${c.sections.map((s) => `  <section aria-labelledby="${s.id}">\n    <h2 id="${s.id}">${esc(s.heading)}</h2>\n    ${body(s)}\n  </section>`).join("\n")}
${c.maintainers ? `  <details class="mh-fold mh-maintainers">\n    <summary>${MAINTAINERS}</summary>\n    <p>Files and issue numbers of the project behind this page. They are not published here.</p>\n    ${block(c.maintainers, c.file, MAINTAINERS)}\n  </details>\n` : ""}  <p class="mh-source"><a href="/methodology/models/">All models</a></p>
</div>
`;
}

/** path → content for every generated page. */
export function pages(hub = buildHub()) {
  const out = { [`${OUT_DIR}/index.html`]: renderHub(hub) };
  for (const c of hub.cards) out[`${OUT_DIR}/${c.slug}/index.html`] = renderCard(hub, c);
  return out;
}

function main() {
  const check = process.argv.includes("--check");
  const want = pages();
  const dir = path.join(ROOT, OUT_DIR);
  const have = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".html")).map((f) => `${OUT_DIR}/${f.split(path.sep).join("/")}`) : [];
  const stale = have.filter((f) => !(f in want));
  const differ = Object.keys(want).filter((f) => !fs.existsSync(path.join(ROOT, f)) || read(f) !== want[f]);
  if (check) {
    if (stale.length || differ.length) {
      console.error(`methodology hub is out of date; run node scripts/methodology-hub.mjs\n  differ: ${differ.join(", ") || "none"}\n  stale: ${stale.join(", ") || "none"}`);
      process.exit(1);
    }
    console.log(`methodology hub up to date (${Object.keys(want).length} pages)`);
    return;
  }
  for (const f of stale) fs.rmSync(path.join(ROOT, f));
  for (const [f, body] of Object.entries(want)) { fs.mkdirSync(path.dirname(path.join(ROOT, f)), { recursive: true }); fs.writeFileSync(path.join(ROOT, f), body); }
  console.log(`wrote ${Object.keys(want).length} pages${stale.length ? `, removed ${stale.length}` : ""}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
