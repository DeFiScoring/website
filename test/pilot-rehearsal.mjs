// The joined pipeline rehearsal (#788, #789, #793; pilot #712). Offline, synthetic.
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/pilot-rehearsal.mjs
import { readFileSync } from 'node:fs';
import * as PR from '../scripts/validation/pilot-rehearsal.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}  →  ${JSON.stringify(detail)?.slice(0, 500)}`); } };

const rec = await PR.record();
for (const s of rec.steps) check(`rehearsal: ${s.id}`, s.ok, s);
check('rehearsal: all twelve steps ran', rec.steps.length === 12 && rec.ok);
check('rehearsal: the committed record is what this revision produces', readFileSync(new URL(`../${PR.RECORD_PATH}`, import.meta.url), 'utf8') === JSON.stringify(rec, null, 2) + '\n');
check('rehearsal: the record says it is synthetic, local and undeployed, and lists what it did not measure', rec.mode === 'synthetic_local' && rec.network_calls === 0 && rec.deployed === false && rec.not_measured.length === 5);
check('rehearsal: only permitted read methods were used, and no proof', Object.keys(rec.counts.rpc_by_method).every((m) => ['eth_chainId', 'eth_getBlockByNumber', 'eth_getLogs'].includes(m)));
check('rehearsal: retries and the dead letter show in the delivery count', rec.counts.queue_deliveries > rec.counts.queue_messages);

const hole = await PR.rehearse({ drop: 1105 });
check('rehearsal: a block the source leaves out stops the run; nothing after it is released', hole.ok === false && hole.steps[0].reason === 'unresolved_gap' && hole.steps.length === 1, hole.steps);
const deep = await PR.rehearse({ plan: { ...PR.PLAN, ancestor: 1270 } });
check('rehearsal: a fork below finality is a conflict and fails the rehearsal', deep.ok === false && deep.steps.find((s) => s.id === 'fork_classified').kind === 'finalized_conflict' && deep.steps.at(-1).id === 'fork_classified', deep.steps.at(-1));

for (const [w, calls] of [[1, 5], [10, 1.4], [100, 1.04]]) {
  // One header per block, plus per window: the paged-log check (two or three headers) and one log page.
  const u = await PR.forwardUse({ window: w });
  check(`cost: windows of ${w} take ${calls} calls per block`, Math.abs(u.rpc_calls_per_block - calls) < 0.06, u);
}
check('cost: the gateway has no price, so every monthly figure is a lower bound that names it', rec.cost.by_window.every((c) => c.lower_bound && c.unpriced.join() === 'rpc_calls'));
check('cost: usage follows from the counts and the written assumptions', rec.cost.by_window[1].usage.r2_class_a === '21600' && rec.cost.by_window[1].usage.d1_rows_written === '108000');
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
