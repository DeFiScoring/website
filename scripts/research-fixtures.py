"""Regenerate the synthetic research fixtures in assets/fixtures/research/.

Demo data for the public research pages (#217-#219): invented assets, invented
figures, dated snapshots shaped like GET /api/v1/rankings/{cohort}. Not market
data. Identifiers are derived from the asset name so reruns are stable.
test/research-index.mjs checks the output.

    python3 scripts/research-fixtures.py
"""
import json, hashlib, os
OUT=os.path.join(os.path.dirname(os.path.abspath(__file__)),"..","assets","fixtures","research")+os.sep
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
 ("Nimbus","NMB",["native"],"2490000000",49,"medium",0.81),
 ("Tidewater Credit","TWC",["rwa"],"2200000000",61,"low",0.66),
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
 ("Umbra Wrapped BSL","uBSL",["bridged"],"720000000",54,"medium",0.75),
]
AS_OF="2026-12-01T00:00:00Z"
SNAP="ds-demo-2026-12-01"
def build(as_of, snap, spec, overrides):
    rows=[]
    for (name,sym,cls,cap,sev,conf,cov) in spec:
        a=aid("ast", name)
        r={"asset_id":a,"name":name,"symbol":sym,"classes":cls,"cap_usd":cap,"cap_as_of":as_of,
           "rank":None,"rank_status":"ranked","rank_reason":None,
           "rating":{"value":sev,"band":band(sev) if sev is not None else None,"direction":"higher_is_more_risk",
                     "horizon":"P30D","model_version":MODEL,"snapshot_id":snap,"as_of":as_of,
                     "confidence":conf,"coverage":f"{cov:.2f}","status":"rated" if sev is not None else "withheld",
                     "withheld_reason":None}}
        o=overrides.get(sym if sym!="KEL" else name)
        if o:
            for k,v in o.items():
                if k=="rating": r["rating"].update(v)
                else: r[k]=v
        rows.append(r)
    # rank by cap desc; ties share rank (competition ranking "1224"); unranked have no cap
    ranked=[r for r in rows if r["cap_usd"] is not None and r["rank_status"]!="unranked"]
    ranked.sort(key=lambda r:-int(r["cap_usd"]))
    prev=None; rank=0
    for i,r in enumerate(ranked):
        if r["cap_usd"]!=prev: rank=i+1
        r["rank"]=rank; prev=r["cap_usd"]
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
}
rows=build(AS_OF,SNAP,rows_spec,OV)
for r in rows:
    if r.get("stale"): r.pop("stale"); r["cap_status"]="stale"
    else: r["cap_status"]="observed" if r["cap_usd"] is not None else "unavailable"
rated=sum(1 for r in rows if r["rating"]["status"]=="rated")
snap={"id":SNAP,"cohort":"fungible","as_of":AS_OF,"demo":True,
      "universe_count":30,"universe_note":"Top 30 fungible assets by circulating capitalization in the demo catalogue of 1,214 fungible assets",
      "catalogue_count":1214,
      "tie_policy":"Equal capitalization shares a rank; the next rank is skipped (1, 2, 2, 4).",
      "tie_policy_url":"/methodology/#ranking",
      "coverage":{"entities_rated":rated,"entities_total":30,"cap_weighted":"0.962","note":"Rated share of the universe by count and by capitalization, as published with the snapshot"},
      "model_version":MODEL,"freshness_budget_hours":24,
      "corrections":[{"date":"2026-12-03","asset_id":aid("ast","Kelvin Bridged AUR"),"note":"KEL bridge exposure corrected from 14% to 11% after reconciliation; rating unchanged."}]}
json.dump({"snapshot":snap,"rows":rows},open(OUT+"rankings-fungible-2026-12-01.json","w"),indent=1)
# historical snapshot one week earlier: fewer rows changed
AS2="2026-11-24T00:00:00Z"; SN2="ds-demo-2026-11-24"
spec2=[(n,s,c,(str(int(int(cap)*0.97)) if cap else None),sev,conf,cov) for (n,s,c,cap,sev,conf,cov) in rows_spec]
rows2=build(AS2,SN2,spec2,{"FLX":{"rating":{"value":64,"band":"high","status":"rated"}},"MIN":OV["MIN"],"TBL26":OV["TBL26"]})
for r in rows2: r["cap_status"]="observed" if r["cap_usd"] else "unavailable"
snap2=dict(snap); snap2.update({"id":SN2,"as_of":AS2,"coverage":{"entities_rated":sum(1 for r in rows2 if r["rating"]["status"]=="rated"),"entities_total":30,"cap_weighted":"0.981","note":snap["coverage"]["note"]},"corrections":[]})
json.dump({"snapshot":snap2,"rows":rows2},open(OUT+"rankings-fungible-2026-11-24.json","w"),indent=1)
# nft cohort
nft=[("Glyph Garden","GLYPH",["nft"],"184000000",58,"medium",0.7),("Lantern Keys","LKEY",["nft"],"92000000",49,"medium",0.72),
     ("Moth Archive","MOTH",["nft"],"41000000",66,"low",0.6),("Quartz Wardens","QWD",["nft"],"18500000",71,"low",0.55)]
rows3=build(AS_OF,"ds-demo-2026-12-01",nft,{"GLYPH":{"cap_as_of":"2026-11-28T00:00:00Z"}})
for r in rows3:
    r["asset_id"]=aid("col",r["name"]); r["cap_status"]="stale" if r["symbol"]=="GLYPH" else "observed"
    if r["symbol"]=="GLYPH": r["rating"].update({"status":"partially_assessed","withheld_reason":"input_stale","value":None,"band":None})
snap3=dict(snap); snap3.update({"cohort":"nft","universe_count":4,"catalogue_count":4,"universe_note":"All 4 NFT collections in the demo catalogue, by floor-price capitalization",
   "coverage":{"entities_rated":3,"entities_total":4,"cap_weighted":"0.454","note":snap["coverage"]["note"]},"corrections":[]})
json.dump({"snapshot":snap3,"rows":rows3},open(OUT+"rankings-nft-2026-12-01.json","w"),indent=1)
man={"note":"Synthetic demo fixtures. Invented assets and figures; not market data. Shaped like GET /api/v1/rankings/{cohort} (#217).",
     "cohorts":[{"id":"fungible","label":"Fungible tokens","snapshots":["2026-12-01","2026-11-24"]},
                {"id":"nft","label":"NFT collections","snapshots":["2026-12-01"]}]}
json.dump(man,open(OUT+"index.json","w"),indent=1)
print("wrote", OUT)
