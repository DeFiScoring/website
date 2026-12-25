#!/usr/bin/env python3
"""Independent oracle for market-quality series (#512, #177).

Written from docs/data-contracts/market-quality.md, not from the JavaScript.
Standard library only; no code shared with worker/lib/return-series.js. Prices,
ratios and limits are exact Fractions. Each point is worked out on its own from
the full list of observations, with no state carried from the point before.
Logarithms use 50-digit decimals. Drawdown compares every pair of points.
Reads {"cases": [...]} on stdin and writes one result per case.
Implementation evidence only.
"""
import json
import re
import sys
from datetime import datetime, timezone
from decimal import Decimal, getcontext
from fractions import Fraction
from math import prod

getcontext().prec = 50
DECIMAL = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?")
# A stored figure is a double: outside this range it cannot be held.
TOP, BOTTOM = Fraction(sys.float_info.max), Fraction(5e-324) / 2


def exact(text):
    """A decimal text as a Fraction, or None when it is not one."""
    text = "" if text is None else str(text).strip()
    return Fraction(Decimal(text)) if DECIMAL.fullmatch(text) else None


def price(text):
    v = exact(text)
    return v if v is not None and holds(v) else None


def holds(v):
    return BOTTOM < v <= TOP


def ms(text):
    try:
        d = datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return None
    return round((d - datetime(1970, 1, 1, tzinfo=timezone.utc)).total_seconds() * 1000)


def edge_ratio(e):
    if e.get("ratio") is not None:
        return price(e["ratio"])
    return Fraction(1) if e["kind"] == "migrated_to" else None


def successors(subject, edges):
    """[(subject, start or None, ratio or None)]: a None ratio leaves every earlier point without units."""
    steps, seen, start_before = [], {subject}, None
    while True:
        out = [e for e in edges if e["from"] == subject]
        if not out:
            return steps
        starts, targets, ratios = {ms(e.get("effective_at")) for e in out}, {e["to"] for e in out}, {edge_ratio(e) for e in out}
        target = min(targets)
        if target in seen:
            return steps
        start = None if None in starts or len(targets) > 1 else min(starts)
        agreed = len(starts) == len(targets) == len(ratios) == 1 and start is not None
        in_order = not steps or (start_before is not None and start is not None and start >= start_before)
        steps.append((target, start, next(iter(ratios)) if agreed and in_order else None))
        seen.add(target)
        subject, start_before = target, start


def last_print(obs):
    """(print, conflicting) of one source and subject in one interval."""
    if not obs:
        return None, False
    newest = max(ms(o["observed_at"]) for o in obs)
    tied = [o for o in obs if ms(o["observed_at"]) == newest]
    values = {exact(o["value_text"]) for o in tied}
    return min(tied, key=lambda o: o["observation_id"]), len(values) > 1


