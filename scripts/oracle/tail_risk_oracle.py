"""Independent reference for the tail-risk figures (#511).

Standard library only and no code shared with scripts/validation/tail-risk.mjs.
Historical VaR and ES are Fractions, taken by walking down the sorted sample
until the worst share is used up. Student t and generalized Pareto figures come
from numerical integration of the density or the survival function, not from
the closed forms the module uses.

    python3 scripts/oracle/tail_risk_oracle.py            write the fixture
    python3 scripts/oracle/tail_risk_oracle.py --check    compare with it
"""
import json
import math
import random
import sys
from fractions import Fraction as F
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "test/fixtures/tail-risk-oracle.json"
LEVELS = ["0.9", "0.95", "0.975", "0.99"]


def historical(losses, level):
    """Mean of the worst (1 - level) share of the sample, and the smallest loss in it."""
    share = (1 - F(level)) * len(losses)
    left, total, var = share, F(0), None
    for x in sorted(losses, reverse=True):
        take = min(F(1), left)
        total, left, var = total + take * x, left - take, x
        if left == 0:
            break
    # A share that ends exactly between two losses: VaR is the lower one (the order statistic at level * n).
    if share.denominator == 1:
        var = sorted(losses, reverse=True)[int(share)]
    return var, total / share


def simpson(f, a, b, n):
    h = (b - a) / n
    return h / 3 * (f(a) + f(b) + 4 * math.fsum(f(a + i * h) for i in range(1, n, 2)) + 2 * math.fsum(f(a + i * h) for i in range(2, n, 2)))


def student_sf(t, df):
    c = math.exp(math.lgamma((df + 1) / 2) - math.lgamma(df / 2)) / math.sqrt(df * math.pi)
    # x = sqrt(df) * tan(u) turns the tail into a finite interval.
    g = lambda u: c * math.sqrt(df) * math.cos(u) ** (df - 1) if df > 1 else c * math.sqrt(df)
    return simpson(g, math.atan(t / math.sqrt(df)), math.pi / 2, 4000)


def gpd(u, xi, beta, n, k, level):
    def sf(x):
        y = (x - u) / beta
        base = math.exp(-y) if xi == 0 else max(0.0, 1 + xi * y) ** (-1 / xi)
        return k / n * base

    lo, hi = u, u + beta
    while sf(hi) > 1 - level:
        hi = u + (hi - u) * 2
    for _ in range(200):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if sf(mid) > 1 - level else (lo, mid)
    var = (lo + hi) / 2
    # ES = VaR + (integral of the survival function above VaR) / (1 - level), with x = var + beta * w / (1 - w).
    g = lambda w: 0.0 if w >= 1 else sf(var + beta * w / (1 - w)) * beta / (1 - w) ** 2
    # Substituting w = 1 - v^4 tames the slow decay at w = 1.
    h = lambda v: 0.0 if v <= 0 else g(1 - v ** 4) * 4 * v ** 3
    return var, var + simpson(h, 0.0, 1.0, 20000) / (1 - level)


def coverage(hits, level):
    """Kupiec and Christoffersen likelihood ratios from exact counts."""
    q = 1 - F(level)
    ll = lambda k, m, p: (k * math.log(p) if k else 0.0) + ((m - k) * math.log(1 - p) if m - k else 0.0)
    x, n = sum(hits), len(hits)
    kupiec = -2 * (ll(x, n, q) - ll(x, n, F(x, n)))
    pairs = list(zip(hits, hits[1:]))
    after = {s: [b for a, b in pairs if a == s] for s in (0, 1)}
    every = [b for _, b in pairs]
    ind = -2 * ll(sum(every), len(every), F(sum(every), len(every))) + 2 * sum(ll(sum(v), len(v), F(sum(v), len(v))) for v in after.values() if v)
    return {"kupiec_lr": kupiec, "kupiec_p": math.erfc(math.sqrt(max(0.0, kupiec) / 2)), "independence_lr": ind}


def rounded(row):
    """Twelve significant digits, so the fixture does not depend on the math library's last bit."""
    return {k: float(f"{v:.12g}") if isinstance(v, float) else v for k, v in row.items()}


def build():
    rnd = random.Random(511)
    hist = []
    # Losses in thousandths. Many days with no price move give ties at or near the VaR.
    for i in range(60):
        n, flat = rnd.choice([20, 40, 250, 333, 1000]), rnd.choice([0, 0.5, 0.9, 0.96, 0.98])
        xs = [0 if rnd.random() < flat else rnd.randint(-80, 120) for _ in range(n)]
        level = rnd.choice(LEVELS)
        var, es = historical([F(x, 1000) for x in xs], level)
        hist.append({"level": level, "thousandths": xs, "var": str(var), "es": str(es)})
    t = [{"t": x, "df": df, "sf": student_sf(x, df)} for df in (1, 2, 3, 4, 9, 29, 120) for x in (-2.5, 0.0, 0.7, 1.96, 5.196152422706636)]
    pareto = []
    for xi in (-0.3, 0.0, 0.1, 0.25, 0.5):
        for level in (0.95, 0.975, 0.99):
            var, es = gpd(0.03, xi, 0.012, 1000, 50, level)
            pareto.append({"u": 0.03, "xi": xi, "beta": 0.012, "n": 1000, "n_exceed": 50, "level": level, "var": var, "es": es})
    cover = []
    for p in (0.004, 0.01, 0.03):
        for _ in range(4):
            hits, last = [], 0
            for _ in range(400):
                last = int(rnd.random() < (0.3 if last else p))
                hits.append(last)
            hits[rnd.randrange(398)] = 1
            cover.append({"level": "0.99", "n": 400, "hit_days": [i for i, h in enumerate(hits) if h], **coverage(hits, "0.99")})
    return {"generator": "scripts/oracle/tail_risk_oracle.py", "historical": hist, "student_t": [rounded(x) for x in t],
            "gpd": [rounded(x) for x in pareto], "coverage": [rounded(x) for x in cover]}


if __name__ == "__main__":
    out = json.dumps(build(), separators=(",", ":")) + "\n"
    if "--check" in sys.argv:
        ok = OUT.read_text() == out
        print("tail_risk_oracle:", "matches the fixture" if ok else "DIFFERS from the fixture")
        sys.exit(0 if ok else 1)
    OUT.write_text(out)
    print("wrote", OUT)
