/* Decision V2 (#833): gate delivery on UI coverage for every role.
 *
 * A prototype can satisfy a design brief while a real route, permission state
 * or recovery action is still missing. This module keeps a machine-readable
 * map of U001–U203 (and any supplementary UI ticket linked from #713) with
 * route, flag, role, plan, sample data, frames, implementation PR, test and
 * reviewer, and checks it.
 *
 * Stages are separate: design-complete, implemented, tested, released. A
 * static mockup never counts as end-to-end evidence. An unresolved row blocks
 * the release of its own capability (wave) and nothing else.
 *
 *   node scripts/validation/ui-release-gate.mjs           check the seed map and print the summary
 *   node scripts/validation/ui-release-gate.mjs --write   regenerate docs/validation/ui-release-gate.json
 *
 * The seed is generated from docs/design/issue-713/pass3/Coverage3.dc.html on
 * this revision (#905 holds the design-side register). Design status and
 * frames come from there; every implementation, test and release field starts
 * empty, because none has been observed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const GATE_VERSION = 'ui-release-gate/1';
export const MAP_PATH = 'docs/validation/ui-release-gate.json';
export const COVERAGE_SOURCE = 'docs/design/issue-713/pass3/Coverage3.dc.html';
export const SUPPLEMENTARY_PATHS = ['docs/design/analysis-studio/ui-gate.json'];

export const EXPECTED_IDS = Array.from({ length: 203 }, (_, i) => 'U' + String(i + 1).padStart(3, '0'));
export const ROLES = ['pro_owner', 'borrower', 'advisor', 'reviewer', 'restricted_client', 'partner', 'publisher', 'operator', 'signed_out_visitor'];
export const STAGES = ['design_complete', 'implemented', 'tested', 'released'];
export const VIEWPORTS = [320, 360, 375, 390, 430, 768, 1440];
export const DEVICE_CHECKS = ['ios_safari', 'android_chrome', 'keyboard_only', 'text_zoom', 'reduced_motion', 'interruption', 'screen_reader'];
/** The mobile Pro report checks named in #833. */
export const MOBILE_REPORT_CHECKS = [
  'preview_in_first_view', 'no_pricing_overflow', 'correct_client_and_cutoff', 'one_handed_stress',
  'canceled_export', 'inaccessible_draft', 'stale_source', 'evidence_correction',
];
export const SEVERITIES = ['S1', 'S2', 'S3', 'S4'];
const NOT_E2E = new Set(['static_mockup', 'prototype', 'design_frame']);
const RESULTS = ['pass', 'fail', 'unrun'];

const nonEmpty = (s) => typeof s === 'string' && s.trim().length > 0;

/** Problems with one row. */
export function rowProblems(r) {
  const out = [];
  const p = (code, extra = {}) => out.push({ code, id: r.id, ...extra });
  if (nonEmpty(r.route) && !nonEmpty(r.owner)) p('route_without_owner', { route: r.route });
  if (r.primary_action && r.primary_action.visible === false) p('hidden_primary_action');
  if (r.stages?.implemented) {
    const covered = new Set(r.covered_states ?? []);
    const uncovered = (r.required_states ?? []).filter((s) => !covered.has(s));
    if (uncovered.length) p('uncovered_implementation_state', { states: uncovered });
    if (!nonEmpty(r.impl_pr)) p('implemented_without_pr');
  }
  if (r.stages?.tested) {
    if (!r.stages.implemented) p('tested_before_implemented');
    if (!r.test || NOT_E2E.has(r.test.kind)) p('static_mockup_as_e2e', { kind: r.test?.kind ?? null });
    if (!nonEmpty(r.reviewer)) p('tested_without_reviewer');
  }
  if (r.stages?.released && !r.stages.tested) p('released_before_tested');
  for (const e of r.exclusions ?? []) if (!nonEmpty(e.reviewed_by) || e.reviewed_by === e.proposed_by) p('unreviewed_exclusion', { exclusion: e.what ?? null });
  return out;
}

/** Map-level problems: duplicate and missing IDs, then every row. */
export function mapProblems(map) {
  const ids = map.rows.map((r) => r.id);
  const expected = [...EXPECTED_IDS, ...(map.supplementary ?? []).map((s) => s.id)];
  const out = [];
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) out.push({ code: 'duplicate_id', ids: [...new Set(dup)] });
  const missing = expected.filter((x) => !ids.includes(x));
  if (missing.length) out.push({ code: 'missing_id', ids: missing });
  const unknown = ids.filter((x) => !expected.includes(x));
  if (unknown.length) out.push({ code: 'unregistered_id', ids: unknown });
  for (const r of map.rows) out.push(...rowProblems(r));
  return out;
}

