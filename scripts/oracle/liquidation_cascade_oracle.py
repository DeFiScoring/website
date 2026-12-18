#!/usr/bin/env python3
"""Independent oracle for the liquidation cascade research prototype (#509).

Session DFS-20261218-S22. Spec: docs/models/research/liquidation-cascade.md.

This is a second implementation of the cascade rules, written in Python from
the specification, not from validation/lib/liquidation-cascade.js. The two share
no code and no language. Exact arithmetic uses fractions.Fraction only.

Where a different method is available, this file uses it:
  * depth is tracked as units CONSUMED per level, and replenishment shrinks the
    consumed amount: consumed <- (1 - rho) * consumed. The JS tracks units LEFT.
  * the eligible queue is built as sorted tuples (hf, market, position).
  * the attribution identity is checked from per-market sums, and the isolated
    ablation is built from standalone runs, not from a flag on the joint run.

Input: a JSON array of cases on stdin, each {"id", "op", "input", ["bounds"]}.
op is one of "run", "attribute", "ablate", "envelope".
Output: a JSON object keyed by case id, on stdout.

Research tooling. Synthetic inputs only. Outputs are scenario results for the
stated inputs and rules: not probabilities, forecasts or expected losses.
"""

import json
import sys
from fractions import Fraction
from itertools import product

VERSION = "liquidation-cascade/0.2.0"
PARAMS = ("liquidation_threshold", "close_factor", "liquidation_bonus", "gas_cost", "reserve")


def F(x):
    if isinstance(x, int) and not isinstance(x, bool):
        return Fraction(x)
    s = str(x).strip()
    if "/" in s:
        a, b = s.split("/")
        return Fraction(int(a), int(b))
    return Fraction(s)  # Fraction parses decimal strings exactly


def fmt(x):
    """Decimal string when the reduced denominator is 2^a * 5^b, else "n/d"."""
    x = Fraction(x)
    d = x.denominator
    a = b = 0
    while d % 2 == 0:
        d //= 2
        a += 1
    while d % 5 == 0:
        d //= 5
        b += 1
    if d != 1:
        return f"{x.numerator}/{x.denominator}"
    places = max(a, b)
    scaled = x.numerator * 10 ** places // x.denominator
    sign = "-" if scaled < 0 else ""
    digits = str(abs(scaled)).rjust(places + 1, "0")
    if places == 0:
        return sign + digits
    return f"{sign}{digits[:-places]}.{digits[-places:]}"


def is_num(v):
    return v is not None and not isinstance(v, bool) and isinstance(v, (int, str))


# ── validation ────────────────────────────────────────────────────────────────

