// S06-054: an unknown allowance is never shown as zero remaining, and zero
// remaining is only shown when both the count and the limit are confirmed.
// Standalone: node test/quota-state.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ctx = { globalThis: {} };
ctx.window = ctx.globalThis;
vm.runInNewContext(readFileSync(new URL("../assets/js/access-state.js", import.meta.url), "utf8"), ctx);
const A = ctx.globalThis.DefiAccess;

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const st = (q) => A.quota(q).state;
const line = (q) => A.quotaLine(q, "saved views");
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();

// Classification
const unknowns = [undefined, null, {}, "5", { used: 3 }, { used: 3, limit: undefined }, { used: null, limit: 5 },
  { limit: 5 }, { used: "3", limit: 5 }, { used: 3, limit: "5" }, { used: -1, limit: 5 }, { used: 2.5, limit: 5 },
  { used: NaN, limit: 5 }, { used: 3, limit: Infinity }, { used: 3, limit: 5, remaining: 0 }, { used: 5, limit: 5, remaining: 1 }];
check("unknown: missing, non-numeric, fractional, negative or self-contradicting snapshots", unknowns.every((q) => st(q) === "unknown"),
  unknowns.map((q) => [q, st(q)]).filter((x) => x[1] !== "unknown"));
check("unknown carries no used, limit or remaining", unknowns.every((q) => { const v = A.quota(q); return v.used === null && v.limit === null && v.remaining === null; }), null);
check("confirmed zero remaining: used == limit", st({ used: 5, limit: 5 }) === "exhausted" && A.quota({ used: 5, limit: 5 }).remaining === 0, A.quota({ used: 5, limit: 5 }));
check("confirmed zero remaining: used over limit (plan downgraded)", st({ used: 7, limit: 5, remaining: 0 }) === "exhausted", A.quota({ used: 7, limit: 5, remaining: 0 }));
check("available: used under limit, remaining agrees", st({ used: 3, limit: 5, remaining: 2 }) === "available" && A.quota({ used: 3, limit: 5 }).remaining === 2, null);
check("first use: used 0 of 5 is available, not unknown", st({ used: 0, limit: 5 }) === "available", A.quota({ used: 0, limit: 5 }));
check("limit null is no cap (tiers.js tierAllows)", st({ used: 9, limit: null }) === "unlimited" && st({ limit: null }) === "unlimited", null);
check("limit 0 is not included on the plan, whatever the count", st({ used: 0, limit: 0 }) === "not_included" && st({ limit: 0 }) === "not_included", null);
check("/api/quota cardinality shape is read as is", st({ kind: "cardinality", used: 5, limit: 5, remaining: 0, reset_at: null }) === "exhausted", null);
check("rolling quota keeps its reset time", A.quota({ kind: "rolling", used: 10, limit: 10, remaining: 0, reset_at: "2026-12-11T09:30:00Z" }).reset_at === "2026-12-11T09:30:00Z", null);

// Lines
check("line: available says how many are left", /3 of 5 saved views · 2 left/.test(text(line({ used: 3, limit: 5 }))) && /data-quota-state="available"/.test(line({ used: 3, limit: 5 })), line({ used: 3, limit: 5 }));
check("line: exhausted says none left", /5 of 5 saved views · none left/.test(text(line({ used: 5, limit: 5 }))), line({ used: 5, limit: 5 }));
const lu = text(line(undefined));
check("line: unknown says not confirmed, shows no number and no 'none left'", /not confirmed/.test(lu) && !/\d/.test(lu) && !/none left|0 left|undefined|null|NaN/.test(lu), lu);
check("line: unknown says nothing is blocked because of it", /Nothing is blocked/.test(lu), lu);
check("line: unlimited names no number for the limit", /3 saved views · no limit on your plan/.test(text(line({ used: 3, limit: null }))) && !/undefined|null/.test(line({ limit: null })), [line({ used: 3, limit: null }), line({ limit: null })]);
check("line: not included", /Not included on your plan/.test(text(line({ limit: 0 }))), line({ limit: 0 }));
check("lines never print undefined, null or NaN", unknowns.concat([{ used: 1, limit: null }, { limit: 0 }]).every((q) => !/undefined|null|NaN/.test(text(line(q)))), null);

// Refusals: only a confirmed limit refuses
check("refusal: none while unknown, available or unlimited",
  unknowns.concat([{ used: 3, limit: 5 }, { used: 3, limit: null }]).every((q) => A.quotaRefusal(q, "saved_views.count", "Saved views") === ""), null);
const ex = A.quotaRefusal({ used: 5, limit: 5 }, "saved_views.count", "Saved views");
check("refusal: exhausted is quota_exhausted with the confirmed numbers", /data-access-reason="quota_exhausted"/.test(ex) && /5 of 5 saved views/.test(text(ex)), ex);
const ni = A.quotaRefusal({ limit: 0 }, "alerts.rules", "Threshold alerts");
check("refusal: not included is tier_required and names no invented tier", /data-access-reason="tier_required"/.test(ni) && /not included on your plan/.test(text(ni)) && !/a paid|Free|Pro|Plus/.test(text(ni)), text(ni));
const ni2 = A.quotaRefusal({ limit: 0, tier: "free", required_tier: "pro" }, "alerts.rules", "Threshold alerts");
check("refusal: not included names the tiers only when the server sends them", /included from the Pro plan\. Your plan: Free/.test(text(ni2)), text(ni2));

// The refusal envelope with no numbers (server sent none)
const bare = A.html({ body: { error: "quota_exhausted", quota_key: "watchlist.size" } });
check("quota_exhausted envelope without counts names no numbers", /You have reached the limit for assets on watchlists/.test(text(bare)) && !/undefined/.test(bare), text(bare));
const tierBare = A.html({ body: { error: "tier_required" } }, { feature: "Exports" });
check("tier_required envelope without tiers invents none", /Exports is not included on your plan\./.test(text(tierBare)) && !/a paid|Your plan: Free/.test(text(tierBare)), text(tierBare));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
