// Data-status vocabulary (#119). One frozen set of words for "what do we
// actually know about this value", shared by every M0 integrity fix (#120–#124)
// and extended, never redefined, by the class models in #112.
//
// The contract is documented in docs/data-status.md. Changing a word here is a
// contract change: bump STATUS_VERSION and say so in CHANGELOG.md and api.md.
//
// A value object is { status, value, as_of, source, reason? }:
//   status  — one of STATUSES below
//   value   — the observed value, or null when nothing usable was observed
//   as_of   — ISO-8601 time the value describes (null when not observed)
//   source  — where it came from ("defillama", "etherscan", …; null for demo)
//   reason  — machine-readable why, present whenever status is not observed
//
// Request-level errors (invalid input 400, not found 404) are NOT data
// statuses and keep their HTTP codes.

export const STATUS_VERSION = "1";

export const STATUS = Object.freeze({
  // Read from a source, with as_of and source.
  OBSERVED: "observed",
  // The source affirmatively reported zero / empty. A real answer, not a gap.
  OBSERVED_ZERO: "observed_zero",
  // Last good observation is older than its freshness budget; shown with age.
  STALE: "stale",
  // Some required inputs observed, others not; coverage is stated.
  PARTIAL: "partial",
  // The source could not be read: timeout, HTTP error, malformed, quota.
  UNAVAILABLE: "unavailable",
  // Sources answered, but the evidence is too thin to score; score withheld.
  INSUFFICIENT: "insufficient",
  // A holding was observed but no value could be attached: listed, counted,
  // excluded from every total and share.
  UNPRICED: "unpriced",
  // Illustrative data. Never mixed into real totals, never labelled with a
  // real subject.
  DEMO: "demo",
  // Sources disagree beyond tolerance; both values kept, treated as partial or
  // insufficient by the consuming rule.
  CONFLICTING: "conflicting",
});

export const STATUSES = Object.freeze(Object.values(STATUS));

// Statuses whose value may be used in a computation (a score, a total).
// Everything else contributes nothing — no neutral defaults, no zero-fill
// presented as an observation.
export const USABLE = Object.freeze([
  STATUS.OBSERVED, STATUS.OBSERVED_ZERO, STATUS.STALE, STATUS.PARTIAL,
]);

export function isStatus(s) {
  return typeof s === "string" && STATUSES.includes(s);
}

export function isUsable(s) {
  return USABLE.includes(s);
}

/**
 * Build a value object. Throws on a word outside the vocabulary so a typo is
 * a test failure, not a new public status.
 */
export function statusValue(status, value = null, { as_of = null, source = null, reason = null, coverage } = {}) {
  if (!isStatus(status)) throw new TypeError("unknown data status: " + JSON.stringify(status));
  const out = { status, value: isUsable(status) ? value : null, as_of, source };
  // `partial` states its coverage (docs/data-status.md): the share of the
  // value backed by usable inputs, in [0, 1). A value without it is a bug.
  if (status === STATUS.PARTIAL) {
    if (!(typeof coverage === "number" && coverage >= 0 && coverage < 1)) {
      throw new TypeError("status partial needs a coverage in [0, 1), got " + JSON.stringify(coverage));
    }
    out.coverage = coverage;
  } else if (typeof coverage === "number" && coverage >= 0 && coverage <= 1) {
    out.coverage = coverage;
  }
  if (reason != null) out.reason = reason;
  else if (status !== STATUS.OBSERVED && status !== STATUS.OBSERVED_ZERO) {
    throw new TypeError("status " + status + " needs a reason");
  }
  return out;
}

/** The wallet score already abstains with these reasons (worker/lib/score.js). */
export function fromWalletReason(reason) {
  if (reason === "data_unavailable") return STATUS.UNAVAILABLE;
  if (reason === "no_onchain_history") return STATUS.INSUFFICIENT;
  return null;
}

/** Legacy fields mapped onto the vocabulary; published in docs/data-status.md. */
export const LEGACY_MAPPING = Object.freeze([
  { field: "real: true",  status: STATUS.OBSERVED },
  { field: "real: false", status: STATUS.UNAVAILABLE },
  { field: "scored: false, reason: data_unavailable",   status: STATUS.UNAVAILABLE },
  { field: "scored: false, reason: no_onchain_history", status: STATUS.INSUFFICIENT },
  { field: "coverage < 1 (wallet score)", status: STATUS.PARTIAL },
]);

/**
 * Walk any JSON-shaped value and return every `status` field whose value is
 * outside the vocabulary, with its path. Consumers (#124, sessions owning the
 * badge, alerts, exports) can run their payloads through this in tests.
 * Keys listed in `ignore` are skipped (e.g. HTTP status fields).
 */
export function findVocabularyViolations(obj, { ignore = [] } = {}) {
  const bad = [];
  const walk = (v, p) => {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, p + "[" + i + "]")); return; }
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      const here = p ? p + "." + k : k;
      if (ignore.includes(here)) continue;
      if ((k === "status" || k.endsWith("_status")) && typeof x === "string" && !isStatus(x)) {
        bad.push({ path: here, value: x });
      }
      walk(x, here);
    }
  };
  walk(obj, "");
  return bad;
}
