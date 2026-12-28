"""Independent reference for the vault, staking, LP and bridge ledgers (#765, #768, #769, #770).

Written from docs/data-contracts/risk-{vault-waterfall,staking-ledger,lp-ledger,
bridge-ledger}.md, not from the JavaScript. Standard library only. Amounts are
Fractions. Where it can, it works another way: the waterfall takes each tranche
from the total before and after it, and the bridge keeps no running balance but
reads every balance again from the whole history of events.

Every case is artificial. This shows that the code computes what the contracts
say; it is no evidence about a real vault, validator, pool or bridge.

    python3 -I scripts/oracle/ledger_oracle.py            write the fixture
    python3 -I scripts/oracle/ledger_oracle.py --check    compare with it
"""
import json
import random
import sys
from fractions import Fraction as F
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "test/fixtures/risk-ledger-oracle.json"
r = random.Random(765770)


def s(x):
    return str(F(x))


def cents(lo, hi):
    return F(r.randint(lo * 100, hi * 100), 100)


def day(n):
    return f"2026-03-{n:02d}T00:00:00Z"


def waterfall():
    names = ["junior", "mezzanine", "senior"][: r.randint(1, 3)]
    size = {n: cents(0, 90) for n in names}
    order = r.sample(names, len(names))
    loss = r.choice([cents(0, 300), sum(size.values()), size[order[0]], F(0)])
    above, losses = F(0), {}
    for n in order:  # cumulative loss up to this tranche, less the part before it
        losses[n] = min(loss, above + size[n]) - min(loss, above)
        above += size[n]
    return {"tranches": {n: s(x) for n, x in size.items()}, "order": order, "loss": s(loss),
            "losses": {n: s(x) for n, x in losses.items()}, "residual": {n: s(size[n] - losses[n]) for n in names},
            "unabsorbed": s(max(F(0), loss - above))}


def redemption():
    assets, shares = cents(1, 500), cents(1, 500)
    loss = r.choice([F(0), assets, assets * F(r.randint(0, 100), 100)])
    ask = r.choice([F(0), shares, shares * F(r.randint(0, 100), 100)])
    first = r.random() < .5
    cap = r.choice([None, cents(0, 500)])
    # In money at the price before the loss: what the queue lets through, then the loss, then the payment.
    asked = ask / shares * assets
    let = asked if cap is None else min(asked, cap)
    owed = let if first else let * (assets - loss) / assets
    paid = min(owed, assets - loss)
    left = shares * (1 - let / assets)
    return {"assets": s(assets), "shares": s(shares), "loss": s(loss), "redeem_shares": s(ask), "queue_cap": None if cap is None else s(cap),
            "recognized_before_redeem": not first,
            "out": {"paid": s(paid), "unpaid": s(owed - paid), "queued_shares": s((asked - let) * shares / assets),
                    "remaining_price": s((assets - loss - paid) / left) if left else None}}


def staking():
    shares, rate = cents(1, 300), F(r.randint(90, 160), 100)
    out = shares * F(r.randint(1, 100), 100)
    asked, final = r.randint(1, 10), r.randint(11, 28)
    rule = r.choice(["pass_through_until_finalization", "cutoff_at_request", "documented_cutoff"])
    stated = r.choice([None, r.randint(1, 28)]) if rule == "documented_cutoff" else None
    pens = []
    for _ in range(r.randint(0, 5)):
        start = r.randint(1, 28)
        pens.append((r.choice(["consensus", "service"]), cents(0, 60), start if r.random() < .3 else None, r.randint(start, 28)))
    cut = {"pass_through_until_finalization": final, "cutoff_at_request": asked}.get(rule, stated)
    held = out * rate
    if cut is None:
        want = {"state": "unresolved", "reason": "penalty_cutoff_missing", "exposure": s(held)}
    elif any(a is not None and a <= cut < b for _, _, a, b in pens):
        want = {"state": "unresolved", "reason": "penalty_interval_spans_cutoff", "exposure": s(held)}
    else:
        by = {k: sum((x for kind, x, _, b in pens if kind == k and b <= cut), F(0)) for k in ("consensus", "service")}
        want = {"state": "resolved", "recovery": s(max(F(0), held - by["consensus"] - by["service"])),
                "consensus_penalty": s(by["consensus"]), "service_penalty": s(by["service"])}
    return {"shares": s(shares), "rate": s(rate), "withdraw": s(out), "requested_at": day(asked), "finalized_at": day(final),
            "policy": {"version": "t1", "reviewed": True, "rule": rule, **({"cutoff_at": day(stated)} if stated else {})},
            "penalties": [{"kind": k, "amount": s(x), "interval_end": day(b), **({"interval_start": day(a)} if a else {})} for k, x, a, b in pens],
            "exposure": {"shares_underlying": s((shares - out) * rate), "receipts_underlying": s(held), "economic_exposure": s(shares * rate)},
            "out": want}


