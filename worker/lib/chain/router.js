// worker/lib/chain/router.js
// ----------------------------------------------------------------------------
// Capability router (#205). Picks the endpoint for a read from the registry
// (#204): only endpoints routable for the operation's capability — verified,
// identity-checked, traffic-bearing, not a simulator in production — in the
// registry's deterministic order, skipping endpoints a health source marks
// unhealthy (#209). It falls back on retryable errors only, and only to the
// next endpoint verified for the same capability. Every result carries the
// answering endpoint and the list of attempts.
//
// A wrong_network answer is never retried elsewhere as if it were transient:
// it is reported (onWrongNetwork) so the endpoint can be quarantined (#214),
// and the read continues on the next candidate.
// ----------------------------------------------------------------------------

import { candidates } from "../provider-registry.js";
import { OPERATIONS, RETRYABLE, capabilityFor } from "./interface.js";

/**
 * createRouter({ registry, adapters, profile, isHealthy, onWrongNetwork })
 *   registry  — { chains, providers, endpoints, capabilities } (loadRegistry)
 *   adapters  — { [endpointId]: adapter from defineAdapter }
 *   isHealthy — optional (endpointId) => boolean
 */
export function createRouter({ registry, adapters, profile = "production", isHealthy = () => true, onWrongNetwork = () => {} }) {
  return {
    /**
     * read(chainId, op, request, { need }) → envelope + { routing }
     *   routing.outcome: served_by_primary | served_by_fallback | no_eligible_endpoint | all_failed
     */
    async read(chainId, op, request = {}, { need = {} } = {}) {
      if (!OPERATIONS[op]) throw new TypeError("not a read operation: " + op);
      const cap = capabilityFor(op, request);
      const extra = request.archive ? ["archive"] : [];
      const needFor = { ...need, ...(request.archive && Number.isSafeInteger(request.block) ? { block: request.block } : {}) };
      const eligible = candidates(registry, chainId, [cap, ...extra], needFor, { profile })
        .filter((e) => adapters[e.id] && isHealthy(e.id));
      const attempts = [];
      if (!eligible.length) {
        return { ok: false, error: { code: "unavailable", detail: "no_eligible_endpoint" }, endpointId: null,
          routing: { outcome: "no_eligible_endpoint", capability: cap, attempts } };
      }
      let last = null;
      for (let i = 0; i < eligible.length; i++) {
        const e = eligible[i];
        const res = await adapters[e.id][op](request, {});
        attempts.push({ endpointId: e.id, ok: res.ok, code: res.ok ? null : res.error.code, attemptId: res.attemptId });
        if (res.ok) {
          return { ...res, routing: { outcome: i === 0 ? "served_by_primary" : "served_by_fallback", capability: cap, attempts } };
        }
        last = res;
        if (res.error.code === "wrong_network") { onWrongNetwork(e.id, res); continue; }
        if (!RETRYABLE.includes(res.error.code)) break;   // unsupported / malformed / range: not a transient fault
      }
      return { ...last, routing: { outcome: "all_failed", capability: cap, attempts } };
    },
  };
}
