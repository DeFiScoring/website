"""Reads exported report files back and compares their figures (#778, #779).

Python standard library and pdftotext, plus pypdf when it is installed; shares
no code with the exporters. The two PDF readers decode text differently: a
figure drawn with alternate digits can be readable in one and not the other.
Every figure in the JSON must be the same exact value in the CSV, and the same
printed text in the HTML and in the PDF. A figure that is missing must stay
blank. A withheld report must carry no figure in any format.

python3 -I scripts/oracle/export_readback.py <directory>
"""
import csv
import glob
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal as D, ROUND_HALF_EVEN
from html.parser import HTMLParser

try:
    import pypdf
except ImportError:
    pypdf = None

ROOT = sys.argv[1]
problems = []
count = {"reports": 0, "figures": 0, "blank": 0, "loan_rows": 0, "notes": 0, "withheld": 0, "record_fields": 0, "names": 0}


class Page(HTMLParser):
    """Visible text, and the cells of each table row."""

    def __init__(self):
        super().__init__()
        self.text, self.rows, self.cell, self.skip = [], [], None, False

    def handle_starttag(self, tag, attrs):
        if tag == "style":
            self.skip = True
        elif tag == "tr":
            self.rows.append([])
        elif tag in ("td", "th"):
            self.cell = []

    def handle_endtag(self, tag):
        if tag == "style":
            self.skip = False
        elif tag in ("td", "th") and self.cell is not None:
            if self.rows:
                self.rows[-1].append("".join(self.cell))
            self.cell = None

    def handle_data(self, data):
        if self.skip:
            return
        self.text.append(data)
        if self.cell is not None:
            self.cell.append(data)


def flat(text):
    return re.sub(r"\s+", "", text)


def page(path):
    p = Page()
    with open(path, encoding="utf-8") as f:
        p.feed(f.read())
    return p


def pdf(path):
    return flat(subprocess.run(["pdftotext", "-raw", path, "-"], capture_output=True, text=True, check=True).stdout)


def pdf_again(path):
    """Second PDF reader, in the order the text was drawn."""
    return flat("".join(p.extract_text() for p in pypdf.PdfReader(path).pages))


