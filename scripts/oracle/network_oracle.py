#!/usr/bin/env python3
"""Independent oracle for network profiles (#514).

Written from docs/models/oracles-network.md and network-facts.md, not from the JavaScript. Standard
library only. Reads {"matrix": ..., "cases": [...]} on stdin and writes one
result per case. Implementation evidence only.
"""
import json
import sys
from datetime import datetime
from fractions import Fraction

WORST_FIRST = ["conflicting", "insufficient", "stale", "later_first_party", "assessed"]


def when(text):
    """Exact seconds as a Fraction, or None when there is no readable date."""
    if not isinstance(text, str) or not text:
        return None
    try:
        d = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    delta = d - datetime.fromisoformat("1970-01-01T00:00:00+00:00")
    return Fraction(delta.days * 86400 + delta.seconds) + Fraction(delta.microseconds, 10**6)


def equal(a, b):
    """Structural equality of JSON values. True is not 1 here."""
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(equal(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(equal(x, y) for x, y in zip(a, b))
    return type(a) in (int, float) and type(b) in (int, float) and a == b or (type(a) is type(b) and a == b)


def worst(states):
    return min(states, key=WORST_FIRST.index)


NO_VALUE = {"unknown", "null", "undefined", "nan", "infinity", "-infinity", "n/a", "na", "not available", "not known", "not stated",
            "not disclosed", "undisclosed", "unavailable", "tbd", "pending", "-", "--", "\u2013", "\u2014", "?"}


def states_a_value(v, inside=False):
    """A usable value: nothing in it is missing, blank, below zero or a word for "not known"."""
    if v is None:
        return False
    if isinstance(v, bool):
        return True
    if isinstance(v, (int, float)):
        return 0 <= v < float("inf")
    if isinstance(v, str):
        return bool(v.strip()) and v.strip().lower() not in NO_VALUE
    parts = list(v.values()) if isinstance(v, dict) else v
    return (bool(parts) or (inside and isinstance(v, list))) and all(states_a_value(p, True) for p in parts)


def factor_state(factor, network, observations, as_of, max_age_days):
    usable = [o for o in observations if o.get("factor") == factor["key"] and o.get("source") and states_a_value(o.get("value"))
              and o.get("network", network["chain"]) == network["chain"]
              and ("values" not in factor or any(equal(o["value"], x) for x in factor["values"]))
              and when(o.get("as_of")) is not None and when(o["as_of"]) <= as_of]
    if not usable:
        return "insufficient"
    said = [o for o in usable if not any(p["source"] == o["source"] and when(p["as_of"]) > when(o["as_of"]) for p in usable)]
    if any(not equal(a["value"], b["value"]) for a in said for b in said):
        return "conflicting"
    if factor["key"] == "consensus_mechanism" and said[0]["value"] != network["mechanism"]:
        return "conflicting"
    if as_of - max(when(o["as_of"]) for o in said) > Fraction(max_age_days) * 86400:
        return "stale"
    if factor["availability"] == "later-first-party" and not any(o.get("first_party") for o in said):
        return "later_first_party"
    return "assessed"


def profile(matrix, network, observations, as_of, max_age_days):
    if max_age_days is None or network.get("mechanism") not in matrix["mechanisms"]:
        return {"profile_state": "withheld", "dimensions": {}, "factors": {}}
    if network["mechanism"] == "settles_elsewhere" and not network.get("parent"):
        return {"profile_state": "withheld", "dimensions": {}, "factors": {}}
    applies = {row["key"]: row[network["mechanism"]] == "applies" for row in matrix["matrix"]}
    factors, dimensions, required = {}, {}, set()
    for f in matrix["factors"]:
        factors[f["key"]] = factor_state(f, network, observations, when(as_of), max_age_days) if applies[f["key"]] else "not_applicable"
    for d in matrix["dimensions"]:
        here = [f for f in matrix["factors"] if f["dimension"] == d and applies[f["key"]]]
        must = [f for f in here if f["required"]]
        if must:
            required.add(d)
        dimensions[d] = worst([factors[f["key"]] for f in (must or here)]) if here else "not_applicable"
    bad = any(dimensions[d] in ("conflicting", "insufficient", "stale") for d in required)
    return {"profile_state": "withheld" if bad else "dimensions_only", "dimensions": dimensions, "factors": factors, "required": sorted(required)}


def inherit(start, networks, profiles, max_depth, visited=()):
    """Recursive walk: the states found from `start` upwards, or the reason it stopped."""
    if start in visited:
        return "unresolved_loop"
    if len(visited) >= max_depth:
        return "unresolved_depth"
    p = profiles.get(start)
    if p is None or p["profile_state"] == "withheld":
        return "insufficient"
    own = [p["dimensions"][d] for d in p["required"]]
    if networks[start]["mechanism"] != "settles_elsewhere":
        return own
    above = inherit(networks[start]["parent"], networks, profiles, max_depth, visited + (start,))
    return above if isinstance(above, str) else own + above


# ── typed facts: docs/models/network-facts.md ────────────────────────────────

def producers(tops, unattributed, limit, grid):
    """Try every list of five producers, largest first, that gives the three shares. Whole grid units."""
    one, three, five = tops
    fewest, most = [], []
    for second in range(three - one + 1):
        third = three - one - second
        for fourth in range(five - three + 1):
            row = [one, second, third, fourth, five - three - fourth]
            if any(row[i] < row[i + 1] for i in range(4)):
                continue
            def needed(extra):
                return next((k for k in range(1, 6) if Fraction(sum(row[:k]) + extra, grid) > limit), None)
            fewest.append(needed(unattributed) or 6)
            most.append(needed(0))
    if not fewest:
        return None  # no list of producers gives these shares
    return {"at_least": min(fewest), "at_most": None if None in most else max(most)}


def halts(records, gaps, start, end):
    """One step at a time: halted, unwatched or watched. Whole units."""
    state = []
    for t in range(start, end):
        inside = lambda xs: any(x[0] <= t < (end if x[1] is None else x[1]) for x in xs)
        state.append("halted" if inside(records) else "unwatched" if inside(gaps) else "watched")
    runs = sum(1 for i, s in enumerate(state) if s == "halted" and (i == 0 or state[i - 1] != "halted"))
    return {"count": runs, "halted": state.count("halted"), "observed": len(state) - state.count("unwatched")}


def tri(*xs, stop):
    return stop if stop in xs else None if None in xs else not stop


def layer(f):
    """Margin and critical facts of a network that settles elsewhere. A fact that is None is not known."""
    window, up, leave = f.get("challenge_window"), f.get("upgrade_control"), f.get("forced_exit")
    margin = None
    if leave is not None and not leave["available"]:
        margin = {"seconds": None}
        late = True
    elif None in (window, up, leave):
        late = None
    else:
        delay = 0 if up.get("bypass") else up["delay_s"]
        margin = {"seconds": delay - leave["delay_s"] - window}
        open_question = "bypass" not in up and up["delay_s"] > 0
        late = True if margin["seconds"] < 0 else None if open_question else False
    is_ = lambda key, test: None if f.get(key) is None else test(f[key])
    word = lambda x: "not_known" if x is None else "present" if x else "absent"
    h = f.get("recorded_halts")
    halted = None if h is None else True if h["count"] else False if h.get("observed_days") == h["window_days"] else None
    return {"margin": margin, "critical": {
        "invalid_state_not_rejected": word(tri(is_("proof_system", lambda v: v == "none"), is_("proof_system_maturity", lambda v: v == "not_live"),
                                               tri(is_("proof_system", lambda v: v == "fraud"), is_("challenge_window", lambda v: v == 0), stop=False), stop=True)),
        "upgrade_before_users_can_leave": word(late),
        "one_operator_and_no_forced_exit": word(tri(is_("transaction_ordering", lambda v: v["operators"] == 1), is_("forced_exit", lambda v: not v["available"]), stop=False)),
        "data_not_on_parent": word(is_("data_availability", lambda v: v != "parent_chain")),
        "halt_recorded": word(halted)}}


def typed(c):
    if c["kind"] == "producers":
        return producers(c["tops"], c["unattributed"], Fraction(*c["limit"]), c["grid"])
    if c["kind"] == "halts":
        return halts(c["halts"], c["gaps"], c["start"], c["end"])
    return layer(c["facts"])


def main():
    data = json.load(sys.stdin)
    if "typed" in data:
        return json.dump([typed(c) for c in data["typed"]], sys.stdout)
    out = []
    for c in data["cases"]:
        try:
            networks = {n["chain"]: n for n in c["networks"]}
            profiles = {n["chain"]: profile(data["matrix"], n, n["observations"], c["as_of"], c["max_age_days"]) for n in c["networks"]}
            reached = inherit(c["start"], networks, profiles, c["max_depth"])
            out.append({"id": c["id"], "profiles": {k: {x: v[x] for x in ("profile_state", "dimensions", "factors")} for k, v in profiles.items()},
                        "dependency": reached if isinstance(reached, str) else worst(reached)})
        except Exception as e:  # an oracle error is a result, never a silent pass
            out.append({"id": c["id"], "error": f"{type(e).__name__}: {e}"})
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
