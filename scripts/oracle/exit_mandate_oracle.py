"""Independent fixture oracle for X5 (#825) and X7 (#827); standard library only.

Generates or checks artificial cases for exits that share depth and quotes, and
for portfolio limits. Written from the contracts risk-exit-depth.md and
risk-mandate.md, not from the JavaScript. Depth is found by bisection on the
constant-product trade itself, not from the closed formula the module uses.

    python3 -I scripts/oracle/exit_mandate_oracle.py            # check
    python3 -I scripts/oracle/exit_mandate_oracle.py --write    # regenerate
"""
import argparse
import json
from fractions import Fraction as F
from pathlib import Path
import random
from itertools import product

OUT = Path(__file__).resolve().parents[2] / "test/fixtures/risk-exit-mandate-oracle.json"


def average_vs_mid(x, y, fee, size):
    net = size * (1 - fee)
    return (y * net / (x + net) / size) / (y / x)


def depth_bounds(pool, slip):
    """Bisection bracket [lo, hi] holding the largest size within the limit."""
    x, y, fee = (F(pool[k]) for k in ("x", "y", "fee"))
    ok = lambda s: average_vs_mid(x, y, fee, s) >= 1 - slip
    if not ok(F(1, 10 ** 12)):
        return F(0), F(0)
    lo, hi = F(0), x * 1000
    for _ in range(80):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if ok(mid) else (lo, mid)
    return lo, hi


def exits(case):
    """Serve one unit of size at a time, so capacity can only be spent once."""
    lo, hi = depth_bounds(case["pool"], F(case["max_slippage"]))
    # The fixtures are chosen so the limit is a whole number of units.
    depth = round((lo + hi) / 2)
    assert abs(depth - (lo + hi) / 2) < F(1, 10 ** 6), case
    quotes = {}
    for quote in case["quotes"]:
        quotes.setdefault(quote["id"], set()).add((quote["size"], quote["state"]))
    room = [int(next(iter(v))[0]) for v in quotes.values() if len(v) == 1 and next(iter(v))[1] == "quoted"]
    left, out = [depth, sum(room)], []
    for e in case["exits"]:
        got = [0, 0, 0]
        for _ in range(int(e["amount"])):
            k = 0 if left[0] else 1 if left[1] else 2
            if k < 2:
                left[k] -= 1
            got[k] += 1
        out.append({"id": e["id"], "executable": str(got[0]), "conditional": str(got[1]), "unresolved": str(got[2])})
    return out


def limits(case):
    """Test every way the unknown grouping and the missing values could fall, instead of using bounds."""
    p, by = case["policy"], "issuer"
    limit = F(p["threshold"]["percent"]) / 100
    over = (lambda s: s > limit) if p["threshold"]["op"] == "gt" else (lambda s: s >= limit)
    rows = [r for r in case["positions"] if p["denominator"] == "portfolio_value" or r.get("assessed", True)]
    out = []
    for key in sorted({r["groups"][by] for r in case["positions"] if by in r["groups"]}):
        rows_valued = [r for r in rows if r["value"] is not None]
        total = sum((F(r["value"]) for r in rows_valued), F(0))
        if total == 0:
            out.append([key, "indeterminate", "zero_or_unknown_denominator"])
            continue
        known = [r for r in rows_valued if r["groups"].get(by) == key and r.get("assessed", True)]
        loose = [r for r in rows_valued if by not in r["groups"] or not r.get("assessed", True)]
        missing = [r for r in rows if r["value"] is None]
        if missing:
            # Try each missing value at nothing, at one and at far more than the whole portfolio, with every grouping.
            results = set()
            for amounts in product((F(0), F(1), F(10) ** 9), repeat=len(missing)):
                filled = rows_valued + [{**r, "value": v} for r, v in zip(missing, amounts)]
                fixed = [r for r in filled if r["groups"].get(by) == key and r.get("assessed", True)]
                free = [r for r in filled if by not in r["groups"] or not r.get("assessed", True)]
                whole = sum((F(r["value"]) for r in filled), F(0))
                for mask in range(2 ** len(free)):
                    part = fixed + [r for i, r in enumerate(free) if mask >> i & 1]
                    results.add(over(sum((F(r["value"]) for r in part), F(0)) / whole))
            out.append([key, "breach", "breach_whatever_the_missing_values"] if results == {True} else [key, "indeterminate", "missing_valuation"])
            continue
        results = set()
        for mask in range(2 ** len(loose)):
            part = known + [r for i, r in enumerate(loose) if mask >> i & 1]
            results.add(over(sum((F(r["value"]) for r in part), F(0)) / total))
        out.append([key, "indeterminate", "unattributed_exposure"] if len(results) == 2 else [key, "breach" if results.pop() else "clear", None])
    return out


