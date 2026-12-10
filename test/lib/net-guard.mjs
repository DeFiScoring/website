// Network guard for the test runner (#199).
//
// test/run.mjs preloads this file with `--import`. Any socket to a host
// other than loopback, or to a local IPC path, fails with the request
// identity in the error. A suite that forgets a stub then fails instead of
// quietly reaching a live upstream and passing only because of today's
// market.
//
// To run one suite against the network on purpose (not in CI), set
// DEFI_TEST_ALLOW_NETWORK=1. DEFI_NET_GUARD=warn still refuses every
// connection but only reports, without failing. test/run.mjs uses it for
// the suites on its NET_GUARD_WARN list until they stub their reads.
import net from "node:net";
import { safeLocator } from "../../worker/lib/evidence.js";

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|::1|\[::1\]|::ffff:127(?:\.\d{1,3}){3})$/i;

// Every refused attempt, even one the worker code catches and turns into an
// "unavailable" result. The suite still fails at exit, because a caught
// error would otherwise let a forgotten stub pass.
export const blocked = [];

export class NetworkBlockedError extends Error {
  constructor(target) {
    super(`net-guard: outbound connection refused in tests: ${target}. Stub this request or add it to a replay dataset (test/lib/replay.mjs).`);
    this.name = "NetworkBlockedError";
    this.code = "E_NET_GUARD";
    this.target = target;
    blocked.push(target);
  }
}

function targetOf(args) {
  const a = args[0];
  // net.Socket#connect is called with a normalised array in some paths.
  const o = Array.isArray(a) ? a[0] : a;
  if (o && typeof o === "object") {
    if (o.path) return { local: true, label: `ipc:${o.path}` };
    return { local: LOOPBACK.test(String(o.host || "localhost")), label: `${o.host || "localhost"}:${o.port}` };
  }
  if (typeof a === "string" && isNaN(Number(a))) return { local: true, label: `ipc:${a}` };
  const host = typeof args[1] === "string" ? args[1] : "localhost";
  return { local: LOOPBACK.test(host), label: `${host}:${a}` };
}

let installed = false;
export function installNetGuard() {
  if (installed || process.env.DEFI_TEST_ALLOW_NETWORK === "1") return false;
  installed = true;
  const original = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const t = targetOf(args);
    if (!t.local) {
      const err = new NetworkBlockedError(t.label);
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return original.apply(this, args);
  };
  // fetch() is guarded one level up as well, so that the error names the
  // request identity (method, host, path, query; credentials removed). A
  // suite that saves `globalThis.fetch` before stubbing saves this one.
  const realFetch = globalThis.fetch;
  if (typeof realFetch === "function") {
    globalThis.fetch = async function guardedFetch(input, init) {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      let host = "";
      try { host = new URL(url).hostname; } catch { /* relative URL: let fetch raise */ }
      if (host && !LOOPBACK.test(host)) {
        throw new NetworkBlockedError(safeLocator(init?.method || input?.method || "GET", url));
      }
      return realFetch(input, init);
    };
  }
  process.on("exit", (code) => {
    if (!blocked.length) return;
    const uniq = [...new Set(blocked)];
    const warn = process.env.DEFI_NET_GUARD === "warn";
    process.stderr.write(`\nnet-guard: ${blocked.length} outbound attempt(s) refused; ` +
      (warn ? "warn mode, suite not failed (NET_GUARD_WARN in test/run.mjs)" : "this suite fails") + ":\n" +
      uniq.slice(0, 20).map((t) => `  - ${t}`).join("\n") + (uniq.length > 20 ? `\n  … ${uniq.length - 20} more` : "") + "\n");
    if (!warn && !code) process.exitCode = 1;
  });
  return true;
}

installNetGuard();
