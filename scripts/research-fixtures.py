"""Regenerate the synthetic research fixtures in assets/fixtures/research/.

Demo data for the public research pages (#217-#219): invented assets, invented
figures, dated snapshots shaped like GET /api/v1/rankings/{cohort}. Not market
data. Identifiers are derived from the asset name so reruns are stable.
test/research-index.mjs checks the output.

    python3 scripts/research-fixtures.py
"""
import json, hashlib, os
from decimal import Decimal
# RESEARCH_FIXTURES_OUT writes somewhere else, so a test can compare.
OUT=os.environ.get("RESEARCH_FIXTURES_OUT") or os.path.join(os.path.dirname(os.path.abspath(__file__)),"..","assets","fixtures","research")
OUT=OUT+os.sep
ALPH="0123456789abcdefghjkmnpqrstvwxyz"
def aid(prefix, seed):
    h=hashlib.sha256(seed.encode()).digest()
    n=int.from_bytes(h[:17],'big')
    s=""
    for _ in range(26): s+=ALPH[n%32]; n//=32
    return prefix+"_"+s
MODEL="asset-2026.12-demo"
# name, symbol, classes, cap (string or None), severity|None, band, confidence, coverage, status, reason, extra
BANDS=[(80,"severe"),(60,"high"),(40,"elevated"),(20,"moderate"),(0,"low")]
# Repeated-byte addresses, so no reader or scanner takes one for a real contract.
_ADDR={}
def demo_address(name): return "0x"+format(0x11+_ADDR.setdefault(name,len(_ADDR)),"02x")*20
# Three assets sit on a second demo chain, so the chain filter has two options.
SECOND_CHAIN={"Meridian Dollar","Orrery","Kelvin Labs"}
def chain_of(name): return 990002 if name in SECOND_CHAIN else 990001
def band(v):
    for f,b in BANDS:
        if v>=f: return b
rows_spec=[
 ("Aurelia","AUR",["native"],"412800000000",18,"high",0.96),
 ("Basalt","BSL",["native"],"96400000000",24,"high",0.93),
 ("Kestrel Dollar","KUSD",["stablecoin"],"71250000000",22,"high",0.95),
 ("Meridian Dollar","MDUSD",["stablecoin"],"33900000000",31,"medium",0.88),
 ("Halcyon","HLC",["native"],"21700000000",35,"medium",0.9),
 ("Kelvin Bridged AUR","KEL",["bridged","native"],"14200000000",47,"medium",0.82),
 ("Orrery","ORY",["native"],"9800000000",38,"medium",0.86),
 ("Tessera Bill 2026","TBL26",["rwa","stablecoin"],"7450000000",None,"medium",0.62),
 ("Fluxion","FLX",["defi-token"],"6100000000",None,"low",0.4),
 ("Quillon","QLN",["native"],"5300000000",41,"medium",0.84),
 ("Sable Staked AUR","sAUR",["liquid-staking"],"5300000000",29,"high",0.91),
 ("Verdant Dollar","VDUSD",["stablecoin"],"4880000000",27,"high",0.9),
 ("Lumen Exchange","LMX",["exchange-token"],"4410000000",52,"medium",0.8),
 ("Kelvin Labs","KEL",["defi-token"],"3970000000",58,"medium",0.78),
 ("Cobalt Lending","CBL",["defi-token"],"3520000000",44,"medium",0.83),
 ("Pellucid","PLD",["native"],"3110000000",39,"medium",0.85),
 ("Arbor Gold Note","AGN",["rwa"],"2760000000",33,"medium",0.79),
 ("Argil Exchange","ARG",["exchange-token"],"2650000000",36,"medium",0.79),
 ("Nimbus","NMB",["native"],"2490000000",49,"medium",0.81),
 ("Tidewater Credit","TWC",["rwa"],"2200000000",61,"low",0.66),
 ("Tallow Market","TLM",["defi-token"],"2100000000",62,"low",0.66),
 ("Gossamer","GSM",["native"],"1980000000",46,"medium",0.8),
 ("Corvid Oracle","CVO",["defi-token"],"1760000000",55,"medium",0.77),
 ("Marrow Euro","MEUR",["stablecoin"],"1530000000",30,"high",0.89),
 ("Ferrule","FRL",["native"],"1390000000",63,"low",0.7),
 ("Halyard Restake","hRST",["liquid-staking"],"1240000000",57,"medium",0.74),
 ("Minnow","MIN",["defi-token"],None,None,"low",0.3),
 ("Ostrakon","OST",["native"],"1080000000",50,"medium",0.79),
 ("Plover DEX","PLV",["defi-token"],"960000000",59,"medium",0.76),
 ("Rookery","RKY",["native"],"870000000",67,"low",0.69),
 ("Saltmarsh Yield","SMY",["defi-token","rwa"],"790000000",72,"low",0.61),
 ("Siltstone Yield","SLT",["defi-token"],"760000000",70,"low",0.63),
 ("Umbra Wrapped BSL","uBSL",["bridged"],"720000000",54,"medium",0.75),
]
# Owner decision, 2026-12-23 (#161, #171): an asset whose primary class is rwa is
# ranked only among real-world assets, by its value at the issuer's NAV, never
# against market prices. A stablecoin that also carries the rwa label (TBL26)
# stays in the general list, as worker/lib/classification.js orders classes.
RWA=[r for r in rows_spec if "rwa" in r[2] and "stablecoin" not in r[2]]
rows_spec=[r for r in rows_spec if r not in RWA]
# What a cohort is ordered by, when that is not a market capitalization.
NAV={"key":"rwa_nav_value","label":"Value at issuer NAV (USD)","short":"Value at issuer NAV","noun":"value at issuer NAV",
     "note":"Supply × issuer NAV per token, not market cap"}
