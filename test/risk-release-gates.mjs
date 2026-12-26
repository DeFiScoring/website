// Decisions V1–V3 (#832, #833, #834): pilot decision record, UI release gate
// and per-product release matrix, over synthetic records.
import { readFileSync, existsSync } from 'node:fs';
import * as V1 from '../scripts/validation/pilot-decision.mjs';
import * as NQ from '../scripts/validation/network-qualification.mjs';
import * as V2 from '../scripts/validation/ui-release-gate.mjs';
import * as V3 from '../scripts/validation/release-matrix.mjs';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)?.slice(0, 400)));
}
const clone = (x) => JSON.parse(JSON.stringify(x));
const codes = (ps) => ps.map((p) => p.code);

/* ---------------- per-network qualification record (#785) ---------------- */
{
  const at = (r, slug) => r.networks.find((n) => n.slug === slug);
  const input = NQ.load(), rec = NQ.build(input);
  const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  check('network qualification: the committed record and page match their inputs', Object.entries(NQ.files(rec)).every(([p, t]) => existsSync(new URL('../' + p, import.meta.url)) && read(p) === t));
  check('network qualification: the same 25 networks as the pilot packet, none admitted, 24 blocked',
    rec.networks.map((n) => n.network).join() === V1.NETWORKS.join() && rec.summary.admitted === 0 && rec.summary.blocked === 24 && NQ.problems(rec).length === 0, [rec.summary, NQ.problems(rec)]);
  check('network qualification: Ethereum has fixture evidence only, with every live column at 0',
    at(rec, 'ethereum').evidence.kind === 'fixture' && at(rec, 'ethereum').live_methods.test === 0 && at(rec, 'ethereum').live_methods.mainnet === 0 && rec.summary.live_evidence === 0, at(rec, 'ethereum'));
  check('network qualification: a non-EVM network has no adapter and no registry row, even with a numeric id',
    ['aptos', 'xrp-ledger', 'solana'].every((x) => at(rec, x).adapter === null && at(rec, x).registry_chain === null && at(rec, x).missing.includes('adapter')));
  check('network qualification: Ethereum still needs its finality policy row, the other 24 an approved policy', rec.networks.every((n) => n.missing.includes(n.slug === 'ethereum' ? 'finality_policy_row' : 'approved_finality_policy')));
  check('network qualification: a finality approval without a date does not count', (() => { const i = clone(input); delete i.admission.production[0].finality.approved_on; return at(NQ.build(i), 'ethereum').missing.includes('approved_finality_policy'); })());
  check('network qualification: a dated refusal, another date or a rule for another network is not a finality approval', [{ effect: 'withholds' }, { effect: null }, { decided_on: '2026-12-22' }, { decided_on: null }, { networks: ['base'] }, { networks: undefined }].every((over) => {
    const i = clone(input); Object.assign(i.packet.decisions.find((d) => d.id === 'D07-finality-policy'), over);
    return at(NQ.build(i), 'ethereum').missing.includes('approved_finality_policy');
  }) && at(rec, 'ethereum').missing.includes('finality_policy_row'));
  check('network qualification: an approval written on a network the owner did not name does not count', (() => { const i = clone(input); Object.assign(i.admission.production.find((n) => n.slug === 'base').finality, { approved_by: 'role:owner', approved_on: '2026-12-23' }); return at(NQ.build(i), 'base').missing.includes('approved_finality_policy'); })());
  check('network qualification: a decision without a reviewer or a date still needs one', ['reviewer', 'reviewed_on'].every((k) => { const i = clone(input); i.admission.production[0][k] = null; return at(NQ.build(i), 'ethereum').missing.includes('reviewer'); }));
  const edit = (slug, patch) => { const i = clone(input); Object.assign(i.admission.production.find((n) => n.slug === slug), patch); return codes(NQ.problems(NQ.build(i))); };
  check('network qualification: admitting a network without its evidence is a problem', edit('ethereum', { decision: 'admitted' }).includes('admitted_with_missing_evidence'));
  check('network qualification: a blocked network with any source is a problem', edit('base', { effective_source: 'fixture' }).includes('blocked_network_with_source') && edit('base', { effective_source: 'rpc' }).includes('live_source_without_admission'));
  check('network qualification: a value marked unverified is never shown as recorded', (() => { const i = clone(input); i.admission.production[0].genesis.status = 'unverified'; const n = at(NQ.build(i), 'ethereum'); return n.identity.genesis.value === null && n.missing.includes('genesis_or_equivalent'); })());
  check('network qualification: a dropped network is a problem', (() => { const i = clone(input); i.admission.production.pop(); return codes(NQ.problems(NQ.build(i))).includes('not_25_networks'); })());
}