def rows_of(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def shown_matches(exact, shown, unit, currency):
    m = re.match(r"^(-?[\d,]*\.?\d+)\s", shown)
    if not m or currency not in shown:
        return False
    number = m[1].replace(",", "")
    places = len(number.split(".")[1]) if "." in number else 0
    return abs(D(number) * D(unit) - D(exact)) <= D(unit) * D(10) ** -places / 2


def personal(base):
    out, name = [], os.path.basename(base)
    say = lambda *a: out.append((name,) + a)
    with open(base + ".json", encoding="utf-8") as f:
        j = json.load(f)
    rows = rows_of(base + ".csv")
    printed = {"html": flat("".join(page(base + ".html").text)), "pdf": pdf(base + ".pdf")}
    if pypdf:
        printed["pdf, second reader"] = pdf_again(base + ".pdf")
    withheld = j["output_mode"] == "withheld"
    must = [j["revision_digest"], j["cutoff"], j["output_label"], *j["disclosures"]]
    if not withheld:
        must.append(j["coverage"]["label"])
    for where, text in printed.items():
        for m in must:
            if flat(m) not in text:
                say(where, "missing text", m[:60])
    if {r["revision_digest"] for r in rows} != {j["revision_digest"]}:
        say("csv", "digest")
    by_id = {r["id"]: r for r in rows if r["record_type"] == "position"}
    subs = [r for r in rows if r["record_type"] == "subtotal"]
    if set(by_id) != {p["id"] for p in j["positions"]} or len(subs) != len(j["subtotals"]):
        say("csv", "different rows")
        return out, {}
    n = {"reports": 1, "withheld": int(withheld), "figures": 0, "blank": 0, "loan_rows": 0, "notes": 0, "names": 0}
    for p in j["positions"]:
        r = by_id[p["id"]]
        for k in ("asset", "chain", "status", "reason"):
            v = p.get(k) or ""
            n["names"] += 1
            if r[k] not in (v, "'" + v if v[:1] in tuple("=+-@") else v):
                say("csv", "different " + k, r[k], v)
            for where, text in ({} if withheld else printed).items():
                if flat(v) not in text:
                    say(where, k + " not printed whole", v)
    for r, p in [(by_id[p["id"]], p) for p in j["positions"]] + list(zip(subs, j["subtotals"])):
        if p["value"] is None:
            n["blank"] += 1
            if r["value"] != "":
                say("csv", "a missing figure has a value", r["value"])
            continue
        n["figures"] += 1
        if withheld:
            say("json", "withheld report carries a figure", p["value"])
        if r["value"] != p["value"]["value"]:
            say("csv", "different figure", r["value"], p["value"]["value"])
        if not shown_matches(p["value"]["value"], p["value"]["display"], j["display_unit"], j["currency"]):
            say("json", "shown text is not the figure", p["value"])
        for where, text in printed.items():
            if flat(p["value"]["display"]) not in text:
                say(where, "figure not printed", p["value"]["display"])
    private = 0
    if [x["text"] for x in j["notes"]] != [r["detail"] for r in rows if r["record_type"] == "note"]:
        say("csv", "different notes")
    for x in j["notes"]:
        n["notes"] += 1
        private += x["visibility"] != "recipient"
        for where, text in printed.items():
            if (flat(x["text"]) in text) != (x["visibility"] == "recipient"):
                say(where, "private note printed, or a note missing", x["id"])
    for where, text in printed.items():
        if private and flat(f"{private} private note") not in text:
            say(where, "a private note is left out without saying so")
    loans = [r for r in rows if r["record_type"] == "scenario"]
    markets = [m for s in j["scenarios"] for m in s["markets"]]
    if len(loans) != len(markets):
        say("csv", "different loan rows")
    for r, m in zip(loans, markets):
        if m["health_factor"] is None:
            continue
        n["loan_rows"] += 1
        detail = dict(x.split("=", 1) for x in r["detail"].split(";") if "=" in x)
        if detail["health_factor"] != m["health_factor"] or detail["ltv"] != m["ltv"] or r["value"] != m["buffer"]["value"]:
            say("csv", "different loan figure", detail, r["value"])
        if D(m["health_factor_display"]) != D(m["health_factor"]).quantize(D("0.0001"), ROUND_HALF_EVEN):
            say("json", "health factor rounding", m["health_factor"], m["health_factor_display"])
        for where, text in printed.items():
            for x in (m["ltv"], m["health_factor_display"], m["buffer"]["display"]):
                if flat(x) not in text:
                    say(where, "loan figure not printed", x)
    return out, n


def leaves(v, at=""):
    if isinstance(v, dict) and v:
        for k in v:
            yield from leaves(v[k], f"{at}/{k}")
    elif isinstance(v, list) and v:
        for i, x in enumerate(v):
            yield from leaves(x, f"{at}/{i}")
    else:
        yield at, v


def stored(base):
    with open(os.path.join(ROOT, "record.json"), encoding="utf-8") as f:
        want = json.load(f)["snapshot"]
    with open(base + ".json", encoding="utf-8") as f:
        if json.load(f)["snapshot"] != want:
            problems.append(("stored record", "json"))
    table = {r["key"]: json.loads(r["value"]) for r in rows_of(base + ".csv") if r["key"].startswith("/")}
    cells = {r[0]: r[1] for r in page(base + ".html").rows if len(r) > 1 and r[0].startswith("/")}
    text = pdf(base + ".pdf")
    fields = dict(leaves(want))
    if set(table) != set(fields) or set(cells) != set(fields):
        problems.append(("stored record", "different fields"))
    for key, v in fields.items():
        count["record_fields"] += 1
        exact = {flat(json.dumps(v)), flat(json.dumps(v, ensure_ascii=False))}
        if table.get(key, "missing") != v:
            problems.append(("stored record", "csv", key))
        if flat(cells.get(key, "missing")) not in exact | {flat(str(v))}:
            problems.append(("stored record", "html", key, cells.get(key)))
        if not any(flat(f'"{key}"=') + e in text for e in exact):
            problems.append(("stored record", "pdf", key))


bases = sorted(f[:-5] for f in glob.glob(os.path.join(ROOT, "p*.json")))
with ThreadPoolExecutor(4) as pool:
    for found, n in pool.map(personal, bases):
        problems.extend(found)
        for k, v in n.items():
            count[k] += v
stored(os.path.join(ROOT, "r00"))
print(json.dumps(count), "PDF readers: pdftotext" + (" and pypdf" if pypdf else " only"), f"problems: {len(problems)}")
for p in problems[:20]:
    print("  ", *p)
sys.exit(1 if problems or count["reports"] == 0 or count["figures"] == 0 else 0)
