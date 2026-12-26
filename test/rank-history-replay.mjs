/* A many-day ranking history, replayed against an outside calculation
 * (#165, #166, #169, #828). Synthetic, seeded, offline.
 * Standalone: `node test/rank-history-replay.mjs`.
 *
 * Each day some assets get one defect: a missing, aged, contradictory,
 * duplicate or future observation, a restatement known in time, one that
 * arrives after publication, or a delisting. Every day is published through
 * the real writers and some days are restated later. The oracle below keeps
 * its own list of facts, does its own BigInt arithmetic and imports no
 * ranking, selection, source-policy or capitalization code.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { FIXTURE_POLICY, SOURCES, MIN, H, DAY, S, prov } from "./lib/cohort-world.mjs";
import { applyEvent, mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { assertLabel } from "../worker/lib/classification.js";
import { recordDecision, evaluate } from "../worker/lib/inclusion.js";
import { appendPrice, appendSupply } from "../worker/lib/observations.js";
import { readUniverse, assembleCohort } from "../worker/lib/cohort-assembly.js";
import { buildSnapshot, persistSnapshot, restateSnapshot, loadSnapshot, explainRankChanges } from "../worker/lib/rank-snapshot.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";
import { licenceForTest } from "./lib/test-licences.mjs";

licenceForTest(["src:venue", "src:agg"]);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = (t) => new Date(t).toISOString();

const ASSETS = 36, SIZE = 15, DAYS = 12, MAX_AGE_S = 86400;
const D0 = Date.parse("2026-12-05T00:00:00Z"), T0 = D0 - 30 * DAY;
const at = (d) => D0 + d * DAY, pub = (d) => at(d) + 10 * MIN;
const DEFECTS = ["no-price-today", "no-supply-today", "price-twice-differs", "supply-twice-differs", "recorded-twice", "future-price", "restated-in-time", "late-price", "late-supply", "late-first-price"];
const END = at(DAYS) + 5 * DAY;

/* ------------------------------------------------------------------ world */
async function world(seed0) {
  let seed = seed0;
  const rnd = (n) => { seed = Number((BigInt(seed) * 48271n) % 2147483647n); return seed % n; };
  const db = new D1(path.join(root, "migrations"));
  const random = (k) => () => new Uint8Array(createHash("sha256").update(`rank-history:${seed0}:${k}`).digest().subarray(0, 16));
  const must = (r, what) => { if (!["applied", "recorded"].includes(r.status ?? r.result)) throw new Error(`${what}: ${JSON.stringify(r)}`); return r; };
  const facts = new Map(); // id → { obs: [{ kind, v, obs, ing, id, sup }], delisted: { at, known } | null }
  const ids = [];
  let n = 0;
  for (let i = 0; i < ASSETS; i++) {
    const id = await mintRegistryId(db, "asset", { random: random(`a${i}`) }), dep = await mintRegistryId(db, "deployment", { random: random(`d${i}`) });
    must(await applyEvent(db, { eventKey: `h:a${i}`, op: "create-asset", reason: "fixture", args: { id, effectiveAt: T0 }, prov: prov(T0, `a${i}`) }), "asset");
    must(await applyEvent(db, { eventKey: `h:d${i}`, op: "add-deployment", reason: "fixture", prov: prov(T0, `d${i}`), args: { effectiveAt: T0, deployment: { id: dep, assetId: id, chainNamespace: "eip155",
      chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + (i + 17).toString(16).padStart(2, "0").repeat(20), decimals: 18, finalized: true, firstSeenRef: "fixture:block-1" } } }), "deployment");
    must(await assertLabel(db, { subjectId: id, label: "protocol_token", primary: true, effectiveAt: T0 }, prov(T0, `l${i}`), { reason: "fixture", eventKey: `h:l${i}` }), "label");
    must(await recordDecision(db, { subject: S(id), decided_at: D0 - 2 * DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:1"],
      result: evaluate({ identity: "resolved", class: "protocol_token", independent_sources: 3, supply_attributable: true, data_age_s: 60, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token" }) }), "decision");
    ids.push(id); facts.set(id, { obs: [], delisted: null });
  }
  // One observation, written to D1 and to the oracle's own list.
  const put = async (id, kind, v, obs, ing, sup = null) => {
    const common = { subject: S(id), observed_at: obs, ingested_at: ing, status: "observed", evidence_locator: `fixture:h${++n}`, ...(sup ? { supersedes: sup.id } : {}) };
    const r = kind === "price"
      ? await appendPrice(db, { ...common, source_id: "src:venue", source_kind: "venue", quote_currency: "USD", price: v })
      : await appendSupply(db, { ...common, source_id: "src:agg", definition: "circulating", units: "token", methodology_ref: "fixture", decimals: 18, amount_base: v, attribution: "third_party_computed" });
    if (!r.obs_id) throw new Error(`observation refused: ${JSON.stringify(r)}`);
    const o = { kind, v, obs, ing, id: r.obs_id, sup: sup?.id ?? null };
    facts.get(id).obs.push(o);
    return o;
  };
  const price = () => `${1 + rnd(60)}.${String(1 + rnd(9999)).padStart(4, "0")}`;
  const supply = () => `${1_000_000 + rnd(4_000_000)}${String(rnd(1e6)).padStart(6, "0")}${"0".repeat(12)}`;
  return { db, ids, facts, put, price, supply, rnd, must };
}

/* ----------------------------------------------------------------- oracle */
// Written out from the published rules: a price is read for 15 minutes, a supply
// for two days, and no input may be older than the snapshot's own age limit.
const USABLE = { price: 15 * MIN, supply: 2 * DAY };
// One series as of `t`, as known at `k`: the newest rows nothing known by then replaces.
function reading(obs, kind, t, k) {
  const known = obs.filter((o) => o.kind === kind && o.ing <= k);
  const live = known.filter((o) => o.obs <= t && !known.some((r) => r.sup === o.id));
  if (!live.length) return { state: "none" };
  const newest = Math.max(...live.map((o) => o.obs)), top = live.filter((o) => o.obs === newest);
  if (t - newest > USABLE[kind]) return { state: "old" };
  // A contradiction nobody resolved is reported as one, also when it has aged.
  if (new Set(top.map((o) => o.v)).size > 1) return { state: "torn" };
  if (t - newest > MAX_AGE_S * 1000) return { state: "old" };
  return { state: "ok", v: top[0].v, ids: top.map((o) => o.id) };
}
function capOf(price, base) { // × 10^-18, at 6 dp, half to even
  const [i, f = ""] = price.split(".");
  const v = BigInt(i + f) * BigInt(base), d = 10n ** BigInt(f.length + 12), q = v / d, r = v % d;
  const c = r * 2n > d || (r * 2n === d && q % 2n === 1n) ? q + 1n : q, s = c.toString().padStart(7, "0");
  return { c, s: `${s.slice(0, -6)}.${s.slice(-6)}` };
}
/** Every asset's row as of `t`, as known at `k`: [id, rank | null, cap | null, reason | null]. */
function oracle(facts, t, k) {
  const out = new Map(), can = [];
  for (const [id, f] of facts) {
    if (f.delisted && f.delisted.at <= t && f.delisted.known <= k) { out.set(id, [null, null, "delisted"]); continue; }
    const p = reading(f.obs, "price", t, k), s = reading(f.obs, "supply", t, k);
    if (p.state === "torn" || s.state === "torn") out.set(id, [null, null, "conflicting-sources"]);
    else if (p.state === "old" || s.state === "old") out.set(id, [null, null, "stale-input"]);
    else if (s.state === "none") out.set(id, [null, null, "no-attributable-supply"]);
    else if (p.state === "none") out.set(id, [null, null, "no-price"]);
    else can.push({ id, ...capOf(p.v, s.v) });
  }
  can.sort((a, b) => (a.c > b.c ? -1 : a.c < b.c ? 1 : a.id < b.id ? -1 : 1));
  can.forEach((x, i) => out.set(x.id, i < SIZE ? [i + 1, x.s, null] : [null, null, "outside-cohort-size"]));
  return [...out].map(([id, v]) => [id, ...v]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
const table = (rows) => rows.map((r) => [r.subject_id, r.rank, r.cap_value, r.reason]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
const differs = (got, want) => got.filter((g, i) => !same(g, want[i])).slice(0, 3).map((g) => [g, want.find((x) => x[0] === g[0])]);

/* ---------------------------------------------------------------- history */
async function run(seed) {
  const tag = `history ${seed}:`;
  const { db, ids, facts, put, price, supply, rnd, must } = await world(seed);
  const get = async (url, now = END) => {
    const res = await handleV1Rankings(new Request("https://x.test" + url), { HEALTH_DB: db }, { now: () => now });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text), cache: res.headers.get("cache-control") };
  };
  const build = async (t, k) => {
    const a = assembleCohort(await readUniverse(db, { at: t, knownAt: k }), { cohort_id: "fungible", size: SIZE, max_observation_age_s: MAX_AGE_S, sources: SOURCES, sourcePolicy: FIXTURE_POLICY, escrows: [], crawl: { complete: true } });
    if (a.status !== "assembled") throw new Error(JSON.stringify(a));
    return buildSnapshot(a.input);
  };
  const timeline = []; // what was published: { t, pub, rev, id, want, day }
  const pinned = [];   // addressed responses, as first served
  const seen = Object.fromEntries([...DEFECTS, "delisted", "tie"].map((k) => [k, 0]));
  const wrong = { build: [], restate: [], persist: [] };
  const neverPriced = new Set();

  const publish = async (entry) => {
    timeline.push(entry);
    for (const u of [`/api/v1/rankings/fungible?snapshot=${encodeURIComponent(entry.id)}&include=all&limit=500`,
      ...ids.map((id) => `/api/v1/assets/${id}/capitalization?snapshot=${encodeURIComponent(entry.id)}`)]) pinned.push({ u, ...(await get(u, entry.pub + MIN)) });
  };

  for (let d = 0; d < DAYS; d++) {
    const late = [];
    // Two assets share one price and one supply every third day: an exact tie.
    const tie = d % 3 === 0 ? { p: "59.5", s: `4900000${"0".repeat(18)}`, of: new Set([ids[(d * 5) % ASSETS], ids[(d * 5 + 7) % ASSETS]]) } : null;
    for (const [i, id] of ids.entries()) {
      const f = facts.get(id);
      if (f.delisted) continue;
      const po = at(d) - 5 * MIN, pi = at(d) - 4 * MIN, so = at(d) - H, si = at(d) - H + MIN;
      // Recorded after the snapshot time but before publication, as a real run would.
      const psi = i % 5 === 0 ? at(d) + 3 * MIN : pi, ssi = i % 7 === 0 ? at(d) + 4 * MIN : si;
      const p = tie?.of.has(id) ? tie.p : price(), s = tie?.of.has(id) ? tie.s : supply();
      if (neverPriced.has(id)) { await put(id, "supply", s, so, si); continue; }
      if (tie?.of.has(id)) { seen.tie++; await put(id, "price", p, po, psi); await put(id, "supply", s, so, ssi); continue; }
      if (d > 3 && rnd(60) === 0) {
        must(await applyEvent(db, { eventKey: `h:x${i}`, op: "delist", reason: "fixture", args: { assetId: id, effectiveAt: at(d) - 2 * H }, prov: prov(at(d) - 2 * H, `x${i}`) }), "delist");
        f.delisted = { at: at(d) - 2 * H, known: at(d) - 2 * H }; seen.delisted++;
        continue;
      }
      let bad = rnd(100) < 40 ? DEFECTS[rnd(DEFECTS.length)] : null;
      if ((bad === "late-first-price" && d > 0) || (d === 0 && (bad === "no-price-today" || bad === "no-supply-today"))) bad = null;
      if (d === 0 && i === 1) bad = "late-first-price"; // one for certain
      if (bad) seen[bad]++;
      if (bad === "late-first-price") { neverPriced.add(id); await put(id, "supply", s, so, si); late.push(() => put(id, "price", p, po, pub(d) + 6 * H)); continue; }
      if (bad !== "no-price-today") {
        const first = await put(id, "price", p, po, psi);
        if (bad === "price-twice-differs") await put(id, "price", `${p}1`, po, psi);
        if (bad === "recorded-twice") await put(id, "price", p, po, psi);
        if (bad === "future-price") await put(id, "price", "99999", at(d) + 2 * MIN, at(d) + 3 * MIN);
        if (bad === "restated-in-time") await put(id, "price", price(), po, at(d) + 5 * MIN, first);
        if (bad === "late-price") { const v = `${70 + rnd(20)}`; late.push(() => put(id, "price", v, po, pub(d) + 6 * H, first)); }
      }
      if (bad !== "no-supply-today") {
        const first = await put(id, "supply", s, so, ssi);
        if (bad === "supply-twice-differs") await put(id, "supply", supply(), so, ssi);
        if (bad === "late-supply") { const v = supply(); late.push(() => put(id, "supply", v, so, pub(d) + 6 * H, first)); }
      }
    }
    const b = await build(at(d), pub(d)), want = oracle(facts, at(d), pub(d));
    if (!same(table(b.rows), want)) wrong.build.push({ d, diff: differs(table(b.rows), want) });
    const r = await persistSnapshot(db, b, { now: iso(pub(d)) });
    if (r.result !== "applied" || r.status !== "published") wrong.persist.push({ d, r });
    await publish({ t: at(d), pub: pub(d), rev: 1, id: r.snapshot_id, want, day: d });

    for (const w of late) await w();
    // Every other day an earlier or the same day is restated with what is known by then.
    if (d % 2 === 1) for (const day of [d, d - 1 - rnd(d)]) {
      const k = pub(d) + (day === d ? 8 : 9) * H, prev = timeline.filter((e) => e.day === day).at(-1);
      const c = await build(at(day), k), w2 = oracle(facts, at(day), k);
      if (!same(table(c.rows), w2)) wrong.restate.push({ d, day, diff: differs(table(c.rows), w2) });
      const x = await restateSnapshot(db, prev.id, c, { note: "fixture correction", now: iso(k) });
      if (same(w2, prev.want) ? !["no-op", "applied"].includes(x.result) : x.result !== "applied") wrong.persist.push({ d, day, x });
      if (x.result === "applied") await publish({ t: at(day), pub: k, rev: prev.rev + 1, id: x.snapshot_id, want: w2, day });
    }
  }
  const restated = timeline.filter((e) => e.rev > 1);
  check(`${tag} the generator produced every kind of defect, a tie, and restatements`, Object.values(seen).every((v) => v > 0) && restated.length >= 6, { seen, restated: restated.length });
  check(`${tag} ${DAYS} daily snapshots: every rank, cap and reason equals the oracle's`, !wrong.build.length, wrong.build);
  check(`${tag} ${restated.length} restatements: every rank, cap and reason equals the oracle's`, !wrong.restate.length, wrong.restate);
  check(`${tag} every publication and restatement went through the checked writers`, !wrong.persist.length, wrong.persist);
  check(`${tag} no asset is listed twice and none is lost, in any revision`, timeline.every((e) => e.want.length === ASSETS && new Set(e.want.map((x) => x[0])).size === ASSETS));

  /* what was published stays what it was */
  {
    const bad = [];
    for (const e of timeline) {
      const l = await loadSnapshot(db, e.id), again = await build(e.t, e.pub);
      if (!l.hash_verified || !same(table(l.rows), e.want) || again.header.content_hash !== l.header.content_hash) bad.push({ id: e.id, verified: l.hash_verified, again: again.header.content_hash === l.header.content_hash });
    }
    check(`${tag} each revision still verifies and rebuilds to its hash from today's tables at its own knowledge time`, !bad.length, bad);
    // Documented exception: a restated revision's ranking page says so in its status and `superseded_by`.
    const moved = [], first = (body) => { const b = structuredClone(body); if (b.meta?.coverage?.snapshot) { delete b.meta.coverage.snapshot.status; delete b.meta.coverage.snapshot.superseded_by; } return b; };
    for (const p of pinned) {
      const now = await get(p.u), marked = timeline.some((e) => e.rev > 1 && p.u.startsWith("/api/v1/rankings/") && p.u.includes(encodeURIComponent(timeline.filter((x) => x.day === e.day && x.rev < e.rev).at(-1).id)));
      if (now.status !== 200 || (marked ? now.text === p.text || !same(first(now.body), first(p.body)) : now.text !== p.text)) moved.push(p.u);
    }
    check(`${tag} ${pinned.length} snapshot-addressed responses never change, apart from the marker on a restated ranking`, !moved.length, { n: moved.length, first: moved.slice(0, 2) });
  }

  /* the public reads, over a grid of (as of, known at) */
  {
    // The latest snapshot time at or before T among those public by K, in its latest revision public by K.
    const pick = (T, K) => timeline.filter((e) => e.t <= T && e.pub <= K).sort((a, b) => b.t - a.t || b.rev - a.rev)[0] || null;
    const times = [at(0) - H, ...Array.from({ length: DAYS }, (_, d) => at(d) + 5 * H)];
    const knows = [pub(0) - 1, ...new Set(timeline.flatMap((e) => [e.pub, e.pub + H]))];
    const off = [];
    let n = 0;
    for (const T of times) for (const K of knows) {
      n++;
      const r = await get(`/api/v1/rankings/fungible?as_of=${T}&known_at=${K}&include=all&limit=500`), e = pick(T, K);
      const got = (r.body.data || []).map((x) => [x.subject.subject_id, x.rank ?? null, x.circulating_market_cap?.value ?? null, x.rank === null || x.rank === undefined ? x.reason ?? null : null]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      if (r.status !== 200 || !same(got, e ? e.want : [])) off.push({ T: iso(T), K: iso(K), want: e?.id ?? null, status: r.status, diff: e ? differs(got, e.want) : got.length });
    }
    check(`${tag} rankings read at ${n} pairs of as_of and known_at gives the revision public then`, !off.length, { n: off.length, first: off.slice(0, 2) });

    const bad = [];
    for (const K of knows.filter((_, i) => i % 3 === 0)) for (const id of ids) {
      const r = await get(`/api/v1/assets/${id}/capitalization/history?known_at=${K}&limit=500`);
      const want = Array.from({ length: DAYS }, (_, d) => pick(at(d), K)).filter((e, d) => e && e.day === d)
        .map((e) => { const x = e.want.find((v) => v[0] === id); return [e.id, x[1], x[2], x[2] === null ? x[3] : null]; });
      const got = (r.body.data || []).map((x) => [x.snapshot_id, x.rank, x.circulating_market_cap.value, x.circulating_market_cap.reason]);
      if (!same(got, want)) bad.push({ id, K: iso(K), got: got.length, want: want.length });
    }
    check(`${tag} each asset's history as known at a time lists the revisions public then`, !bad.length, { n: bad.length, first: bad.slice(0, 2) });
  }

  /* one response must not contradict itself */
  {
    const bad = [];
    for (const p of pinned.filter((x) => x.u.includes("/capitalization?"))) {
      const d = p.body.data, used = d.supply?.obs_id;
      if (used && !d.divergent_definitions.entries.some((e) => e.obs_id === used)) bad.push({ u: p.u.slice(-60), used, listed: d.divergent_definitions.entries.map((e) => e.obs_id) });
    }
    check(`${tag} the supply a cap was computed from is among the supply definitions listed beside it`, !bad.length, { n: bad.length, of: pinned.length, first: bad.slice(0, 2) });
  }

  /* why ranks moved */
  {
    const bad = [];
    for (let d = 1; d < DAYS; d++) {
      const [x, y] = [timeline.find((e) => e.day === d - 1), timeline.find((e) => e.day === d)];
      const r = explainRankChanges(await loadSnapshot(db, x.id), await loadSnapshot(db, y.id));
      const moved = y.want.filter((v, i) => v[1] !== x.want[i][1]).map((v) => `asset:${v[0]}`).sort();
      if (r.unattributed.length || !moved.every((m) => r.changes.some((c) => c.subject === m && c.causes.length))) bad.push({ d, un: r.unattributed });
    }
    check(`${tag} every rank move between days has a named cause`, !bad.length, bad);
  }

  /* refusals: nothing below may change what is stored */
  {
    const dump = async () => createHash("sha256").update(JSON.stringify([(await db.prepare("SELECT * FROM rank_snapshots ORDER BY snapshot_id").all()).results,
      (await db.prepare("SELECT * FROM rank_snapshot_rows ORDER BY snapshot_id, subject_id").all()).results])).digest("hex");
    const before = await dump(), first = restated[0], old = timeline.find((e) => e.day === first.day && e.rev === 1), latest = timeline.filter((e) => e.day === first.day).at(-1);
    const other = await build(at(first.day === 0 ? 1 : first.day - 1), END), again = await build(first.t, END);
    const tampered = structuredClone(again); { const r = tampered.rows.filter((x) => x.rank !== null); [r[0].cap_value, r.at(-1).cap_value] = [r.at(-1).cap_value, r[0].cap_value]; }
    const doubled = structuredClone(again); doubled.rows.push({ ...doubled.rows[0] });
    // A valid build for that time with other content.
    const empty = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(latest.t), max_observation_age_s: MAX_AGE_S, policies: { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" }, crawl: { complete: true }, members: [] });
    const refused = async (f) => { try { return (await f()).result; } catch (e) { return `threw ${e.message}`; } };
    const got = {
      "restating a revision that was already restated": [await refused(() => restateSnapshot(db, old.id, other, { note: "x", now: iso(END) })), "rejected-conflict"],
      "restating with another day's build": [await refused(() => restateSnapshot(db, latest.id, other, { note: "x", now: iso(END) })), "rejected-conflict"],
      "restating without a note": [await refused(() => restateSnapshot(db, latest.id, again, { now: iso(END) })), "rejected-missing-evidence"],
      "publishing a day again with other values": [await refused(async () => persistSnapshot(db, empty, { now: iso(END) })), "rejected-conflict"],
      "two caps swapped after the build": [await refused(() => restateSnapshot(db, latest.id, tampered, { note: "x", now: iso(END) })), "rejected-integrity"],
      "one asset listed twice": [await refused(() => restateSnapshot(db, latest.id, doubled, { note: "x", now: iso(END) })), "rejected-integrity"],
      "a restatement dated before the revision it corrects": [await refused(() => restateSnapshot(db, latest.id, empty, { note: "x", now: iso(latest.pub - 1) })), "rejected-conflict"],
      "a restatement with no readable date": [await refused(() => restateSnapshot(db, latest.id, empty, { note: "x", now: "yesterday" })), "rejected-conflict"],
    };
    for (const [name, [res, want]] of Object.entries(got)) check(`${tag} refused: ${name}`, res === want, { res, want });
    for (const [name, sql] of [["editing a rank", "UPDATE rank_snapshot_rows SET rank = 99 WHERE rank = 1"], ["editing a cap", "UPDATE rank_snapshot_rows SET cap_value = '1' WHERE rank = 1"],
      ["deleting a row", "DELETE FROM rank_snapshot_rows"], ["deleting a snapshot", "DELETE FROM rank_snapshots"], ["moving a snapshot's time", "UPDATE rank_snapshots SET snapshot_at = '2020-01-01T00:00:00.000Z'"],
      ["moving a publication time", "UPDATE rank_snapshots SET published_at = '2020-01-01T00:00:00.000Z'"]]) {
      let threw = false; try { await db.prepare(sql).run(); } catch { threw = true; }
      check(`${tag} the database refuses ${name}`, threw);
    }
    check(`${tag} the stored history is unchanged after every refusal`, await dump() === before);
  }
  db.close?.();
}

for (const seed of [11, 2027]) await run(seed);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