INDICATIVE={"key":"indicative_value","label":"Indicative value (USD)","short":"Indicative value","noun":"indicative value",
     "note":"Indicative (floor × eligible supply), not market cap"}
def coverage(rows, unit="capitalization"):
    rated=[r for r in rows if r["rating"]["status"]=="rated"]
    total=sum(int(r["cap_usd"]) for r in rows if r["cap_usd"])
    share=Decimal(sum(int(r["cap_usd"]) for r in rated if r["cap_usd"]))/Decimal(total)
    return {"entities_rated":len(rated),"entities_total":len(rows),"cap_weighted":format(share.quantize(Decimal("0.001")),"f"),
            "note":"Rated share of the universe by count and by "+unit+", as published with the snapshot"}
AS_OF="2026-12-01T00:00:00Z"
SNAP="ds-demo-2026-12-01"
def build(as_of, snap, spec, overrides, model=MODEL):
    rows=[]
    for (name,sym,cls,cap,sev,conf,cov) in spec:
        a=aid("ast", name)
        r={"asset_id":a,"name":name,"symbol":sym,"classes":cls,"chains":[f"eip155:{chain_of(name)}"],"cap_usd":cap,"cap_as_of":as_of,
           "rank":None,"rank_status":"ranked","rank_reason":None,
           "rating":{"value":sev,"band":band(sev) if sev is not None else None,"direction":"higher_is_more_risk",
                     "horizon":"P30D","model_version":model,"snapshot_id":snap,"as_of":as_of,
                     "confidence":conf,"coverage":f"{cov:.2f}","status":"rated" if sev is not None else "withheld",
                     "withheld_reason":None}}
        o=overrides.get(sym if sym!="KEL" else name)
        if o:
            for k,v in o.items():
                if k=="rating": r["rating"].update(v)
                else: r[k]=v
        rows.append(r)
    # rank by cap desc; equal caps get distinct ranks, asset ID ascending (#165);
    # rank_status "tied" marks rows whose cap equals another's; unranked have no cap
    ranked=[r for r in rows if r["cap_usd"] is not None and r["rank_status"]!="unranked"]
    ranked.sort(key=lambda r:(-int(r["cap_usd"]),r["asset_id"]))
    for i,r in enumerate(ranked): r["rank"]=i+1
    caps={}
    for r in ranked: caps.setdefault(r["cap_usd"],[]).append(r)
    for c,rs in caps.items():
        if len(rs)>1:
            for r in rs: r["rank_status"]="tied"
    for r in rows:
        if r["cap_usd"] is None:
            r["rank"]=None; r["rank_status"]="unranked"
    order=sorted(rows,key=lambda r:(r["rank"] is None, r["rank"] or 0, r["name"]))
    return order
OV={
 "TBL26":{"rating":{"status":"partially_assessed","withheld_reason":"required_dimension_insufficient",
          "dimensions_note":"Custody and redemption assessed; reserve attestation missing"}},
 "FLX":{"rating":{"status":"withheld","withheld_reason":"override_withholding","band":None,"value":None}},
 "MIN":{"rank_reason":"missing_circulating_supply","rating":{"status":"withheld","withheld_reason":"below_onboarding_threshold"}},
 "TWC":{"cap_as_of":"2026-11-27T00:00:00Z","stale":True,"rating":{"as_of":"2026-11-27T00:00:00Z"}},
 "TLM":{"cap_as_of":"2026-11-27T00:00:00Z","stale":True,"rating":{"as_of":"2026-11-27T00:00:00Z"}},
 "BSL":{"rating":{"model_version":"asset-2026.11-demo"}},
}
rows=build(AS_OF,SNAP,rows_spec,OV)
rwa=build(AS_OF,SNAP,RWA,OV)
for r in rows+rwa:
    if r.get("stale"): r.pop("stale"); r["cap_status"]="stale"
    else: r["cap_status"]="observed" if r["cap_usd"] is not None else "unavailable"