/** Counts per stage; a row's stages never imply each other. */
export function stageCounts(map) {
  return Object.fromEntries(STAGES.map((s) => [s, map.rows.filter((r) => r.stages?.[s] === true).length]));
}

/**
 * Release decision for one capability (wave). Every row in the wave must be
 * tested, reviewed and free of problems; the device matrix must be recorded.
 * Rows of other capabilities do not affect the result.
 */
export function releaseGate(map, capability, devices) {
  const rows = map.rows.filter((r) => r.capability === capability);
  if (!rows.length) return { capability, decision: 'blocked', reasons: ['no_rows_for_capability'] };
  const blockers = [];
  for (const r of rows) {
    const probs = rowProblems(r);
    if (probs.length) blockers.push({ id: r.id, reasons: probs.map((x) => x.code) });
    else if (!r.stages?.tested) blockers.push({ id: r.id, reasons: ['not_tested'] });
  }
  const dev = deviceMatrix(devices);
  const reasons = [];
  if (blockers.length) reasons.push('unresolved_rows');
  if (dev.problems.length) reasons.push('device_matrix_incomplete');
  if (dev.failed.length) reasons.push('device_failures');
  return { capability, decision: reasons.length ? 'blocked' : 'eligible', reasons, blockers, unrun: dev.unrun };
}

/**
 * The device matrix: every viewport × check is recorded as pass, fail or
 * unrun. An unrecorded cell is a problem; unrun cells are listed, never hidden.
 */
export function deviceMatrix(devices = {}) {
  const problems = []; const unrun = []; const failed = [];
  for (const w of VIEWPORTS) {
    const r = devices.viewports?.[w];
    if (!r || !RESULTS.includes(r.result)) problems.push({ code: 'viewport_not_recorded', width: w });
    else if (r.result === 'unrun') unrun.push(`viewport:${w}`);
    else if (r.result === 'fail') failed.push(`viewport:${w}`);
  }
  for (const c of DEVICE_CHECKS) {
    const r = devices.checks?.[c];
    if (!r || !RESULTS.includes(r.result)) problems.push({ code: 'check_not_recorded', check: c });
    else if (r.result === 'unrun') unrun.push(c);
    else if (r.result === 'fail') failed.push(c);
    if (r && r.result === 'pass' && NOT_E2E.has(r.evidence_kind)) problems.push({ code: 'static_mockup_as_e2e', check: c });
  }
  for (const c of MOBILE_REPORT_CHECKS) {
    const r = devices.mobile_report?.[c];
    if (!r || !RESULTS.includes(r.result)) problems.push({ code: 'mobile_report_check_not_recorded', check: c });
    else if (r.result === 'unrun') unrun.push(`mobile_report:${c}`);
    else if (r.result === 'fail') failed.push(`mobile_report:${c}`);
  }
  return { problems, unrun, failed };
}

/** Failure register entries: reproducible, owned and with a retest. */
export function failureProblems(failures = []) {
  const out = [];
  for (const f of failures) {
    const missing = ['fixture', 'route', 'owner', 'retest'].filter((k) => !nonEmpty(f[k]));
    if (!SEVERITIES.includes(f.severity)) missing.push('severity');
    if (!f.artifact || !['screenshot', 'recording'].includes(f.artifact.kind) || !nonEmpty(f.artifact.path)) missing.push('artifact');
    if (missing.length) out.push({ code: 'incomplete_failure', id: f.id ?? null, missing });
  }
  return out;
}

/* ----------------------------- seed map ----------------------------- */

/* Plain text from a table cell. Tags are removed until none remain, then the
 * three entities the page uses are decoded in one pass (so `&amp;quot;` stays
 * `&quot;`). The result is stored as JSON text and never rendered as HTML. */
