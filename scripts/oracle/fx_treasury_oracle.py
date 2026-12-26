"""Independent fixture oracle for X9 (#829); Python standard library only.

Generates or checks artificial cases for dated FX, settlement windows and
obligation views. Fractions and zoneinfo; written from the contract in
docs/data-contracts/risk-fx-treasury.md, not from the JavaScript. No network
and no market observations: every rate here is drawn from a seeded generator.

    python3 -I scripts/oracle/fx_treasury_oracle.py            # check
    python3 -I scripts/oracle/fx_treasury_oracle.py --write    # regenerate
"""
import argparse
import json
from datetime import date, datetime, time, timedelta, timezone
from fractions import Fraction as F
from pathlib import Path
import random
from zoneinfo import ZoneInfo

OUT = Path(__file__).resolve().parents[2] / "test/fixtures/risk-fx-treasury-oracle.json"
UTC = timezone.utc


def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def iso(d):
    return d.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def text(x):
    return None if x is None else str(x)


def pick(case, src, dst, at):
    """(multiplier from src to dst, side, version) or a reason string."""
    quotes = [r for r in case["rates"] if r["executable"] and {src, dst} == set(r["pair"].split("/")) and ts(r["as_of"]) <= ts(at)]
    if not quotes:
        return "no_fx_route"
    day = max(ts(r["as_of"]) for r in quotes)
    quotes = [r for r in quotes if ts(r["as_of"]) == day]
    forward = [r for r in quotes if r["pair"] == src + "/" + dst]
    chosen = forward or quotes
    if any(F(r["bid"]) <= 0 or F(r["bid"]) > F(r["ask"]) for r in chosen):
        return "invalid_rate"
    if len({(F(r["bid"]), F(r["ask"]), r["version"]) for r in chosen}) > 1:
        return "conflicting_rates"
    r = chosen[0]
    return (F(r["bid"]), "sell_base_at_bid", r["version"]) if forward else (1 / F(r["ask"]), "buy_base_at_ask", r["version"])


def convert(case, amount, src, dst, at, bps, fixed):
    if src == dst:
        return F(amount), None
    p = pick(case, src, dst, at)
    if isinstance(p, str):
        return None, p
    gross = F(amount) * p[0]
    net = gross * (1 - F(bps) / 10000) - F(fixed)
    if net <= 0 and (F(bps) or F(fixed)):
        return None, "fee_exceeds_proceeds"
    return net, None


def window(leg):
    r = leg["route"]
    tz = ZoneInfo(r["tz"])
    closed = {date.fromisoformat(d) for d in r["calendar"]["holidays"]}
    local = ts(leg["instruction_at"]).astimezone(tz)
    # Business days on which an instruction can start or settle, in order.
    days = [d for d in (local.date() + timedelta(n) for n in range(60)) if d.weekday() < 5 and d not in closed]
    if days[0] == local.date() and local.time().replace(second=0, microsecond=0) >= time.fromisoformat(r["cutoff"]):
        days = days[1:]
    at = time.fromisoformat(r["credit_time"])
    return tuple(datetime.combine(days[r[k]], at, tz).astimezone(UTC) for k in ("min_bd", "max_bd"))


def view(case):
    o, at = case["obligation"], case["at"]
    due = datetime.combine(date.fromisoformat(o["due_local"]["date"]), time.fromisoformat(o["due_local"]["time"]), ZoneInfo(o["due_local"]["tz"]))
    total = dict.fromkeys(("settled", "guaranteed_by_deadline", "conditional", "restricted", "late", "unknown"), F(0))
    legs, bad = {}, False
    for leg in case["legs"]:
        legs.setdefault(leg["id"], []).append(leg)
    where = {}
    for name, listed in legs.items():
        leg = listed[0]
        if any(x != leg for x in listed):
            where[name], bad = "unknown", True
            continue
        amount, reason = convert(case, leg["amount"], leg["ccy"], o["ccy"], at, leg["fx"]["fee_bps"], leg["fx"]["fee_fixed"])
        if reason:
            where[name], bad = "unknown", True
            continue
        credited = ts(leg["credited_at"]) if "credited_at" in leg else None
        if leg.get("restricted"):
            b = "restricted"
        elif credited and credited > due:
            b = "late"
        elif credited and credited <= ts(at):
            b = "settled"
        elif "route" not in leg:
            b = "conditional"
        else:
            first, last = window(leg)
            b = "late" if first > due else "unknown" if last <= ts(at) else "guaranteed_by_deadline" if last <= due and leg["route"]["guaranteed"] and ts(leg["instruction_at"]) <= ts(at) else "conditional"
        where[name] = b
        total[b] += amount
    usable = total["settled"] + total["guaranteed_by_deadline"]
    return {"due_utc": iso(due), "legs": dict(sorted(where.items())), "buckets": {k: text(v) for k, v in total.items()},
            "spendable": text(usable), "shortfall": None if bad else text(max(F(0), F(o["amount"]) - usable))}


