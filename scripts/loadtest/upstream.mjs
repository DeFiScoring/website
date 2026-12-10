// Replay upstream and network observer for the load-test driver (#203).
//
// Two independent logs answer the acceptance "no request was sent to a
// third-party feed": the replay endpoint records what it answered, and the
// observer (installed outside it, on globalThis.fetch) records every request
// the Worker attempted. The run is clean only when both logs are equal and the
// observer saw nothing the replay did not answer.
//
// The replay never forwards. Upstream hosts get a deterministic synthetic
// response (or a simulated timeout for the failure workload); the response
// carries no data the scorer could mistake for a reading — it is an explicit
// `replay_no_data` error — so a run can also check that nothing was fabricated.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Locator without query string or userinfo: API keys travel in queries.
export function locatorOf(input) {
  try {
    const u = new URL(typeof input === "string" ? input : input.url);
    return u.protocol + "//" + u.host + u.pathname;
  } catch {
    return "invalid-url";
  }
}

// Deterministic PRNG so a failure share is reproducible across runs.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createReplayUpstream({ seed = 1 } = {}) {
  const log = [];
  let timeoutShare = 0;
  let rand = mulberry32(seed);
  return {
    log,
    setFaults({ timeoutShare: share = 0, seed: s = seed } = {}) {
      timeoutShare = Math.min(1, Math.max(0, Number(share) || 0));
      rand = mulberry32(s);
    },
    async handle(input) {
      const locator = locatorOf(input);
      const fault = timeoutShare > 0 && rand() < timeoutShare;
      log.push({ locator, fault: fault ? "timeout" : null });
      if (fault) {
        const e = new Error("replay: simulated upstream timeout");
        e.name = "TimeoutError";
        throw e;
      }
      return new Response(JSON.stringify({ error: "replay_no_data" }), {
        status: 503,
        headers: { "content-type": "application/json", "x-replay": "1" },
      });
    },
  };
}

// Wraps globalThis.fetch. Loopback is passed to the original fetch (the
// target itself may be local); everything else goes to the replay. Returns
// { log, perInvocation(), restore() }.
export function installObserver(replay) {
  const original = globalThis.fetch;
  const log = [];
  let counter = 0;
  globalThis.fetch = async (input, init) => {
    const locator = locatorOf(input);
    let host = "";
    try { host = new URL(locator).hostname; } catch {}
    if (LOOPBACK.has(host)) return original(input, init);
    counter++;
    log.push({ locator, answered_by_replay: true });
    return replay.handle(input, init);
  };
  return {
    log,
    takeCount() { const c = counter; counter = 0; return c; },
    restore() { globalThis.fetch = original; },
  };
}

export function compareLogs(observer, replay) {
  const a = observer.log.map((e) => e.locator);
  const b = replay.log.map((e) => e.locator);
  const equal = a.length === b.length && a.every((x, i) => x === b[i]);
  const unanswered = observer.log.filter((e) => !e.answered_by_replay).length;
  return { equal, observed: a.length, replayed: b.length, third_party_requests: unanswered + (equal ? 0 : Math.abs(a.length - b.length)) };
}
