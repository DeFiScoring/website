"""Independent reference for stress propagation (#520).

Standard library only and no code shared with
scripts/validation/stress-propagation.mjs. It has no queue and no
re-processing rule: it lists every path from the shocked node, one by one, and
reads the results off the list. That is exact on a graph without cycles, which
is what the cases below are.

    python3 scripts/oracle/propagation_oracle.py            write the fixture
    python3 scripts/oracle/propagation_oracle.py --check    compare with it
"""
import json
import random
import sys
from fractions import Fraction as F
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "test/fixtures/stress-propagation-oracle.json"
KINDS = ["wraps", "receipt_of", "collateralised_by", "bridged_from"]


def text(x):
    n = 0
    while (x * 10 ** n).denominator != 1:
        n += 1
        assert n < 400
    s = str(int(x * 10 ** n)).rjust(n + 1, "0")
    return s[: len(s) - n] + ("." + s[len(s) - n:] if n else "")


def walk(edges, rules, node, stress, step, hops, limit, out):
    for e in edges:
        if e["to"] != node:
            continue
        r = rules[e["kind"]]
        if stress < F(r["threshold"]) or (r["requires_exposure"] and e["exposure"] is None):
            continue
        at = step + 1 + r["delay"]
        if at > limit:
            continue
        got = stress * F(r["transmission"])
        out.append((e["from"], got, at, hops + 1, e["exposure"]))
        walk(edges, rules, e["from"], got, at, hops + 1, limit, out)


def solve(case):
    seen = []
    walk(case["edges"], case["rules"], "n0", F(case["stress"]), 0, 0, case["max_steps"], seen)
    nodes = {}
    for name in sorted({x[0] for x in seen}):
        mine = [x for x in seen if x[0] == name]
        amounts = [(F(x[4]), x[1]) for x in mine if x[4] is not None]
        nodes[name] = {
            "stress": text(max(x[1] for x in mine)),
            "step": min(x[2] for x in mine),
            "direct": any(x[3] == 1 for x in mine),
            "value": text(max(a for a, _ in amounts)) if amounts else None,
            "forced_exit": text(max(a * s for a, s in amounts)) if amounts else None,
        }
    return nodes


def build():
    rnd = random.Random(520)
    cases = []
    for _ in range(80):
        n = rnd.randint(4, 8)
        # Edges only point to an earlier node, so there is no cycle.
        edges = [{"from": f"n{i}", "to": f"n{j}", "kind": rnd.choice(KINDS), "exposure": rnd.choice([None, *[str(v) for v in (5, 10, 40, 250, 1000)]])}
                 for i in range(1, n) for j in range(i) if rnd.random() < 0.55]
        rules = {k: {"transmission": rnd.choice(["0.5", "0.75", "0.9", "1"]), "threshold": rnd.choice(["0", "0.1", "0.3"]),
                     "delay": rnd.choice([0, 0, 1, 4]), "feedback": False, "requires_exposure": rnd.random() < 0.3, "source": "fixture"} for k in KINDS}
        case = {"stress": rnd.choice(["1", "0.8", "0.35"]), "max_steps": rnd.choice([5, 9, 40]), "edges": edges, "rules": rules}
        cases.append({**case, "expected": solve(case)})
    return {"generator": "scripts/oracle/propagation_oracle.py", "cases": cases}


if __name__ == "__main__":
    out = json.dumps(build(), separators=(",", ":")) + "\n"
    if "--check" in sys.argv:
        ok = OUT.read_text() == out
        print("propagation_oracle:", "matches the fixture" if ok else "DIFFERS from the fixture")
        sys.exit(0 if ok else 1)
    OUT.write_text(out)
    print("wrote", OUT)
