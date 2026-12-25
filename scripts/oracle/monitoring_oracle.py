#!/usr/bin/env python3
"""Independent oracle for monitoring indicators (#526) and dependency profiles (#521).

Written from docs/models/oracles-monitoring.md, not from the JavaScript.
Standard library only, exact fractions throughout. Reads
{"monitoring": [...], "dependencies": [...]} on stdin and writes the results in
the same order. Implementation evidence only, not validation against outcomes.
"""
import json
import re
import sys
from decimal import Decimal, ROUND_HALF_EVEN, localcontext
from fractions import Fraction

PLAIN = re.compile(r"-?\d+(\.\d+)?\Z")


def number(text):
    """A plain decimal string as a Fraction, else None."""
    return Fraction(text) if isinstance(text, str) and PLAIN.match(text) else None


def places(x, digits):
    """A fraction as a decimal string with at most `digits` places, half to even, no trailing zeros."""
    scaled = x * 10**digits
    whole = scaled.numerator // scaled.denominator
    rest = scaled - whole
    if rest > Fraction(1, 2) or (rest == Fraction(1, 2) and whole % 2):
        whole += 1
    with localcontext() as ctx:
        ctx.prec = 400
        text = format(Decimal(whole).scaleb(-digits), "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


# ---- monitoring ----------------------------------------------------------

def share(top, bottom):
    return None if bottom == 0 else Fraction(top, bottom)


def total_variation(now, before):
    """Half the summed gap between two label distributions."""
    if not now or not before:
        return None
    labels = set(now) | set(before)
    return sum(abs(Fraction(now.count(x), len(now)) - Fraction(before.count(x), len(before))) for x in labels) / 2


def kolmogorov_smirnov(a, b):
    """Largest gap between two empirical distribution functions, looked up at every observed value."""
    if not a or not b:
        return None
    return max(abs(Fraction(sum(v <= x for v in a), len(a)) - Fraction(sum(v <= x for v in b), len(b))) for x in a + b)


def indicators(case):
    now = [i for i in case["current"] if i["version"] == case["version"]]
    before = None if case["previous"] is None else [i for i in case["previous"] if case["classes"].get(i["version"]) == case["classes"][case["version"]]]
    rated = [i for i in now if i["state"] == "rated"]
    out = {}
    if before is None or not now:
        out["band_distribution_shift"] = out["band_change_share"] = None
    else:
        was = {i["subject"]: i["label"] for i in before if i["state"] == "rated"}
        out["band_distribution_shift"] = total_variation([i["label"] for i in rated], list(was.values()))
        both = [i for i in rated if i["subject"] in was]
        out["band_change_share"] = share(sum(was[i["subject"]] != i["label"] for i in both), len(both))
    named = {i["reason"] for i in now if i["state"] != "rated"}
    named |= {i["reason"] for i in before or [] if i["state"] != "rated" and i["version"] == case["version"]}
    for reason in named - {None}:
        out["abstention_rate:" + reason] = share(sum(i["state"] != "rated" and i["reason"] == reason for i in now), len(now))
    out["coverage"] = share(len(rated), len(now))
    linked = [f for i in now for f in i["features"]]
    out["stale_or_conflicting_input_share"] = share(sum(f["status"] in ("stale", "conflicting") for f in linked), len(linked))
    window = case["window"]
    for key in case["feature_keys"]:
        current = [number(f["value"]) for f in linked if f["key"] == key and f["value"] is not None]
        reference = []
        if window:
            known = [r for r in case["history"] if r["computed_at"] <= window["to"]]
            replaced = {r["supersedes"] for r in known}
            subjects = {i["subject"] for i in now}
            reference = [number(r["value"]) for r in known if r["computed_at"] >= window["from"] and r["id"] not in replaced
                         and r["subject"] in subjects and r["key"] == key and r["value"] is not None]
        out["feature_shift:" + key] = None if None in current + reference else kolmogorov_smirnov(reference, current)
    return out


def status(value, limit):
    if value is None:
        return "insufficient_history"
    if not limit or not str(limit.get("source") or "").strip():
        return "limit_not_set"
    sides = [s for s in ("max", "min") if limit.get(s) is not None]
    bound = number(limit[sides[0]]) if len(sides) == 1 else None
    if bound is None or bound < 0:
        return "limit_not_set"
    return "breached" if (value > bound if sides[0] == "max" else value < bound) else "within_limits"


def monitoring(case):
    out = {}
    for name, value in indicators(case).items():
        out[name] = {"value": None if value is None else [value.numerator, value.denominator], "status": status(value, case["limits"].get(name))}
    return out


# ---- dependency profiles -------------------------------------------------

def backing(c):
    held, minted = number(c.get("escrowed")), number(c.get("minted"))
    if held is None or minted is None or held < 0 or minted < 0:
        return {"state": "unknown"}
    return {"state": "unreconciled" if held < minted else "reconciled", "difference": str(abs(held - minted))}


def feed_age(c):
    past = [t for t in c["updates"] if t <= c["as_of"]]
    beat = c["heartbeat_s"]
    if not past or beat is None or beat <= 0:
        return {"state": "unknown"}
    age = Fraction(c["as_of"] - max(past), 1000)
    return {"state": "stale_beyond_rule" if age > beat else "within_rule", "age": str(age), "overdue": str(max(Fraction(0), age - beat))}


def divergence(c):
    feed, market = number(c["feed"]), number(c["market"])
    if feed is None or market is None or market == 0 or not c["corroborated"]:
        return {"state": "unknown"}
    return {"state": "value", "value": places((feed - market) / market, 12)}


def cusum(c):
    """Page's two-sided scheme from its closed form: the last cumulative sum less its running minimum (0 included)."""
    target, k, h = (number(c[x]) for x in ("target", "k", "h"))
    if None in (target, k, h) or k < 0 or h <= 0:
        return {"ok": False}
    series = [number(x) for x in c["series"]]
    for sign_name, sign in (("up", 1), ("down", -1)):
        total, low, stats = Fraction(0), Fraction(0), []
        for x in series:
            total += sign * (x - target) - k
            low = min(low, total)
            stats.append(total - low)
        c[sign_name] = stats
    for i in range(len(series)):
        for side in ("up", "down"):
            if c[side][i] > h:
                return {"ok": True, "flagged": True, "index": i, "side": side, "statistic": str(c[side][i])}
    return {"ok": True, "flagged": False}


def exposure(c):
    total, rows = Fraction(0), {}
    for asset in sorted(set(c["assets"])):
        dated = [x for x in c["caps"] if x["asset_id"] == asset and x["as_of"] <= c["as_of"]]
        newest = max((x["as_of"] for x in dated), default=None)
        values = {number(x["value"]) for x in dated if x["as_of"] == newest} - {None}
        values = {v for v in values if v >= 0}
        rows[asset] = "priced" if len(values) == 1 else "conflicting" if values else "unpriced"
        if len(values) == 1:
            total += values.pop()
    missing = sum(s != "priced" for s in rows.values())
    return {"rows": rows, "total": str(total), "unpriced_share": places(Fraction(missing, len(rows)), 12) if rows else None,
            "state": "none_recorded" if not rows else "partial" if missing else "complete"}


DEPENDENCIES = {"backing": backing, "feed_age": feed_age, "divergence": divergence, "cusum": cusum, "exposure": exposure}

if __name__ == "__main__":
    data = json.load(sys.stdin)
    json.dump({"monitoring": [monitoring(c) for c in data["monitoring"]],
               "dependencies": [DEPENDENCIES[c["fn"]](c) for c in data["dependencies"]]}, sys.stdout)
