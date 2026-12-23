// Status of one wallet exposure scan (#124). Consumed by handleExposure and
// read by assets/js/risk-scanner.js. The rows carry each protocol's own status;
// this one says whether the scan itself saw every chain, so an outage is never
// read as "this wallet touched nothing".
import { STATUS } from "./data-status.js";

/**
 * @param {number[]} chainIds chains the scan asked for
 * @param {Record<string, string>} chainErrors failures by chain id
 * @param {string} asOf ISO time of the scan
 */
export function exposureScanStatus(chainIds, chainErrors, asOf) {
  const answered = chainIds.filter((id) => !(id in chainErrors)).length;
  const coverage = chainIds.length ? answered / chainIds.length : 0;
  if (!answered) return { status: STATUS.UNAVAILABLE, reason: "chain_scan_failed", as_of: null, source: null, coverage: 0 };
  if (answered < chainIds.length) return { status: STATUS.PARTIAL, reason: "chain_scan_incomplete", as_of: asOf, source: "etherscan", coverage };
  return { status: STATUS.OBSERVED, reason: null, as_of: asOf, source: "etherscan", coverage: 1 };
}
