// Host agent: keeps one connector session alive beside a private node (#1875).
//
// The protocol, the operation allowlist and the single local target stay in
// tools/connector/reference.mjs. This adds what a host that runs for months
// needs: which addresses are acceptable, when to dial again, which key to use
// during a rotation, a bound on local reads, and when to stop.
//
// It opens no connection itself: `dial` is supplied. Nothing in this
// repository supplies one that leaves the machine. Log lines hold codes only.
import { createReferenceConnector } from "../../connector/reference.mjs";
import { DEFAULT_LIMITS } from "../../../worker/lib/chain/connector/protocol.js";

export const CLOSE = Object.freeze({ REVOKED: 4003, WRONG_NETWORK: 4009 });
export const BACKOFF = Object.freeze({ firstMs: 1_000, maxMs: 60_000, settledMs: 60_000 });
export const HANDSHAKE_MS = 15_000;

const PRIVATE_V4 = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const isPrivate = (host) => host === "localhost" || host === "[::1]" || /^\[f[cd][0-9a-f]{2}:/.test(host) || (/^\d+(\.\d+){3}$/.test(host) && PRIVATE_V4.test(host));
const url = (text) => { try { return new URL(text); } catch { return null; } };

/** What is wrong with a host configuration. It names the field, never the value. */
export function configProblems(c) {
  const out = [], p = url(c?.platformUrl), n = url(c?.nodeUrl);
  if (!p || p.protocol !== "wss:") out.push("platform_url_not_wss");
  else if (p.username || p.password || p.search || p.hash) out.push("platform_url_has_extras");
  if (!n || !["http:", "https:"].includes(n.protocol)) out.push("node_url_invalid");
  else if (!isPrivate(n.hostname)) out.push("node_url_not_private");
  else if (n.username || n.password) out.push("node_url_has_credentials");
  if (typeof c?.endpointId !== "string" || !c.endpointId) out.push("endpoint_id_missing");
  if (!/^eip155:[1-9]\d*$/.test(c?.expected?.networkId ?? "")) out.push("expected_network_missing");
  if (!/^0x[0-9a-f]{64}$/i.test(c?.expected?.genesisHash ?? "")) out.push("expected_genesis_missing");
  return out;
}

const sameNetwork = (a, b) => a?.networkId === b.networkId && String(a?.genesisHash).toLowerCase() === b.genesisHash.toLowerCase();

/**
 * createHostAgent(options) → { start(), stop(), state, connector }
 *   config    { platformUrl, nodeUrl, endpointId, expected: { networkId, genesisHash } }
 *   keys      () => [{ version, privateKey }]   newest first; two during a rotation
 *   platformPublicKey, local                    as for createReferenceConnector
 *   dial      (platformUrl, { onMessage, onClose(code) }) => { send(text), close() }
 *   schedule  (fn, ms) => cancel()
 *
 * States: idle, connecting, serving, waiting, stopped. `stopped` is final
 * and has a reason; a person has to act before the agent starts again.
 */
export function createHostAgent({ config, keys, platformPublicKey, local, dial, schedule, clock = () => Date.now(), random = Math.random, log = () => {}, limits = {} }) {
  const problems = configProblems(config);
  if (problems.length) throw new TypeError("host configuration refused: " + problems.join(", "));
  const L = { ...DEFAULT_LIMITS, ...limits };
  let state = "idle", reason = null, failures = 0, keyIndex = 0, servingSince = null, cancel = () => {}, patience = () => {}, current = null, running = 0;

  const stop = (why) => {
    if (state === "stopped") return;
    state = "stopped"; reason = why; cancel(); patience(); log("stopped reason=" + why);
    const c = current; current = null;
    c?.connector?.closed(); c?.link?.close();
  };
  const later = (why) => {
    const ms = Math.min(BACKOFF.maxMs, BACKOFF.firstMs * 2 ** Math.min(failures, 16));
    failures++; state = "waiting"; reason = why;
    const wait = Math.round(ms / 2 + random() * ms / 2);   // spread, so that hosts do not all dial at once
    log(`waiting reason=${why} ms=${wait}`);
    cancel = schedule(connect, wait);
  };

  // The platform caps reads in flight. The host does not rely on that.
  const bounded = Object.fromEntries(Object.keys(local.adapter).filter((op) => typeof local.adapter[op] === "function").map((op) => [op, async (request) => {
    if (running >= L.maxInflight) return { ok: false, error: { code: "rate_limited", detail: "host_max_inflight" } };
    running++;
    try { return await local.adapter[op](request); } finally { running--; }
  }]));

  async function connect() {
    if (state === "stopped") return;
    state = "connecting"; servingSince = null;
    const attempt = current = { link: null, connector: null };
    const live = () => current === attempt && state !== "stopped";
    let identity;
    try { identity = await local.identity(); } catch { identity = null; }
    if (!live()) return;
    if (!identity) return later("node_unreachable");
    // A node on another network is never offered to the platform.
    if (!sameNetwork(identity, config.expected)) return stop("wrong_network");
    const usable = keys();
    if (!usable.length) return stop("no_key");
    const key = usable[keyIndex % usable.length];
    let queue = Promise.resolve();
    const closed = (code) => {
      if (!live()) return;
      current = null; patience(); attempt.connector.closed();
      const served = servingSince === null ? null : clock() - servingSince;
      if (code === CLOSE.WRONG_NETWORK) return stop("wrong_network");
      if (code === CLOSE.REVOKED || served === null) {
        // Not accepted with this key, or no longer: the other key is tried once before giving up.
        if (code === CLOSE.REVOKED && keyIndex + 1 >= keys().length) return stop("credential_revoked");
        keyIndex = keys().length ? (keyIndex + 1) % keys().length : 0;
        return later(code === CLOSE.REVOKED ? "credential_refused" : "not_accepted");
      }
      if (served >= BACKOFF.settledMs) failures = 0;
      keyIndex = 0;   // the next session starts with the newest key
      later("disconnected");
    };
    try {
      attempt.link = dial(config.platformUrl, {
        onMessage: (text) => {
          queue = queue.then(async () => {
            if (!live()) return;
            const handled = attempt.connector.receive(text);
            // Only the handshake is in order. Waiting for each read would let a
            // slow backfill read hold up a scoring read.
            if (state === "serving") { handled.catch(() => attempt.link.close()); return; }
            await handled;
            if (live() && state === "connecting" && attempt.connector.state === "serving") { state = "serving"; reason = null; servingSince = clock(); patience(); log("serving key=" + key.version); }
            // The platform did not prove who it is: do not stay on that line.
            if (live() && attempt.connector.state === "disconnected") attempt.link.close();
          }).catch(() => attempt.link?.close());
        },
        onClose: closed,
      });
    } catch { current = null; return later("dial_failed"); }
    attempt.connector = createReferenceConnector({
      endpointId: config.endpointId, privateKey: key.privateKey, platformPublicKey, limits: L, clock, log,
      local: { adapter: bounded, identity: async () => identity },
      send: (text) => { if (live()) attempt.link.send(text); },
    });
    // A line that opens and then says nothing would otherwise be waited on for ever.
    patience = schedule(() => { if (live() && state === "connecting") { attempt.link.close(); closed(null); } }, HANDSHAKE_MS);
    attempt.connector.start();
  }

  return {
    get state() { return state; },
    get reason() { return reason; },
    get connector() { return current?.connector ?? null; },
    start: () => (state === "idle" ? connect() : Promise.resolve()),
    stop: () => stop("operator"),
  };
}