def build():
    g = random.Random(825827)
    cases = {"exits": [], "limits": []}
    while len(cases["exits"]) < 60:
        slip = F(g.choice([1, 2, 4, 5, 10, 20]), 100)
        want = g.randrange(1, 120)
        x = want * (1 - slip) / slip  # without a fee, the limit is then `want`
        if x.denominator != 1:
            continue
        quotes = [{"id": "q%d" % i, "size": str(g.randrange(0, 60)), "state": g.choice(["quoted", "quoted", "disputed"])} for i in range(g.randrange(0, 4))]
        if quotes and g.random() < 0.5:
            quotes.append(dict(quotes[0]))
        if quotes and g.random() < 0.2:
            quotes.append({**quotes[0], "size": str(int(quotes[0]["size"]) + 1)})
        case = {"pool": {"x": str(x), "y": str(g.randrange(1, 5000)), "fee": "0"}, "max_slippage": str(slip), "quotes": quotes,
                "exits": [{"id": "e%d" % i, "amount": str(g.randrange(0, 120))} for i in range(g.randrange(1, 5))]}
        case["expected"] = exits(case)
        cases["exits"].append(case)
    for _ in range(120):
        rows = []
        for i in range(g.randrange(1, 7)):
            r = {"position_id": "p%d" % i, "value": None if g.random() < 0.08 else str(g.choice([0, 1, 2, 4, 5, 8, 10])), "groups": {} if g.random() < 0.2 else {"issuer": g.choice("ABC")}}
            if g.random() < 0.15:
                r["assessed"] = False
            rows.append(r)
        case = {"policy": {"threshold": {"percent": g.choice(["20", "25", "40", "50", "80"]), "op": g.choice(["gt", "ge"])}, "denominator": g.choice(["portfolio_value", "assessed_value"])}, "positions": rows}
        case["expected"] = limits(case)
        cases["limits"].append(case)
    while len(cases["limits"]) < 240:
        rows = [{"position_id": "p%d" % i, "value": None if g.random() < 0.3 else str(g.choice([0, 1, 2, 4, 5, 8, 10])),
                 "groups": {} if g.random() < 0.1 else {"issuer": g.choice("AAB")}, "assessed": g.random() > 0.15} for i in range(g.randrange(2, 6))]
        case = {"policy": {"threshold": {"percent": g.choice(["20", "50", "80"]), "op": g.choice(["gt", "ge"])}, "denominator": g.choice(["portfolio_value", "assessed_value"])}, "positions": rows}
        case["expected"] = limits(case)
        cases["limits"].append(case)
    return {"about": "Artificial cases for #825 and #827. Generated by scripts/oracle/exit_mandate_oracle.py; not market data.", **cases}


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--write", action="store_true")
    body = json.dumps(build(), separators=(",", ":")) + "\n"
    if p.parse_args().write:
        OUT.write_text(body)
    elif OUT.read_text() != body:
        raise SystemExit("fixture differs from the oracle: run with --write and review the change")
    print("exit_mandate_oracle: %d exits, %d limits" % tuple(len(json.loads(body)[k]) for k in ("exits", "limits")))
