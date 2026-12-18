// In-app issue report → GitHub issue payload (S17, #541 data flow).
//
// The report endpoint is unauthenticated and files the issue with a token that
// has write access to a public repository. Only the title and body are the
// reporter's own text. Everything else the token can do on the reporter's
// behalf is fixed here:
//
//   - labels come from a closed list keyed by report type. A client-supplied
//     label that is not on the list is dropped, so a caller cannot set triage
//     or priority labels, or create new labels;
//   - the trailer fields (page, wallet, user agent) are single-line plain text
//     with backticks removed, so they cannot close the code span and inject
//     markdown into the server-written part of the issue;
//   - the wallet is accepted only as a 0x address and is labelled as reported
//     by the browser, because nothing here proves the reporter controls it;
//   - @mentions in the reporter's text are defused so the bot account cannot
//     be used to notify arbitrary GitHub users;
//   - an upstream error is reduced to a status code, and the GitHub response
//     text is never returned to the caller.
//
// Pure functions; worker/index.js handleReportIssue calls them.

export const REPORT_LABELS = Object.freeze({ bug: "bug", feature: "enhancement", enhancement: "enhancement", feedback: "feedback" });
export const BASE_LABEL = "user-report";
export const LIMITS = Object.freeze({ title: 200, body: 8000, page: 500, ua: 300 });

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// One line of plain text: control characters and backticks removed, length capped.
export function plainField(v, max) {
  return String(v ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// "@name" → "@\u2060name": renders the same, notifies nobody.
export function defuseMentions(s) {
  return String(s).replace(/(^|[^\w`])@(?=[A-Za-z0-9-])/g, "$1@\u2060");
}

// Labels: the base label plus at most one label for the report type. Accepts
// the type directly or, for the current client, the legacy `labels` array,
// from which only allowlisted values survive.
export function reportLabels(data) {
  const out = new Set([BASE_LABEL]);
  const type = typeof data?.type === "string" ? data.type : null;
  if (type && Object.hasOwn(REPORT_LABELS, type)) out.add(REPORT_LABELS[type]);
  if (Array.isArray(data?.labels)) {
    const allowed = new Set(Object.values(REPORT_LABELS));
    for (const l of data.labels.slice(0, 10)) if (typeof l === "string" && allowed.has(l)) { out.add(l); break; }
  }
  return [...out];
}

/**
 * Validate a report body and build the GitHub issue payload.
 * @returns {{ ok: true, issue: { title, body, labels } } | { ok: false, status: number, error: string }}
 */
export function buildIssue(data, { userAgent = null, now = new Date() } = {}) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, status: 400, error: "invalid_json" };
  const title = String(data.title ?? "").trim();
  const text = String(data.body ?? "").trim();
  if (!title || !text) return { ok: false, status: 400, error: "title_and_body_required" };
  if (title.length > LIMITS.title) return { ok: false, status: 400, error: "title_too_long" };
  if (text.length > LIMITS.body) return { ok: false, status: 400, error: "body_too_long" };

  const page = plainField(data.page, LIMITS.page);
  const wallet = typeof data.wallet === "string" && ADDRESS.test(data.wallet.trim()) ? data.wallet.trim() : null;
  const ua = plainField(data.userAgent || userAgent || "", LIMITS.ua);
  const trailer = [
    "",
    "---",
    "**Reported via DeFi Scoring in-app form**",
    "Page: " + (page ? "`" + page + "`" : "(unknown)"),
    "Wallet (reported by the browser, not verified): " + (wallet ? "`" + wallet + "`" : "(not connected)"),
    "User-Agent: " + (ua ? "`" + ua + "`" : "(unknown)"),
    "Submitted: " + now.toISOString(),
  ].join("\n");

  return {
    ok: true,
    issue: {
      title: defuseMentions(plainField(title, LIMITS.title)),
      body: defuseMentions(text) + "\n" + trailer,
      labels: reportLabels(data),
    },
  };
}

// What the caller sees when GitHub refuses: a code and the upstream status,
// never the upstream response text.
export function upstreamError(status) {
  return { success: false, error: "github_error", status: Number(status) || 0 };
}