/* ------------------------------ #832 V1 ------------------------------ */
// Synthetic admission table in #884's shape: 25 production rows + 2 test scopes.
const admission = {
  issue: 785, revision: 'synthetic',
  production: V1.NETWORKS.map((n, i) => ({
    network: n, slug: n.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    decision: i === 0 ? 'candidate-only' : 'excluded', effective_source: 'fixture',
    reopen_condition: `Reopen ${n} when a bounded supported source passes C2 and C3 with a reviewer.`,
    reviewer: null, reviewed_on: null,
  })),
  test_namespaces: [
    { slug: 'sepolia', network: 'Sepolia', namespace: 'test', purpose: 'test reads' },
    { slug: 'fixture-chain', network: 'Fixture chain', namespace: 'fixture', purpose: 'offline' },
  ],
};
const seed = V1.seedRecord(admission);
const seedChk = V1.checkRecord(seed);
check('V1: the table has all 25 networks in #712 order plus two separate test scopes',
  seed.networks.rows.length === 25 && seed.networks.rows.map((r) => r.network).join() === V1.NETWORKS.join() && seed.networks.test_scopes.length === 2);
check('V1: the seed record is structurally valid and unsigned → not_yet_decidable', seedChk.ok && seedChk.outcome.status === 'not_yet_decidable', seedChk.problems);
check('V1: every unsupported network has a reopen condition and no live route',
  seed.networks.rows.every((r) => r.decision === 'admitted' || (r.reopen_condition && !r.live_route)));
{
  const a = clone(admission); a.production[3].effective_source = 'cloudflare_ethereum_gateway';
  check('V1: a live route on a non-admitted network is refused', codes(V1.networkProblems(V1.networkTable(a))).includes('live_route_without_admission'));
  const b = clone(admission); b.production[7].reopen_condition = '';
  check('V1: a missing reopen condition is refused', codes(V1.networkProblems(V1.networkTable(b))).includes('missing_reopen_condition'));
  const c = clone(admission); c.production.pop();
  check('V1: a missing network is refused', V1.networkProblems(V1.networkTable(c)).some((p) => p.code === 'missing_network' && p.networks.includes('XRP Ledger')));
  const d = clone(admission); d.production.push(clone(d.production[1]));
  check('V1: a duplicate network is refused', codes(V1.networkProblems(V1.networkTable(d))).includes('duplicate_network'));
  const e = clone(admission); e.test_namespaces[0].namespace = 'production';
  check('V1: a test scope mixed into production is refused', codes(V1.networkProblems(V1.networkTable(e))).includes('test_scope_mixed_with_production'));
  const f = clone(admission); f.production[2].evidence_basis = 'bridge_event';
  check('V1: a bridge event never counts as destination-chain coverage', codes(V1.networkProblems(V1.networkTable(f))).includes('bridge_event_as_coverage'));
  const g = clone(admission); g.production[0].decision = 'admitted';
  check('V1: an admission without reviewer and date is refused', codes(V1.networkProblems(V1.networkTable(g))).includes('admission_without_reviewer'));
}
check('V1: the eight #712 lines are present with reviewer, revision, evidence, status, blocker and reassess date fields',
  seed.lines.length === 8 && seed.lines.every((l) => ['reviewer', 'revision', 'evidence', 'status', 'blocker', 'reassess_on'].every((k) => k in l)));
check('V1: a line without a reviewer is a gap, not hidden', seedChk.gaps.filter((g) => g.code === 'no_accountable_reviewer').length === 8);
{
  const r = clone(seed); r.lines[0].status = 'blocked'; r.lines[0].blocker = null;
  check('V1: a blocked line must name its blocker', codes(V1.checkRecord(r).problems).includes('blocked_without_blocker'));
  const r2 = clone(seed); r2.lines[3].status = 'measured'; r2.lines[3].revision = 'abc';
  check('V1: a synthetic line cannot be reported as measured', codes(V1.checkRecord(r2).problems).includes('synthetic_reported_as_measured'));
  const r3 = clone(seed); r3.lines.splice(5, 1);
  check('V1: a missing acceptance line is refused', V1.checkRecord(r3).problems.some((p) => p.code === 'missing_line' && p.line === 'A6'));
}
check('V1: the owner direction is narrow, is not a signature and does not decide the record', seed.owner_direction.direction === 'narrow' && seed.signature === null && !seed.authorizes.spending && !seed.authorizes.launch
  && V1.decide({ ...clone(seed), owner_direction: { direction: 'go' } }).status === 'not_yet_decidable');
