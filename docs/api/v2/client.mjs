// Copyable client for the proposed /v2 API (#797, #798). Sandbox only.
// Read the key from your own secret store; never paste it into code, a URL,
// a chat or a ticket. `fetchImpl` is injectable so this runs against fixtures.
//
//   const c = ratingsClient({ base: "https://sandbox.invalid", key: process.env.DFS_SANDBOX_KEY });
//   const r = await c.rating("asset", "subj_…");
//   if (r.kind === "value") show(r.value, r.scale, r.as_of);
//   else showReason(r.reason);           // "unavailable", "stale", "quota", …

export function ratingsClient({ base, key, fetchImpl = fetch, maxRetries = 1, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function call(path, init = {}) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(new Request(base + path, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } }));
      const body = await res.json();
      if ((res.status === 503 || res.status === 429) && attempt < maxRetries) {
        await sleep(Number(res.headers.get("retry-after") || 1) * 1000);
        continue;
      }
      return { status: res.status, body, retry_after: res.headers.get("retry-after") };
    }
  }
  const explain = ({ status, body, retry_after }) => {
    if (status === 200) return null;
    const code = body.error?.code;
    if (code === "stale") return { kind: "no_value", reason: "stale", retry_after_s: Number(retry_after) };
    if (code === "quota_exhausted") return { kind: "no_value", reason: "quota", retry_after_s: Number(retry_after) };
    return { kind: "no_value", reason: code || "error" };
  };
  return {
    async rating(kind, subject, as_of) {
      const r = await call(`/v2/ratings/${kind}/${subject}${as_of ? `?as_of=${encodeURIComponent(as_of)}` : ""}`);
      const e = explain(r); if (e) return e;
      // A null value is shown as its reason. Never substitute 0 or a previous value.
      if (r.body.rating.value === null) return { kind: "no_value", reason: r.body.rating.value_reason, status: r.body.status, as_of: r.body.timing.as_of };
      return { kind: "value", value: r.body.rating.value, scale: r.body.rating.scale, direction: r.body.rating.direction,
        as_of: r.body.timing.as_of, coverage: r.body.assessed_denominator, evidence: r.body.evidence?.id ?? null };
    },
    async evidence(id) { const r = await call(`/v2/evidence/${id}`); return explain(r) || { kind: "evidence", ...r.body }; },
    async stress(position, shock_pct) {
      const r = await call("/v2/stress", { method: "POST", body: JSON.stringify({ position, shock_pct }) });
      return explain(r) || { kind: "value", value: r.body.health_factor.value, assumptions: r.body.assumptions, evidence: r.body.evidence.id };
    },
  };
}
