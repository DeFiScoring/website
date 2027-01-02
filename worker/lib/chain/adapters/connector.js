// Outbound connector adapter (#213) over the typed read-only interface (#205).
//
// Reads go over the live connector session for this endpoint (protocol.js).
// No session → `unavailable` (no_session). The connector's envelope is
// untrusted input: its error code must be in the closed set and its detail a
// short token, otherwise it becomes `malformed`; values pass #205's shape and
// pinning checks in defineAdapter. Each served read is reported to
// `onObservation` with the endpoint and session that supplied it (lineage).
import { ChainError, ERROR_CODES, defineAdapter } from "../interface.js";

const TOKEN = /^[A-Za-z0-9_:=.\-]{1,64}$/;

/**
 * createConnectorAdapter({ endpointId, session, clock, onObservation })
 *   session        () => the current platform session for this endpoint, or null
 *   onObservation  ({ endpointId, sessionId, op, block, finality, at }) => void
 */
export function createConnectorAdapter({ endpointId, session, clock = () => Date.now(), onObservation = () => {} }) {
  if (typeof session !== "function") throw new TypeError("session accessor required");
  const ops = {};
  for (const op of ["identifyNetwork", "getHead", "getBlock", "getBlockTransactions", "getTransaction", "getReceipt", "callAt", "getBalanceAt", "getNonceAt", "getCodeAt", "getStorageAt", "getLogs"]) {
    ops[op] = async (request) => {
      const s = session();
      if (!s || s.state !== "serving") throw new ChainError("unavailable", s && s.state === "draining" ? "draining" : "no_session");
      const sessionId = s.sessionId;
      const env = await s.request(op, request);
      if (!env || typeof env !== "object") throw new ChainError("malformed", "envelope");
      if (!env.ok) {
        const code = env.error && env.error.code;
        const detail = env.error && env.error.detail;
        throw new ChainError(ERROR_CODES.includes(code) ? code : "malformed", typeof detail === "string" && TOKEN.test(detail) ? detail : "connector_error");
      }
      onObservation({ endpointId, sessionId, op, block: env.block || null, finality: env.finality || null, at: clock() });
      return { value: env.value, block: env.block, finality: env.finality };
    };
  }
  return defineAdapter({ id: endpointId, operations: ops, clock });
}
