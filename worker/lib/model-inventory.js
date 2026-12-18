// S21 (#176, #523, #524): one-registry reconciliation.
//
// LEGACY_MODELS (worker/lib/model-registry.js) and the class parameter
// documents (docs/models/classes/*/params.draft.json) are the only places a
// model's identity is declared. Everything else that names a model — cards,
// the #523 browser inventory, scale remaps — must resolve to one of them.
// This module adds no register: it reads the existing sources and reports
// where they disagree. Pure functions; no I/O, no D1.
//
// Rules (docs/models/inventory-reconciliation.md):
//   R1  every card names family@version declared by exactly one source;
//   R2  every live legacy family has a card at cards/legacy/<family>.md;
//   R3  a legacy card states the registry quantity and scale;
//   R4  a browser model reference resolves to a declared family;
//   R5  a scale remap that is not marked unregistered is authorised by a
//       registry parameter document: a pillar-weighted 0–100 composite
//       mapped onto exactly that family's params.scale;
//   R6  the server source the remap names applies the same base and span;
//   R7  no unsupported transform: a remap between two scales that no
//       registered family declares is refused (scaleMapAllowed).
// Open findings that need an owner or research decision are counted in
// `open` (pinned by test/model-inventory.mjs) rather than failed.

export const MODEL_INVENTORY_VERSION = '1.0.0';