snap={"id":SNAP,"cohort":"fungible","as_of":AS_OF,"demo":True,
      "universe_count":len(rows),"universe_note":f"Top {len(rows)} fungible assets by circulating capitalization in the demo catalogue of 1,214 fungible assets. Real-world assets have their own list",
      "catalogue_count":1214,
      "tie_policy":"Ranks are distinct; equal capitalization is ordered by asset ID, ascending (1, 2, 3, 4).",
      "tie_policy_url":"/methodology/#ranking",
      "coverage":coverage(rows),
      "model_version":MODEL,"freshness_budget_hours":24,
      "corrections":[{"date":"2026-12-03","asset_id":aid("ast","Kelvin Bridged AUR"),"note":"KEL bridge exposure corrected from 14% to 11% after reconciliation; rating unchanged."}]}
json.dump({"snapshot":snap,"rows":rows},open(OUT+"rankings-fungible-2026-12-01.json","w"),indent=1)
# historical snapshot one week earlier: fewer rows changed
AS2="2026-11-24T00:00:00Z"; SN2="ds-demo-2026-11-24"
older=lambda spec: [(n,s,c,(str(int(int(cap)*0.97)) if cap else None),sev,conf,cov) for (n,s,c,cap,sev,conf,cov) in spec]
spec2=older(rows_spec)
MODEL_OLD="asset-2026.11-demo"
rows2=build(AS2,SN2,spec2,{"FLX":{"rating":{"value":64,"band":"high","status":"rated"}},"MIN":OV["MIN"],"TBL26":OV["TBL26"],
  "AUR":{"rating":{"value":21,"band":"moderate"}},"Kelvin Bridged AUR":{"rating":{"value":41,"band":"elevated"}}},MODEL_OLD)
rwa2=build(AS2,SN2,older(RWA),{},MODEL_OLD)
for r in rows2+rwa2: r["cap_status"]="observed" if r["cap_usd"] else "unavailable"
snap2=dict(snap); snap2.update({"id":SN2,"as_of":AS2,"model_version":MODEL_OLD,"coverage":coverage(rows2),"corrections":[]})
json.dump({"snapshot":snap2,"rows":rows2},open(OUT+"rankings-fungible-2026-11-24.json","w"),indent=1)
# real-world asset cohort
for date,base,rs in (("2026-12-01",snap,rwa),("2026-11-24",snap2,rwa2)):
    s=dict(base); s.update({"cohort":"rwa","measure":NAV,"universe_count":len(rs),"catalogue_count":len(rs),
      "universe_note":f"All {len(rs)} real-world assets in the demo catalogue, by value at the issuer's NAV",
      "tie_policy":"Ranks are distinct; equal value is ordered by asset ID, ascending (1, 2, 3, 4).",
      "coverage":coverage(rs,"value"),"corrections":[]})
    json.dump({"snapshot":s,"rows":rs},open(OUT+"rankings-rwa-"+date+".json","w"),indent=1)
# nft cohort
nft=[("Glyph Garden","GLYPH",["nft"],"184000000",58,"medium",0.7),("Lantern Keys","LKEY",["nft"],"92000000",49,"medium",0.72),
     ("Moth Archive","MOTH",["nft"],"41000000",66,"low",0.6),("Quartz Wardens","QWD",["nft"],"18500000",71,"low",0.55)]
rows3=build(AS_OF,"ds-demo-2026-12-01",nft,{"GLYPH":{"cap_as_of":"2026-11-28T00:00:00Z"}})
for r in rows3:
    r["asset_id"]=aid("col",r["name"]); r["cap_status"]="stale" if r["symbol"]=="GLYPH" else "observed"
    if r["symbol"]=="GLYPH": r["rating"].update({"status":"partially_assessed","withheld_reason":"input_stale","value":None,"band":None})
snap3=dict(snap); snap3.update({"cohort":"nft","measure":INDICATIVE,"tie_policy":"Ranks are distinct; equal value is ordered by asset ID, ascending (1, 2, 3, 4).","universe_count":4,"catalogue_count":4,"universe_note":"All 4 NFT collections in the demo catalogue, by indicative value (floor price × eligible supply)",
   "coverage":coverage(rows3,"indicative value"),"corrections":[]})