def median(values):
    s = sorted(values)
    return (s[(len(s) - 1) // 2] + s[len(s) // 2]) / 2


def series(spec, observations, limits):
    lim = {k: None if v is None else Fraction(str(v)) for k, v in limits.items()}
    start, end, step = ms(spec["window_start"]), ms(spec["window_end"]), spec["interval_seconds"] * 1000
    chain = [(spec["subject_id"], None, None)] + successors(spec["subject_id"], spec["lifecycle_edges"])
    grid = list(range(start, end + 1, step))

    def owner(t):
        held = [i for i, (_, since, _) in enumerate(chain) if i == 0 or (since is not None and since <= t)]
        return held[-1]

    def inside(t):
        return [o for o in observations if t <= ms(o["observed_at"]) < t + step]

    def candidate(t):
        return last_print([o for o in inside(t) if o["source_id"] == spec["primary_source"] and o["subject_id"] == chain[owner(t)][0]])

    points = []
    for i, t in enumerate(grid):
        cand, conflict = candidate(t)
        if cand is None:
            points.append({"state": "gap", "flags": ["venue_outage_gap"], "volume_flags": [], "value": None})
            continue
        flags, volume_flags = set(), []
        ratios = [r for _, _, r in chain[owner(t) + 1:]]
        stated, raw = exact(cand["value_text"]), price(cand["value_text"])
        value = raw
        if None in ratios:
            flags.add("lifecycle_break")
        elif raw is not None:
            for r in ratios:
                value /= r
            if not holds(value):
                value = None
        if raw is None or (value is None and None not in ratios):
            flags.add("unusable_value")
        if conflict:
            flags.add("conflicting_value")
        if lim["repeated_stale_max_repeats"] is not None:
            run = 0
            for back in reversed(grid[:i]):
                earlier, _ = candidate(back)
                if earlier is None or exact(earlier["value_text"]) != exact(cand["value_text"]):
                    break
                run += 1
            if run > lim["repeated_stale_max_repeats"]:
                flags.add("repeated_stale")
        volume, depth = exact(cand.get("volume_text")), exact(cand.get("depth_text"))
        if lim["thin_liquidity_min_volume"] is not None and volume is not None and volume < lim["thin_liquidity_min_volume"]:
            flags.add("thin_liquidity")
        if lim["inflated_volume_max_turnover"] is not None and volume is not None and depth is not None and depth > 0 \
                and volume / depth > lim["inflated_volume_max_turnover"]:
            volume_flags.append("inflated_volume")
        far, need = lim["cross_source_max_deviation"], lim["cross_source_min_agreeing"]
        if far is not None and need is not None and stated is not None:
            others = []
            for source in {o["source_id"] for o in inside(t)} - {spec["primary_source"]}:
                other, split = last_print([o for o in inside(t) if o["source_id"] == source and o["subject_id"] == chain[owner(t)][0]])
                if other is not None and not split and price(other["value_text"]) is not None:
                    others.append(price(other["value_text"]))
            if others and len(others) >= need:
                mid = median(others)
                if sum(abs(x - mid) <= far * mid for x in others) >= need and abs(stated - mid) > far * mid:
                    flags.add("cross_source_outlier")
        state = "excluded" if flags else "used" if prod(ratios) == 1 else "adjusted"
        points.append({"state": state, "flags": sorted(flags), "volume_flags": volume_flags, "value": None if flags else value})
    return chain[-1][0], points


def solve(case):
    expressed_in, points = series(case["spec"], case["observations"], case["limits"])
    usable = [i for i, p in enumerate(points) if p["value"] is not None]
    ln = {i: (Decimal(points[i]["value"].numerator).ln() - Decimal(points[i]["value"].denominator).ln()) for i in usable}
    returns = [(i, ln[i] - ln[i - 1]) for i in usable if i - 1 in ln]
    minimum = case["limits"]["min_points"]
    enough = minimum is not None and len(usable) >= minimum
    periods = case["periods_per_year"]
    volatility = drawdown = None
    if enough and len(returns) >= 2 and periods > 0:
        r = [x for _, x in returns]
        # Sum over pairs: no mean is formed.
        pairs = sum(((a - b) ** 2 for k, a in enumerate(r) for b in r[:k]), Decimal(0))
        volatility = float((pairs / (len(r) * (len(r) - 1)) * Decimal(periods)).sqrt())
    if enough and len(usable) >= 2:
        v = {i: points[i]["value"] for i in usable}
        depth = max((v[a] - v[b]) / v[a] for a in usable for b in usable if a <= b)
        drawdown = float(depth)
    return {
        "id": case["id"], "expressed_in": expressed_in, "state": "sufficient" if enough else "insufficient",
        "points": [{**p, "flags": sorted(p["flags"]), "value": None if p["value"] is None else float(p["value"])} for p in points],
        "returns": [[i, float(x)] for i, x in returns], "volatility": volatility, "drawdown": drawdown,
    }


if __name__ == "__main__":
    json.dump([solve(c) for c in json.load(sys.stdin)["cases"]], sys.stdout)
