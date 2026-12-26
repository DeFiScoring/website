"""Second implementation of the two live scores (wallet score, protocol safety score).

Written from methodology.md sections 1.3 to 1.7 and 3.1 to 3.5, not from the
JavaScript. Exact fractions throughout; a half rounds up. Reads
{"wallets": [...], "protocols": [...]} on stdin and prints the results.
Implementation evidence only: it does not say the thresholds are right.
"""
import json
import sys
from fractions import Fraction as F
from math import floor


def exact(x):
    return F(str(x))


def rounded(x):
    return floor(x + F(1, 2))


def step(x, ladder, below):
    """The value of the highest rung reached: ladder is [(floor, value), ...]."""
    reached = [(limit, value) for limit, value in ladder if x >= limit]
    return max(reached)[1] if reached else below


def known(positions):
    return [exact(p["health"]) for p in positions or [] if p["debt"] > 0 and p["health"] is not None]


def loan(positions):
    if positions is None or not positions:
        return 50, False
    borrowing = [p for p in positions if p["debt"] > 0]
    if not borrowing:
        return 80, True
    factors = known(borrowing)
    if not factors:  # the collateral or the price behind the debt could not be read
        return 50, True
    return step(min(factors), [(1, 20), (F(5, 4), 40), (F(3, 2), 65), (2, 85), (3, 95)], 0), True


def portfolio(p):
    if p is None or not p["holdings"]:
        return 50, False
    values = [exact(v) for v in p["holdings"]]
    total = sum(values)
    if total == 0:
        return 50, False
    share = max(values) / total
    diversity = 20 if share > F(95, 100) else 45 if share > F(8, 10) else 65 if share > F(6, 10) else 80 if share > F(4, 10) else 95
    size = step(total, [(50, 35), (250, 60), (1000, 80), (10000, 95)], 10)
    bonus = step(p["chains"], [(2, 5), (3, 10)], 0)
    return min(100, rounded(F(diversity + size, 2) + bonus)), True


def liquidity(chains):
    live = [c for c in chains or [] if c["count"] > 0]
    if not live:
        return 50, False
    values = [exact(c["value"]) for c in live if c["value"] is not None]
    if values:
        points = step(sum(values), [(100, 55), (1000, 65), (10000, 75), (50000, 85), (250000, 95)], 50)
    else:
        points = step(sum(c["count"] for c in live), [(2, 65), (5, 80), (20, 95)], 50)
    return min(100, points + (5 if len(live) >= 2 else 0)), True


def governance(votes):
    if votes is None:
        return 50, False
    return step(votes, [(1, 55), (5, 75), (25, 90), (100, 100)], 30), True


def age(days):
    if days is None:
        return 50, False
    if days == "no transaction":
        return 20, True
    return step(exact(days), [(30, 50), (180, 70), (365, 85), (1095, 100)], 25), True


WALLET_WEIGHTS = {"loan_reliability": F(35, 100), "portfolio_health": F(25, 100), "liquidity_provision": F(15, 100),
                  "governance": F(10, 100), "account_age": F(15, 100)}


def wallet(w):
    parts = {
        "loan_reliability": loan(w["lending"]), "portfolio_health": portfolio(w["portfolio"]),
        "liquidity_provision": liquidity(w["liquidity"]), "governance": governance(w["votes"]), "account_age": age(w["age_days"]),
    }
    # Section 1.7: no source answered, or the sources answered and there is nothing on the chain.
    chain_answered = parts["loan_reliability"][1] or parts["portfolio_health"][1] or parts["liquidity_provision"][1] or w["age_days"] is not None
    found = parts["loan_reliability"][1] or parts["portfolio_health"][1] or parts["liquidity_provision"][1] or bool(w["votes"]) or w["age_days"] not in (None, "no transaction")
    if not found:
        return {"id": w["id"], "score": None, "band": "unscored", "adjustments": {}, "reason": "no_onchain_history" if chain_answered else "data_unavailable",
                "pillars": {k: {"value": v, "real": real} for k, (v, real) in parts.items()}}
    raw = sum(WALLET_WEIGHTS[k] * parts[k][0] for k in parts)
    changes = {}
    factors = known(w["lending"])
    if factors and min(factors) > 2:
        changes["aave_safe_lender"] = 50
    if w["portfolio"] and w["portfolio"]["chains"] >= 3:
        changes["multichain_user"] = 30
    if factors and min(factors) < 1:
        changes["liquidation_risk"] = -150
    if w["portfolio"] and w["portfolio"]["holdings"]:
        values = [exact(v) for v in w["portfolio"]["holdings"]]
        if sum(values) > 0 and max(values) / sum(values) > F(8, 10):
            changes["over_concentrated"] = -50
    score = max(300, min(850, rounded(300 + raw / 100 * 550) + sum(changes.values())))
    return {
        "id": w["id"], "score": score, "band": step(score, [(300, "poor"), (580, "fair"), (660, "good"), (720, "excellent")], None),
        "coverage": float(sum(WALLET_WEIGHTS[k] for k in parts if parts[k][1])), "raw": float(raw),
        "adjustments": changes, "pillars": {k: {"value": v, "real": real} for k, (v, real) in parts.items()},
    }


def protocol(p):
    """Points per component, or None when the input was not observed."""
    c = dict.fromkeys(("age", "audits", "tvl_ratio", "tvl_stability", "source_verified", "non_proxy"))
    if p["age_days"] is not None:
        c["age"] = rounded(min(exact(p["age_days"]) / 730, F(1)) * 50)
    if p["audits"] is not None:
        c["audits"] = 50 if p["audits"] >= 2 else 25 if p["audits"] == 1 else 0
    fallback = False
    if p["tvl"] is not None:
        if p["tvl"] == 0:
            c["tvl_ratio"] = 0
        elif p["market_cap"] is None:
            c["tvl_ratio"], fallback = 25, True
        else:
            c["tvl_ratio"] = rounded(min(exact(p["tvl"]) / exact(p["market_cap"]), F(2)) * 25)
    if p["change_pct"] is not None:
        c["tvl_stability"] = rounded(max(F(0), min(F(1), 1 + exact(p["change_pct"]) / 20)) * 50)
    if p["source"] is not None:
        c["source_verified"] = 60 if p["source"]["verified"] else 0
        c["non_proxy"] = 0 if p["source"]["proxy"] else 40
    weight = {"age": F(20, 100), "audits": F(20, 100), "tvl_ratio": F(15, 100), "tvl_stability": F(15, 100), "source_verified": F(18, 100), "non_proxy": F(12, 100)}
    coverage = sum(weight[k] for k in c if c[k] is not None)
    out = {"id": p["id"], "coverage": float(coverage), "components": c}
    if coverage < F(1, 2):
        return {**out, "score": None, "band": None, "status": "insufficient"}
    got = {k: v or 0 for k, v in c.items()}
    score = rounded(F(4, 10) * (got["age"] + got["audits"]) + F(3, 10) * (got["tvl_ratio"] + got["tvl_stability"]) + F(3, 10) * (got["source_verified"] + got["non_proxy"]))
    return {**out, "score": score, "band": step(score, [(0, "red"), (50, "yellow"), (80, "green")], None),
            "status": "partial" if coverage < 1 or fallback else "observed"}


if __name__ == "__main__":
    data = json.load(sys.stdin)
    json.dump({"wallets": [wallet(w) for w in data["wallets"]], "protocols": [protocol(p) for p in data["protocols"]]}, sys.stdout)