json.dump({"snapshot":snap3,"rows":rows3},open(OUT+"rankings-nft-2026-12-01.json","w"),indent=1)
man={"note":"Synthetic demo fixtures. Invented assets and figures; not market data. Shaped like GET /api/v1/rankings/{cohort} (#217).",
     "cohorts":[{"id":"fungible","label":"Fungible tokens","snapshots":["2026-12-01","2026-11-24"]},
                {"id":"rwa","label":"Real-world assets","snapshots":["2026-12-01","2026-11-24"]},
                {"id":"nft","label":"NFT collections (indicative value)","snapshots":["2026-12-01"]}]}
json.dump(man,open(OUT+"index.json","w"),indent=1)
print("wrote", OUT)

# ---------------------------------------------------------------------------
# Asset detail fixtures (#218): one file per asset under assets/, holding the
# asset record, each published snapshot with its dimensions, features and
# evidence, and an append-only timeline. Overall severity in every snapshot is
# the sum of the dimension contributions (weighted mean) and equals the index
# row for that date; test/research-detail.mjs checks both.
DIMS=[("market_liquidity","Market liquidity"),("custody_control","Custody and control"),
      ("holder_concentration","Holder concentration"),("contract_upgrade","Contract and upgrade risk")]
W_NEW=[0.3,0.3,0.2,0.2]; W_OLD=[0.2,0.2,0.4,0.2]
FEATURES={"market_liquidity":("Two-percent order-book depth","USD","market_feed","Demo market feed A","P1D"),
          "custody_control":("Validator or custodian concentration","%","chain_read","Demo chain reader","P7D"),
          "holder_concentration":("Top-10 holder share","%","chain_read","Demo chain reader","P7D"),
          "contract_upgrade":("Upgrade delay","hours","reviewer_note","Demo research desk","P90D")}
def sev_split(v):
    a,b,c,d=v-10,v+10,v-5,v+5
    return [max(0,min(100,x)) for x in (a,b,c,d)]
SPECIAL_SEVS={  # (12-01 sevs, 11-24 sevs)
 "AUR":([10,20,30,15],[10,20,30,15]),
 "Kelvin Bridged AUR":([30,40,50,80],[30,20,50,80]),
 "CVO":([50,40,70,70],[50,40,70,70]),
 "TWC":([60,50,70,70],[60,50,70,70]),
}
def contrib(w,s): return f"{w*s:.1f}"
def mkdim(key,label,sev,w,status,as_of,evid,feature_value,extra=None):
    name,unit,etype,src,window=FEATURES[key]
    d={"key":key,"label":label,"required":True,"status":status,"severity":sev if status in("observed","stale") else None,
       "weight":f"{w:.1f}","contribution":None,"evidence_ids":evid,
       "features":[{"key":key+"_f1","label":name,"value":feature_value if status!="insufficient" else None,"unit":unit,
                    "status":status,
                    "source":src,"window":window,"observed_at":as_of}],
       "disagreement":None}
    if extra: d.update(extra)
    return d
def feature_values(sevs):
    return [str(4000000+sevs[0]*120000), f"{sevs[1]/2:.1f}", f"{sevs[2]/2+5:.1f}", str(max(0,96-sevs[3]))]
# #222: the capitalization record carries the observations it is computed
# from, so an export can be recomputed: cap = price x circulating supply. A
# fixed demo supply of 1,000,000,000 units keeps the price an exact decimal.
SUPPLY=Decimal(1000000000)
RWA_IDS={r["asset_id"] for r in rwa}
def cap_inputs(row):
    nav=row["asset_id"] in RWA_IDS
    if row["cap_usd"] is None:
        why=row.get("rank_reason") or "missing_circulating_supply"
        gap=lambda unit,src: {"value":None,"unit":unit,"source":src,"status":"unavailable","reason":why,"observed_at":None}
        return {"price":gap("USD per unit","Demo price feed"),"circulating_supply":gap(row["symbol"]+" units","Demo supply registry"),
                "formula":"cap_usd = price_usd x circulating_supply"}
    st=row.get("cap_status","observed")
    price=(Decimal(row["cap_usd"])/SUPPLY).normalize()
    obs={"status":st,"observed_at":row["cap_as_of"]}
    if st!="observed": obs["reason"]="budget_exceeded"
    return {"price":dict(value=format(price,"f"),unit="USD per unit",source="Demo issuer filings" if nav else "Demo price feed",**obs),
            "circulating_supply":dict(value=str(SUPPLY),unit=row["symbol"]+" units",source="Demo supply registry",**obs),
            "formula":"rwa_nav_value_usd = nav_per_token_usd x circulating_supply" if nav else "cap_usd = price_usd x circulating_supply"}
