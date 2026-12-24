"""Independent reference for worker/lib/risk/performance-ledger.js (#767).

Standard library only and no code shared with the ledger. Money-weighted rates
are solved with 60-digit decimals by secant steps inside a bracket on log
growth (the ledger bisects growth with fractions). Two-flow rates have the
closed form received / paid - 1. Time-weighted returns use Fraction.

    python3 scripts/oracle/performance_oracle.py            write the fixture
    python3 scripts/oracle/performance_oracle.py --check    compare with it
"""
import json
import random
import sys
from decimal import Decimal as D, getcontext
from fractions import Fraction as F
from pathlib import Path

getcontext().prec = 60
OUT = Path(__file__).resolve().parents[2] / "test/fixtures/risk-performance-oracle.json"
LOW, HIGH = D("0.000001"), D(1000000)


def signs(flows):
    s = [1 if x > 0 else -1 for x in flows if x]
    return sum(1 for a, b in zip(s, s[1:]) if a != b)


def rate(flows):
    flows = [D(x) for x in flows]
    if signs(flows) != 1:
        return "money_weighted_not_unique"
    last = max(i for i, x in enumerate(flows) if x)
    flows = flows[: last + 1]
    paid = [(i, x) for i, x in enumerate(flows) if x]
    if len(paid) == 2 and paid[1][0] - paid[0][0] == 1:
        g = -paid[1][1] / paid[0][1]
    else:
        def f(u):  # present value at growth e^u
            return sum(x * (-u * i).exp() for i, x in enumerate(flows))
        a, b = D(-40), D(40)
        fa = f(a)
        for _ in range(220):
            m = (a + b) / 2
            fm = f(m)
            if (fm > 0) == (fa > 0):
                a, fa = m, fm
            else:
                b = m
        g = ((a + b) / 2).exp()
    if g < LOW or g > HIGH:
        return "money_weighted_out_of_range"
    return str((g - 1).quantize(D("0.000000000001")))


def twr(opening, periods):
    growth, value, paid = F(1), F(opening), F(opening)
    if value < 0:
        return "negative_value"
    for end, flow in periods:
        if value == 0:
            return "zero_starting_capital"
        end, flow = F(end), F(flow)
        if end < 0 or end + flow < 0:
            return "negative_value"
        growth *= end / value
        value = end + flow
        paid += flow
    return [str(growth - 1), str(value - paid)]


def build():
    r = random.Random(20261223)
    irr = [["-1", "5000"], ["-10000", "1"], ["-1", "1000000"], ["-1", "1000001"], ["-1000000", "1"], ["-1000001", "1"],
           ["-100", "100"], ["-100", "0", "0", "121"], ["100", "-110"], ["-100", "230", "-132"], ["-100", "0"], ["0", "0"]]
    for _ in range(60):
        n = r.randint(1, 6)
        k = r.randint(1, n)
        flows = [str(-r.randint(0, 900) if i < k else r.randint(0, 2000)) for i in range(n + 1)]
        irr.append(flows)
    paths = [["100", [["0", "100"], ["110", "0"]]], ["100", [["100", "-100"]]], ["100", [["100", "-100.01"]]], ["0", [["1", "0"]]], ["100", [["-1", "0"]]]]
    for _ in range(60):
        v = r.randint(1, 1000)
        ps = []
        for _ in range(r.randint(1, 5)):
            end = v * r.randint(0, 200) // 100
            flow = r.randint(-end - r.randint(0, 5), 300)
            ps.append([str(end), str(flow)])
            v = end + flow
        paths.append([str(ps and r.randint(1, 1000)), ps])
    return {"money_weighted": [{"flows": f, "expected": rate(f)} for f in irr],
            "time_weighted": [{"opening": o, "periods": p, "expected": twr(o, p)} for o, p in paths]}


text = json.dumps(build(), separators=(",", ":")).replace('{"flows"', '\n{"flows"').replace('{"opening"', '\n{"opening"') + "\n"
if "--check" in sys.argv:
    same = OUT.read_text() == text
    print("fixture matches" if same else "fixture differs")
    sys.exit(0 if same else 1)
OUT.write_text(text)
print("written", OUT.name)
