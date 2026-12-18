# Independent reference for the C11 (#795) Morpho fixture. Python integers;
# shares no code with worker/lib/lending/morpho-lookthrough.js. Fills
# "expected" at each checkpoint. Run: python3 -I morpho-reference.py <inputs.json>
import json, sys
WAD = 10**18; VS = 10**6; VA = 1
def down(x, y, d): return x * y // d
def up(x, y, d): return (x * y + d - 1) // d
def taylor(x, n):
    f = x * n; s = down(f, f, 2 * WAD); t = down(s, f, 3 * WAD); return f + s + t
path = sys.argv[1]; doc = json.load(open(path))
mk = {m["id"]: {"sa": 0, "ss": 0, "ba": 0, "bs": 0, "t": m["created_at"], "r": int(m["rate_per_second_wad"]), "pos": {}} for m in doc["markets"]}
exp = {}
for a in doc["actions"]:
    m = mk[a["market"]]; el = a["t"] - m["t"]
    if el > 0 and m["ba"] > 0:
        i = down(m["ba"], taylor(m["r"], el), WAD); m["ba"] += i; m["sa"] += i
    m["t"] = a["t"]
    p = m["pos"].setdefault(a["who"], {"ss": 0, "bs": 0, "c": 0}); x = int(a["assets"]); k = a["kind"]
    if k == "supply": s = down(x, m["ss"] + VS, m["sa"] + VA); p["ss"] += s; m["ss"] += s; m["sa"] += x
    elif k == "withdraw": s = up(x, m["ss"] + VS, m["sa"] + VA); p["ss"] -= s; m["ss"] -= s; m["sa"] -= x
    elif k == "supply_collateral": p["c"] += x
    elif k == "borrow": s = up(x, m["bs"] + VS, m["ba"] + VA); p["bs"] += s; m["bs"] += s; m["ba"] += x
    elif k == "repay": s = down(x, m["bs"] + VS, m["ba"] + VA); p["bs"] -= s; m["bs"] -= s; m["ba"] -= x
    if a["step"] in doc["checkpoints"]:
        exp[a["step"]] = {mid: {"supply_assets": str(v["sa"]), "supply_shares": str(v["ss"]), "borrow_assets": str(v["ba"]), "borrow_shares": str(v["bs"]),
            "positions": {w: {"supply_assets": str(down(q["ss"], v["sa"] + VA, v["ss"] + VS)), "debt_assets": str(up(q["bs"], v["ba"] + VA, v["bs"] + VS)), "supply_shares": str(q["ss"]), "borrow_shares": str(q["bs"])} for w, q in v["pos"].items()}}
            for mid, v in mk.items()}
doc["expected"] = exp
json.dump(doc, open(path, "w"), indent=1); open(path, "a").write("\n")
