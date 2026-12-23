"""Independent reference for shared exit capacity (#522) and redemption runs (#515).

Standard library only and no code shared with worker/lib/portfolio-measures.js
or worker/lib/reserve-ladder.js. Amounts are Fractions. Exit figures come from
selling the pool one period at a time, not from a ceiling formula.

    python3 scripts/oracle/capacity_oracle.py            write the fixture
    python3 scripts/oracle/capacity_oracle.py --check    compare with it
"""
import json
import random
import sys
from fractions import Fraction as F
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "test/fixtures/shared-capacity-oracle.json"
TIERS = ["t0_same_day", "t1_week", "t2_month", "t3_longer"]


def text(x):
    """Exact decimal text of a Fraction whose denominator divides a power of ten."""
    n = 0
    while (x * 10 ** n).denominator != 1:
        n += 1
        assert n < 400
    digits = abs(int(x * 10 ** n))
    s = str(digits).rjust(n + 1, "0")
    s = s[: len(s) - n] + ("." + s[len(s) - n:] if n else "")
    return ("-" if x < 0 else "") + s


def micro(x):
    q = x * 10 ** 6
    low = q.numerator // q.denominator
    rest = q - low
    up = rest > F(1, 2) or (rest == F(1, 2) and low % 2 == 1)
    return F(low + up, 10 ** 6)


def exits(r):
    legs = [[f"p{i}", f"a{r.randint(0, 2)}", text(F(r.randint(1, 90000), 100))] for i in range(r.randint(1, 7))]
    depth = {f"a{k}": text(F(r.randint(20000, 900000), 100)) for k in range(3) if r.random() < .85}
    share = r.choice(["0.05", "0.1", "0.25", "1"])
    pools, first = {}, F(0)
    for a in sorted({x[1] for x in legs} & set(depth)):
        left, cap, n = sum(F(x[2]) for x in legs if x[1] == a), F(depth[a]) * F(share), 0
        first += min(left, cap)
        while left > 0:
            left -= cap
            n += 1
        pools[a] = str(n)
    return {"legs": legs, "depth": depth, "participation": share, "periods": pools, "exitable_one_period": text(first)}


def run(r):
    amounts = {t: F(r.randint(0, 60000), 100) for t in TIERS if r.random() < .8} or {TIERS[0]: F(500)}
    cut = {t: F(r.randint(0, 40), 100) for t in amounts}
    wait = {t: r.randint(0, 6) for t in amounts}
    supply, demand, horizon = F(r.randint(500, 1500)), F(r.randint(0, 40), 100), r.randint(1, 12)
    gate = r.choice([None, None, r.randint(1, 12)])
    out = [t for t in amounts if r.random() < .1]
    cash = {t: F(0) if t in out else a * (1 - cut[t]) for t, a in amounts.items()}
    # Two separate stocks: tokens still held, and tokens already handed in and waiting.
    held, owed, met_by_period, first = supply, F(0), [], None
    for p in range(1, horizon + 1):
        joins = min(held, micro((held + owed) * demand))
        held -= joins
        owed += joins
        closed = gate is not None and p >= gate
        paid = F(0)
        for t in TIERS:
            if closed or t not in cash or wait[t] > p - 1:
                continue
            x = min(owed - paid, cash[t])
            cash[t] -= x
            paid += x
        owed -= paid
        if owed and not closed and first is None:
            first = p
        met_by_period.append([text(paid), text(owed)])
    assert held >= 0 and owed >= 0 and held + owed + sum(F(x[0]) for x in met_by_period) == supply
    return {"tiers": {t: text(a) for t, a in amounts.items()}, "supply": text(supply), "parameters": {
        "demand_fraction": text(demand), "horizon_periods": str(horizon), "gate_from_period": gate, "custodian_unavailable": out,
        "haircuts": {t: text(x) for t, x in cut.items()}, "settlement_delay": {t: str(x) for t, x in wait.items()}},
        "met_unmet": met_by_period, "first_shortfall": first, "remaining": {t: text(x) for t, x in cash.items()}}


r = random.Random(522515)
data = {"exit": [exits(r) for _ in range(60)], "redemption": [run(r) for _ in range(80)]}
body = json.dumps(data, separators=(",", ":")).replace('{"legs"', '\n{"legs"').replace('{"tiers"', '\n{"tiers"') + "\n"
if "--check" in sys.argv:
    same = OUT.read_text() == body
    print("fixture matches" if same else "fixture differs")
    sys.exit(0 if same else 1)
OUT.write_text(body)
print("written", OUT.name)
