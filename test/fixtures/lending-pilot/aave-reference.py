# Independent reference for the C6 (#790) Aave fixture. Python integers only;
# shares no code with worker/lib/lending/aave-replay.js. It writes the pinned
# "direct" reads into aave-market.json, so the replay is compared against
# numbers it did not produce. Run: python3 -I aave-reference.py <fixture.json>
import json, sys
RAY = 10**27
def ray_div(a, b): return (a * RAY + b // 2) // b
def ray_mul(a, b): return (a * b + RAY // 2) // RAY

path = sys.argv[1]
m = json.load(open(path))
idx = {r: [int(v["liquidity_index"]), int(v["variable_borrow_index"])] for r, v in m["start_state"]["indices"].items()}
s, d = {}, {}
for a, rs in m["start_state"]["accounts"].items():
    for r, v in rs.items():
        s[(a, r)] = int(v.get("scaled_supply", 0)); d[(a, r)] = int(v.get("scaled_debt", 0))
def read(rd):
    k = (rd["account"], rd["reserve"]); li, vbi = idx[rd["reserve"]]
    rd["supply"] = str(ray_mul(s.get(k, 0), li)); rd["debt"] = str(ray_mul(d.get(k, 0), vbi))
reads = {}
for rd in m["reads"]: reads.setdefault(rd["after_event"], []).append(rd)
for rd in reads.get("start", []): read(rd)
for e in sorted(m["events"], key=lambda e: (e["block"], e["log_index"])):
    t = e["type"]
    if t == "index_update": idx[e["reserve"]] = [int(e["liquidity_index"]), int(e["variable_borrow_index"])]
    elif t in ("supply", "withdraw"):
        k = (e["account"], e["reserve"]); sign = 1 if t == "supply" else -1
        s[k] = s.get(k, 0) + sign * ray_div(int(e["amount"]), idx[e["reserve"]][0])
    elif t == "transfer":
        sc = ray_div(int(e["amount"]), idx[e["reserve"]][0])
        s[(e["from"], e["reserve"])] -= sc; s[(e["to"], e["reserve"])] = s.get((e["to"], e["reserve"]), 0) + sc
    elif t in ("borrow", "repay"):
        k = (e["account"], e["reserve"]); sign = 1 if t == "borrow" else -1
        d[k] = d.get(k, 0) + sign * ray_div(int(e["amount"]), idx[e["reserve"]][1])
    elif t == "liquidation":
        d[(e["borrower"], e["debt_reserve"])] -= ray_div(int(e["debt_to_cover"]), idx[e["debt_reserve"]][1])
        sc = ray_div(int(e["collateral_seized"]), idx[e["collateral_reserve"]][0])
        s[(e["borrower"], e["collateral_reserve"])] -= sc
        s[(e["liquidator"], e["collateral_reserve"])] = s.get((e["liquidator"], e["collateral_reserve"]), 0) + sc
    for rd in reads.get(e["id"], []): read(rd)
json.dump(m, open(path, "w"), indent=1)
open(path, "a").write("\n")
