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
 *   node scripts/validation/ui-release-gate.mjs --write   regenerate docs/validation/ui-release-gate.json and ui-evidence.md
 *
 * The seed is generated from docs/design/issue-713/pass3/Coverage3.dc.html on
 * this revision (#905 holds the design-side register). Design status and
 * frames come from there. The owner of a row is the issue that delivers it
 * (coverage.json). Capability and flag come from the route registry, or from
 * ISSUE_CAPABILITY for a check with no route of its own. Implementation, test
 * and release fields start empty, because no reviewer has recorded one.
 * Widths and failures come from the emulated route sweep.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

export const GATE_VERSION = 'ui-release-gate/1';
export const MAP_PATH = 'docs/validation/ui-release-gate.json';
export const COVERAGE_SOURCE = 'docs/design/issue-713/pass3/Coverage3.dc.html';
export const SUPPLEMENTARY_PATHS = ['docs/design/analysis-studio/ui-gate.json'];
/** What the code does for each check: a lead for a reviewer. It never sets a stage. */
export const EVIDENCE_PATH = 'docs/validation/ui-evidence.json';
export const EVIDENCE_PAGE = 'docs/validation/ui-evidence.md';
export const EVIDENCE_STATES = { built: 'Built', partly: 'Partly built', not_built: 'Not built', person_run: 'Run by people' };
export const REGISTER_SOURCES = {
  coverage: 'docs/design/issue-713/coverage.json',
  registry: 'docs/validation/route-coverage/routes.json',
  sweep: 'docs/validation/route-coverage/sweep.json',
  mobile: 'docs/validation/route-coverage/mobile-report.json',
};
/** Release wave of each design issue, in the route registry's words. A routed check takes its route's wave instead. */
export const ISSUE_CAPABILITY = {
  717: 'public', 718: 'member', 719: 'member', 720: 'pro', 721: 'member', 722: 'public', 723: 'advisor', 724: 'report', 725: 'billing',
  726: 'developer', 727: 'developer', 728: 'public', 729: 'wallet', 730: 'pro', 731: 'advisor', 732: 'advisor', 733: 'pro', 734: 'advisor',
  735: 'member', 736: 'billing', 737: 'developer', 738: 'ai', 739: 'admin', 740: 'admin', 741: 'public', 742: 'internal',
};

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
    const [roleCell, surfaceCell, phone, desktop, back, recovery, status, test] = tds;
    const [role, entry] = strip(roleCell).split(' | ');
    seen.set(m[1], {
      id: m[1], role: role ?? null,
      route: entry && entry.startsWith('/') ? entry : null,
      entry: entry && !entry.startsWith('/') ? entry : null,
      surface: strip(surfaceCell).split(' | ')[0],
      design_status: strip(status), design_test: strip(test),
      frames: { phone: frames(phone), desktop: frames(desktop) },
      back_path: strip(back), recovery: strip(recovery),
    });
  }
  return [...seen.values()];
}

/** Owner, capability and flag of every check, by id. An unknown issue or route stays null, so the gate fails on it. */
export function ownership({ coverage, registry } = {}) {
  const routes = new Map((registry?.routes ?? []).map((r) => [r.route, r]));
  return new Map((coverage?.entries ?? []).map((e) => {
    const route = String(e.entry ?? '').startsWith('/') ? routes.get(e.entry.split(' · ')[0]) : null;
    return [e.id, { owner: ISSUE_CAPABILITY[e.issue] ? `#${e.issue}` : null, capability: route?.workflow ?? ISSUE_CAPABILITY[e.issue] ?? null, flag: route?.flag ?? null }];
  }));
}

/**
 * Where the coverage board and docs/design/issue-713/coverage.json disagree about a check, or a check
 * lacks a frame, a way back, a recovery case or a recorded result. Empty means the two lists agree row by row.
 */