def detail_snapshot(row, as_of, snap_id, model, sevs, weights, key):
    g=row["rating"]; day=as_of[:10]
    ev=[]; dims=[]
    fv=feature_values(sevs)
    for i,(k,label) in enumerate(DIMS):
        eid=f"ev_{hashlib.sha256((row['asset_id']+k+day).encode()).hexdigest()[:12]}"
        name,unit,etype,src,window=FEATURES[k]
        ev.append({"id":eid,"type":etype,"source":src,"observed_at":as_of,"ingested_at":as_of.replace("00:00:00","00:20:00"),
                   "doc_url":"/methodology/#sources","summary":f"{name}: {fv[i]} {unit}","status":"observed"})
        dims.append(mkdim(k,label,sevs[i],weights[i],"observed",as_of,[eid],fv[i]))
    if g["status"]=="rated":
        for i,d in enumerate(dims): d["contribution"]=contrib(weights[i],sevs[i])
    snap={"snapshot_id":snap_id,"as_of":as_of,"model_version":g["model_version"],"aggregation":"weighted_mean",
          "rank":row["rank"],"rank_status":row["rank_status"],"rank_reason":row["rank_reason"],
          "cap_usd":row["cap_usd"],"cap_as_of":row["cap_as_of"],"cap_status":row.get("cap_status","observed"),
          "cap_inputs":cap_inputs(row),
          "rating":g,"dimensions":dims,"evidence":ev}
    if row["asset_id"] in RWA_IDS: snap["measure"]=NAV
    return snap
def tweak(key, snap, day):
    dims={d["key"]:d for d in snap["dimensions"]}
    if key=="CVO":
        # #119: the feature is `conflicting` (both values kept); the dimension is
        # `partial` because the documented rule supplied the value it uses.
        dims["market_liquidity"].update({"status":"partial","reason":"sources_in_conflict_rule_applied"})
        dims["market_liquidity"]["features"][0].update({"status":"conflicting","reason":"sources_in_conflict"})
        dims["market_liquidity"]["disagreement"]={"resolution":"rule_applied","sources":[
            {"source":"Demo market feed A","value":"10000000","unit":"USD"},{"source":"Demo market feed B","value":"4100000","unit":"USD"}],
            "rule":"Sources differ by more than the 25% tolerance; the more conservative value is used and the disagreement is recorded."}
        snap["evidence"].append({"id":"ev_cvo_feedb_"+day.replace("-",""),"type":"market_feed","source":"Demo market feed B","observed_at":snap["as_of"],
            "ingested_at":snap["as_of"],"doc_url":"/methodology/#sources","summary":"Two-percent order-book depth: 4,100,000 USD","status":"observed","role":"counterevidence"})
        dims["market_liquidity"]["evidence_ids"].append("ev_cvo_feedb_"+day.replace("-",""))
    if key=="TWC" and day=="2026-12-01":
        dims["custody_control"].update({"status":"stale","reason":"budget_exceeded"}); dims["custody_control"]["features"][0].update({"status":"stale","reason":"budget_exceeded"})
        dims["custody_control"]["features"][0]["observed_at"]="2026-11-27T00:00:00Z"
        dims["custody_control"]["stale_note"]="Issuer NAV filing is 4 days old against a 2-day budget"
        for e in snap["evidence"]:
            if e["id"] in dims["custody_control"]["evidence_ids"]:
                e.update({"type":"issuer_filing","source":"Demo issuer filings","observed_at":"2026-11-27T00:00:00Z","status":"stale","reason":"budget_exceeded"})
    if key=="TBL26":
        # #222 fixture: an affirmative zero next to a missing input.
        dims["contract_upgrade"]["features"][0].update({"value":"0","status":"observed_zero"})
        r=dims["custody_control"]; r.update({"key":"reserve_attestation","label":"Reserve attestation","status":"insufficient","reason":"no_attestation","severity":None})
        r["features"][0].update({"label":"Reserve attestation age","value":None,"unit":"days","status":"insufficient","reason":"no_attestation"})
        r["evidence_ids"]=[]
        snap["evidence"]=[e for e in snap["evidence"] if "Validator" not in e["summary"]]
    if key=="FLX" and day=="2026-12-01":
        for d in snap["dimensions"]:
            d.update({"status":"insufficient","reason":"override_withholding","severity":None,"contribution":None,"evidence_ids":[]})
            d["features"][0].update({"value":None,"status":"insufficient","reason":"override_withholding"})
        snap["evidence"]=[]
    if key=="MIN":
        for d in snap["dimensions"]:
            d.update({"status":"insufficient","reason":"below_onboarding_threshold","severity":None,"contribution":None,"evidence_ids":[]})
            d["features"][0].update({"value":None,"status":"insufficient","reason":"below_onboarding_threshold"})
        snap["evidence"]=[]
    return snap
