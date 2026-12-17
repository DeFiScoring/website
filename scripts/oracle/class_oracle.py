#!/usr/bin/env python3
"""Independent calculation oracle for the asset-class risk library (DFS-20261218-S13).

Recomputes the numeric features of worker/lib/common-dimensions.js, the class
evaluators (class-native, class-protocol-token, class-stablecoin,
class-derivative, class-nft) and worker/lib/risk/synthetic-leverage.js from
their written definitions in docs/models/oracles.md, in a different language
and, where it helps, by a different method (brute force over all pairs,
recursion with memo, interval union). Exact Fraction arithmetic is used
wherever the definition is exact; floats only where a logarithm or square
root is required.

Standard library only. Reads a JSON list of cases on stdin:
    [{"id": "...", "fn": "...", "args": {...}}, ...]
and writes a JSON list of results:
    [{"id": "...", "out": {...}}, ...]
Exact values are written as "n/d" strings; floats as JSON numbers.

This oracle is implementation evidence (does the code compute what the card
says). It is not validation against outcomes and supports no rating.
"""
import json
import math
import re
import sys
from datetime import datetime
from fractions import Fraction as F

DAY_MS = 86_400_000
HOUR_MS = 3_600_000
MIN_LADDER_STEPS = 3
EXCLUSION_REASONS = {"custodial", "bridge", "contract", "burn", "issuer_treasury"}
NFT_EXCLUDED_KINDS = {"escrow", "staking", "bridge"}
LOOKTHROUGH = {"wraps": "forward", "bridged_from": "forward", "receipt_of": "forward", "underlying_of": "reverse"}


def q(x):
    """Exact value of a JSON number or decimal string."""
    if isinstance(x, bool) or x is None:
        raise ValueError("not a number")
    if isinstance(x, str):
        return F(x)
    return F(x)  # a float's exact binary value; the code under test uses the same doubles


def qs(fr):
    return f"{fr.numerator}/{fr.denominator}"


def ms(t):
    if isinstance(t, (int, float)):
        return int(t)
    return int(datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp() * 1000)


def finite_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


# ── common dimensions ───────────────────────────────────────────────────────

def ladder_problem(ladder):
    if not isinstance(ladder, list) or len(ladder) < MIN_LADDER_STEPS:
        return "ladder_too_short"
    if any((not finite_num(x)) or x <= 0 for x in ladder) or any(ladder[i] <= ladder[i - 1] for i in range(1, len(ladder))):
        return "ladder_not_increasing"
    return None


def exit_cost_order_book(a):
    """Selling notional/mid base units into bids, best price first. Cost in bps of notional."""
    lp = ladder_problem(a["ladder"])
    if lp:
        return {"state": "insufficient", "reason": lp}
    mid, bids = a.get("mid"), a.get("bids") or []
    if not finite_num(mid) or mid <= 0 or not bids:
        return {"state": "insufficient", "reason": "depth_required"}
    book = sorted(((q(b["price"]), q(b["size"])) for b in bids if finite_num(b.get("price")) and finite_num(b.get("size")) and b["price"] > 0 and b["size"] > 0),
                  key=lambda x: -x[0])
    depth = sum((s for _, s in book), F(0))
    steps = []
    for n in a["ladder"]:
        want = q(n) / q(mid)
        if want > depth:
            steps.append({"notional": n, "state": "insufficient_depth", "filled_fraction": float(depth / want)})
            continue
        left, proceeds = want, F(0)
        for price, size in book:
            take = min(left, size)
            proceeds += take * price
            left -= take
            if left == 0:
                break
        steps.append({"notional": n, "state": "assessed", "cost_bps": float((1 - proceeds / q(n)) * 10_000)})
    return {"state": "assessed", "steps": steps}


def exit_cost_constant_product(a):
    """x·y = k pool. Proceeds of dx·(1−fee) in; cost relative to notional at the pool mid."""
    lp = ladder_problem(a["ladder"])
    if lp:
        return {"state": "insufficient", "reason": lp}
    rb, rq, fee = a.get("reserve_base"), a.get("reserve_quote"), a.get("fee", 0)
    if not (finite_num(rb) and finite_num(rq) and rb > 0 and rq > 0 and finite_num(fee) and 0 <= fee < 1):
        return {"state": "insufficient", "reason": "depth_required"}
    rb, rq, fee = q(rb), q(rq), q(fee)
    mid = rq / rb
    steps = []
    for n in a["ladder"]:
        dx = q(n) / mid
        k = rb * rq
        out = rq - k / (rb + dx * (1 - fee))  # invariant form, not the closed form
        steps.append({"notional": n, "state": "assessed", "cost_bps": float((1 - out / q(n)) * 10_000)})
    return {"state": "assessed", "steps": steps}