export function coverageProblems(rows, coverage) {
  const listed = new Map((coverage?.entries ?? []).map((e) => [e.id, e]));
  const out = [];
  for (const r of rows) {
    const e = listed.get(r.id);
    listed.delete(r.id);
    if (!e) { out.push({ code: 'not_in_coverage_list', id: r.id }); continue; }
    if (e.status !== r.design_status || e.test !== r.design_test) out.push({ code: 'status_differs', id: r.id });
    if (!e.phone?.length || !e.desktop?.length || e.unresolved?.length) out.push({ code: 'frame_missing', id: r.id });
    if (!nonEmpty(r.back_path)) out.push({ code: 'back_path_missing', id: r.id });
    if (!nonEmpty(r.recovery)) out.push({ code: 'recovery_missing', id: r.id });
    if (!nonEmpty(r.design_test)) out.push({ code: 'result_missing', id: r.id });
  }
  for (const id of listed.keys()) out.push({ code: 'not_on_the_board', id });
  return out;
}

/** Seed rows: design status from the coverage page, ownership from the registers; nothing else observed. */
export function seedMap(html, sources = {}) {
  const owned = ownership(sources);
  // The board abbreviates frame names; the coverage list resolves each one to a page.
  const listed = new Map((sources.coverage?.entries ?? []).map((e) => [e.id, { frames: { phone: e.phone, desktop: e.desktop } }]));
  const rows = parseCoverage(html).map((p) => ({
    ...p,
    capability: null, owner: null, flag: null, plan: null, sample_data: null,
    ...owned.get(p.id),
    ...listed.get(p.id),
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
    note: 'Seeded from the design coverage page. An owner is the issue that delivers the check, not a person. Implementation, test, reviewer and release fields are empty because no reviewer has recorded one. Supplementary UI tickets are added as rows when a surface is introduced.',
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

/* What a sweep finding means. S2 stops some people from using the page, S3 makes it harder. */
const PROBES = [
  { id: 'overflow', severity: 'S2', text: 'The page scrolls sideways', fails: (r) => r.overflow },
  { id: 'script-error', severity: 'S2', text: 'A script error is thrown', fails: (r) => r.errors?.length > 0 },
  { id: 'loading', severity: 'S2', text: 'A loading message never resolves', fails: (r) => r.loading?.length > 0 && r.route !== '/dashboard/states-gallery/' },
  { id: 'unnamed-control', severity: 'S2', text: 'A control has no accessible name', fails: (r) => r.unnamed?.length > 0 || r.unlabelled?.length > 0 },
  { id: 'chart-alternative', severity: 'S2', text: 'A chart has no text alternative', fails: (r) => r.charts?.length > 0 },
  { id: 'contrast', severity: 'S3', text: 'Text contrast is below WCAG AA', fails: (r) => r.lowContrastCount > 0 },
  { id: 'main', severity: 'S3', text: 'The page has no main landmark', fails: (r) => !r.main },
  { id: 'h1', severity: 'S3', text: 'The page does not have exactly one main heading', fails: (r) => r.h1?.length !== 1 },
  { id: 'skip-link', severity: 'S3', text: 'The first Tab stop is not a skip link', fails: (r) => !r.skip },
];
export const SWEEP_SHOTS = 'docs/validation/route-coverage/failures';

/** One failure per route and probe, reproducible from the sweep. Its owner is the route's first issue in the registry. */
export function sweepFailures(sweep, registry) {
  const routes = new Map((registry?.routes ?? []).map((r) => [r.route, r]));
  const out = new Map();
  for (const r of sweep?.results ?? []) for (const probe of PROBES) {
    if (!probe.fails(r)) continue;
    const id = `${probe.id}:${r.route}`;
    if (!out.has(id)) {
      const issue = routes.get(r.route)?.tickets?.map((t) => /^#\d+/.exec(t)?.[0]).find(Boolean) ?? null;
      out.set(id, {
        id, route: r.route, severity: probe.severity, finding: probe.text, owner: issue ?? '#833',
        fixture: `route-coverage-sweep.cjs, stubbed API, persona ${r.persona}, width ${r.viewport}`,
        artifact: { kind: 'screenshot', path: `${SWEEP_SHOTS}/${r.shot}` },
        retest: `ONLY='^${r.route}$' node scripts/validation/route-coverage-sweep.cjs`, seen: [],
      });
    }
    out.get(id).seen.push(`${r.persona}@${r.viewport}`);
  }
  return [...out.values()].sort((a, b) => (a.severity + a.id).localeCompare(b.severity + b.id));
}

/** The device matrix on this revision: emulated widths from the sweep, report checks from test/pro-mobile-report.cjs, everything else unrun. */
export function seedDevices(sweep = null, mobile = null) {
  const unrun = (why) => ({ result: 'unrun', why });
  const swept = (w) => {
    const rows = (sweep?.results ?? []).filter((r) => r.viewport === String(w));
    if (!rows.length) return unrun('not in the emulated sweep');
    const bad = [...new Set(rows.filter((r) => PROBES.some((p) => p.severity === 'S2' && p.fails(r))).map((r) => r.route))];
    return { result: bad.length ? 'fail' : 'pass', evidence_kind: 'emulated_browser', loads: rows.length, routes_with_s2_findings: bad };
  };
  const report = (c) => {
    const r = mobile?.checks?.[c];
    if (!r || !(r.assertions > 0)) return unrun('not in the emulated report run');
    const on = { evidence_kind: 'emulated_browser', route: c === 'no_pricing_overflow' ? mobile.pricing_route : mobile.route, widths: mobile.widths, retest: mobile.retest };
    if (r.failed_widths.length) return { result: 'fail', ...on, failed_widths: r.failed_widths };
    return r.not_covered ? { ...unrun(r.not_covered), ...on } : { result: 'pass', ...on };
  };
  return {
    viewports: Object.fromEntries(VIEWPORTS.map((w) => [w, swept(w)])),
    checks: {
      ios_safari: unrun('no real device available'),
      android_chrome: unrun('no real device available'),
      keyboard_only: unrun('the sweep walks the first 15 Tab stops of every route in emulation; no full keyboard journey is recorded'),
      text_zoom: unrun('no live candidate'),
      reduced_motion: unrun('no live candidate'),
      interruption: unrun('no live candidate'),
      screen_reader: unrun('manual pass not run'),
    },
    mobile_report: Object.fromEntries(MOBILE_REPORT_CHECKS.map((c) => [c, report(c)])),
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
    release: 'blocked: no row is implemented or tested',
  };
}

const LOCAL_IMPORT = /["'](\.{1,2}\/[^"']+\.(?:mjs|cjs|js))["']/g;

/** Broken links in ui-evidence.json: a missing row, file or suite, or a check the suite does not contain. */
export function evidenceProblems(evidence, manifest, read = (p) => readFileSync(p, 'utf8'), exists = existsSync) {
  const out = [], suites = new Map(manifest.entries.map((e) => [e.id, e])), ids = evidence.entries.map((r) => r.id);
  const p = (id, code, what = null) => out.push({ id, code, what });
  for (const id of EXPECTED_IDS) if (ids.filter((x) => x === id).length !== 1) p(id, 'not_listed_once');
  for (const id of ids) if (!EXPECTED_IDS.includes(id)) p(id, 'unregistered_id');
  for (const r of evidence.entries) {
    if (!Object.hasOwn(EVIDENCE_STATES, r.state)) p(r.id, 'unknown_state', r.state);
    const some = r.state === 'built' || r.state === 'partly';
    if (some !== r.code.length > 0 || (!some && r.suites.length)) p(r.id, 'code_does_not_fit_state');
    if (r.state !== 'built' && !nonEmpty(r.missing)) p(r.id, 'missing_not_said');
    const absent = [...r.code.filter((f) => !exists(f)), ...r.suites.map((s) => s.id).filter((s) => !suites.has(s))];
    if (absent.length && !r.pending_pr) p(r.id, 'link_broken', absent);
    for (const f of r.code) if (/^(prototype|docs\/design|docs\/validation|test|scripts)\//.test(f)) p(r.id, 'not_product_code', f);
    for (const s of r.suites) {
      const file = suites.get(s.id)?.file;
      if (!file) continue;
      const src = read(file), all = [src, ...[...src.matchAll(LOCAL_IMPORT)].map((m) => normalize(join(dirname(file), m[1]))).filter((f) => exists(f)).map((f) => read(f))];
      if (!nonEmpty(s.checks) || s.checks.length < 12 || !all.some((t) => t.includes(s.checks))) p(r.id, 'check_not_in_suite', s.id);
    }
  }
  return out;
}

/** Counts for the summary. A suite counts as run only when CI runs it. */
export function evidenceCounts(evidence, manifest) {
  const lane = new Map(manifest.entries.map((e) => [e.id, e.lane])), n = (f) => evidence.entries.filter(f).length;
  const here = (r) => !r.pending_pr;
  return {
    ...Object.fromEntries(Object.keys(EVIDENCE_STATES).map((s) => [s, n((r) => here(r) && r.state === s)])),
    in_open_pull_request: n((r) => r.pending_pr),
    with_a_suite_ci_runs: n((r) => here(r) && r.suites.some((s) => lane.has(s.id) && lane.get(s.id) !== 'deferred')),
  };
}

/** The readable page. */
export function evidencePage(evidence, map, manifest) {
  const rows = new Map(map.rows.map((r) => [r.id, r])), lane = new Map(manifest.entries.map((e) => [e.id, e.lane])), c = evidenceCounts(evidence, manifest);
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|');
  const owners = [...new Set(evidence.entries.map((r) => rows.get(r.id).owner))].sort();
  const suite = (s) => `\`${s.id}\`${lane.has(s.id) && lane.get(s.id) !== 'deferred' ? '' : ' (not run by CI)'}`;
  return `# Design checks and the code behind them (#713, #833)

Generated by \`node scripts/validation/ui-release-gate.mjs --write\` from [\`ui-evidence.json\`](ui-evidence.json). Do not edit.

**This is a lead for a reviewer, not a review.** It was read from the source on 2026-12-25. No row counts as implemented, tested or released until a named reviewer role records it in [\`ui-release-gate.json\`](ui-release-gate.json).

| State | Checks |
|---|---|
${Object.entries(EVIDENCE_STATES).map(([k, t]) => `| ${t} | ${c[k]} |`).join('\n')}
| In an open pull request | ${c.in_open_pull_request} |

${c.with_a_suite_ci_runs} checks have at least one suite that CI runs.

${owners.map((o) => `## ${o}

| Check | Surface | State | Where | Tests | Still missing |
|---|---|---|---|---|---|
${evidence.entries.filter((r) => rows.get(r.id).owner === o).map((r) => `| ${r.id} | ${cell(rows.get(r.id).surface)} | ${EVIDENCE_STATES[r.state]}${r.pending_pr ? `, in ${r.pending_pr}` : ''} | ${r.route ? `\`${cell(r.route)}\`` : ''}${r.flag ? ` (off: \`${r.flag}\`)` : ''} | ${[...new Set(r.suites.map(suite))].join(', ')} | ${cell(r.missing)} |`).join('\n')}`).join('\n\n')}
`;
}

/** The whole committed file, built from the design page, the registers and the sweep. */
export function buildGate(read = (p) => readFileSync(p, 'utf8')) {
  const [coverage, registry, sweep, mobile] = Object.values(REGISTER_SOURCES).map((p) => JSON.parse(read(p)));
  const map = addSupplementary(seedMap(read(COVERAGE_SOURCE), { coverage, registry }), SUPPLEMENTARY_PATHS.map((p) => JSON.parse(read(p))));
  const unreconciled = coverageProblems(parseCoverage(read(COVERAGE_SOURCE)), coverage);
  const devices = seedDevices(sweep, mobile);
  const failures = sweepFailures(sweep, registry);
  const evidence = JSON.parse(read(EVIDENCE_PATH)), of = new Map(evidence.entries.map((r) => [r.id, r]));
  for (const r of map.rows) {
    const e = of.get(r.id);
    r.evidence = e ? { state: e.state, route: e.route, flag: e.flag, code: e.code, suites: [...new Set(e.suites.map((s) => s.id))], missing: e.missing, pending_pr: e.pending_pr ?? null } : null;
  }
  return { ...map, devices, failures, summary: { ...summary(map, devices), evidence: evidenceCounts(evidence, JSON.parse(read('test/manifest.json'))), failures: failures.length, incomplete_failures: failureProblems(failures).length, unreconciled: unreconciled.length } };
}

function main(argv) {
  const gate = buildGate();
  if (argv.includes('--write')) {
    writeFileSync(MAP_PATH, JSON.stringify(gate, null, 2) + '\n');
    const json = (p) => JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(EVIDENCE_PAGE, evidencePage(json(EVIDENCE_PATH), gate, json('test/manifest.json')));
  }
  console.log(JSON.stringify(gate.summary, null, 2));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