def ev(tid, typ, at, summary, snap_id=None, model=None, attribution=None, record="recorded", evidence_ids=None, amends=None):
    e={"id":tid,"type":typ,"occurred_at":at,"recorded_at":at,"snapshot_id":snap_id,"model_version":model,"summary":summary,
       "attribution":attribution,"evidence_ids":evidence_ids or [],"record":record}
    if amends: e["amends"]=amends
    return e
os.makedirs(OUT+"assets",exist_ok=True)
hist_by_id={r["asset_id"]:r for r in rows2+rwa2}
details={}
for r in rows+rwa:
    key=r["symbol"] if r["symbol"]!="KEL" else r["name"]
    v=r["rating"]["value"]
    s_new=SPECIAL_SEVS.get(key,(None,None))[0] or (sev_split(v) if v is not None else [50,50,50,50])
    snaps={"2026-12-01":tweak(key,detail_snapshot(r,AS_OF,SNAP,MODEL,s_new,W_NEW,key),"2026-12-01")}
    h=hist_by_id.get(r["asset_id"])
    hv=h["rating"]["value"] if h else None
    if h:
        s_old=SPECIAL_SEVS.get(key,(None,None))[1] or (sev_split(hv) if hv is not None else [50,50,50,50])
        w_old=W_OLD if key=="AUR" else W_NEW
        snaps["2026-11-24"]=tweak(key,detail_snapshot(h,AS2,SN2,MODEL_OLD,s_old,w_old,key),"2026-11-24")
    p=r["asset_id"][-6:]
    tl=[]
    if h:
        tl.append(ev(f"tl_{p}_01","rating_published",AS2,f"Rating published under {MODEL_OLD}",SN2,MODEL_OLD,None,
                     evidence_ids=[x["id"] for x in snaps["2026-11-24"]["evidence"]]))
    tl.append(ev(f"tl_{p}_02","model_version_changed","2026-11-30T12:00:00Z",f"Model {MODEL} replaced {MODEL_OLD}",None,MODEL))
    att={"model_change":True,"input_change":False,"coverage_change":False}
    if key=="Kelvin Bridged AUR": att={"model_change":False,"input_change":True,"coverage_change":False}
    if key=="AUR":
        summ="Severity 21 → 18; band Moderate → Low. Inputs identical; the new model weights holder concentration less."
    elif key=="Kelvin Bridged AUR":
        summ="Severity 41 → 47 after validator concentration rose; model unchanged in effect."
        tl.append(ev(f"tl_{p}_03","evidence_added","2026-11-28T00:00:00Z","Validator set concentration reading rose from 10% to 20%",None,None,None,
                     evidence_ids=[snaps["2026-12-01"]["dimensions"][1]["evidence_ids"][0]]))
    else:
        summ=f"Rating published under {MODEL}"
    if r["rating"]["status"]=="rated":
        tl.append(ev(f"tl_{p}_04","rating_published",AS_OF,summ,SNAP,MODEL,att if h else None,
                     evidence_ids=[x["id"] for x in snaps["2026-12-01"]["evidence"]]))
    else:
        tl.append(ev(f"tl_{p}_04","rating_withheld",AS_OF,"Overall rating withheld by a reviewer while evidence is checked" if r["rating"]["withheld_reason"]=="override_withholding" else "Overall rating withheld: "+(r["rating"]["withheld_reason"] or ""),SNAP,MODEL,None))
    if key=="AUR" and h: tl.append(ev(f"tl_{p}_05","band_changed",AS_OF,"Band Moderate → Low (model-driven)",SNAP,MODEL,att))
    if key=="Kelvin Bridged AUR":
        tl.append(ev(f"tl_{p}_06","correction","2026-12-03T00:00:00Z","Bridge exposure corrected from 14% to 11% after reconciliation; rating unchanged.",SNAP,MODEL,None,amends=f"tl_{p}_04"))
    cov={"from":AS2 if h else AS_OF,"to":AS_OF,"gaps":[]}
    if key=="TWC":
        tl.append(ev(f"tl_{p}_07","coverage_lost","2026-11-25T06:00:00Z","Issuer filings feed stopped answering",None,None,{"model_change":False,"input_change":False,"coverage_change":True}))
        tl.append(ev(f"tl_{p}_08","coverage_restored","2026-11-27T00:00:00Z","Issuer filings feed answered again; latest filing dated 2026-11-27",None,None,{"model_change":False,"input_change":False,"coverage_change":True}))
        cov["gaps"]=[{"from":"2026-11-25T06:00:00Z","to":"2026-11-27T00:00:00Z","reason":"Issuer filings feed unavailable"}]
    if key=="MIN": tl=[]
    tl.sort(key=lambda e:(e["occurred_at"],e["id"]))
    asset={"asset_id":r["asset_id"],"name":r["name"],"symbol":r["symbol"],"classes":r["classes"],"subject_type":"asset",
           "deployments":[{"deployment_id":aid("dep",r["name"]),"natural_key":f"eip155:{chain_of(r['name'])}/erc20:"+demo_address(r["name"]),"chain":f"Demo chain {chain_of(r['name'])}"}],
           "issuer":{"entity_id":aid("ent",r["name"]),"name":r["name"]+" Demo Issuer"} if "rwa" in r["classes"] or "stablecoin" in r["classes"] else None,
           "relationships":[],"lifecycle":{"status":"active"}}
    if key=="Kelvin Bridged AUR":
        asset["relationships"]=[{"type":"wraps","asset_id":aid("ast","Aurelia"),"name":"Aurelia","via":"Kelvin bridge"},
                                {"type":"migrated_from","asset_id":aid("ast","Kelvin Bridged AUR v1"),"name":"Kelvin Bridged AUR (v1)"}]
    if key=="MIN": asset["lifecycle"]={"status":"active"}
    details[r["asset_id"]]={"demo":True,"asset":asset,"snapshots":snaps,"timeline":{"events":tl,"coverage":cov}}