def lp():
    liquidity = r.randint(0, 10 ** 24)
    steps, credited, fees = [], {}, 0
    for _ in range(r.randint(1, 6)):
        k, delta = f"b{r.randint(1, 4)}", r.randint(0, 2 ** r.randint(1, 128))
        steps.append([k, str(delta)])
        if k not in credited:  # one checkpoint, one credit
            credited[k] = (liquidity * delta) >> 128
    fees = sum(credited.values())
    parts = [(r.randint(0, 900), r.randint(0, 90), r.random() < .8) for _ in range(r.randint(1, 3))]
    asks = [(f"c{r.randint(1, 4)}", r.randint(0, 700)) for _ in range(r.randint(0, 6))]
    total = sum(p + f for p, f, _ in parts)
    done, answers = {}, []
    for k, a in asks:
        taken = sum(done.values())
        if k in done:
            answers.append("replayed")
        elif a > total - taken:
            answers.append("collection_exceeds_receivable")
        else:
            done[k] = a
            answers.append("collected")
    whole = all(k for *_, k in parts)
    return {"liquidity": str(liquidity), "steps": steps, "fees_raw": str(fees),
            "removals": [{"principal": str(p), "fees": str(f)} if k else {"total": str(p + f)} for p, f, k in parts],
            "collections": [[k, str(a)] for k, a in asks], "answers": answers,
            "receivable": str(total - sum(done.values())), "received": str(sum(done.values())),
            "split": {"principal": str(sum(p for p, *_ in parts)), "fees": str(sum(f for _, f, _ in parts))} if whole else "unknown"}


def balances(opening, events):
    """All balances, read from the history. No balance is carried from one event to the next."""
    source, sent, exceptions = F(opening[0]), {}, []
    for i, e in enumerate(events):
        if e["do"] != "send":
            continue
        if e["claim"] in sent:
            if F(e["amount"]) != sent[e["claim"]][1]:
                exceptions.append("conflicting_send")
        elif F(e["amount"]) > source - sum(x for _, x in sent.values()):
            exceptions.append("send_exceeds_source")
        else:
            sent[e["claim"]] = (i, F(e["amount"]))
    out = {"source": source - sum((x for _, x in sent.values()), F(0)), "usable": F(opening[1]),
           "pending": F(0), "challenge": F(0), "unresolved": F(0)}
    kept = F(0)  # fees and conversion differences of the credits that stand
    for claim, (born, amount) in sent.items():
        seen, told = [], set()
        for i, e in enumerate(events):
            if e["do"] == "receipt" and e["claim"] == claim and i > born and e["id"] not in told:
                told.add(e["id"])
                seen.append(e)
        last_revert = max((i for i, e in enumerate(seen) if e["saw"] == "reverted"), default=-1)
        credit = next((e for e in seen[last_revert + 1:] if e["saw"] == "verified"), None)
        if credit:
            out["usable"] += F(credit["received"])
            kept += amount - F(credit["received"])
        elif last_revert >= 0:
            out["unresolved"] += amount
        elif any(e["saw"] == "boundary" for e in seen):
            out["challenge"] += amount
        else:
            out["pending"] += amount
    assert sum(out.values()) + kept == sum(map(F, opening))
    return {k: s(x) for k, x in out.items()}, s(kept), sorted(exceptions)


def bridge():
    opening = [s(cents(100, 900)), s(cents(0, 90))]
    events, amounts = [], {}
    for _ in range(r.randint(2, 14)):
        claim = r.randint(1, 3)
        if r.random() < .4:
            x = amounts.get(claim) if claim in amounts and r.random() < .8 else s(cents(0, 400))
            amounts.setdefault(claim, x)
            events.append({"do": "send", "claim": claim, "amount": x})
        elif claim in amounts:
            x, fee = F(amounts[claim]), F(r.randint(0, 5), 100)
            events.append({"do": "receipt", "claim": claim, "id": r.randint(1, 5), "fee": s(x * fee), "received": s(x * (1 - fee) * F(r.randint(97, 101), 100)),
                           "saw": r.choice(["verified", "verified", "reverted", "boundary", "replaced", "not_final"])})
    after, kept, exceptions = balances(opening, events)
    # A receipt before its send is an exception of its own; the test counts only what the reference lists.
    return {"opening": opening, "events": events, "balances": after, "kept": kept, "exceptions": exceptions}


data = {"waterfall": [waterfall() for _ in range(60)], "redemption": [redemption() for _ in range(80)],
        "staking": [staking() for _ in range(100)], "lp": [lp() for _ in range(60)], "bridge": [bridge() for _ in range(150)]}
body = "{\n" + ",\n".join(f'"{k}": [\n' + ",\n".join(json.dumps(c, separators=(",", ":")) for c in v) + "\n]" for k, v in data.items()) + "\n}\n"
if "--check" in sys.argv:
    same = OUT.read_text() == body
    print("fixture matches" if same else "fixture differs")
    sys.exit(0 if same else 1)
OUT.write_text(body)
print("written", OUT.name)
