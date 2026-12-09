// Network guard for test processes (#199). Load with
//   node --import ./test/lib/no-network.mjs test/<suite>.mjs
// and any attempt to reach a non-loopback host fails the call with the
// credential-free request identity in the message.
//
// Two layers:
//   1. globalThis.fetch is replaced by a fail-closed function. Suites that
//      install their own stub simply overwrite it; a forgotten stub lands here.
//   2. net.Socket#connect refuses non-loopback hosts, which also catches
//      a suite that saved and called the original fetch, or any other client.
//
// Wiring this into test/run.mjs is a shared-file change proposed on #200; until
// then suites and CI steps opt in with --import.
import net from "node:net";
import { requestIdentity, identityKey } from "../../worker/lib/request-identity.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export class NetworkDisabledError extends Error {
  constructor(what) {
    super(`network disabled in tests: ${what}`);
    this.name = "NetworkDisabledError";
  }
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}

function guardedFetch(input, init) {
  const url = typeof input === "string" || input instanceof URL ? String(input) : input && input.url;
  const method = (init && init.method) || (input && input.method) || "GET";
  if (LOOPBACK.has(hostOf(url))) return realFetch(input, init);
  let key;
  try { key = identityKey(requestIdentity({ url, method, body: typeof init?.body === "string" ? init.body : null })); }
  catch { key = "unparseable request"; }
  return Promise.reject(new NetworkDisabledError(key));
}

const realFetch = globalThis.fetch;
globalThis.fetch = guardedFetch;

const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const a = args[0];
  const opts = Array.isArray(a) ? a[0] : (a && typeof a === "object" ? a : { port: a, host: typeof args[1] === "string" ? args[1] : undefined });
  if (opts && opts.path) return origConnect.apply(this, args); // unix socket
  const host = (opts && opts.host) || "localhost";
  if (!LOOPBACK.has(host)) {
    const err = new NetworkDisabledError(`socket ${host}:${opts && opts.port}`);
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return origConnect.apply(this, args);
};

export const NETWORK_GUARD_INSTALLED = true;