# tombstoned predecessor
old=aid("ast","Kelvin Bridged AUR v1")
details[old]={"demo":True,"asset":{"asset_id":old,"name":"Kelvin Bridged AUR (v1)","symbol":"KEL","classes":["bridged"],"subject_type":"asset",
   "deployments":[],"issuer":None,"relationships":[],
   "lifecycle":{"status":"tombstoned","reason":"Contract migrated to v2 with a 1:1 swap","date":"2026-10-15","successor_id":aid("ast","Kelvin Bridged AUR"),"successor_name":"Kelvin Bridged AUR"}},
   "snapshots":{},"timeline":{"events":[ev("tl_old_01","identifier_event","2026-10-15T00:00:00Z","Migrated to "+aid("ast","Kelvin Bridged AUR"))],"coverage":{"from":"2026-10-15T00:00:00Z","to":"2026-10-15T00:00:00Z","gaps":[]}}}
for k,d in details.items():
    json.dump(d,open(OUT+"assets/"+k+".json","w"),indent=1)
print("wrote", len(details), "asset details")

# ---------------------------------------------------------------------------
# Peer groups (#219, groups themselves are #113's to define). A class without a
# group answers "no_peer_group".
PEER_GROUPS=[
 {"id":"pg_demo_l1_native","name":"Layer-1 native coins","model_family":"asset","definition_url":"/methodology/#peer-groups",
  "definition":"Native coin of its own chain, not bridged or wrapped","members":["AUR","BSL","HLC","ORY","QLN","PLD","NMB","GSM","FRL","OST","RKY"]},
 {"id":"pg_demo_usd_stable","name":"USD stablecoins","model_family":"asset","definition_url":"/methodology/#peer-groups",
  "definition":"Fiat-referenced stablecoin redeemable for US dollars","members":["KUSD","MDUSD","VDUSD"]},
 {"id":"pg_demo_rwa_credit","name":"Tokenized credit and bills","model_family":"asset","definition_url":"/methodology/#peer-groups",
  "definition":"Token representing a claim on short-dated debt or credit","members":["TBL26","AGN","TWC"]},
]
by_sym={}
for r in rows+rwa:
    if r["symbol"]!="KEL": by_sym[r["symbol"]]=r["asset_id"]
groups=[]
for g in PEER_GROUPS:
    g=dict(g); g["members"]=[by_sym[m] for m in g["members"]]; groups.append(g)