def share(case):
    left, out, unpriced = F(case["balance"]["amount"]), [], []
    due = lambda o: datetime.combine(date.fromisoformat(o["due_local"]["date"]), time.fromisoformat(o["due_local"]["time"]), ZoneInfo(o["due_local"]["tz"]))
    for o in sorted(case["obligations"], key=lambda o: (due(o).astimezone(UTC), o["id"])):
        src, dst = case["balance"]["ccy"], o["ccy"]
        if src == dst:
            cost = F(o["amount"])
        else:
            p = pick(case, src, dst, case["at"])
            if isinstance(p, str):
                out.append({"id": o["id"], "reason": p, "after": list(unpriced)})
                unpriced.append(o["id"])
                continue
            # net = cost * price * (1 - bps) - fixed, solved for cost
            cost = (F(o["amount"]) + F(o["fx"]["fee_fixed"])) / (p[0] * (1 - F(o["fx"]["fee_bps"]) / 10000))
        used = min(left, cost)
        left -= used
        out.append({"id": o["id"], "used": text(used), "short": text(cost - used), "after": list(unpriced)})
    return out


def build():
    g = random.Random(829)
    zones = ["America/New_York", "Europe/Berlin", "Asia/Tokyo", "UTC"]
    ccys = ["USD", "EUR", "JPY"]
    # Starts around both daylight-saving changes and the year-end holidays.
    starts = ["2026-03-04", "2026-03-25", "2026-10-22", "2026-10-29", "2026-12-21"]
    stamp = lambda d: d.strftime("%Y-%m-%dT%H:%M:%SZ")
    cases = []
    for n in range(120):
        t0 = ts(g.choice(starts) + "T00:00:00Z")
        at = t0 + timedelta(hours=g.randrange(24, 72))
        rates = []
        for i in range(g.randrange(1, 7)):
            a, b = g.sample(ccys, 2)
            bid = F(g.randrange(50, 200), 100)
            spread = F(g.choice([0, 1, 2, 5, -1]), 100)
            rates.append({"pair": a + "/" + b, "bid": str(bid), "ask": str(bid + spread), "as_of": stamp(t0 + timedelta(hours=12 * g.randrange(0, 8))),
                          "version": "fx_test_%d" % i, "executable": g.random() < 0.85})
        if g.random() < 0.3:
            rates.append(dict(rates[0]))
        due_day = (at + timedelta(days=g.randrange(1, 7))).date().isoformat()
        due = lambda: {"date": due_day, "time": g.choice(["12:00", "17:00"]), "tz": g.choice(zones)}
        fx = lambda: {"fee_bps": str(g.choice([0, 0, 5, 50])), "fee_fixed": str(g.choice([0, 0, 3, 40]))}
        legs = []
        for i in range(g.randrange(1, 6)):
            leg = {"id": "l%d" % i, "ccy": g.choice(ccys), "amount": str(g.randrange(0, 500)), "fx": fx()}
            if g.random() < 0.5:
                leg["credited_at"] = stamp(t0 + timedelta(hours=g.randrange(0, 240)))
            if "credited_at" not in leg or g.random() < 0.4:
                lo = g.randrange(0, 3)
                leg["instruction_at"] = stamp(t0 + timedelta(minutes=30 * g.randrange(0, 200)))
                leg["route"] = {"tz": g.choice(zones), "cutoff": "15:00", "credit_time": g.choice(["09:00", "17:00"]), "min_bd": lo, "max_bd": lo + g.randrange(0, 3),
                                "calendar": {"holidays": ["2026-03-27", "2026-10-26", "2026-12-25", "2026-12-28", "2027-01-01"]}, "guaranteed": g.random() < 0.6}
            if g.random() < 0.1:
                leg["restricted"] = True
            legs.append(leg)
        if g.random() < 0.3:
            legs.append(dict(legs[0]))
        if g.random() < 0.1:
            legs.append({**legs[0], "amount": str(int(legs[0]["amount"]) + 1)})
        case = {"id": n, "at": stamp(at), "rates": rates, "legs": legs,
                "obligation": {"id": "o", "ccy": g.choice(ccys), "amount": str(g.randrange(0, 900)), "due_local": due()},
                "balance": {"ccy": g.choice(ccys), "amount": str(g.randrange(0, 900))},
                "obligations": [{"id": "o%d" % i, "ccy": g.choice(ccys), "amount": str(g.randrange(1, 500)), "due_local": due(), "fx": fx()} for i in range(3)]}
        case["expected"] = {"view": view(case), "share": share(case)}
        cases.append(case)
    return {"about": "Artificial cases for #829. Generated by scripts/oracle/fx_treasury_oracle.py (seed 829); not market data.", "cases": cases}


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--write", action="store_true")
    body = json.dumps(build(), separators=(",", ":")) + "\n"
    if p.parse_args().write:
        OUT.write_text(body)
    elif OUT.read_text() != body:
        raise SystemExit("fixture differs from the oracle: run with --write and review the change")
    print("fx_treasury_oracle: %d cases" % len(json.loads(body)["cases"]))