const sign = (decision) => ({ signer: 'Reviewer R', role: 'independent reviewer', signed_on: '2026-12-17', decision, scope: 'Ethereum fixtures', reevaluation_trigger: '#884 merged', stop_condition: 'any C2 gate blocked' });
{
  const r = clone(seed); r.signature = sign('go');
  const o = V1.decide(r);
  check('V1: a signed go with blocked and fixture-only lines is refused and stays not_yet_decidable',
    o.status === 'not_yet_decidable' && codes(o.problems).includes('go_without_evidence'), o);
  const s = clone(seed); s.signature = sign('stop');
  const so = V1.decide(s);
  check('V1: a blocker report is a valid input to a signed stop', so.status === 'stop' && so.blocker_supports_no_go && so.problems.length === 0, so);
  const n = clone(seed); n.signature = sign('narrow');
  check('V1: a signed narrow decision is recorded', V1.decide(n).status === 'narrow');
  const ok = clone(seed); ok.signature = sign('go');
  ok.lines = ok.lines.map((l) => ({ ...l, status: 'measured', stage: 'licensed_shadow', revision: 'r1', blocker: null, reviewer: 'Line reviewer' }));
  ok.verification = Object.fromEntries(V1.VERIFICATION_ITEMS.map((k) => [k, { author: 'A', verified_by: 'B', result: 'pass' }]));
  const go = V1.decide(ok);
  check('V1: a go with measured lines and independent verification is recorded, and still authorizes no spending or launch',
    go.status === 'go' && go.authorizes.spending === false && go.authorizes.launch === false, go);
  const bad = clone(ok); bad.authorizes = { spending: true, launch: false };
  check('V1: a record that authorizes spending is invalid', codes(V1.decide(bad).problems).includes('decision_authorizes_spending_or_launch'));
  const self = clone(ok); self.verification.position = { author: 'A', verified_by: 'A', result: 'pass' };
  check('V1: self-verification is not independent and blocks a go', V1.decide(self).status === 'not_yet_decidable' && V1.verificationState(self.verification).position === 'not_independent');
  const unsig = clone(ok); unsig.signature.stop_condition = '';
  check('V1: a signature missing its stop condition leaves the record undecided', V1.decide(unsig).status === 'not_yet_decidable' && V1.decide(unsig).unsigned_fields.includes('stop_condition'));
}
check('V1: uninterrupted availability, independent finality and complete asset coverage stay unsupported without evidence',
  ['uninterrupted_availability', 'independent_finality', 'complete_asset_coverage'].every((c) => seed.unsupported_claims.includes(c)));
check('V1: a claim marked supported without evidence stays unsupported',
  V1.unsupportedClaims({ independent_finality: { supported: true, evidence: [] } }).includes('independent_finality'));
{
  const r = clone(seed); r.demand_thresholds = [];
  check('V1: demand thresholds are required even while studies are pending', codes(V1.checkRecord(r).problems).includes('missing_demand_thresholds'));
  const r2 = clone(seed); delete r2.test_log;
  check('V1: the test log is linked or explicitly marked missing', codes(V1.checkRecord(r2).problems).includes('evidence_neither_linked_nor_marked_missing'));
  const r3 = clone(seed); delete r3.evaluation.privacy;
  check('V1: every evaluation area (incl. privacy) is stated', V1.checkRecord(r3).problems.some((p) => p.code === 'missing_evaluation_area' && p.area === 'privacy'));
}
{
  const rec = JSON.parse(readFileSync(V1.RECORD_PATH, 'utf8'));
  const fresh = V1.seedRecord(existsSync(V1.ADMISSION_PATH) ? JSON.parse(readFileSync(V1.ADMISSION_PATH, 'utf8')) : null);
  const { check: _c, ...stored } = rec;
  check('V1: the committed record matches the generator and is not_yet_decidable',
    JSON.stringify(stored) === JSON.stringify(fresh) && rec.check.outcome === 'not_yet_decidable' && rec.check.ok === true);
}