json.dump({"note":"Synthetic demo peer groups; not #113 definitions.","freshness_budget_hours":24,"groups":groups},open(OUT+"peer-groups.json","w"),indent=1)
# #222 / #195 stand-in: a licence register keyed by source. Exports omit the
# values of a source whose licence forbids redistribution and say so; the
# rule lives here, not in the page code.
licences={"note":"Synthetic demo licence register; not #195 data.","register_version":"demo-1","sources":{
  "Demo market feed A":{"redistribution":"allowed","licence":"Demo open terms"},
  "Demo market feed B":{"redistribution":"forbidden","licence":"Demo vendor terms (display only)"},
  "Demo chain reader":{"redistribution":"allowed","licence":"Public chain data"},
  "Demo research desk":{"redistribution":"allowed","licence":"DeFi Scoring demo"},
  "Demo issuer filings":{"redistribution":"allowed","licence":"Issuer publication"},
  "Demo price feed":{"redistribution":"allowed","licence":"Demo open terms"},
  "Demo supply registry":{"redistribution":"allowed","licence":"Demo open terms"}}}
json.dump(licences,open(OUT+"licences.json","w"),indent=1)
# #220: demo methodology changelog, one record per entry, and a JSON Feed.
# Shaped like GET /api/v1/methodology/changes. Every model version used by a
# published snapshot has an entry dated on or before its first snapshot
# (test/rating-citation.mjs checks this against the snapshots).
kel_b=next(r for r in rows if r["name"]=="Kelvin Bridged AUR")["asset_id"]
twc=next(r for r in rwa if r["symbol"]=="TWC")["asset_id"]
changelog={"note":"Synthetic demo changelog; not #112 transition records.","entries":[
 {"id":"cl-2026-11-20-model-asset-2026-11","date":"2026-11-20","type":"model","title":"Demo asset model asset-2026.11-demo",
  "summary":"First demo asset model: four dimensions (market liquidity, custody and control, holder concentration, contract and upgrade risk), weighted mean, severity 0-100 where higher means more risk.",
  "effect":"First demo ratings, published from the 2026-11-24 snapshot.","model_versions":["asset-2026.11-demo"],"cohorts":["fungible","rwa"],
  "transition_id":None,"asset_ids":[]},
 {"id":"cl-2026-11-27-data-tidewater-nav","date":"2026-11-27","type":"data-source","title":"Issuer net asset value (NAV) filings read weekly",
  "summary":"Issuer NAV filings are now read weekly. The freshness budget for NAV stays at two days, so a filing older than that is shown as stale.",
  "effect":"Tidewater Credit's custody input is stale in the 2026-12-01 snapshot.","model_versions":[],"cohorts":["rwa"],
  "transition_id":None,"asset_ids":[twc]},
 {"id":"cl-2026-11-28-model-asset-2026-12","date":"2026-11-28","type":"model","title":"Demo asset model asset-2026.12-demo",
  "summary":"Dimension weights change: market liquidity 0.2 to 0.3, custody and control 0.2 to 0.3, holder concentration 0.4 to 0.2, contract and upgrade 0.2 unchanged.",
  "effect":"Bands can move without any input changing. Aurelia moved from Moderate to Low on identical inputs.","model_versions":["asset-2026.12-demo"],"cohorts":["fungible","rwa"],
  "transition_id":"tr-demo-2026-12","asset_ids":[]},
 {"id":"cl-2026-12-03-correction-kelvin-bridged","date":"2026-12-03","type":"correction","title":"Kelvin Bridged AUR: bridge exposure corrected",
  "summary":"Bridge exposure in the 2026-12-01 snapshot was corrected from 14% to 11% after reconciliation. The published rating is unchanged and kept as published.",
  "effect":"No rating change.","model_versions":["asset-2026.12-demo"],"cohorts":["fungible"],
  "transition_id":None,"asset_ids":[kel_b],"snapshot_id":"ds-demo-2026-12-01"}]}
for e in changelog["entries"]:
    e["url"]="/research/changelog/#"+e["id"]
    if e["asset_ids"]: e["asset_labels"]={r["asset_id"]:f"{r['name']} ({r['symbol']})" for r in rows+rwa if r["asset_id"] in e["asset_ids"]}
with open(OUT+"changelog.json","w") as f: json.dump(changelog,f,indent=1); f.write("\n")
feed={"version":"https://jsonfeed.org/version/1.1","title":"DeFi Scoring methodology changelog (demo)",
      "home_page_url":"/research/changelog/","feed_url":"/assets/fixtures/research/changelog-feed.json",
      "description":"Synthetic demo entries. Not market data.","items":[
        {"id":e["id"],"url":e["url"],"title":e["title"],"content_text":e["summary"]+" Effect: "+e["effect"],
         "date_published":e["date"]+"T00:00:00Z","tags":[e["type"]]+e["model_versions"]} for e in reversed(changelog["entries"])]}
json.dump(feed,open(OUT+"changelog-feed.json","w"),indent=1)
print("wrote", len(groups), "peer groups")
