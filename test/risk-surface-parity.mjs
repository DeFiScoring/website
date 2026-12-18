// Distribution I6 (#807): one version across Pro file, API v2 and MCP after recovery (synthetic).
import * as S from '../worker/lib/risk/surface-parity.js';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)?.slice(0, 400)));
}
const st = S.createStore();
const vals = (f) => ({ health: { value: f('1.42') }, exposure_usd: { value: f('120000') }, debt_usd: { missing: 'debt_unread' } });
S.publish(st, { subject: 'w1', scenario: 'baseline', as_of: '2026-12-01T00:00Z', branch: 'b1', values: vals((x) => x) });
S.publish(st, { subject: 'w1', scenario: 'minus15', as_of: '2026-12-01T00:00Z', branch: 'b1', values: { health: { value: '1.21' }, exposure_usd: { value: '102000' }, debt_usd: { missing: 'debt_unread' } } });
const all = (opt) => S.SURFACES.map((s) => S.render(st, s, { client: 'c1', subject: 'w1', ...opt }));
for (const sc of ['baseline', 'minus15']) {
  const c = S.compare(all({ scenario: sc }));
  check(`${sc}: values and missing reasons agree on every surface`, c.discrepancy_count === 0, c);
}
check('the missing reason is carried, never a zero', S.readBack(S.render(st, 'mcp', { client: 'c1', subject: 'w1', scenario: 'baseline' })).fields.debt_usd.value === null);
const status = S.statusTool(st, { client: 'c1', subject: 'w1' });
check('the report-only status tool returns no contents', !JSON.stringify(status).includes('1.42') && !('values' in status) && status.versions === 2);
const tampered = all({ scenario: 'minus15' }); tampered[1].body.data.health.value = '1.22';
const tc = S.compare(tampered);
check('a single altered API value is detected', tc.discrepancy_count === 1 && tc.mismatches[0].field === 'health.value');
check('an unexplained mismatch is a no-go', S.goNoGo({ discrepancy_count: 1 }).decision === 'no_go');
check('no mismatch still needs explicit reviewer sign-off', S.goNoGo({ discrepancy_count: 0 }).decision === 'pending_signoff' && S.goNoGo({ discrepancy_count: 0, signoff: { reviewer: 'R2' } }).decision === 'go');

S.stall(st, 'w1', '2026-12-02T00:00Z');
const live = all({ scenario: 'baseline' });
check('after a source stall live values are suppressed on every surface', live.every((o) => Object.values(S.readBack(o).fields).every((f) => f.value === null && f.missing === 'source_stalled')));
const hist = all({ scenario: 'baseline', historical: true });
check('historical files stay readable and labelled with their as-of', hist.every((o) => S.readBack(o).label === 'historical as of 2026-12-01T00:00Z' && S.readBack(o).fields.health.value === '1.42') && S.compare(hist).discrepancy_count === 0);
st.stalled.delete('w1');

S.replaceBranch(st, { dropped: 'b1', at: '2026-12-03T00:00Z', recompute: (v) => ({ branch: 'b2', values: v.scenario === 'baseline' ? vals((x) => x === '1.42' ? '1.40' : x) : v.values }) });
const after = all({ scenario: 'baseline' });
check('a branch replacement retires the old answer on every surface', after.every((o) => S.readBack(o).fields.health.value === '1.40') && S.compare(after).discrepancy_count === 0);
check('the dated correction chain is preserved', st.corrections.length === 2 && st.corrections.every((c) => c.at === '2026-12-03T00:00Z' && c.reason === 'branch_replaced'));

const snap = S.snapshot(st);            // backup taken before the revocation
S.revoke(st, 'c2', '2026-12-04T00:00Z');
const restored = S.restore(snap, [...st.revoked]);
check('a revoked client stays denied after restore on every surface', S.SURFACES.every((s) => S.render(restored, s, { client: 'c2', subject: 'w1', scenario: 'baseline' }).denied));
check('the status tool is denied too, with no private content', JSON.stringify(S.statusTool(restored, { client: 'c2', subject: 'w1' })) === '{"denied":true}');
const naive = S.restore(snap, []);
check('control: a restore without the revocation log would wrongly re-admit the client', !S.render(naive, 'api_v2', { client: 'c2', subject: 'w1', scenario: 'baseline' }).denied);

{
  // #807 residual: compare against the version captured before the outage.
  const st2 = S.createStore();
  S.publish(st2, { subject: 'w1', scenario: 'baseline', as_of: '2026-12-01T00:00Z', branch: 'b1', values: { health: { value: 1.42 }, note: { value: 'a;missing=x' }, debt: { missing: 'debt_unread' } } });
  const early = S.snapshot(st2);
  S.replaceBranch(st2, { dropped: 'b1', at: '2026-12-03T00:00Z', recompute: () => ({ branch: 'b2', values: { health: { value: 1.4 }, note: { value: 'a;missing=x' }, debt: { missing: 'debt_unread' } } }) });
  const expected = S.expectedVersion(st2, 'w1', 'baseline');
  const r2 = S.restore(early, []);
  const outs = S.SURFACES.map((s) => S.render(r2, s, { client: 'c1', subject: 'w1', scenario: 'baseline' }));
  check('control: surfaces agree with each other on the stale restored version', S.compare(outs).discrepancy_count === 0);
  const cmp = S.compare(outs, { expected_version: expected });
  check('a restore that lost a correction is a mismatch against the expected version (#807 residual)', cmp.discrepancy_count === 3 && cmp.mismatches.every((x) => x.field === 'expected_version') && S.goNoGo({ discrepancy_count: cmp.discrepancy_count, signoff: { reviewer: 'r' } }).decision === 'no_go');
  const live = S.SURFACES.map((s) => S.render(st2, s, { client: 'c1', subject: 'w1', scenario: 'baseline' }));
  check('numbers keep their type and a value cannot forge the MCP delimiter (#807 residual)', S.compare(live, { expected_version: expected }).discrepancy_count === 0 && S.readBack(live[2]).fields.note.value === 'a;missing=x' && S.readBack(live[2]).fields.health.value === 1.4);
  check('an unavailable surface is a mismatch, not a crash (#807 residual)', S.compare([{ surface: 'pro_file', unavailable: true }, ...live.slice(1)]).mismatches.some((x) => x.field === 'unavailable'));
}

const m = S.metrics({ probes: [{ ok: true }, { ok: true }, { ok: false }, { ok: true }], fresh_checks: [{ fresh: true }, { fresh: false }], outage_start: '2026-12-02T00:00:00Z', recovered_at: '2026-12-02T00:20:00Z', last_durable_write: '2026-12-01T23:55:00Z' });
check('uptime, fresh availability, recovery time and data-loss window are separate', m.api_uptime === 0.75 && m.fresh_result_availability === 0.5 && m.recovery_time_s === 1200 && m.data_loss_window_s === 300 && !('score' in m));

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
