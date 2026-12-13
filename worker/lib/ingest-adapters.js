// worker/lib/ingest-adapters.js — source adapters for asset ingestion (#144).
//
// An adapter turns one page of one source partition into observations. The
// scheduler (worker/handlers/ingest.js) owns budgets, checkpoints, writes and
// isolation. Adapters own only the request and the parse, so price, supply
// and protocol sources can plug in without touching the scheduler.
//
// Interface:
//   {
//     id: string,
//     costPerPage: number,            // subrequests one call may use (budget reservation)
//     async fetchObservations(source, partition, cursor, { fetch, now }) → {
//       observations: [{ subject_id, quantity, value, unit, status, observed_at, locator }],
//       nextCursor: string | null,    // null = this partition's cycle is complete
//       asOf: number | null,          // source time the page represents (ms)
//       status: "ok" | "empty" | "partial" | "unavailable",
//       reason?: string,              // for partial / unavailable: timeout, http_429, malformed, …
//       retryAfterSec?: number,       // the source's Retry-After, when it sent one
//       subrequests: number,          // actually used
//       block?: { number, hash, parent_hash },  // chain-derived pages only
//     }
//   }
// A source error is returned as status "unavailable", never thrown and never
// turned into an empty page. "empty" means the source answered and had
// nothing: a verified empty page.
//
// The first real adapters are chosen by #111. Until then the registry
// holds only the fixture adapter, which reads a synthetic paged endpoint
// that tests serve through a stubbed fetch.

// Request identity without credentials. This is the fixture's subset of
// safeLocator() in worker/lib/evidence.js (#194, PR #305): it sorts the
// query and drops secret-named parameters. Switch to safeLocator() once
// that module is on main.
function safeLocator(method, url) {
  const u = new URL(url);
  const q = [...u.searchParams.entries()]
    .filter(([k]) => !/(^|[_-])(api[-_]?key|apikey|key|access[-_]?token|token|secret|password|auth|signature|sig)$/i.test(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${method.toUpperCase()} ${u.host}${u.pathname}${q.length ? "?" + q.map(([k, v]) => `${k}=${v}`).join("&") : ""}`;
}

export const FIXTURE_BASE = "https://ingest-fixture.invalid/v1/observations";

function classify(e) {
  const m = String((e && (e.name + " " + e.message)) || e);
  if (/timeout|abort/i.test(m)) return "timeout";
  if (/fetch failed|network|reset/i.test(m)) return "network";
  return "error";
}

export const fixtureAdapter = Object.freeze({
  id: "fixture",
  costPerPage: 1,
  async fetchObservations(source, partition, cursor, { fetch = globalThis.fetch } = {}) {
    const page = cursor || "1";
    const url = `${FIXTURE_BASE}?source=${encodeURIComponent(source)}&partition=${encodeURIComponent(partition)}&page=${page}`;
    const locator = safeLocator("GET", url);
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    } catch (e) {
      return { observations: [], nextCursor: page, asOf: null, status: "unavailable", reason: classify(e), subrequests: 1 };
    }
    if (!res.ok) {
      // Retry-After (seconds form) is a hint the scheduler honours as a floor.
      const ra = Number(res.headers.get("retry-after"));
      return {
        observations: [], nextCursor: page, asOf: null, status: "unavailable", reason: `http_${res.status}`, subrequests: 1,
        ...(Number.isFinite(ra) && ra > 0 ? { retryAfterSec: ra } : {}),
      };
    }
    let body;
    try { body = await res.json(); } catch { return { observations: [], nextCursor: page, asOf: null, status: "unavailable", reason: "malformed", subrequests: 1 }; }
    if (!body || !Array.isArray(body.observations)) return { observations: [], nextCursor: page, asOf: null, status: "unavailable", reason: "malformed", subrequests: 1 };
    const valid = body.observations.filter((o) => o && o.subject_id && o.quantity && Number.isFinite(o.observed_at));
    const observations = valid.map((o) => ({
      subject_id: String(o.subject_id), quantity: String(o.quantity),
      value: o.value == null ? null : String(o.value), unit: o.unit ?? null,
      status: o.value == null ? "unavailable" : "observed", observed_at: o.observed_at, locator,
    }));
    const status = valid.length < body.observations.length ? "partial" : observations.length ? "ok" : "empty";
    return {
      observations, status, reason: status === "partial" ? "invalid_rows" : undefined,
      nextCursor: body.next_page == null ? null : String(body.next_page),
      asOf: Number.isFinite(body.as_of) ? body.as_of : null, subrequests: 1,
      // Chain-derived pages may name the block they were read at; backfill
      // (#145) uses it to detect a reorganisation between pages.
      ...(body.block && body.block.hash ? { block: { number: body.block.number, hash: body.block.hash, parent_hash: body.block.parent_hash ?? null } } : {}),
    };
  },
});

export const ADAPTERS = Object.freeze({ fixture: fixtureAdapter });