def realized_volatility(a):
    p, ppy = a["prices"], a.get("periods_per_year")
    if not isinstance(p, list) or len(p) < 3 or any((not finite_num(x)) or x <= 0 for x in p) or not finite_num(ppy):
        return {"state": "insufficient"}
    r = [math.log(p[i] / p[i - 1]) for i in range(1, len(p))]
    m = math.fsum(r) / len(r)
    var = math.fsum((x - m) ** 2 for x in r) / (len(r) - 1)
    return {"state": "assessed", "realized_volatility": math.sqrt(var) * math.sqrt(ppy), "returns": len(r)}


def max_drawdown(a):
    """Brute force over every (peak, trough) pair, peak at or before trough.
    Ties: the earliest trough reaching the maximum, measured from the earliest highest peak before it."""
    p = a["prices"]
    if not isinstance(p, list) or len(p) < 2 or any((not finite_num(x)) or x <= 0 for x in p):
        return {"state": "insufficient"}
    x = [q(v) for v in p]
    best, bi, bj = F(0), 0, 0
    for j in range(len(x)):
        pk = max(range(j + 1), key=lambda i: (x[i], -i))
        dd = (x[pk] - x[j]) / x[pk]
        if dd > best:
            best, bi, bj = dd, pk, j
    return {"state": "assessed", "max_drawdown": qs(best), "peak_index": bi, "trough_index": bj}


def max_peg_deviation(a):
    p, ref = a["prices"], a.get("reference_value")
    if not p or not finite_num(ref) or ref <= 0:
        return {"state": "insufficient"}
    return {"state": "assessed", "max_peg_deviation": float(max(abs(q(v) / q(ref) - 1) for v in p))}


def top_n_share(a):
    """Top-n share of non-excluded holders; addresses compared exactly (no chain policy)."""
    excluded, n, bal = a.get("excluded", []), a.get("n"), a.get("balances")
    if any(not e.get("address") or e.get("reason") not in EXCLUSION_REASONS for e in excluded):
        return {"state": "insufficient", "reason": "exclusion_without_reason"}
    if not isinstance(n, int) or n < 1 or not isinstance(bal, list):
        return {"state": "insufficient", "reason": "bad_parameters"}
    ex = {e["address"] for e in excluded}
    holders = {}
    for b in bal:
        amt = b.get("amount")
        if not (finite_num(amt) and amt > 0) or b["address"] in ex:
            continue
        if b["address"] in holders and holders[b["address"]] != q(amt):
            return {"state": "insufficient", "reason": "conflicting_balances_for_one_holder"}
        holders[b["address"]] = q(amt)
    vals = sorted(holders.values(), reverse=True)
    total = sum(vals, F(0))
    if total == 0 or len(vals) < n:
        return {"state": "insufficient", "reason": "too_few_holders"}
    return {"state": "assessed", "share": float(sum(vals[:n], F(0)) / total), "holders": len(vals)}


# ── stablecoin ───────────────────────────────────────────────────────────────

def reserve_evidence(a):
    conf, abst, as_of = a.get("confidence_age_days"), a.get("abstain_age_days"), ms(a["as_of"])
    if not (finite_num(conf) and finite_num(abst)):
        return {"state": "parameters_unset"}
    dated = [x for x in a.get("attestations") or [] if x.get("date") and ms(x["date"]) <= as_of]
    if not dated:
        return {"state": "insufficient"}
    latest = max(ms(x["date"]) for x in dated)
    age = F(as_of - latest, DAY_MS)
    return {"state": "stale" if age > q(abst) else "assessed", "age_days": float(age), "confidence_lowered": age > q(conf)}


def collateral_feature(a):
    thr = a.get("threshold")
    if not finite_num(thr):
        return {"state": "parameters_unset"}
    lo, hi = ms(a["window"]["start"]), ms(a["window"]["end"])
    pts = [p for p in a.get("series") or [] if lo <= ms(p["t"]) <= hi]
    if not pts:
        return {"state": "insufficient"}
    breaches = sorted((ms(p["t"]), p["t"]) for p in pts if q(p["ratio"]) < q(thr))
    return {"state": "assessed", "min_ratio": float(min(q(p["ratio"]) for p in pts)), "below_threshold": bool(breaches),
            "first_breach": breaches[0][1] if breaches else None}


