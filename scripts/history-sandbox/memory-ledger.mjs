// The ledger of the sandbox page (#1883). The real one (#1882) needs SQLite,
// which a browser does not have. This one keeps the same movements in arrays.
// test/history-account.mjs runs both on the same random steps and compares every
// answer, so a rule that changes in one of them fails there. Only for samples.
import { EXPIRE_PER_CALL, HOLD_TTL_MS, monthOf, periodOf } from "../../worker/lib/history/credit-ledger.js";
import { MAX_CREDITS, quote, tariffProblems, whole } from "../../worker/lib/history/tariff.js";

const no = (code, extra = {}) => ({ ok: false, code, charged: false, ...extra });
const ORG = "organization", USE = new Set(["hold", "capture", "release", "reverse"]);

export function createMemoryLedger({ payer, tariff, now }) {
  const problems = tariffProblems(tariff, "test");
  if (problems.length) throw new TypeError("tariff: " + problems.join());
  const entries = [], holds = new Map(), caps = new Map(), spend = new Map(), paid = new Map();
  const a = { available: 0, held: 0, captured: 0, funded: 0 };
  const post = (kind, ref, d, at, note = null) => { const e = { kind, ref, available: 0, held: 0, captured: 0, funded: 0, ...d, at, note: note && JSON.stringify(note), seq: entries.length + 1 }; entries.push(e); for (const k of Object.keys(a)) a[k] += e[k]; };
  const used = (period, scope) => spend.get(`${period} ${scope}`) ?? 0;
  const use = (h, by) => { for (const s of [ORG, `project:${h.project}`]) spend.set(`${h.period} ${s}`, used(h.period, s) + by); };
  const receipt = (h) => { const charged = h.state === "captured" && h.charged > 0; return { key: h.key, state: h.state, project: h.project, method: h.method, period: h.period, tariff_version: h.tariff_version, credits: h.state === "captured" ? h.charged : 0, usage: { charged, units: charged ? String(h.units) : "0" }, settled_at: h.settled_at, result: h.result, reason: h.reason }; };
  const free = (h, reason, at) => { Object.assign(h, { state: "released", settled_at: at, reason }); use(h, -h.max); post("release", h.key, { available: h.max, held: -h.max }, at, { reason }); };
  const expire = (t) => { const late = [...holds.values()].filter((h) => h.state === "held" && h.expires_at <= t).sort((x, y) => x.expires_at - y.expires_at || (x.key < y.key ? -1 : 1)).slice(0, EXPIRE_PER_CALL); for (const h of late) free(h, "expired", t); };

  return {
    fund({ payment_ref, credits, minor, currency }) {
      if (paid.has(payment_ref)) return { ok: true, replay: true, available: a.available };
      if (a.funded + credits > MAX_CREDITS) return no("balance_limit");
      paid.set(payment_ref, credits); post("fund", payment_ref, { available: credits, funded: credits }, now(), { minor, currency });
      return { ok: true, available: a.available };
    },
    setCap({ project = null, credits }) { if (!whole(credits)) return no("invalid_cap"); caps.set(project === null ? ORG : `project:${project}`, credits); return { ok: true }; },
    reserve({ key, environment, fingerprint, project, method, tariff_version }) {
      if (environment !== "sandbox") return no("wrong_mode");
      const t = now(); expire(t);
      const old = holds.get(key);
      if (old) {
        if (old.fingerprint !== fingerprint || old.project !== project || old.method !== method) return no("idempotency_conflict");
        if (old.state === "held") return no("in_progress", { retry_at: old.expires_at });
        if (old.state === "reversed") return { ok: true, replay: true, receipt: receipt(old) };
        if (old.state === "captured") {
          const r = receipt(old);
          if (old.repeats_left === null) return no("repeat_not_set", { receipt: r });
          if (t >= old.settled_at + old.repeat_ms) return no("repeat_too_late", { receipt: r });
          if (old.repeats_left < 1) return no("repeats_used", { receipt: r });
          old.repeats_left--;
          return { ok: true, replay: true, receipt: r, repeats_left: old.repeats_left };
        }
      }
      const q = quote(tariff, method);
      if (!q) return no("not_priced");
      if (q.tariff_version !== tariff_version) return no("quote_changed", { quote: q });
      const period = periodOf(t), max = q.max_credits;
      for (const [scope, code] of [[ORG, "over_organization_cap"], [`project:${project}`, "over_project_cap"]]) {
        if (!caps.has(scope)) return no("cap_not_set", { scope });
        if (used(period, scope) + max > caps.get(scope)) return no(code);
      }
      if (max > a.available) return no("insufficient_credits");
      const h = { key, attempt: (old?.attempt ?? 0) + 1, fingerprint, project, period, method, tariff_version, units: q.units, cache_hits: q.cache_hits, repeats_left: q.repeats?.free ?? null, repeat_ms: q.repeats ? q.repeats.within_s * 1000 : null, max, charged: 0, state: "held", expires_at: t + HOLD_TTL_MS, settled_at: null, result: null, reason: null };
      holds.set(key, h); use(h, max); post("hold", key, { available: -max, held: max }, t);
      return { ok: true, attempt: h.attempt, max_credits: max, expires_at: h.expires_at };
    },
    capture({ key, attempt, result, from_cache = false }) {
      const t = now(), h = holds.get(key);
      if (!h || h.attempt !== attempt) return no("hold_unknown");
      if (h.state === "captured") return h.result === result ? { ok: true, replay: true, receipt: receipt(h) } : no("result_conflict");
      if (h.state !== "held" || h.expires_at <= t) return no("hold_closed");
      const charged = from_cache && h.cache_hits === "free" ? 0 : h.max;
      Object.assign(h, { state: "captured", charged, settled_at: t, result });
      if (charged !== h.max) use(h, charged - h.max);
      post("capture", key, { available: h.max - charged, held: -h.max, captured: charged }, t);
      return { ok: true, receipt: receipt(h) };
    },
    release({ key, attempt, reason }) {
      const h = holds.get(key);
      if (!h || h.attempt !== attempt) return no("hold_unknown");
      if (h.state === "released") return { ok: true, replay: true };
      if (h.state !== "held") return no("hold_closed");
      free(h, String(reason || "not_answered").slice(0, 64), now());
      return { ok: true };
    },
    reverse({ key, reason }) {
      const h = holds.get(key);
      if (!h) return no("hold_unknown");
      if (h.state === "reversed") return { ok: true, replay: true, receipt: receipt(h) };
      if (h.state !== "captured") return no("not_charged");
      Object.assign(h, { state: "reversed", reason: String(reason || "reversed").slice(0, 64) });
      use(h, -h.charged); post("reverse", key, { available: h.charged, captured: -h.charged }, now(), { reason: h.reason });
      return { ok: true, receipt: receipt(h) };
    },
    status(key) { const h = holds.get(key); return h ? { ok: true, attempt: h.attempt, receipt: receipt(h) } : no("hold_unknown"); },
    spending() {
      const period = periodOf(now());
      return { ok: true, period, available: a.available, held: a.held, stopped: false, scopes: [...caps.keys()].sort().map((scope) => ({ scope, credits: used(period, scope), cap: caps.get(scope) })) };
    },
    movements({ period, after = 0, limit = 200 }) {
      const range = monthOf(period);
      if (!range || !whole(after) || !whole(limit, 1) || limit > 500) return no("invalid_period");
      const balance = (t) => entries.filter((e) => e.at < t).reduce((s, e) => ({ available: s.available + e.available, held: s.held + e.held }), { available: 0, held: 0 });
      const rows = entries.filter((e) => e.at >= range.from && e.at < range.to && e.seq > after).slice(0, limit).map((e) => {
        const h = USE.has(e.kind) ? holds.get(e.ref) : null;
        return { seq: e.seq, kind: e.kind, ref: e.ref, captured: e.captured, funded: e.funded, at: e.at, note: e.note, project: h?.project ?? null, method: h?.method ?? null, units: h?.units ?? null, tariff_version: h?.tariff_version ?? null };
      });
      return { ok: true, payer, mode: "test", period, closed: now() >= range.to, opening: balance(range.from), closing: balance(range.to), entries: rows, next: rows.length === limit ? rows.at(-1).seq : null, stopped: false, differences: after === 0 ? [] : null };
    },
  };
}