const ENTITIES = { '&quot;': '"', '&amp;': '&', '&#39;': "'" };
const strip = (x) => {
  let s = x.replace(/<br>/g, ' | ');
  for (let prev = null; prev !== s;) { prev = s; s = s.replace(/<[^>]*>/g, ''); }
  return s.replace(/[<>]/g, '').replace(/&(?:quot|amp|#39);/g, (m) => ENTITIES[m]).trim();
};
const frames = (cell) => [...cell.matchAll(/href="([^"]+)\.dc\.html"/g)].map((m) => m[1]);

/** Parse the U-rows of the design coverage page (8-cell rows only). */
export function parseCoverage(html) {
  const seen = new Map();
  for (const m of html.matchAll(/<tr><th scope="row"><div>(U\d{3})<\/div><\/th>(.*?)<\/tr>/gs)) {
    const tds = [...m[2].matchAll(/<td>(.*?)<\/td>/gs)].map((x) => x[1]);
    if (tds.length !== 8 || seen.has(m[1])) continue;
    const [roleCell, surfaceCell, phone, desktop, , , status, test] = tds;
    const [role, entry] = strip(roleCell).split(' | ');
    seen.set(m[1], {
      id: m[1], role: role ?? null,
      route: entry && entry.startsWith('/') ? entry : null,
      entry: entry && !entry.startsWith('/') ? entry : null,
      surface: strip(surfaceCell).split(' | ')[0],
      design_status: strip(status), design_test: strip(test),
      frames: { phone: frames(phone), desktop: frames(desktop) },
    });
  }
  return [...seen.values()];
}

/** Seed rows: design status from the coverage page; nothing else observed. */
export function seedMap(html) {
  const parsed = parseCoverage(html);
  const rows = parsed.map((p) => ({
    ...p,
    capability: null, owner: null, flag: null, plan: null, sample_data: null,
    impl_pr: null, test: null, reviewer: null,
    stages: {
      design_complete: p.design_status.startsWith('Designed · phone and desktop'),
      implemented: false, tested: false, released: false,
    },
    required_states: [], covered_states: [], exclusions: [],
    primary_action: { visible: null },
  }));
  return {
    version: GATE_VERSION, issue: 833, source: COVERAGE_SOURCE,
    supplementary: [],
    note: 'Seeded from the design coverage page. Implementation, test, reviewer and release fields are empty because none has been observed. Supplementary UI tickets are added as rows when a surface is introduced.',
    rows,
  };
}

export function addSupplementary(map, rows) {
  return {
    ...map,
    supplementary: [...map.supplementary, ...rows.map(({ id, issue }) => ({ id, issue }))],
    rows: [...map.rows, ...rows],
  };
}

/** The device matrix on this revision: emulated widths only, everything else unrun. */
export function seedDevices() {
  const unrun = (why) => ({ result: 'unrun', why });
  return {
    viewports: Object.fromEntries(VIEWPORTS.map((w) => [w, unrun('no live candidate route under test; prototype emulation is not end-to-end evidence')])),
    checks: {
      ios_safari: unrun('no real device available'),
      android_chrome: unrun('no real device available'),
      keyboard_only: unrun('prototype keyboard checks exist (scripts/validation/risk-pro-browser.mjs) but no live candidate'),
      text_zoom: unrun('no live candidate'),
      reduced_motion: unrun('no live candidate'),
      interruption: unrun('no live candidate'),
      screen_reader: unrun('manual pass not run'),
    },
    mobile_report: Object.fromEntries(MOBILE_REPORT_CHECKS.map((c) => [c, unrun('Pro report route not served (S03, /api/v2/reports)')])),
  };
}

export function summary(map, devices) {
  const probs = mapProblems(map);
  const byCode = {};
  for (const p of probs) byCode[p.code] = (byCode[p.code] ?? 0) + 1;
  const dev = deviceMatrix(devices);
  return {
    rows: map.rows.length, stages: stageCounts(map), problems: byCode,
    routes_without_owner: probs.filter((p) => p.code === 'route_without_owner').length,
    unassigned_capability: map.rows.filter((r) => !r.capability).length,
    device_unrun: dev.unrun.length, device_problems: dev.problems.length,
    release: 'blocked: the seed contains no implemented and tested capability',
  };
}

function main(argv) {
  const map = addSupplementary(seedMap(readFileSync(COVERAGE_SOURCE, 'utf8')),
    SUPPLEMENTARY_PATHS.map((path) => JSON.parse(readFileSync(path, 'utf8'))));
  const devices = seedDevices();
  const sum = summary(map, devices);
  if (argv.includes('--write')) writeFileSync(MAP_PATH, JSON.stringify({ ...map, devices, failures: [], summary: sum }, null, 2) + '\n');
  console.log(JSON.stringify(sum, null, 2));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