# ── protocol token ───────────────────────────────────────────────────────────

def unlocked_between(a):
    """Tranches at their instant in (from, to]; streams pro rata to the overlap of their span."""
    lo, hi, s = ms(a["from"]), ms(a["to"]), F(0)
    for u in a["schedule"]:
        amt = u.get("amount")
        if not finite_num(amt) or amt < 0:
            continue
        if u.get("t") is not None:
            t = ms(u["t"])
            if lo < t <= hi:
                s += q(amt)
        elif u.get("start") is not None and u.get("end") is not None and ms(u["end"]) > ms(u["start"]):
            st, en = ms(u["start"]), ms(u["end"])
            ov = min(en, hi) - max(st, lo)
            if ov > 0:
                s += q(amt) * F(ov, en - st)
    return {"unlocked": float(s)}


# ── native ───────────────────────────────────────────────────────────────────

def union_ms(intervals, lo, hi):
    iv = sorted((max(s, lo), min(e, hi)) for s, e in intervals)
    total, cur = 0, None
    for s, e in iv:
        if e <= s:
            continue
        if cur and s <= cur[1]:
            cur[1] = max(cur[1], e)
        else:
            if cur:
                total += cur[1] - cur[0]
            cur = [s, e]
    if cur:
        total += cur[1] - cur[0]
    return total


def native_top_share(a):
    xs = sorted((q(x) for x in a.get("shares") or [] if finite_num(x) and x >= 0), reverse=True)
    if not xs:
        return {"top_share": None}
    return {"top_share": float(sum(xs[: a["n"]], F(0)))}


def outage_hours(a):
    """Hours of the window covered by at least one halt (or degraded) report: an hour is halted once,
    however many sources report it."""
    lo, hi = a["from"], a["to"]
    out = {}
    for kind in ("halt", "degraded"):
        iv = [(ms(i["start"]), ms(i["end"])) for i in a["incidents"] if i.get("kind") == kind]
        out[kind + "_hours"] = float(F(union_ms(iv, lo, hi), HOUR_MS))
    return out


def unobserved_hours(a):
    iv = [(ms(g["start"]), ms(g["end"])) for g in a["gaps"]]
    return {"hours": float(F(union_ms(iv, a["from"], a["to"]), HOUR_MS))}


# ── derivative, LST, LP and bridged positions ────────────────────────────────

def norm_edges(edges, as_of):
    t, out = ms(as_of), {}
    for e in edges:
        d = LOOKTHROUGH.get(e.get("kind"))
        if not d or e.get("state") == "closed":
            continue
        if not (ms(e["valid_from"]) <= t and (e.get("valid_to") is None or t < ms(e["valid_to"]))):
            continue
        r = e.get("ratio")
        ratio = F(r) if isinstance(r, str) and r and F(r) != 0 else None
        if ratio is not None and d == "reverse":
            ratio = 1 / ratio
        frm, to = (e["from_id"], e["to_id"]) if d == "forward" else (e["to_id"], e["from_id"])
        usable = ratio is not None and e.get("state") != "disputed" and e.get("source_ref") and e.get("observed_at") is not None
        out.setdefault(frm, []).append((to, ratio, usable))
    return out


class Unresolved(Exception):
    pass


def units_of(node, idx, max_depth, memo, stack):
    """{underlying: units per unit of node} by recursion; a cycle or an unusable edge raises."""
    if node in stack:
        raise Unresolved("loop")
    if node not in idx:
        return {node: F(1)}, 0
    if node in memo:
        return memo[node]
    acc, depth = {}, 0
    for to, ratio, usable in idx[node]:
        if not usable:
            raise Unresolved("edge_unusable")
        sub, d = units_of(to, idx, max_depth, memo, stack | {node})
        depth = max(depth, d + 1)
        for k, v in sub.items():
            acc[k] = acc.get(k, F(0)) + ratio * v
    if depth > max_depth:
        raise Unresolved("depth")
    memo[node] = (acc, depth)
    return acc, depth


