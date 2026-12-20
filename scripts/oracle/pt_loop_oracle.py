"""Independent fixture oracle for R12 (#771); Python standard library only.

Generate/check a frozen artificial PT path matrix. Fraction arithmetic, no
network, no market observations, no inferred conversion or execution.
"""
import argparse
import json
from fractions import Fraction
from pathlib import Path
import random

OUT = Path(__file__).resolve().parents[2] / "test/fixtures/risk-pt-loop-oracle.json"
CAP = 1000


def oracle(case):
    # Enumerate the ordered walk, then account for the prefix separately.
    edges = case["edges"]
    current = case["start"]
    traversed = []
    seen = set()
    unresolved = None
    for _ in range(CAP):
        candidates = [e for e in edges if e["from"] == current]
        if not candidates:
            break
        if len(candidates) != 1:
            unresolved = {"at_node": current, "reason": "branch_not_traced",
                          "edges": [edge_key(e) for e in candidates],
                          "amount": str(sum(Fraction(e["amount"]) for e in candidates))}
            break
        edge = candidates[0]
        key = edge_key(edge)
        if key in seen:
            unresolved = {"at_edge": key, "reason": "repeated_edge", "amount": str(Fraction(edge["amount"]))}
            break
        traversed.append(edge)
        seen.add(key)
        current = edge["to"]
    else:
        if any(e["from"] == current for e in edges):
            unresolved = {"at_node": current, "amount": None, "reason": "step_limit"}

    units = sum((Fraction(e["amount"]) for e in traversed if e["kind"] == "buy"), Fraction(0))
    debt = sum((Fraction(e["amount"]) for e in traversed if e["kind"] == "borrow"), Fraction(0))
    face = units * Fraction(case.get("face_per_pt", "1"))
    discount = Fraction(0) if case["expired"] else Fraction(case["discount"])
    if case["expired"] and not case["conversion_evidence"]:
        value, state = None, "unresolved_missing_conversion_evidence"
    else:
        value = face * (1-discount)
        state = "redeemable_at_face" if case["expired"] else "discounted_to_maturity"
    return dict(pt_units=str(units), underlying_at_face=str(face), maturity_discount=str(discount),
                pt_value=None if value is None else str(value), value_state=state, debt=str(debt),
                net=None if value is None else str(value-debt), unresolved=unresolved, complete=unresolved is None)


def edge_key(e):
    return f'{e["from"]}->{e["to"]}#{e["kind"]}'


def fixtures():
    rng = random.Random(20261221)
    result = []
    # All paths have a buy, collateral and borrow prefix; vary numeric
    # quantities, terminal/repeated/branched structure and maturity evidence.
    for graph in ("terminal", "cycle", "branch"):
        for expired, evidence in ((False, False), (True, True), (True, False)):
            for discount in ("0", "0.05", "1"):
                amounts = [str(Fraction(rng.randint(1, 500), rng.choice([1, 2, 10]))) for _ in range(3)]
                # Branch claim amounts use the same unit in these fixtures.
                edges = [
                    {"from": "wallet", "to": "pt", "kind": "buy", "amount": amounts[0]},
                    {"from": "pt", "to": "lend", "kind": "collateral", "amount": amounts[1]},
                    {"from": "lend", "to": "wallet2", "kind": "borrow", "amount": amounts[2]},
                ]
                if graph == "cycle":
                    edges.append({"from": "wallet2", "to": "wallet", "kind": "buy", "amount": "1/3"})
                elif graph == "branch":
                    edges.extend([{"from": "wallet2", "to": "pt2", "kind": "buy", "amount": "1/3"},
                                  {"from": "wallet2", "to": "pt3", "kind": "buy", "amount": "2/3"}])
                case = dict(edges=edges, start="wallet", face_per_pt="3/2", discount=discount,
                            expired=expired, conversion_evidence=evidence)
                result.append(dict(id=f"{graph}-{expired}-{evidence}-{discount}", input=case, expected=oracle(case)))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="regenerate fixture; otherwise check it")
    args = parser.parse_args()
    payload = json.dumps(fixtures(), indent=2) + "\n"
    if args.write:
        OUT.write_text(payload)
    elif OUT.read_text() != payload:
        raise SystemExit("PT oracle fixture differs; inspect the variation before regenerating")
    print(f"{len(fixtures())}/{len(fixtures())} frozen Python oracle cases {'written' if args.write else 'reproduced'}")