def check_input(inp):
    """Returns (state, problems). state is None when the input can run."""
    missing, invalid = [], []
    assets = inp.get("assets")
    markets = inp.get("markets")
    if not isinstance(assets, dict) or not assets:
        missing.append("assets")
        assets = {}
    if not isinstance(markets, list) or not markets:
        missing.append("markets")
        markets = []
    for k in sorted(assets):
        a = assets[k] or {}
        path = a.get("price_path")
        if not isinstance(path, list) or len(path) < 2 or any(not is_num(p) for p in path):
            missing.append(f"assets.{k}.price_path")
        elif any(F(p) <= 0 for p in path):
            invalid.append(f"assets.{k}.price_path: every price must be > 0")
        depth = a.get("depth")
        if depth == "infinite":
            pass
        elif not isinstance(depth, list) or not depth or any(
                not isinstance(l, dict) or not is_num(l.get("quantity")) or not is_num(l.get("price_fraction")) for l in depth):
            missing.append(f"assets.{k}.depth")
        else:
            fr = [F(l["price_fraction"]) for l in depth]
            if any(F(l["quantity"]) <= 0 for l in depth):
                invalid.append(f"assets.{k}.depth: every quantity must be > 0")
            if any(f <= 0 or f > 1 for f in fr):
                invalid.append(f"assets.{k}.depth: price_fraction must be in (0, 1]")
            if any(fr[i] < fr[i + 1] for i in range(len(fr) - 1)):
                invalid.append(f"assets.{k}.depth: levels must be best first (price_fraction non-increasing)")
        if not is_num(a.get("impact_per_unit")):
            missing.append(f"assets.{k}.impact_per_unit")
        elif F(a["impact_per_unit"]) < 0:
            invalid.append(f"assets.{k}.impact_per_unit must be >= 0")
        if not is_num(a.get("replenish_rate")):
            missing.append(f"assets.{k}.replenish_rate")
        elif not (0 <= F(a["replenish_rate"]) <= 1):
            invalid.append(f"assets.{k}.replenish_rate must be in [0, 1]")
    seen = set()
    used = set()
    for m in markets:
        mid = m.get("id")
        if mid in seen:
            invalid.append(f"markets: duplicate id {mid}")
        seen.add(mid)
        k = m.get("collateral_asset")
        if k not in assets:
            invalid.append(f"markets.{mid}.collateral_asset: not in assets")
        else:
            used.add(k)
        p = m.get("params") or {}
        for name in PARAMS:
            if not is_num(p.get(name)):
                missing.append(f"markets.{mid}.params.{name}")
        if all(is_num(p.get(n)) for n in PARAMS):
            if not (0 < F(p["liquidation_threshold"]) <= 1):
                invalid.append(f"markets.{mid}.params.liquidation_threshold must be in (0, 1]")
            if not (0 < F(p["close_factor"]) <= 1):
                invalid.append(f"markets.{mid}.params.close_factor must be in (0, 1]")
            for n in ("liquidation_bonus", "gas_cost", "reserve"):
                if F(p[n]) < 0:
                    invalid.append(f"markets.{mid}.params.{n} must be >= 0")
        d = m.get("oracle_delay_steps")
        if not isinstance(d, int) or isinstance(d, bool) or d < 0:
            missing.append(f"markets.{mid}.oracle_delay_steps")
        pos = m.get("positions")
        if not isinstance(pos, list) or not pos or any(
                not is_num(x.get("collateral")) or not is_num(x.get("debt")) for x in pos):
            missing.append(f"markets.{mid}.positions")
        else:
            ids = [x.get("id") for x in pos]
            if len(set(ids)) != len(ids):
                invalid.append(f"markets.{mid}.positions: duplicate id")
            if any(F(x["collateral"]) < 0 or F(x["debt"]) < 0 for x in pos):
                invalid.append(f"markets.{mid}.positions: collateral and debt must be >= 0")
    lengths = {len(assets[k]["price_path"]) for k in used
               if isinstance(assets[k].get("price_path"), list)}
    if len(lengths) > 1:
        invalid.append("assets: price paths of the assets in use differ in length")
    if missing:
        return "insufficient", sorted(set(missing))
    if invalid:
        return "invalid", invalid
    return None, []


# ── simulation ────────────────────────────────────────────────────────────────