/* ------------------------------ #833 V2 ------------------------------ */
const html = readFileSync(V2.COVERAGE_SOURCE, 'utf8');
const map = V2.seedMap(html);
{
  const cell = (t) => `<td><div>${t}</div></td>`;
  const row = '<tr><th scope="row"><div>U999</div></th>' + cell('Analyst<br><span>/x/</span>') + cell('Say &amp;quot;hi&amp;quot; <scr<script>ipt>alert(1)</script>') + cell('') + cell('') + cell('') + cell('') + cell('Gap') + cell('Untested') + '</tr>';
  const [p] = V2.parseCoverage(row);
  check('V2: cell text decodes entities once and keeps no tag or angle bracket', p.surface === 'Say &quot;hi&quot; iptalert(1)' && !/[<>]/.test(p.surface) && p.route === '/x/', p);
}
check('V2: the seed map has exactly U001–U203 with no duplicate or missing ID', map.rows.length === 203 && !V2.mapProblems(map).some((p) => ['duplicate_id', 'missing_id'].includes(p.code)));
check('V2: design-complete, implemented, tested and released are counted separately',
  JSON.stringify(V2.stageCounts(map)) === JSON.stringify({ design_complete: 199, implemented: 0, tested: 0, released: 0 }), V2.stageCounts(map));