def attribute_exposure(a):
    idx, lim = norm_edges(a["edges"], a["as_of"]), a["limits"]
    seen, total, dedup, unresolved = set(), {}, [], []
    for h in a["holdings"]:
        k = h.get("observation_key")
        if not k:
            unresolved.append({"subject_id": h.get("subject_id"), "state": "unkeyed_observation"})
            continue
        if k in seen:
            dedup.append(k)
            continue
        seen.add(k)
        legs = h["legs"] if h.get("type") == "lp" else [{"subject_id": h["subject_id"], "amount": h["amount"]}]
        for l in legs:
            amt = l.get("amount")
            if not (isinstance(amt, str) and re.fullmatch(r"\d+(\.\d+)?", amt)):
                unresolved.append({"subject_id": l.get("subject_id"), "state": "amount_not_exact"})
                continue
            try:
                w, _ = units_of(l["subject_id"], idx, lim["max_depth"], {}, frozenset())
            except Unresolved as e:
                unresolved.append({"subject_id": l["subject_id"], "state": str(e)})
                continue
            for sid, u in w.items():
                total[sid] = total.get(sid, F(0)) + F(amt) * u
    return {"state": "partial" if unresolved else "complete", "exposure": {k: qs(v) for k, v in sorted(total.items())},
            "deduplicated": dedup, "unresolved": sorted(u["state"] for u in unresolved)}


def cohort_supply(a):
    """A representation's supply is a claim on its immediate underlying only (one hop)."""
    idx = norm_edges(a["edges"], a["as_of"])
    own, claims = {}, {}
    for s in a["supplies"]:
        own[s["subject_id"]] = F(s["supply"])
        for to, ratio, _ in idx.get(s["subject_id"], []):
            claims[to] = claims.get(to, F(0)) + F(s["supply"]) * ratio
    canonical = {k: qs(v) for k, v in sorted(own.items()) if k not in idx}
    divergent = sorted(k for k, v in claims.items() if k in own and v > own[k])
    missing = sorted(k for k in claims if k not in own)
    return {"canonical": canonical, "claims": {k: qs(v) for k, v in sorted(claims.items())}, "divergent": divergent, "missing": missing}


def loop_leverage(a):
    ltv, loops = a.get("ltv"), a.get("loops")
    if not finite_num(ltv) or ltv < 0 or ltv >= 1 or not isinstance(loops, int) or isinstance(loops, bool) or loops < 0:
        return {"leverage": None}
    x = q(ltv)
    return {"leverage": float(sum((x ** k for k in range(loops + 1)), F(0)))}


def operator_concentration(a):
    xs = [q(o["stake"]) for o in a["operators"] if finite_num(o.get("stake")) and o["stake"] >= 0]
    tot = sum(xs, F(0))
    if not xs or tot <= 0:
        return {"top_share": None}
    return {"top_share": float(max(xs) / tot), "operators": len(xs)}


def depeg_feature(a):
    """Longest run of consecutive observations above the threshold, first to last observation of the run."""
    pts = sorted(((ms(p["t"]), q(p["discount"])) for p in a["series"] if finite_num(p.get("discount"))), key=lambda x: x[0])
    if len(pts) < 2:
        return {"max_discount": None}
    thr, longest, i = q(a["threshold"]), F(0), 0
    while i < len(pts):
        if pts[i][1] > thr:
            j = i
            while j + 1 < len(pts) and pts[j + 1][1] > thr:
                j += 1
            longest = max(longest, F(pts[j][0] - pts[i][0], DAY_MS))
            i = j + 1
        else:
            i += 1
    return {"max_discount": float(max(d for _, d in pts)), "longest_below_days": float(longest), "observations": len(pts)}


# ── NFT collections ──────────────────────────────────────────────────────────

def is_item_bid(l):
    return l.get("token_id") is not None or l.get("trait") is not None or (l.get("scope") is not None and l.get("scope") != "collection")


def bid_depth(a):
    seen, lv = set(), []
    for l in a["levels"]:
        oid = l.get("order_id")
        if oid is not None:
            if oid in seen:
                continue
            seen.add(oid)
        if is_item_bid(l) or not finite_num(l.get("price")) or l["price"] <= 0 or not isinstance(l.get("quantity"), int) or l["quantity"] <= 0:
            continue
        lv.append((q(l["price"]), l["quantity"]))
    lv.sort(key=lambda x: -x[0])
    units = [p for p, n in lv for _ in range(n)]  # one entry per item: a different method from level walking
    out = []
    for n in a["quantities"]:
        if n > len(units):
            out.append({"quantity": n, "state": "insufficient_depth", "fillable": len(units)})
        else:
            v = sum(units[:n], F(0))
            out.append({"quantity": n, "state": "assessed", "value": float(v), "avg_price": float(v / n)})
    return {"steps": out}


