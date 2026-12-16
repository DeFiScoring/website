// #195 source licence register and publish-time check. Offline, synthetic
// fixtures plus structural checks on the public register.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as L from "../worker/lib/licence-register.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok ? "" : "  → " + JSON.stringify(detail)}`); };
const NOW = Date.parse("2026-12-14T12:00:00Z");

const fx = { schema: "source-licences/1", licences: [
  { licence_id: "disp", source: "vendor-a", state: "active", redistribution: "display_only", attribution: "Data: Vendor A", upstreams: ["vendor-a", "exchanges"], effective: "2026-01-01", expires: null, decision_ref: "fixture" },
  { licence_id: "apiok", source: "vendor-b", state: "active", redistribution: "api", attribution: "Data: Vendor B", upstreams: ["vendor-b", "chain-state"], effective: "2026-01-01", expires: "2027-12-31", decision_ref: "fixture" },
  { licence_id: "old", source: "vendor-c", state: "active", redistribution: "api", attribution: null, upstreams: ["vendor-c"], effective: "2025-01-01", expires: "2026-12-01", decision_ref: "fixture" },
  { licence_id: "shared", source: "vendor-d", state: "active", redistribution: "api", attribution: null, upstreams: ["vendor-d", "vendor-a"], effective: "2026-01-01", expires: null, decision_ref: "fixture" },
] };
check("fixture register is well-formed", L.registerProblems(fx).length === 0, L.registerProblems(fx));
const rec = { price: "1.00", supply: "100", cap: "100" };
const map = { price: "disp", supply: "apiok", cap: ["disp", "apiok"] };

// 1. Page shows both with attribution.
const page = L.applyLicences(rec, map, fx, "page", NOW);
check("case 1: public page shows display-only and API fields", page.record.price === "1.00" && page.record.supply === "100" && page.record.cap === "100", page);
check("case 1: page carries both attributions", page.attributions.join("|") === "Data: Vendor A|Data: Vendor B", page.attributions);
// 2. Export and API omit the display-only field and state the reason.
for (const ch of ["export", "api"]) {
  const r = L.applyLicences(rec, map, fx, ch, NOW);
  check(`case 2: ${ch} withholds the display-only field with a reason`, r.record.price === null && r.withheld.price === `licence_display_only_excludes_${ch}`, r);
  check(`case 2: ${ch} withholds a field derived from it`, r.record.cap === null && !!r.withheld.cap, r);
  check(`case 2: ${ch} keeps the API-permitted field`, r.record.supply === "100", r);
}
// 3. Expired licence withholds everywhere.
for (const ch of L.CHANNELS) {
  const r = L.applyLicences({ v: 1 }, { v: "old" }, fx, ch, NOW);
  check(`case 3: expired licence withholds on ${ch}`, r.record.v === null && r.withheld.v === "licence_expired", r);
}
// 4. Shared upstream is not independent.
const ind = L.independence(fx, "disp", "shared");
check("case 4: sources sharing an upstream are not independent", !ind.independent && ind.shared.includes("vendor-a"), ind);
check("case 4: disjoint lineages are independent", L.independence(fx, "disp", "apiok").independent === true, null);
// Fail-closed edges.
check("unknown licence id is withheld", L.fieldDecision(fx, "nope", "page", NOW).reason === "licence_unknown", null);
check("empty derivation list is withheld", L.derivedDecision(fx, [], "page", NOW).decision === "withheld", null);
check("expiring within 30 days is still permitted and labelled expiring", L.fieldDecision({ ...fx, licences: [{ ...fx.licences[1], expires: "2026-12-30" }] }, "apiok", "api", NOW).state === "expiring", null);
check("active without decision_ref is a register problem", L.registerProblems({ schema: "source-licences/1", licences: [{ ...fx.licences[0], decision_ref: null }] }).some((p) => /decision_ref/.test(p)), null);
check("withheldFieldsFor feeds the v1 withheldFields set", [...L.withheldFieldsFor(fx, map, "api", NOW)].sort().join() === "cap,price", null);

// The public register.
const reg = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8"));
check("public register is well-formed", L.registerProblems(reg).length === 0, L.registerProblems(reg));
check("no licence is active: no owner grant has been recorded (#195)", reg.licences.every((l) => !["active", "expiring"].includes(l.state)), reg.licences.map((l) => l.state));
const ids = new Set(reg.licences.map((l) => l.licence_id));
for (const [f, v] of Object.entries(reg.m1_fields)) {
  if (f === "note") continue;
  check(`M1 field ${f} maps only to registered licence ids`, Array.isArray(v) && v.every((id) => ids.has(id)), v);
}
check("prices fallback shares the primary's upstream (not independent)", L.independence(reg, "lic-coingecko-public-api", "lic-defillama-coins").independent === false, null);
for (const l of reg.licences) for (const c of l.code || []) check(`${l.licence_id}: cited code path ${c} exists`, fs.existsSync(path.join(root, c)), c);
const text = fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8");
check("public register holds no key, account id or price quotation", !/(api[_-]?key"\s*:|sk_live|CG-[A-Za-z0-9]{10,}|"\$\d)/i.test(text), null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