check('V2: without the registers, the 33 routes are flagged as routes with no owner', V2.mapProblems(map).filter((p) => p.code === 'route_without_owner').length === 33);
const gate = V2.buildGate();
const registry = JSON.parse(readFileSync(V2.REGISTER_SOURCES.registry, 'utf8'));
{
  const coverage = JSON.parse(readFileSync(V2.REGISTER_SOURCES.coverage, 'utf8'));
  check('V2: every check has an owning issue and a capability, and none is a guess about a person', gate.summary.routes_without_owner === 0 && gate.summary.unassigned_capability === 0
    && gate.rows.every((r) => /^#\d+$/.test(r.owner)), gate.summary);
  const wave = new Map(registry.routes.map((r) => [r.route, r]));
  const routed = gate.rows.filter((r) => r.route), page = (r) => wave.get(r.route.split(' · ')[0]);   // "/admin/ · Health" is a tab of /admin/
  check('V2: a routed check takes its capability and flag from the route registry', routed.length === 33 && routed.every((r) => page(r)?.workflow === r.capability && (page(r).flag ?? null) === r.flag),
    routed.filter((r) => page(r)?.workflow !== r.capability).map((r) => r.id));
  const board = V2.parseCoverage(html), listed = gate.rows.filter((r) => /^U\d/.test(r.id));
  check('V2: the map and the coverage list agree on all 203 checks: frames that exist, a way back, a recovery case and a result', V2.coverageProblems(board, coverage).length === 0 && gate.summary.unreconciled === 0
    && listed.length === 203 && listed.every((r) => r.frames.phone.length && r.frames.desktop.length && r.back_path && r.recovery && r.design_test
      && [...r.frames.phone, ...r.frames.desktop].every((f) => existsSync(`docs/design/issue-713/${f}.dc.html`))), V2.coverageProblems(board, coverage).slice(0, 5));
  {
    const list = clone(coverage), rows = clone(board);
    list.entries[0].status = 'Gap'; list.entries[1].phone = []; list.entries.splice(2, 1); list.entries.push({ ...list.entries[5], id: 'U999' });
    rows.find((r) => r.id === list.entries[4].id).recovery = '';
    check('V2: a different status, no phone frame, a check on only one side and an empty recovery case are each named',
      V2.coverageProblems(rows, list).map((p) => p.code).sort().join() === 'frame_missing,not_in_coverage_list,not_on_the_board,recovery_missing,status_differs', V2.coverageProblems(rows, list));
  }
  const bad = clone(coverage); bad.entries[0].issue = 999;
  const owned = V2.ownership({ coverage: bad, registry }).get(bad.entries[0].id);
  check('V2: a check of an unregistered issue gets no owner', owned.owner === null, owned);
}
{
  const m = clone(map); m.rows.push(clone(m.rows[4]));
  check('V2: a duplicate ID fails', codes(V2.mapProblems(m)).includes('duplicate_id'));
  const m2 = clone(map); m2.rows = m2.rows.filter((r) => r.id !== 'U150');
  check('V2: a missing ID fails', V2.mapProblems(m2).some((p) => p.code === 'missing_id' && p.ids.includes('U150')));
  const m3 = clone(map); m3.supplementary = [{ id: 'X-901' }];
  check('V2: a supplementary ticket registered without a row fails', V2.mapProblems(m3).some((p) => p.code === 'missing_id' && p.ids.includes('X-901')));
}
// A synthetic, fully evidenced row for the rest of the checks.
const good = {
  id: 'U200', capability: 'pro_report', route: '/pro/reports/', owner: 'Team P', role: 'pro_owner', flag: 'pro_reports', plan: 'pro',
  sample_data: 'fixtures/two-wallet', impl_pr: '#000', reviewer: 'Reviewer R',
  test: { kind: 'browser_e2e', path: 'test/e2e/pro-report.cjs' },
  stages: { design_complete: true, implemented: true, tested: true, released: false },
  required_states: ['loading', 'empty', 'error', 'offline', 'recovery'], covered_states: ['loading', 'empty', 'error', 'offline', 'recovery'],
  exclusions: [], primary_action: { visible: true },
};
check('V2: a fully evidenced row has no problems', V2.rowProblems(good).length === 0, V2.rowProblems(good));
check('V2: a hidden primary action fails', codes(V2.rowProblems({ ...good, primary_action: { visible: false } })).includes('hidden_primary_action'));
check('V2: an uncovered implementation state fails', V2.rowProblems({ ...good, covered_states: ['loading', 'empty', 'error'] }).some((p) => p.code === 'uncovered_implementation_state' && p.states.join() === 'offline,recovery'));
check('V2: an unreviewed (or self-reviewed) exclusion fails',
  codes(V2.rowProblems({ ...good, exclusions: [{ what: 'print', proposed_by: 'A' }] })).includes('unreviewed_exclusion') &&
  codes(V2.rowProblems({ ...good, exclusions: [{ what: 'print', proposed_by: 'A', reviewed_by: 'A' }] })).includes('unreviewed_exclusion'));
check('V2: a static mockup never counts as end-to-end evidence', codes(V2.rowProblems({ ...good, test: { kind: 'static_mockup' } })).includes('static_mockup_as_e2e'));
check('V2: released before tested and tested before implemented both fail',
  codes(V2.rowProblems({ ...good, stages: { ...good.stages, tested: false, released: true } })).includes('released_before_tested') &&
  codes(V2.rowProblems({ ...good, stages: { ...good.stages, implemented: false } })).includes('tested_before_implemented'));
const devices = V2.seedDevices();   // no sweep: nothing was run
const dm = V2.deviceMatrix(devices);
check('V2: every viewport (320/360/375/390/430/768/1440), device check and mobile report check is recorded; unrun ones are listed',
  dm.problems.length === 0 && dm.unrun.length === V2.VIEWPORTS.length + V2.DEVICE_CHECKS.length + V2.MOBILE_REPORT_CHECKS.length && dm.unrun.includes('ios_safari') && dm.unrun.includes('viewport:320'));
{
  const d = clone(devices); delete d.checks.screen_reader; delete d.viewports[360];
  const r = V2.deviceMatrix(d);
  check('V2: an unrecorded device or width fails instead of passing silently', r.problems.some((p) => p.check === 'screen_reader') && r.problems.some((p) => p.width === 360));
  const d2 = clone(devices); d2.checks.keyboard_only = { result: 'pass', evidence_kind: 'static_mockup' };
  check('V2: a device pass backed by a static mockup fails', codes(V2.deviceMatrix(d2).problems).includes('static_mockup_as_e2e'));
}
{
  const allPass = {
    viewports: Object.fromEntries(V2.VIEWPORTS.map((w) => [w, { result: 'pass' }])),
    checks: Object.fromEntries(V2.DEVICE_CHECKS.map((c) => [c, { result: 'pass', evidence_kind: 'device_run' }])),
    mobile_report: Object.fromEntries(V2.MOBILE_REPORT_CHECKS.map((c) => [c, { result: 'pass' }])),
  };
  const other = { ...good, id: 'U201', capability: 'alerts', primary_action: { visible: false } };
  const m = { rows: [good, other] };
  const pro = V2.releaseGate(m, 'pro_report', allPass);
  const alerts = V2.releaseGate(m, 'alerts', allPass);
  check('V2: an unresolved row blocks its own capability only', pro.decision === 'eligible' && alerts.decision === 'blocked' && alerts.blockers[0].id === 'U201', { pro, alerts });
  const withUnrun = clone(allPass); withUnrun.checks.android_chrome = { result: 'unrun', why: 'no device' };
  const r = V2.releaseGate(m, 'pro_report', withUnrun);
  check('V2: unrun devices are reported with the release decision', r.unrun.includes('android_chrome'));
  check('V2: the seed blocks every capability (nothing implemented or assigned)', V2.releaseGate(map, 'pro_report', devices).decision === 'blocked');
}
check('V2: a failure entry needs fixture, route, screenshot or recording, severity, owner and retest',
  V2.failureProblems([{ id: 'F1', fixture: 'two-wallet', route: '/pro/', severity: 'S2', owner: 'Team P', retest: 'after #000', artifact: { kind: 'screenshot', path: 'shots/f1.png' } }]).length === 0 &&
  V2.failureProblems([{ id: 'F2', fixture: 'x', route: '/p/', severity: 'high', owner: '', retest: 'r', artifact: { kind: 'static_mockup', path: 'a' } }])[0].missing.join() === 'owner,severity,artifact');
{
  const rec = JSON.parse(readFileSync(V2.MAP_PATH, 'utf8'));
  const supplements = V2.SUPPLEMENTARY_PATHS.map((path) => JSON.parse(readFileSync(path, 'utf8')));
  const seeded = V2.addSupplementary(map, supplements);
  check('V2: the committed gate map matches the generator', JSON.stringify(rec) === JSON.stringify(gate));
  check('V2: all seven widths were swept in emulation; every report check ran, and the device checks stay unrun', V2.VIEWPORTS.every((w) => gate.devices.viewports[w].evidence_kind === 'emulated_browser')
    && V2.deviceMatrix(gate.devices).unrun.join() === V2.DEVICE_CHECKS.join(), V2.deviceMatrix(gate.devices));
  {
    const record = (o) => ({ route: '/r/', pricing_route: '/p/', widths: [320], retest: 'x', checks: { stale_source: { assertions: 2, failed_widths: [], ...o } } });
    const of = (o, k = 'stale_source') => V2.seedDevices(null, record(o)).mobile_report[k].result;
    check('V2: a report check passes only on a recorded run with no failed width; a failure, no assertion, a missing record or a part no page serves does not',
      of({}) === 'pass' && of({ failed_widths: [320] }) === 'fail' && of({ assertions: 0 }) === 'unrun' && of({}, 'canceled_export') === 'unrun' && of({ not_covered: 'x' }) === 'unrun'
      && of({ not_covered: 'x', failed_widths: [320] }) === 'fail' && V2.seedDevices().mobile_report.stale_source.result === 'unrun');
  }
  {
    const evidence = JSON.parse(readFileSync(V2.EVIDENCE_PATH, 'utf8')), manifest = JSON.parse(readFileSync('test/manifest.json', 'utf8'));
    // Another change may reword a check that is quoted here. That is a note for the next edit of the register, not a failure of that change.
    const all = V2.evidenceProblems(evidence, manifest), bad = all.filter((x) => x.code !== 'check_not_in_suite');
    for (const x of all.filter((y) => !bad.includes(y))) console.log(`NOTE  ${x.id}: ${x.what} no longer has the check that ui-evidence.json quotes`);
    check('V2: each of the 203 checks says what the code does; every file and suite exists', evidence.entries.length === 203 && !bad.length, bad);
    const broken = (id, change) => { const e = structuredClone(evidence); change(e.entries.find((r) => r.id === id), e); return V2.evidenceProblems(e, manifest).filter((x) => x.id === id).map((x) => x.code); };
    const row = evidence.entries.find((r) => r.state === 'partly' && r.suites.length && !r.pending_pr).id;
    check('V2: a missing file, an unknown suite, a check the suite lacks, an unsaid gap and a dropped row are each caught',
      broken(row, (r) => { r.code = ['assets/js/none.js']; }).includes('link_broken') && broken(row, (r) => { r.suites[0].id = 'none'; }).includes('link_broken')
      && broken(row, (r) => { r.suites[0].checks = 'words that no suite contains'; }).includes('check_not_in_suite') && broken(row, (r) => { r.missing = ''; }).includes('missing_not_said')
      && broken(row, (r, e) => { e.entries.splice(e.entries.indexOf(r), 1); }).includes('not_listed_once') && broken(row, (r) => { r.code = ['docs/design/tokens.md']; }).includes('not_product_code'));
    const reworded = (pending_pr) => broken(row, (r) => { r.suites[0].checks = 'words that no suite contains'; if (pending_pr) r.pending_pr = pending_pr; }).includes('check_not_in_suite');
    check('V2: a quoted check is looked up once its pull request is merged, not while it is open', reworded(null) && !reworded('#1'));
    check('V2: a link to code or a suite sets no stage', gate.rows.filter((r) => r.evidence?.state === 'built').every((r) => !r.stages.implemented && !r.stages.tested));
    {
      const odd = structuredClone(evidence); odd.entries.find((r) => r.missing).missing = String.raw`a|b \| c`;
      check('V2: a pipe or a backslash in a note cannot split a table cell', V2.evidencePage(odd, gate).includes(String.raw`a\|b \\\| c`));
    }
    check('V2: the evidence page matches the generator', readFileSync(V2.EVIDENCE_PAGE, 'utf8') === V2.evidencePage(evidence, gate));
  }
  check('V2: every recorded failure has fixture, route, severity, owner, retest and a committed screenshot', V2.failureProblems(gate.failures).length === 0
    && gate.failures.every((f) => existsSync(f.artifact.path)), gate.failures.filter((f) => !existsSync(f.artifact.path)).map((f) => f.artifact.path));
  check('V2: emulated widths do not make any capability releasable', [...new Set(gate.rows.map((r) => r.capability))].every((c) => V2.releaseGate(gate, c, gate.devices).decision === 'blocked'));
  const row = { route: '/x/', persona: 'anon', viewport: '320', shot: 'x.png', main: true, h1: ['X'], skip: true, overflow: true };
  const f = V2.sweepFailures({ results: [row, { ...row, viewport: '360' }] }, { routes: [{ route: '/x/', tickets: ['U001', '#719 P03'] }] });
  check('V2: a sweep finding becomes one failure per route, owned by the route\'s issue', f.length === 1 && f[0].severity === 'S2' && f[0].owner === '#719' && f[0].seen.join() === 'anon@320,anon@360', f);
  check('V2: …and fails that width', V2.seedDevices({ results: [row] }).viewports[320].result === 'fail' && V2.seedDevices({ results: [{ ...row, overflow: false }] }).viewports[320].result === 'pass');
  check('V2: supplemental fixture evidence is registered without marking it released or end-to-end tested',
    supplements.every((row) => !row.stages.implemented && !row.stages.tested && !row.stages.released)
    && !V2.mapProblems(seeded).some((problem) => ['missing_id', 'duplicate_id', 'unregistered_id'].includes(problem.code)));
}

/* ------------------------------ #834 V3 ------------------------------ */
const approved = (by = 'R2') => ({ state: 'approved', author: 'R1', approved_by: by, approved_on: '2026-12-17' });
const ops = { off_switch: 'flag pro_reports', rollback_target: 'release r0', correction_procedure: 'docs/corrections.md', measurement_window: '30 days' };
const cap = (id, cohort, extra = {}) => ({
  id, kind: 'product', cohort, gates: Object.fromEntries(V3.GATES.map((g) => [g, approved()])), operations: ops,
  signoff: { by: 'Owner', on: '2026-12-17', cohort }, released: false, ...extra,
});
const matrix = {
  capabilities: [
    cap('personal_pro_report', 'pro_personal'),
    cap('advisor_issue', 'pro_advisor'),
    { ...cap('class:lending', 'all'), kind: 'class', gates: Object.fromEntries([...V3.GATES, ...V3.CLASS_GATES].map((g) => [g, approved()])) },
    { ...cap('class:rwa', 'all'), kind: 'class' },
    { ...cap('class:lst', 'all'), kind: 'class', gates: Object.fromEntries([...V3.GATES, ...V3.CLASS_GATES].map((g) => [g, approved()])) },
  ],
};
const inputs = [
  { id: 'wallet_positions', mandatory: true, present: true },
  { id: 'licensed_price_feed', restricted: true, present: true },
  { id: 'oracle_prices', mandatory: true, present: true },
];
{
  const personal = V3.evaluateRequest(matrix, { product: 'personal_pro_report', cohort: 'pro_personal', inputs });
  const client = V3.evaluateRequest(matrix, { product: 'advisor_issue', cohort: 'pro_advisor', inputs });
  const partner = V3.evaluateRequest(matrix, { product: 'personal_pro_report', cohort: 'pro_personal', inputs, redistribution: 'partner' });
  check('V3 exercise 1: a personal report is permitted with the restricted input excluded',
    personal.decision === 'permitted' && personal.excluded.join() === 'licensed_price_feed' && !personal.included.includes('licensed_price_feed'), personal);
  check('V3 exercise 1: the same inputs stop a client issue', client.decision === 'stopped' && client.reasons.includes('restricted_inputs_in_issued_output'), client);
  check('V3 exercise 1: unsupported partner redistribution is stopped', partner.decision === 'stopped' && partner.reasons.includes('partner_redistribution_unsupported'), partner);
  const missing = V3.evaluateRequest(matrix, { product: 'personal_pro_report', cohort: 'pro_personal', inputs: inputs.map((i) => i.id === 'oracle_prices' ? { ...i, present: false } : i) });
  check('V3 exercise 2: missing mandatory evidence blocks the entire assessment (no partial report)',
    missing.decision === 'blocked' && missing.reasons.includes('missing_mandatory_evidence') && !('included' in missing), missing);
}
check('V3: a sign-off for another cohort does not carry over',
  V3.evaluateRequest(matrix, { product: 'personal_pro_report', cohort: 'pro_advisor', inputs }).decision === 'blocked' &&
  V3.capabilityState({ ...cap('x', 'pro_personal'), signoff: { by: 'Owner', on: '2026-12-17', cohort: 'institutional' } }).reasons.includes('no_signoff_for_cohort'));
check('V3: a self-approved gate is not independent', V3.capabilityState(cap('x', 'c', { gates: { ...cap('x', 'c').gates, data_rights: approved('R1') } })).reasons.includes('data_rights:not_independent'));
check('V3: untested, failed and withdrawn are distinct states, all disabled',
  V3.capabilityState(cap('a', 'c', { gates: { ...cap('a', 'c').gates, capacity: { state: 'untested' } } })).state === 'untested' &&
  V3.capabilityState(cap('b', 'c', { gates: { ...cap('b', 'c').gates, recovery: { state: 'failed' } } })).state === 'failed' &&
  V3.capabilityState(cap('c', 'c', { withdrawn: { reason: 'source licence lapsed' } })).state === 'withdrawn');
check('V3: a rejection keeps its reason', (() => { const s = V3.capabilityState(cap('r', 'c', { rejection: { reason: 'no repeat use', reopen_evidence: 'two teams in 3 of 4 weeks' } })); return s.state === 'rejected' && s.reasons[0] === 'no repeat use'; })());
check('V3: a missing off switch or rollback target keeps a capability unqualified', V3.capabilityState(cap('o', 'c', { operations: { ...ops, rollback_target: '' } })).reasons.includes('missing_rollback_target'));
check('V3: no external rating without class gates, model review and validation',
  codes(V3.checkChange(matrix, { preserves: ['M0', 'M1'], external_rating: 'class:rwa' }).problems).includes('external_rating_without_class_gates') &&
  V3.checkChange(matrix, { preserves: ['M0', 'M1'], external_rating: 'class:lending' }).ok);
check('V3: a planning-only change cannot start a trial, live activation, price change or purchase',
  V3.checkChange(matrix, { planning_only: true, preserves: ['M0', 'M1'], actions: ['trial', 'price_change', 'write_doc'] }).problems[0].actions.join() === 'trial,price_change');
check('V3: one reviewed class or integration per change, and M0/M1 preserved',
  codes(V3.checkChange(matrix, { preserves: ['M0', 'M1'], enable: ['class:lending', 'class:lst'] }).problems).includes('more_than_one_class_or_integration') &&
  codes(V3.checkChange(matrix, { preserves: ['M0'], enable: ['class:lending'] }).problems).includes('milestone_not_preserved') &&
  V3.checkChange(matrix, { preserves: ['M0', 'M1'], enable: ['class:lending'] }).ok);
{
  const ev = Object.fromEntries(V3.EXPANSION_EVIDENCE.map((k) => [k, { location: 'docs/validation/x.md' }]));
  ev.open_safety_or_method_concerns.count = 0; ev.support_burden = { measured: true, hours_per_review: 1.5 }; ev.negative_evidence = [{ what: 'team C stopped' }];
  const r = V3.expansionReview(ev);
  check('V3: broader expansion reviews repeat use, continuation, cost, transferability and concerns, keeping negative evidence', r.ready && r.negative_evidence_kept === 1, r);
  check('V3: dropping negative evidence or an unmeasured support burden blocks expansion',
    !V3.expansionReview({ ...ev, negative_evidence_dropped: true }).ready && !V3.expansionReview({ ...ev, support_burden: { measured: false } }).ready);
  check('V3: an open safety or methodology concern blocks expansion', !V3.expansionReview({ ...ev, open_safety_or_method_concerns: { location: 'x', count: 1 } }).ready);
}
{
  const s = V3.seedMatrix();
  check('V3: on this revision every product and class is untested and nothing can be enabled',
    s.capabilities.every((c) => V3.capabilityState(c).state === 'untested') &&
    !V3.checkChange(s, { preserves: ['M0', 'M1'], enable: ['personal_pro_report'] }).ok &&
    V3.PRODUCTS.every((p) => s.capabilities.some((c) => c.id === p)));
  const rec = JSON.parse(readFileSync(V3.MATRIX_PATH, 'utf8'));
  const { states, ...stored } = rec;
  check('V3: the committed release matrix matches the generator and every state is untested',
    JSON.stringify(stored) === JSON.stringify(s) && Object.values(states).every((x) => x === 'untested'));
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
