"""Independent oracle for one Aave V3-style position at one block (#790, #791).

Python standard library only; shares no code with worker/lib/lending/ or
worker/lib/position-math.js. Reads a JSON list of replay manifests on stdin and
prints, per manifest and account, the balances, the LTV and health factor as
exact fractions, the relation to the liquidation threshold, and the health
factor with the protocol's own rounding. Synthetic input only: no network.

    python3 -I scripts/oracle/lending_position_oracle.py < manifests.json
"""
import json
import sys
from fractions import Fraction

RAY, WAD = 10**27, 10**18


def nearest(num, den):
    """num/den to the nearest integer, halves up (both non-negative)."""
    q, r = divmod(num, den)
    return q + (1 if 2 * r >= den else 0)


def threshold(m, reserve):
    """The threshold in force at the cutoff: the last executed change by block and log, else the base."""
    done = [g for g in m.get("governance", []) if g["type"] == "execution" and g["reserve"] == reserve and g["block"] <= m["cutoff"]["block"]]
    return max(done, key=lambda g: (g["block"], g.get("log_index", 0)))["lt_bps"] if done else m["reserves"][reserve]["lt_bps"]


def solve(m):
    supply_index = {r: int(v["liquidity_index"]) for r, v in m["start_state"]["indices"].items()}
    borrow_index = {r: int(v["variable_borrow_index"]) for r, v in m["start_state"]["indices"].items()}
    book = {}

    def slot(account, reserve):
        return book.setdefault(account, {}).setdefault(reserve, {"s": 0, "d": 0, "c": False})

    for a, rs in m["start_state"]["accounts"].items():
        for r, v in rs.items():
            slot(a, r).update(s=int(v.get("scaled_supply", 0)), d=int(v.get("scaled_debt", 0)), c=bool(v.get("collateral")))

    for e in sorted(m["events"], key=lambda e: (e["block"], e["log_index"])):
        kind, r = e["type"], e.get("reserve")
        if kind == "index_update":
            supply_index[r], borrow_index[r] = int(e["liquidity_index"]), int(e["variable_borrow_index"])
        elif kind == "collateral":
            slot(e["account"], r)["c"] = bool(e["enabled"])
        elif kind in ("supply", "withdraw"):
            slot(e["account"], r)["s"] += (1 if kind == "supply" else -1) * nearest(int(e["amount"]) * RAY, supply_index[r])
        elif kind in ("borrow", "repay"):
            slot(e["account"], r)["d"] += (1 if kind == "borrow" else -1) * nearest(int(e["amount"]) * RAY, borrow_index[r])
        elif kind == "transfer":
            moved = nearest(int(e["amount"]) * RAY, supply_index[r])
            slot(e["from"], r)["s"] -= moved
            slot(e["to"], r)["s"] += moved
        elif kind == "liquidation":
            cr, dr = e["collateral_reserve"], e["debt_reserve"]
            slot(e["borrower"], dr)["d"] -= nearest(int(e["debt_to_cover"]) * RAY, borrow_index[dr])
            moved = nearest(int(e["collateral_seized"]) * RAY, supply_index[cr])
            slot(e["borrower"], cr)["s"] -= moved
            if e["receive_a_token"]:  # otherwise the asset itself leaves the pool
                slot(e["liquidator"], cr)["s"] += moved

    out = {}
    for a, rs in book.items():
        collateral = weighted = debt = Fraction(0)
        c_base = w_base = d_base = 0
        balances = {}
        for r, p in rs.items():
            supplied, owed = nearest(p["s"] * supply_index[r], RAY), nearest(p["d"] * borrow_index[r], RAY)
            balances[r] = {"supply": str(supplied), "debt": str(owed)}
            price, unit, lt = int(m["oracle_rounds"][r]["price"]), 10 ** m["reserves"][r]["decimals"], threshold(m, r)
            if p["c"] and lt > 0:
                collateral += Fraction(supplied * price, unit * 10**8)
                weighted += Fraction(supplied * price * lt, unit * 10**12)
                c_base += supplied * price // unit
                w_base += (supplied * price // unit) * lt
            debt += Fraction(owed * price, unit * 10**8)
            d_base += owed * price // unit
        avg = w_base // c_base if c_base else 0
        frac = lambda x: f"{x.numerator}/{x.denominator}"
        out[a] = {
            "balances": balances,
            "collateral_base": str(c_base), "debt_base": str(d_base), "avg_lt_bps": avg,
            "ltv": frac(debt / collateral) if collateral else None,
            "hf": frac(weighted / debt) if debt else None,
            "hf_wad": str(nearest(nearest(c_base * avg, 10**4) * WAD, d_base)) if d_base else None,
            "relation": "no_debt" if not debt else "below" if weighted < debt else "at" if weighted == debt else "above",
        }
    return out


if __name__ == "__main__":
    json.dump([solve(m) for m in json.load(sys.stdin)], sys.stdout)
