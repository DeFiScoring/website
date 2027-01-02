// The Chain History Worker (#1875), as far as the design needs it: it proves
// that the config bundles, and it refuses everything. The API (#1881), the
// payer ledger (#1882) and the ingestion (#1879) are not here.
//
// No public route reaches it. Even with HISTORY_DISPATCH "on" it only says
// whether its bindings are its own, and then that nothing is built.
import { observeEffective } from "../../../worker/lib/chain/control-plane.js";
import { identityOf } from "../lib/manifest.js";
import manifest from "../infra/manifest.v1.json" with { type: "json" };

const TYPE = { d1: "d1", r2: "r2", queue: "queue_producer", service: "service" };
const MARKED = new Set(["d1", "r2"]);   // the others cannot carry an identity

/** Why this Worker may not dispatch a read. Empty only when every check passed. */
export async function refusals(env, m = manifest) {
  const name = env.HISTORY_ENVIRONMENT;
  if (!m.environments.includes(name)) return ["environment_unknown"];
  const out = env.HISTORY_DISPATCH === "on" ? [] : ["dispatch_off"];
  if (m.hold !== false) out.push("infrastructure_hold");
  const typed = m.bindings.filter((b) => TYPE[b.type]);
  const desired = { bindings: typed.map((b) => ({ name: b.name, type: TYPE[b.type], ref: identityOf(b, name) })) };
  const seen = await observeEffective(env, { desired, deployment: { environment: name } });
  for (const b of typed) {
    const have = seen.manifest.bindings.find((x) => x.name === b.name);
    if (!have) out.push("missing_binding:" + b.name);
    else if (have.type !== TYPE[b.type]) out.push("wrong_binding_type:" + b.name);
    else if (MARKED.has(b.type) && seen.identity_unverified.includes(b.name)) out.push("identity_unverified:" + b.name);
    else if (have.ref !== identityOf(b, name)) out.push("other_environment:" + b.name);
  }
  for (const b of m.bindings.filter((x) => x.type === "durable_object")) {
    if (typeof env[b.name]?.idFromName !== "function") out.push("missing_binding:" + b.name);
  }
  return out;
}

const refuse = (reasons) => Response.json({ ok: false, error: { code: "unavailable", reasons } }, { status: 503, headers: { "cache-control": "no-store" } });

export default {
  async fetch(_request, env) {
    const reasons = await refusals(env);
    return refuse(reasons.length ? reasons : ["not_built"]);
  },
  // Messages are references. One that cannot be worked on is tried again and
  // then goes to the dead-letter queue, never acknowledged as done.
  async queue(batch) { batch.retryAll(); },
};

class NotBuilt {
  fetch() { return refuse(["not_built"]); }
}
/** One object per payer (#1882). */
export class HistoryPayer extends NotBuilt {}
/** One object per chain: sessions, leases, fencing and pools (#1879, #1881). */
export class HistoryChain extends NotBuilt {}