const REF_RE = /^([a-z0-9][a-z0-9-]*)(?:@([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

/** "family@version" → { family_id, version|null }, or null if not a reference. */
export function parseModelRef(s) {
  if (s == null || String(s).trim() === 'none') return null;
  const m = REF_RE.exec(String(s).trim());
  return m ? { family_id: m[1], version: m[2] ?? null } : null;
}

/** First line "# Model card: <label> · <family>@<version>" → identity, or null. */
export function cardIdentity(md) {
  const first = String(md ?? '').split('\n', 1)[0];
  const m = /^# Model card: (.+?) · ([a-z0-9][a-z0-9-]*)@([0-9A-Za-z][0-9A-Za-z.-]*)\s*$/.exec(first);
  if (!m) return null;
  return { label: m[1].replace(/\s*\(.*\)\s*$/, '').trim(), family_id: m[2], version: m[3] };
}

function sectionBody(md, heading) {
  const lines = String(md).split('\n');
  const i = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (i < 0) return null;
  const out = [];
  for (let j = i + 1; j < lines.length && !/^## /.test(lines[j]); j++) out.push(lines[j]);
  return out.join('\n').trim();
}

/**
 * Declared families from the two identity sources. A family declared by both,
 * or twice with different versions in one, is a problem (one registry).
 */
export function declaredFamilies({ legacyModels = [], classParams = [], matrices = [] }) {
  const map = new Map();
  const problems = [];
  const add = (row) => {
    const prev = map.get(row.family_id);
    if (prev) { problems.push(`family_declared_twice:${row.family_id} (${prev.source}, ${row.source})`); return; }
    map.set(row.family_id, row);
  };
  for (const m of legacyModels) {
    add({
      family_id: m.family.family_id, version: m.version, source: 'LEGACY_MODELS', class_label: m.class_label,
      quantity: m.params?.quantity ?? m.family.quantity ?? null, scale: m.params?.scale ?? null,
      direction: m.params?.direction ?? null, horizon: m.params?.horizon ?? null,
      subject_types: m.subject_types, state: m.target_state, params: m.params, legacy: true,
    });
  }
  for (const { path, doc } of classParams) {
    add({
      family_id: doc.family_id, version: doc.version, source: path, class_label: doc.class_label,
      quantity: doc.quantity ?? null, scale: doc.scale ?? null, direction: doc.direction ?? null,
      horizon: doc.horizon ?? null, subject_types: doc.subject_types ?? null, state: 'draft', params: doc, legacy: false,
    });
  }
  for (const { path, doc } of matrices) {
    const ref = parseModelRef(doc.version);
    if (!ref?.version) { problems.push(`matrix_version_unparsed:${path}`); continue; }
    add({ family_id: ref.family_id, version: ref.version, source: path, class_label: null, quantity: null, scale: null,
      direction: null, horizon: null, subject_types: null, state: 'draft', params: null, legacy: false });
  }
  return { families: map, problems };
}

/**
 * R5/R7: a remap { from, to } is allowed only as a registered family's own
 * transformation — a pillar-weighted 0–100 composite onto params.scale.
 * Returns null when allowed, else a reason code.
 */
export function scaleMapAllowed(map, ref, families) {
  if (!ref) return 'scale_map_model_unnamed';
  const f = families.get(ref.family_id);
  if (!f) return 'scale_map_model_unknown';
  if (ref.version && ref.version !== f.version) return 'scale_map_model_version_mismatch';
  if (f.state === 'retired') return 'scale_map_model_retired';
  const s = f.scale;
  if (!s || !Number.isFinite(s.min) || !Number.isFinite(s.max)) return 'scale_map_target_scale_undeclared';
  if (!f.params?.pillar_weights) return 'scale_map_source_not_a_weighted_composite';
  const [f0, f1] = map.from, [t0, t1] = map.to;
  if (f0 !== 0 || f1 !== 100) return 'scale_map_source_scale_unsupported';
  if (t0 !== s.min || t1 !== s.max) return 'scale_map_target_scale_mismatch';
  return null;
}

/** R6: the server source applies `base + (x / 100) * span` with the registry's numbers. */
export function serverRemapProblems(sourceText, family) {
  const s = family?.scale;
  if (!s) return ['server_remap_scale_undeclared'];
  const re = new RegExp(`\\b${s.min}\\s*\\+\\s*\\(\\s*[A-Za-z_$][\\w$.]*\\s*\\/\\s*100\\s*\\)\\s*\\*\\s*${s.max - s.min}\\b`);
  return re.test(String(sourceText ?? '')) ? [] : [`server_remap_absent:${s.min}+x/100*${s.max - s.min}`];
}

const isRefLike = (v) => typeof v === 'string' && !!parseModelRef(v);

/**
 * Reconcile every source. `cards` are { path, md }; `sources` maps a file
 * path to its text (for R6). Returns { problems, open, rows }.
 */
export function reconcile({ legacyModels, classParams, matrices = [], classTracks = [], cards, browser, sources = {} }) {
  const { families, problems } = declaredFamilies({ legacyModels, classParams, matrices });
  const open = { draft_identity_incomplete: [], retired_model_in_browser: [], unregistered_scale_maps: [], unregistered_composites: [], card_family_undeclared: [] };
  const trackLabels = new Set(classTracks.map((t) => t.class_label));
  const cardsByFamily = new Map();

  // R1, R3
  for (const { path, md } of cards) {
    const id = cardIdentity(md);
    if (!id) { problems.push(`card_identity_unparsed:${path}`); continue; }
    const f = families.get(id.family_id);
    if (!f) { open.card_family_undeclared.push(`${path} (${id.family_id}@${id.version})`); continue; }
    if (id.version !== f.version) problems.push(`card_version_mismatch:${path} card ${id.version}, ${f.source} ${f.version}`);
    if (f.class_label && !f.legacy && id.label !== f.class_label) problems.push(`card_class_mismatch:${path} card ${id.label}, params ${f.class_label}`);
    if (!f.legacy && f.class_label && trackLabels.size && !trackLabels.has(f.class_label)) problems.push(`class_not_a_track:${f.family_id} ${f.class_label}`);
    (cardsByFamily.get(id.family_id) || cardsByFamily.set(id.family_id, []).get(id.family_id)).push(path);
    if (f.legacy) {
      const q = sectionBody(md, 'Question and quantity') || '';
      if (!q.includes(`\`${f.quantity}\``)) problems.push(`card_quantity_mismatch:${path} expects \`${f.quantity}\``);
      if (f.scale && !new RegExp(`${f.scale.min}\\s*(?:to|–|-)\\s*${f.scale.max}`).test(q)) problems.push(`card_scale_unstated:${path} expects ${f.scale.min}–${f.scale.max}`);
    }
  }

  // R2
  for (const f of families.values()) {
    if (f.legacy && f.state === 'active') {
      const want = `docs/models/cards/legacy/${f.family_id}.md`;
      if (!(cardsByFamily.get(f.family_id) || []).includes(want)) problems.push(`live_family_without_card:${f.family_id} (${want})`);
    }
    if (!f.legacy && f.params && ['quantity', 'direction', 'horizon'].some((k) => f[k] == null)) open.draft_identity_incomplete.push(f.family_id);
  }

  // R4
  const refs = [];
  for (const s of browser.scorers || []) refs.push([s.site, s.model]);
  for (const [file, t] of Object.entries(browser.shared_tables || {})) refs.push([file, t.model]);
  for (const [where, model] of refs) {
    if (model === 'none' || model == null) continue;
    if (!isRefLike(model)) {
      if (!/not in effect/.test(model)) problems.push(`browser_model_unresolvable:${where} "${model}"`);
      continue;
    }
    const ref = parseModelRef(model);
    const f = families.get(ref.family_id);
    if (!f) { problems.push(`browser_model_unknown:${where} ${model}`); continue; }
    if (ref.version && ref.version !== f.version) problems.push(`browser_model_version_mismatch:${where} ${model}, registry ${f.version}`);
    if (f.state === 'retired') open.retired_model_in_browser.push(`${where} → ${model}`);
  }

  // R5, R6, R7
  for (const m of browser.scale_maps || []) {
    if (m.state === 'unregistered') { open.unregistered_scale_maps.push(m.site); continue; }
    const ref = parseModelRef(m.model);
    for (const map of m.maps || []) {
      const why = scaleMapAllowed(map, ref, families);
      if (why) problems.push(`${why}:${m.site} ${map.from.join('-')}>${map.to.join('-')}`);
    }
    const f = ref && families.get(ref.family_id);
    if (f && m.server_source) {
      if (!(m.server_source in sources)) problems.push(`server_source_unread:${m.server_source}`);
      else for (const p of serverRemapProblems(sources[m.server_source], f)) problems.push(`${p}:${m.server_source}`);
    } else if (f) problems.push(`server_source_unnamed:${m.site}`);
  }
  for (const c of browser.composites || []) if (c.state === 'unregistered') open.unregistered_composites.push(c.site);

  const rows = [...families.values()].map((f) => ({
    family_id: f.family_id, version: f.version, source: f.source, class_label: f.class_label, quantity: f.quantity,
    scale: f.scale ? `${f.scale.min}–${f.scale.max}` : null, direction: f.direction, horizon: f.horizon,
    state: f.state, cards: cardsByFamily.get(f.family_id) || [],
  })).sort((a, b) => a.family_id.localeCompare(b.family_id));
  return { problems, open, rows };
}
