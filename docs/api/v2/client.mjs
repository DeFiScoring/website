// Copyable client for /api/v2 ratings, evidence and stress (#797 contract,
// PR #898; keys from #798). Sandbox first.
//
// Read the key from your own secret store (an environment variable, a
// keychain). Never paste it into code, a URL, a chat, a ticket or an AI
// assistant: assistants connect through MCP and OAuth instead (docs/api/v2/mcp.md).
// `fetchImpl` is injectable so this runs against fixtures.
//
//   const c = ratingsClient({ base: "https://sandbox.invalid", key: process.env.DFS_SANDBOX_KEY });
//   const r = await c.rating("asset", "sub_…");
//   if (r.kind === "value") show(r.value, r.scale, r.as_of, r.coverage);
//   else showReason(r.reason);          // "insufficient", "stale", "quota", …
//
// A null rating is shown as its reason. It is never replaced by 0, by an
// earlier value or by an estimate.

export function ratingsClient({ base, key, fetchImpl = fetch, maxRetries = 1, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function call(path, init = {}) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(new Request(base + path, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } }));
      const body = await res.json();
      if ((res.status === 503 || res.status === 429) && attempt < maxRetries && res.headers.get("retry-after")) {
        await sleep(Number(res.headers.get("retry-after")) * 1000);
        continue;
      }
      return { status: res.status, body, retry_after: res.headers.get("retry-after") };
    }
  }
  const explain = ({ status, body, retry_after }) => {
    if (status === 200) return null;
    const code = body.error;
    const r = retry_after ? Number(retry_after) : null;
    if (code === "stale") return { kind: "no_value", reason: "stale", retry_after_s: r };
    if (code === "quota_exhausted") return { kind: "no_value", reason: "quota", retry_after_s: r };
    if (code === "not_authenticated") return { kind: "no_value", reason: "unauthenticated" };
    return { kind: "no_value", reason: code || "error" };
  };
  return {
    async rating(kind, subject, as_of) {
      const r = await call(`/api/v2/ratings/${kind}/${subject}${as_of ? `?as_of=${encodeURIComponent(as_of)}` : ""}`);
      const e = explain(r); if (e) return e;
      const b = r.body;
      const as_of_out = b.timing.observed_at;
      if (b.rating.value === null) return { kind: "no_value", reason: b.reasons[0] ?? "unavailable", status: b.status, as_of: as_of_out, revision: b.revision };
      return { kind: "value", value: b.rating.value, scale: b.rating.scale, direction: b.rating.direction, status: b.status,
        as_of: as_of_out, revision: b.revision, coverage: b.assessed_denominator, evidence: b.evidence.map((p) => p.split("/").pop()) };
    },
    async evidence(id) { const r = await call(`/api/v2/evidence/${id}`); return explain(r) || { kind: "evidence", ...r.body }; },
    async stress(book_id, report_revision, shocks) {
      const r = await call("/api/v2/stress", { method: "POST", body: JSON.stringify({ book_id, report_revision, scenarios: shocks.map((s, i) => ({ id: `s${i}`, shock: s })) }) });
      return explain(r) || { kind: "value", scenarios: r.body.scenarios, assumptions: r.body.assumptions, cutoff: r.body.cutoff, report_revision: r.body.report_revision };
    },
  };
}