def run(inp):
    state, problems = check_input(inp)
    if state == "insufficient":
        return {"version": VERSION, "state": state, "missing": problems}
    if state == "invalid":
        return {"version": VERSION, "state": state, "problems": problems}
    opts = inp.get("options") or {}
    profit_rule = opts.get("profitability_rule", True) is not False

    assets = inp["assets"]
    used = sorted({m["collateral_asset"] for m in inp["markets"]})
    A = {}
    for k in used:
        a = assets[k]
        inf = a["depth"] == "infinite"
        A[k] = {
            "p": [F(x) for x in a["price_path"]],
            "inf": inf,
            "cap": [] if inf else [F(l["quantity"]) for l in a["depth"]],
            "frac": [] if inf else [F(l["price_fraction"]) for l in a["depth"]],
            "consumed": [] if inf else [Fraction(0)] * len(a["depth"]),
            "replenished": [] if inf else [Fraction(0)] * len(a["depth"]),
            "sold_by_level": [] if inf else [Fraction(0)] * len(a["depth"]),
            "lam": F(a["impact_per_unit"]),
            "rho": F(a["replenish_rate"]),
            "S": Fraction(0),
            "marks": [F(a["price_path"][0])],
        }
    T = len(A[used[0]]["p"]) - 1

    M = {}
    for m in sorted(inp["markets"], key=lambda m: m["id"]):
        prm = {n: F(m["params"][n]) for n in PARAMS}
        M[m["id"]] = {
            "k": m["collateral_asset"], "prm": prm, "delay": m["oracle_delay_steps"],
            "pos": {x["id"]: {"c": F(x["collateral"]), "d": F(x["debt"]), "mkt": None, "orc": None,
                              "liq": [], "ref": []} for x in m["positions"]},
        }

    liquidations, refusals = [], []
    for t in range(1, T + 1):
        for k in used:
            a = A[k]
            if t >= 2 and not a["inf"]:
                for i in range(len(a["cap"])):
                    back = a["rho"] * a["consumed"][i]
                    a["consumed"][i] -= back
                    a["replenished"][i] += back
            mark = a["p"][t] * (1 - a["lam"] * a["S"])
            if mark <= 0:
                return {"version": VERSION, "state": "out_of_domain",
                        "problems": [f"assets.{k}: mark price at step {t} is not positive (impact_per_unit x units sold >= 1)"]}
            a["marks"].append(mark)
        queue = []
        for mid, mk in M.items():
            a = A[mk["k"]]
            lt = mk["prm"]["liquidation_threshold"]
            o = a["marks"][max(0, t - mk["delay"])]
            for pid, x in mk["pos"].items():
                if x["d"] > 0 and x["mkt"] is None and x["c"] * a["marks"][t] * lt < x["d"]:
                    x["mkt"] = t
                if x["d"] > 0 and x["c"] * o * lt < x["d"]:
                    queue.append((x["c"] * o * lt / x["d"], mid, pid, o))
        queue.sort(key=lambda e: (e[0], e[1], e[2]))
        for _hf, mid, pid, o in queue:
            mk = M[mid]
            a = A[mk["k"]]
            x = mk["pos"][pid]
            prm = mk["prm"]
            if x["orc"] is None:
                x["orc"] = t
            r = prm["close_factor"] * x["d"]
            s = r * (1 + prm["liquidation_bonus"]) / o
            if s > x["c"]:
                s = x["c"]
                r = s * o / (1 + prm["liquidation_bonus"])
            mark = a["marks"][t]
            rec = {"step": t, "market": mid, "position": pid, "repay": fmt(r), "seize": fmt(s)}
            if a["inf"]:
                proceeds, fills, short = s * mark, [], Fraction(0)
            else:
                want, proceeds, fills = s, Fraction(0), []
                for i in range(len(a["cap"])):
                    room = a["cap"][i] - a["consumed"][i]
                    take = min(want, room)
                    if take > 0:
                        fills.append((i, take))
                        proceeds += take * a["frac"][i] * mark
                        want -= take
                    if want == 0:
                        break
                short = want
            if short > 0:
                refusals.append(dict(rec, reason="depth_exhausted", unsold=fmt(short)))
                x["ref"].append(t)
                continue
            if profit_rule and proceeds - prm["gas_cost"] < r:
                refusals.append(dict(rec, reason="unprofitable", proceeds=fmt(proceeds)))
                x["ref"].append(t)
                continue
            for i, take in fills:
                a["consumed"][i] += take
                a["sold_by_level"][i] += take
            a["S"] += s
            x["d"] -= r
            x["c"] -= s
            x["liq"].append(t)
            liquidations.append(dict(rec, proceeds=fmt(proceeds)))

    out_assets = {}
    for k in used:
        a = A[k]
        v = a["p"][T] * (1 - a["lam"] * a["S"])
        if v <= 0:
            return {"version": VERSION, "state": "out_of_domain",
                    "problems": [f"assets.{k}: terminal valuation price is not positive (impact_per_unit x units sold >= 1)"]}
        a["v"] = v
        entry = {"units_sold": fmt(a["S"]), "marks": [fmt(m) for m in a["marks"]], "terminal_valuation_price": fmt(v)}
        if a["inf"]:
            entry["depth_remaining"] = "infinite"
        else:
            entry["depth_remaining"] = [fmt(a["cap"][i] - a["consumed"][i]) for i in range(len(a["cap"]))]
            entry["depth_accounting"] = [
                {"level": i, "capacity": fmt(a["cap"][i]), "replenished": fmt(a["replenished"][i]),
                 "sold": fmt(a["sold_by_level"][i]), "remaining": fmt(a["cap"][i] - a["consumed"][i])}
                for i in range(len(a["cap"]))]
        out_assets[k] = entry

    out_markets = {}
    tot = {"shortfall": Fraction(0), "reserve_drawdown": Fraction(0), "bad_debt": Fraction(0)}
    nliq = nref = 0
    for mid, mk in M.items():
        v = A[mk["k"]]["v"]
        sf = sum((max(Fraction(0), x["d"] - x["c"] * v) for x in mk["pos"].values()), Fraction(0))
        dd = min(mk["prm"]["reserve"], sf)
        bd = sf - dd
        ever = [x for x in mk["pos"].values() if x["orc"] is not None]
        ml = sum(1 for e in liquidations if e["market"] == mid)
        mr = sum(1 for e in refusals if e["market"] == mid)
        out_markets[mid] = {
            "shortfall": fmt(sf), "reserve_drawdown": fmt(dd), "bad_debt": fmt(bd),
            "liquidations": ml, "refused_attempts": mr,
            "positions_eligible": len(ever),
            "positions_not_profitably_liquidatable": sum(1 for x in ever if x["ref"]),
            "liquidation_delay_steps": [{"position": pid, "steps": x["liq"][0] - x["mkt"]}
                                        for pid, x in sorted(mk["pos"].items()) if x["liq"] and x["mkt"] is not None],
            "positions_after": [{"id": pid, "collateral": fmt(x["c"]), "debt": fmt(x["d"])}
                                for pid, x in sorted(mk["pos"].items())],
        }
        tot["shortfall"] += sf
        tot["reserve_drawdown"] += dd
        tot["bad_debt"] += bd
        nliq += ml
        nref += mr

    breaches = 0
    for m in inp["markets"]:
        p1 = F(inp["assets"][m["collateral_asset"]]["price_path"][1])
        lt = F(m["params"]["liquidation_threshold"])
        breaches += sum(1 for x in m["positions"] if F(x["collateral"]) * p1 * lt < F(x["debt"]))

    return {
        "version": VERSION, "state": "computed", "steps": T,
        "totals": {"shortfall": fmt(tot["shortfall"]), "reserve_drawdown": fmt(tot["reserve_drawdown"]),
                   "bad_debt": fmt(tot["bad_debt"]), "liquidations": nliq, "refused_attempts": nref},
        "markets": out_markets, "assets": out_assets,
        "baseline_single_step": {"positions_breaching": breaches},
        "liquidations": liquidations, "refusals": refusals,
    }


