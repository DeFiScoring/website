"""Independent reference for the lending outcome cohort study (#794).

Written from docs/data-contracts/lending-pilot-fixtures.md, section C10. Python
standard library only; shares no code with worker/lib/lending/. Reads a JSON
list of {prereg, slice} on stdin and prints, per case, who is counted, each
position's outcome, the counts, the coverage as an exact fraction, the gaps,
the blockers and the bounds. Synthetic input only: no network.

    python3 -I scripts/oracle/cohort_study_oracle.py < cases.json
"""
import json
import sys
from collections import Counter
from fractions import Fraction

DAY = 86400
MASKING = ("rescued", "migrated", "economic_distress", "unresolved", "censored")


def known_at(record, own):
    """When a record could be read: its own time unless a later one is stated."""
    seen = record.get("available_at")
    return own if seen is None else seen


def base_units(value):
    """A residual in whole base units, or None. Zero only when zero was written."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and 0 <= value < 2**53:
        return value
    if isinstance(value, str) and value and all(c in "0123456789" for c in value):
        return int(value)
    return None


def outcome(position, cutoff, maturity):
    seen = [e for e in position.get("events", []) if max(e["t"], known_at(e, e["t"])) <= cutoff]
    times = lambda *kinds: [e["t"] for e in seen if e["kind"] in kinds]

    if times("liquidation"):
        final = max(times("liquidation"))
        left = {base_units(e.get("residual_debt")) for e in seen if e["kind"] == "liquidation" and e["t"] == final}
        return {"outcome": "liquidated", "at": min(times("liquidation")), "residual": left.pop() if len(left) == 1 else None}

    distress = max(times("distress"), default=None)
    since = lambda *kinds: [t for t in times(*kinds) if distress is None or t > distress]
    repaid, topped, gone = since("repay_full"), since("top_up"), since("migration", "disappeared")
    if distress is not None and repaid:
        return {"outcome": "rescued", "at": min(repaid)}
    if distress is not None and topped and not gone:
        return {"outcome": "rescued", "at": min(topped)}
    if times("migration"):
        first = min((e for e in seen if e["kind"] == "migration"), key=lambda e: e["t"])
        return {"outcome": "migrated" if first.get("destination") else "unresolved", "at": first["t"]}
    if repaid:
        return {"outcome": "repaid", "at": min(repaid)}
    if times("disappeared"):
        return {"outcome": "unresolved", "at": min(times("disappeared"))}
    watched = position.get("observed_until")
    # Not knowing how long it was watched is not the same as having watched long enough.
    if watched is None or min(watched, cutoff) - position["opened_at"] < maturity * DAY:
        return {"outcome": "censored"}
    return {"outcome": "economic_distress", "at": distress} if distress is not None else {"outcome": "unresolved"}


def label(revisions, cutoff):
    if not revisions:
        return None
    newest = max(r["rev"] for r in revisions)
    said = {r["label"] for r in revisions if r["rev"] == newest}
    return said.pop() if len(said) == 1 else "disputed"


def uncovered(windows, start, end):
    """Every second from start to end that no window covers, as closed ranges."""
    marks = Counter()
    for a, b in windows:
        if a <= b and b >= start and a <= end:
            marks[max(a, start)] += 1
            marks[min(b, end) + 1] -= 1
    out, depth, edge = [], 0, start
    for at in sorted(marks):
        if depth == 0 and at > edge:
            out.append([edge, at - 1])
        depth += marks[at]
        edge = at
    if depth == 0 and edge <= end:
        out.append([edge, end])
    return out


def study(case):
    rules, data = case["prereg"], case["slice"]
    cutoff, start = rules["cutoff"], rules["cutoff"] - rules["target_days"] * DAY
    versions = {}
    for p in data["positions"]:
        versions.setdefault(p["id"], set()).add(json.dumps(p, sort_keys=True))
    counted, left_out = {}, []
    for p in data["positions"]:
        if len(versions[p["id"]]) > 1:
            why = "conflicting_duplicate"
        elif p["id"] in counted or any(x[0] == p["id"] for x in left_out):
            why = "duplicate_position"
        elif p["deployment"] != rules["deployment"]:
            why = "other_deployment"
        elif not start <= p["opened_at"] <= cutoff:
            why = "opened_outside_window"
        elif p["source"] not in rules["allowed_data"]:
            why = "source_not_preregistered"
        elif p.get("rights") != "permitted":
            why = "rights_not_permitted"
        elif known_at(p, p["opened_at"]) > cutoff:
            why = "look_ahead"
        else:
            counted[p["id"]] = p
            continue
        left_out.append([p["id"], why])

    rows = {}
    for key, p in counted.items():
        row = outcome(p, cutoff, rules["label_maturity_days"])
        notes = p.get("label_revisions", [])
        row["historical"] = label([r for r in notes if r["at"] <= cutoff], cutoff)
        row["restated"] = label(notes, cutoff)
        rows[key] = row
    n, tally = len(rows), Counter(r["outcome"] for r in rows.values())
    gaps = uncovered(data.get("history", []), start, cutoff)
    inside = sum(1 for p in counted.values() if not any(a <= p["opened_at"] <= b for a, b in gaps))
    coverage = Fraction(inside, n) if n else Fraction(0)
    censored = Fraction(tally["censored"], n) if n else Fraction(1)
    opened = sorted(p["opened_at"] for p in counted.values())
    limits = rules["failure_thresholds"]
    exact = lambda x: Fraction(str(x))
    blockers = [name for name, hit in (
        ("incomplete_history", bool(gaps)),
        ("coverage_below_floor", coverage < exact(limits["min_coverage"])),
        ("censoring_above_ceiling", censored > exact(limits["max_censored_share"])),
        ("population_below_floor", n < limits["min_population"]),
    ) if hit]
    residuals = [r["residual"] for r in rows.values() if r["outcome"] == "liquidated"]
    positive, unknown = sum(1 for r in residuals if r), residuals.count(None)
    hidden = sum(tally[k] for k in MASKING)
    return {
        "rows": rows, "left_out": sorted(left_out), "counts": dict(tally), "population": n,
        "opened": [opened[0], opened[-1]] if opened else [None, None],
        "coverage": [coverage.numerator, coverage.denominator], "gaps": gaps, "blockers": blockers,
        "look_ahead_events": sum(1 for p in counted.values() for e in p.get("events", []) if max(e["t"], known_at(e, e["t"])) > cutoff),
        "loss_positions": [tally["liquidated"], tally["liquidated"] + hidden],
        "residual_positions": [positive, positive + unknown],
        "estimable": hidden == 0 and unknown == 0,
    }


print(json.dumps([study(c) for c in json.load(sys.stdin)]))
