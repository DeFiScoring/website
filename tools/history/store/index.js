/* Chain History store (#1879). Nothing imports it yet, and it opens nothing by
 * itself: database, bucket, queues, journal and clock are handed in.
 * See docs/data-contracts/chain-history-store.md.
 */
import { createCore } from "./core.js";
import { createConsumer } from "./consumer.js";
import { createGenerations } from "./generations.js";

export { BUDGETS, CRASH_AT, Crash, Refused, STAGE } from "./core.js";
export { createReader } from "./reader.js";
export { runBackfill } from "./backfill.js";
export { independentDigest } from "./segment.js";

export function createHistoryStore(options) {
  const core = createCore(options);
  return { core, ...pick(core, ["start", "acquire", "renew", "ingest", "recover"]), ...createConsumer(core), ...createGenerations(core) };
}
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