# ── attribution, ablations, envelope ─────────────────────────────────────────

MONEY = ("shortfall", "reserve_drawdown", "bad_debt")


def only_market(inp, mid):
    return dict(inp, markets=[m for m in inp["markets"] if m["id"] == mid])


def attribute(inp):
    joint = run(inp)
    if joint["state"] != "computed":
        return {"version": VERSION, "state": joint["state"], "abstained": ["joint"]}
    rows, bad = {}, []
    for mid in sorted(joint["markets"]):
        solo = run(only_market(inp, mid))
        if solo["state"] != "computed":
            bad.append(mid)
            continue
        rows[mid] = {}
        for f in MONEY:
            j = F(joint["markets"][mid][f])
            d = F(solo["markets"][mid][f])
            rows[mid][f] = {"direct": fmt(d), "indirect": fmt(j - d), "joint": fmt(j)}
    if bad:
        return {"version": VERSION, "state": "abstained", "abstained": bad}
    totals = {}
    for f in MONEY:
        direct = sum((F(rows[m][f]["direct"]) for m in rows), Fraction(0))
        indirect = sum((F(rows[m][f]["indirect"]) for m in rows), Fraction(0))
        joint_total = F(joint["totals"][f])
        totals[f] = {"direct": fmt(direct), "indirect": fmt(indirect), "joint": fmt(joint_total),
                     "isolated_sum": fmt(direct), "isolation_error": fmt(direct - joint_total),
                     "identity_holds": direct + indirect == joint_total}
    return {"version": VERSION, "state": "computed", "markets": rows, "totals": totals}


def transform(inp, name):
    c = json.loads(json.dumps(inp))
    if name == "no_impact":
        for a in c["assets"].values():
            a["impact_per_unit"] = "0"
    elif name == "no_replenishment":
        for a in c["assets"].values():
            a["replenish_rate"] = "0"
    elif name == "infinite_depth":
        for a in c["assets"].values():
            a["depth"] = "infinite"
    elif name == "no_profitability_rule":
        c["options"] = dict(c.get("options") or {}, profitability_rule=False)
    elif name == "no_oracle_delay":
        for m in c["markets"]:
            m["oracle_delay_steps"] = 0
    return c


ABLATIONS = ("no_impact", "no_replenishment", "infinite_depth", "no_profitability_rule", "no_oracle_delay", "isolated_markets")
COUNTS = ("liquidations", "refused_attempts")


def totals_of(r):
    return {f: r["totals"][f] for f in MONEY + COUNTS}