def nft_holder_concentration(a):
    xs = [b["count"] for b in a["balances"] if isinstance(b.get("count"), int) and b["count"] > 0 and b.get("kind") not in NFT_EXCLUDED_KINDS]
    if not xs:
        return {"top_share": None}
    return {"top_share": float(F(max(xs), sum(xs))), "unique_holders": len(xs), "items_counted": sum(xs),
            "items_excluded": sum(b.get("count") or 0 for b in a["balances"] if b.get("kind") in NFT_EXCLUDED_KINDS)}


def wash_filter(a):
    tr, rv, zmin = a["trades"], set(a["reward_venues"]), a["zero_fee_min_price"]
    flags = [set() for _ in tr]
    for i, t in enumerate(tr):
        if t.get("buyer") and t["buyer"] == t.get("seller"):
            flags[i].add("self_trade")
        if t.get("venue") in rv:
            flags[i].add("reward_venue")
        if t.get("fee") == 0 and t["price"] >= zmin:
            flags[i].add("zero_fee")
    for i, x in enumerate(tr):
        for j, y in enumerate(tr):
            if i == j or x.get("token_id") is None or x.get("token_id") != y.get("token_id"):
                continue
            later = ms(y["t"]) > ms(x["t"]) or (ms(y["t"]) == ms(x["t"]) and j > i)
            if later and x["seller"] == y["buyer"] and x["buyer"] == y["seller"]:
                flags[i].add("circular_flow")
                flags[j].add("circular_flow")
    kept = [t for t, f in zip(tr, flags) if not f]
    counts = {k: sum(1 for f in flags if k in f) for k in ("self_trade", "circular_flow", "reward_venue", "zero_fee")}
    return {"kept": len(kept), "kept_volume": float(sum((q(t["price"]) for t in kept), F(0))), "flagged": counts}


# ── synthetic margin and PT leverage (#771) ──────────────────────────────────

def transfer_ceiling(a):
    bal = {}
    for b in a["balances"]:
        v = F(b["amount"])
        if b["id"] in bal and bal[b["id"]] != v:
            return {"state": "conflicting_balance", "transfer_ceiling": None}
        bal[b["id"]] = v
    equity = sum(bal.values(), F(0))
    req = max(F(a["initial_margin"]), F(a["notional"]) * F(a["retention_rate"]))
    return {"state": "assessed", "equity": qs(equity), "transfer_ceiling": qs(max(F(0), equity - req))}


def retention_buffer(a):
    usable = sum((F(r["amount"]) for r in a.get("rebates", []) if r.get("reconciled_receipt")), F(0))
    return {"buffer": qs(F(a["remaining_margin"]) + usable - F(a["notional"]) * F(a["retention_rate"]))}


def stress_matched(a):
    """Funding owed comes out of margin; funding receivable is a contingent credit, never added."""
    long_q, short_q, px = F(a.get("long_qty", a["underlying_qty"])), F(a.get("short_qty", a["underlying_qty"])), F(a["price"])
    funding = short_q * px * F(a["funding_rate_per_day"]) * a["days"]
    owed, m = max(F(0), funding), F(a["margin"])
    return {"net_directional": qs((long_q - short_q) * px), "underlying_counted_once": qs(long_q * px),
            "funding_cost": qs(funding), "unavailable_margin": qs(min(m, owed)), "margin_after_funding": qs(max(F(0), m - owed))}


FNS = {f.__name__: f for f in [exit_cost_order_book, exit_cost_constant_product, realized_volatility, max_drawdown, max_peg_deviation,
                                top_n_share, reserve_evidence, collateral_feature, unlocked_between, native_top_share, outage_hours,
                                unobserved_hours, attribute_exposure, cohort_supply, loop_leverage, operator_concentration, depeg_feature,
                                bid_depth, nft_holder_concentration, wash_filter, transfer_ceiling, retention_buffer, stress_matched]}


def main():
    cases = json.load(sys.stdin)
    out = []
    for c in cases:
        try:
            out.append({"id": c["id"], "out": FNS[c["fn"]](c["args"])})
        except Exception as e:  # an oracle error is a result, never a silent pass
            out.append({"id": c["id"], "error": f"{type(e).__name__}: {e}"})
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