def ablate(inp):
    full = run(inp)
    if full["state"] != "computed":
        return {"version": VERSION, "state": full["state"]}
    rows = []
    for name in ABLATIONS:
        if name == "isolated_markets":
            solos = [run(only_market(inp, m["id"])) for m in inp["markets"]]
            if any(s["state"] != "computed" for s in solos):
                rows.append({"variant": name, "state": "abstained"})
                continue
            t = {f: fmt(sum((F(s["totals"][f]) for s in solos), Fraction(0))) for f in MONEY}
            for f in COUNTS:
                t[f] = sum(s["totals"][f] for s in solos)
        else:
            r = run(transform(inp, name))
            if r["state"] != "computed":
                rows.append({"variant": name, "state": r["state"]})
                continue
            t = totals_of(r)
        delta = {f: fmt(F(t[f]) - F(full["totals"][f])) for f in MONEY}
        for f in COUNTS:
            delta[f] = t[f] - full["totals"][f]
        rows.append({"variant": name, "state": "computed", "totals": t, "delta_vs_full": delta})
    return {"version": VERSION, "state": "computed", "full": totals_of(full),
            "baseline_single_step": full["baseline_single_step"], "variants": rows}


def get_at(inp, path):
    cur = inp
    parts = path.split(".")
    for i, p in enumerate(parts):
        if isinstance(cur, list):
            cur = next(x for x in cur if x.get("id") == p)
        else:
            cur = cur[p]
    return cur


def set_at(inp, path, value):
    parts = path.split(".")
    cur = inp
    for p in parts[:-1]:
        cur = next(x for x in cur if x.get("id") == p) if isinstance(cur, list) else cur[p]
    cur[parts[-1]] = value


METRICS = (("total_shortfall", "shortfall", "debt-asset units"),
           ("total_reserve_drawdown", "reserve_drawdown", "debt-asset units"),
           ("total_bad_debt", "bad_debt", "debt-asset units"),
           ("liquidations", "liquidations", "count"),
           ("refused_attempts", "refused_attempts", "count"))


def range_basis(n):
    return (f"grid envelope over {{low, stated, high}} of {n} stated parameter bound(s), {3 ** n} runs at most; "
            "min and max of the evaluated points only; not a confidence interval and not a bound between grid points")


def envelope(inp, bounds):
    point = run(inp)
    if point["state"] != "computed":
        return {"version": VERSION, "state": point["state"]}
    axes = []
    for b in bounds:
        stated = get_at(inp, b["path"])
        is_int = isinstance(stated, int) and not isinstance(stated, bool)
        lo, hi = (b["low"], b["high"]) if is_int else (F(b["low"]), F(b["high"]))
        sv = stated if is_int else F(stated)
        if not (lo <= sv <= hi):
            return {"version": VERSION, "state": "invalid",
                    "problems": [f"bounds.{b['path']}: stated value is outside [low, high]"]}
        vals = sorted({lo, sv, hi})
        axes.append((b["path"], [v if is_int else fmt(v) for v in vals]))
    runs, abstained = [], 0
    for combo in product(*[vals for _p, vals in axes]):
        c = json.loads(json.dumps(inp))
        for (path, _v), val in zip(axes, combo):
            set_at(c, path, val)
        r = run(c)
        if r["state"] == "computed":
            runs.append(r)
        else:
            abstained += 1
    n = len(bounds)
    results = []
    for metric, field, unit in METRICS:
        value = F(point["totals"][field])
        if not bounds:
            results.append({"metric": metric, "unit": unit, "value": fmt(value), "low": fmt(value), "high": fmt(value),
                            "range_basis": "exact: does not depend on a ranged parameter", "status": "computed"})
        elif abstained:
            results.append({"metric": metric, "unit": unit, "value": fmt(value), "low": None, "high": None,
                            "range_basis": None, "status": "range_not_available",
                            "reason": f"{abstained} of {len(runs) + abstained} grid runs abstained"})
        else:
            vs = [F(r["totals"][field]) for r in runs]
            results.append({"metric": metric, "unit": unit, "value": fmt(value), "low": fmt(min(vs)),
                            "high": fmt(max(vs)), "range_basis": range_basis(n), "status": "computed"})
    return {"version": VERSION, "state": "computed", "grid_runs": len(runs) + abstained, "results": results}


def main():
    cases = json.load(sys.stdin)
    out = {}
    for c in cases:
        op = c.get("op", "run")
        if op == "run":
            out[c["id"]] = run(c["input"])
        elif op == "attribute":
            out[c["id"]] = attribute(c["input"])
        elif op == "ablate":
            out[c["id"]] = ablate(c["input"])
        elif op == "envelope":
            out[c["id"]] = envelope(c["input"], c.get("bounds") or [])
        else:
            raise SystemExit(f"unknown op {op}")
    json.dump(out, sys.stdout, sort_keys=True)


if __name__ == "__main__":
    main()
