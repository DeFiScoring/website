// Rights for the paid Chain History API (#1872).
//
//   node test/commercial-history-rights.mjs
//
// Offline, fixed clock. Every grant below is synthetic and is not a decision.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "../worker/lib/history/commercial-policy.js";
import { createRightsGate } from "../worker/lib/history/rights-gate.js";
import { JSON_FILE, MD_FILE, renderRights } from "../scripts/commercial-history-rights.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (f) => JSON.parse(fs.readFileSync(path.join(root, f), "utf8"));
const committed = JSON.parse(fs.readFileSync(JSON_FILE, "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const T = (s) => Date.parse(s + "T00:00:00Z");
const NOW = T("2027-03-01"), HOUR = 3600 * 1000;

// ---- synthetic policy ----
const YES = Object.fromEntries(P.RIGHTS.map((r) => [r, "permitted"]));
const sign = { reviewer_role: "role:test-reviewer", reviewed_on: "2027-01-10", decision_ref: "#1872" };
const grant = (source, component = "service", over = {}) => ({
  grant_id: `${source}.${component}`, version: 1, covers_versions: [], source, component, chain: "ethereum", environments: ["sandbox", "production"],
  methods: ["eth_getLogs"], data_types: ["log"], territories: ["CH"], state: "active", rights: { ...YES, ...over.rights },
  retention_s: { cache: 3600, raw_history: "term", derived_index: "term" }, after_end: "delete", effective: "2027-02-01", expires: "2027-12-31", ...sign,
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== "rights")),
});
const policy = (grants, over = {}) => ({
  schema: P.SCHEMA, issue: 1872, revision: "test", status: "approved", approval: { by: "role:test-owner", on: "2027-01-10", reference: "#1872" }, note: "synthetic",
  chains: ["ethereum", "base"],
  sources: { one: { class: "licensed_upstream", chains: ["ethereum", "base"] }, two: { class: "licensed_upstream", chains: ["ethereum"] }, gateway: { class: "managed_gateway", chains: ["ethereum"] },
    node: { class: "owned_node", chains: ["ethereum"] }, names: { class: "enrichment", chains: ["ethereum"] } },
  grants, release_requirements: P.RELEASE_REQUIREMENTS.map((id) => ({ id, state: "passed", expires: "2027-12-31", ...sign })), questions: [], ...over,
});
const part = (source, over = {}) => ({ source, method: "eth_getLogs", data_type: "log", ...over });
const ask = (over = {}) => ({ environment: "production", chain: "ethereum", tenant_use: "personal", territory: "CH", delivery: "response", parts: [part("one")], ...over });
const why = (rec, over, now = NOW) => P.historyDecision(rec, ask(over), now).reason;
const one = (over) => policy([grant("one", "service", over)]);

// ---- the committed record ----
check("the committed record is valid", P.policyProblems(committed).length === 0, P.policyProblems(committed));
check("nothing in it is granted, reviewed or dated", committed.status === "proposed" && committed.approval === null && committed.grants.every((g) => g.state === "unset" && g.decision_ref === null && g.expires === null)
  && committed.release_requirements.every((r) => r.state === "unset") && committed.questions.every((q) => q.answer === null));
check("it has a row for every part of every source on every chain it is offered for", Object.entries(committed.sources).every(([id, s]) => s.chains.every((c) => P.COMPONENTS[s.class].every((k) => committed.grants.filter((g) => g.source === id && g.chain === c && g.component === k).length === 1))));
{
  const answers = [];
  for (const [id, s] of Object.entries(committed.sources)) for (const chain of committed.chains) for (const environment of P.ENVIRONMENTS) for (const tenant_use of Object.keys(P.TENANT_USES)) for (const delivery of Object.keys(P.DELIVERIES)) {
    const q = ask({ chain, environment, tenant_use, delivery, parts: [part(id, s.class === "enrichment" ? { data_type: "price" } : {})] });
    answers.push(P.historyDecision(committed, q, NOW), P.historyDecision({ ...committed, status: "approved", approval: policy([]).approval, release_requirements: policy([]).release_requirements }, q, NOW));
  }
  check(`it refuses every use, also when only its status is set to approved (${answers.length} decisions)`, answers.length > 200 && answers.every((d) => !d.permitted), answers.find((d) => d.permitted));
}
check("its readable view is current", fs.readFileSync(MD_FILE, "utf8") === renderRights(committed));
check("no amount, currency or foreign link stands in it", !/(\b(usd|eur|chf)\b|[$€]\s?\d|https?:\/\/)/i.test(JSON.stringify(committed)));

// ---- other records give nothing ----
for (const f of ["rating-source-modes", "gateway-eligibility", "cloudflare-network-admission"]) check(`${f}.json is not a commercial policy`, why(json(`docs/decisions/${f}.json`), { parts: [part("self_hosted_node")] }) === "policy_invalid");
check("the market data licences are not a commercial policy", why(json("docs/data-contracts/source-licences.json"), {}) === "policy_invalid");
check("the strict record stays as it was: candidate-only Ethereum, the rest blocked (#712)", json("docs/decisions/cloudflare-network-admission.json").production.every((n) => n.decision === (n.slug === "ethereum" ? "candidate-only" : "blocked")));

// ---- one grant ----
check("a complete grant permits", P.historyDecision(one(), ask(), NOW).permitted, P.historyDecision(one(), ask(), NOW));
check("the decision names the grant, its version and its end", JSON.stringify(P.historyDecision(one(), ask(), NOW).grants) === '[{"grant_id":"one.service","version":1}]' && P.historyDecision(one(), ask(), NOW).until === T("2027-12-31"));
for (const [name, rec, q, reason] of [
  ["unknown source", one(), { parts: [part("nobody")] }, "source_unknown"],
  ["an inherited name is not a source", one(), { parts: [part("constructor")] }, "source_unknown"],
  ["no source named", one(), { parts: [] }, "source_unknown"],
  ["a source without a row", one(), { parts: [part("two")] }, "grant_missing"],
  ["another chain", one(), { chain: "base" }, "grant_missing"],
  ["a chain the source does not offer", one(), { chain: "base", parts: [part("two")] }, "chain_not_offered"],
  ["unknown chain", one(), { chain: "moon" }, "chain_unknown"],
  ["a method not listed", one(), { parts: [part("one", { method: "debug_traceCall" })] }, "method_not_granted"],
  ["a data type not listed", one(), { parts: [part("one", { data_type: "trace" })] }, "data_type_not_granted"],
  ["another country", one(), { territory: "US" }, "territory_not_granted"],
  ["country not known", one(), { territory: null }, "territory_unknown"],
  ["the customer cannot claim to be worldwide", one({ territories: ["worldwide"] }), { territory: "worldwide" }, "territory_unknown"],
  ["worldwide, written out", one({ territories: ["worldwide"] }), { territory: "US" }, null],
  ["unknown customer use", one(), { tenant_use: "resale" }, "tenant_use_unknown"],
  ["an inherited name is not a use", one(), { tenant_use: "toString" }, "tenant_use_unknown"],
  ["unknown delivery", one(), { delivery: "stream" }, "delivery_unknown"],
  ["sandbox only", one({ environments: ["sandbox"] }), {}, "sandbox_only"],
  ["sandbox only, asked in the sandbox", one({ environments: ["sandbox"] }), { environment: "sandbox" }, null],
  ["a production grant is not a sandbox grant", one({ environments: ["production"] }), { environment: "sandbox" }, "environment_not_granted"],
  ["environment not known", one(), { environment: undefined }, "environment_unknown"],
  ["withdrawn", one({ state: "withdrawn" }), {}, "grant_withdrawn"],
  ["not started", one({ effective: "2027-03-02" }), {}, "grant_not_started"],
  ["reviewed tomorrow", one({ reviewed_on: "2027-03-02" }), {}, "grant_reviewed_in_future"],
  ["a proposed policy", policy([grant("one")], { status: "proposed", approval: null }), {}, "policy_not_approved"],
  ["a policy approved tomorrow", policy([grant("one")], { approval: { by: "role:test-owner", on: "2027-03-02", reference: "#1872" } }), {}, "policy_not_approved"],
]) check(`${name}: ${reason ?? "permitted"}`, why(rec, q) === reason, why(rec, q));
check("the last moment before the expiry date permits, the date itself does not", why(one(), {}, T("2027-12-31") - 1) === null && why(one(), {}, T("2027-12-31")) !== null);
check("without a clock nothing is permitted", why(one(), {}, NaN) === "time_unknown" && why(one(), {}, null) === "time_unknown");

// ---- each right is its own answer ----
const NEEDS = { paid_relay: {}, internal_company_use: { tenant_use: "company_internal" }, redistribution: { tenant_use: "customer_redistribution" }, download: { delivery: "download" }, cache: { store: "cache" }, raw_history: { store: "raw_history" }, derived_index: { store: "derived_index" } };
for (const r of P.RIGHTS) {
  for (const a of ["refused", "unset"]) check(`${r} ${a}: refused with that reason`, why(one({ rights: { [r]: a } }), NEEDS[r]) === `${r}_${a}`, why(one({ rights: { [r]: a } }), NEEDS[r]));
  if (r !== "paid_relay") check(`${r} alone missing: a plain answer is still permitted`, why(one({ rights: { [r]: "unset" } }), {}) === null);
}

// ---- several sources, own nodes, enrichment ----
const both = { parts: [part("one"), part("two")] };
check("two sources, both granted", why(policy([grant("one"), grant("two")]), both) === null);
for (const [n, over] of [["withdrawn", { state: "withdrawn" }], ["sandbox only", { environments: ["sandbox"] }], ["expired", { effective: "2027-01-15", expires: "2027-02-15" }], ["of another country", { territories: ["US"] }]])
  check(`two sources, the second ${n}: refused, in either order`, [both.parts, [...both.parts].reverse()].every((parts) => why(policy([grant("one"), grant("two", "service", over)]), { parts }) !== null));
check("the shortest end and retention of two sources count", (() => { const d = P.historyDecision(policy([grant("one"), grant("two", "service", { expires: "2027-06-01", retention_s: { cache: 60, raw_history: "term", derived_index: "term" } })]), ask({ ...both, store: "cache" }), NOW); return d.until === T("2027-06-01") && d.max_age_s === 60; })());
const node = { parts: [part("node")] };
check("an own node needs the client and the snapshot", why(policy([grant("node", "client"), grant("node", "snapshot")]), node) === null && why(policy([grant("node", "client")]), node) === "grant_missing" && why(policy([grant("node", "snapshot")]), node) === "grant_missing"
  && why(policy([grant("node", "client"), grant("node", "snapshot", { rights: { paid_relay: "refused" } })]), node) === "paid_relay_refused");
const names = grant("names", "service", { data_types: ["token_metadata"] }), named = { parts: [part("one"), part("names", { data_type: "token_metadata" })] };
check("names need their own source and grant", why(policy([grant("one"), names]), named) === null && why(policy([grant("one")]), named) === "grant_missing");
check("a chain source cannot supply names, nor the other way round", why(policy([grant("one"), names]), { parts: [part("one", { data_type: "token_metadata" })] }) === "data_type_from_wrong_source" && why(policy([grant("one"), names]), { parts: [part("names")] }) === "data_type_from_wrong_source");

// ---- production waits for the terms ----
for (const id of P.RELEASE_REQUIREMENTS) {
  const open = (over) => policy([grant("one")], { release_requirements: policy([]).release_requirements.map((r) => (r.id === id ? { ...r, ...over } : r)) });
  check(`production without ${id}: refused; the sandbox is not`, why(open({ state: "unset" }), {}) === "release_requirement_open" && why(open({ state: "unset" }), { environment: "sandbox" }) === null);
  check(`${id} past its review date: refused`, why(open({ expires: "2027-02-01" }), {}) === "release_requirement_open");
}

// ---- an invalid record permits nothing ----
for (const [name, rec] of [
  ["no record", null], ["another schema", { ...one(), schema: "x" }], ["an unknown field", { ...one(), price: "1" }], ["approved without an approval", { ...one(), approval: null }],
  ["an unknown field in a grant", one({ contract_text: "x" })], ["no expiry", one({ expires: null })], ["an impossible date", one({ expires: "2027-02-30" })], ["ends before it starts", one({ expires: "2027-01-31" })],
  ["no reviewer", one({ reviewer_role: null })], ["a person instead of a role", one({ reviewer_role: "someone" })], ["no decision link", one({ decision_ref: null })], ["a private link", one({ decision_ref: "https://files.example/contract" })],
  ["an unknown answer", one({ rights: { cache: "yes" } })], ["an unknown right", one({ rights: { resale: "permitted" } })], ["storage without a retention", one({ retention_s: { cache: null, raw_history: "term", derived_index: "term" } })],
  ["a wildcard method", one({ methods: ["*"] })], ["no methods", one({ methods: [] })], ["an unset row with an answer", one({ state: "unset" })], ["a version that covers itself", one({ covers_versions: [1] })],
  ["the same id twice", policy([grant("one"), grant("one")])], ["two rows for one question", policy([grant("one"), { ...grant("one"), grant_id: "again" }])], ["a missing requirement", policy([grant("one")], { release_requirements: [] })],
  ["a null grant", policy([null])], ["a component of another class", policy([{ ...grant("one"), component: "client" }])],
]) check(`invalid (${name}): refused`, P.policyProblems(rec).length > 0 && why(rec, {}) === "policy_invalid", P.policyProblems(rec));

// ---- stored data ----
const art = (over = {}) => ({ id: "g1", store: "raw_history", environment: "production", chain: "ethereum", parts: [part("one")], grants: [{ grant_id: "one.service", version: 1 }], stored_at: NOW - HOUR / 2, ...over });
const stored = (rec, a, q = {}, now = NOW) => P.storedDecision(rec, a, ask(q), now).reason;
check("stored history with a current grant may be served", stored(one(), art()) === null, stored(one(), art()));
for (const [name, rec, a, reason] of [
  ["withdrawn", one({ state: "withdrawn" }), art(), "grant_withdrawn"],
  ["a new version", one({ version: 2 }), art(), "grant_version_changed"],
  ["a new version that covers the old one", one({ version: 2, covers_versions: [1] }), art(), null],
  ["no grants recorded", one(), art({ grants: [] }), "provenance_missing"],
  ["no sources recorded", one(), art({ parts: null }), "provenance_missing"],
  ["a grant nobody can explain", one(), art({ grants: [{ grant_id: "one.service", version: 1 }, { grant_id: "gone", version: 1 }] }), "provenance_mismatch"],
  ["the right to keep history is gone", one({ rights: { raw_history: "refused" } }), art(), "raw_history_refused"],
  ["an index needs its own right", one({ rights: { derived_index: "unset" } }), art({ store: "derived_index" }), "derived_index_unset"],
  ["sandbox data in production", one(), art({ environment: "sandbox" }), "stored_for_something_else"],
  ["a cache entry inside its hour", one(), art({ store: "cache" }), null],
  ["a cache entry after its hour", one(), art({ store: "cache", stored_at: NOW - HOUR }), "retention_passed"],
  ["stored before its own grant began", one(), art({ stored_at: T("2027-02-01") - 1 }), "stored_before_grant"],
  ["stored under an earlier version that the new one covers", one({ version: 2, covers_versions: [1], effective: "2027-02-28" }), art({ stored_at: T("2027-02-20") }), null],
  ["stored in the future", one(), art({ stored_at: NOW + 1 }), "stored_in_future"],
]) check(`stored, ${name}: ${reason ?? "served"}`, stored(rec, a) === reason, stored(rec, a));

const review = (rec, list) => P.generationReview(rec, list, ask(), NOW);
{
  const list = [art(), art({ id: "g2", parts: [part("two")], grants: [{ grant_id: "two.service", version: 1 }] }), art({ id: "g3", parts: both.parts, grants: [{ grant_id: "one.service", version: 1 }, { grant_id: "two.service", version: 1 }] })];
  const before = review(policy([grant("one"), grant("two")]), list), after = review(policy([grant("one"), grant("two", "service", { state: "withdrawn" })]), list);
  check("a withdrawn grant takes down exactly the generations made with it", before.every((r) => r.publishable) && after.map((r) => r.publishable).join() === "true,false,false", after);
  const again = review(policy([grant("one"), grant("two", "service", { version: 2 })]), list);
  check("a later grant does not bring them back", again.map((r) => r.publishable).join() === "true,false,false", again);
}
for (const [name, rec, a, want] of [
  ["current", one(), art(), "keep"], ["stored before its grant began", one(), art({ stored_at: T("2027-02-01") - 1 }), "hold"], ["withdrawn, delete agreed", one({ state: "withdrawn" }), art(), "delete"], ["withdrawn, internal use agreed", one({ state: "withdrawn", after_end: "keep_internal" }), art(), "keep_internal"],
  ["withdrawn, nobody decided", one({ state: "withdrawn", after_end: "unset" }), art(), "hold"], ["cache after its hour", one(), art({ store: "cache", stored_at: NOW - HOUR }), "delete"],
  ["the record is invalid", one({ expires: null }), art(), "hold"], ["no grants recorded", one(), art({ grants: [] }), "hold"], ["version replaced", one({ version: 2 }), art(), "hold"],
]) check(`disposal, ${name}: ${want}`, P.disposal(rec, a, NOW) === want, P.disposal(rec, a, NOW));
check("data kept for internal use is never served", stored(one({ state: "withdrawn", after_end: "keep_internal" }), art()) === "grant_withdrawn");

// ---- rights before cache, source and bill ----
function bench(rec, { entries = {}, onRead = null, onCache = null, onCharge = null, read = null } = {}) {
  const log = [], world = { rec }, store = new Map(Object.entries(entries));
  const answer = createRightsGate({
    policy: () => world.rec, now: () => NOW,
    cache: { async get(k) { log.push("cache"); onCache?.(world); return store.get(k); }, async put(k, v) { log.push("put"); store.set(k, v); } },
    charge: async () => { log.push("charge"); onCharge?.(world); },
  });
  const source = (id, over = {}) => ({ id, ...(over.artifact ? {} : { live: true }), parts: [part(id)], read: async () => { log.push("read " + id); if (read) return read(id); onRead?.(world); return "data of " + id; }, ...over });
  return { log, world, store, source, run: (candidates, q = {}) => { const { parts, ...request } = ask(q); return answer({ key: "k", request, candidates }); } };
}
const gone = { state: "withdrawn" }, entry = (over = {}) => ({ k: { value: "cached", artifact: art({ store: "cache", ...over }) } });
{
  for (const [name, rec, q] of [["unknown", policy([]), {}], ["withdrawn", one(gone), {}], ["sandbox only", one({ environments: ["sandbox"] }), {}], ["a file without the right", one({ rights: { download: "refused" } }), { delivery: "download" }]]) {
    const b = bench(rec, { entries: entry() }), r = await b.run([b.source("one")], q);
    check(`${name}: no cache read, no source call, no charge`, !r.ok && r.charged === false && b.log.length === 0, [r, b.log]);
  }
  const unreadable = createRightsGate({ policy: () => { throw new Error("gone"); }, charge: async () => { throw new Error("must not run"); }, now: () => NOW });
  check("a policy that cannot be read refuses", (await unreadable({ key: "k", request: ask(), candidates: [{ id: "one", live: true, parts: [part("one")], read: async () => 1 }] })).reason === "policy_invalid");
}
{
  const b = bench(one()), r = await b.run([b.source("one")]);
  check("a permitted answer: cache, source, charge, then the cache is filled", r.ok && r.charged && b.log.join() === "cache,read one,charge,put", b.log);
  const r2 = await b.run([b.source("one")]);
  check("the second answer comes from the cache and is charged once", r2.ok && r2.from === "cache" && b.log.slice(4).join() === "cache,charge", b.log);
  b.world.rec = one(gone); b.log.length = 0;
  check("after a withdrawal the same cache entry is not used", !(await b.run([b.source("one")])).ok && b.log.length === 0, b.log);
}
{
  const b = bench(one({ rights: { cache: "refused" } }), { entries: entry() }), r = await b.run([b.source("one")]);
  check("no cache right: an old entry is ignored and none is written", r.ok && r.value === "data of one" && !b.log.includes("put"), b.log);
  const c = bench(policy([grant("one"), grant("two")]), { entries: entry({ parts: [part("two")], grants: [{ grant_id: "two.service", version: 1 }] }) });
  check("a cache entry of a source that was not asked for is ignored", (await c.run([c.source("one")])).from === "one");
}
{
  const b = bench(policy([grant("one", "service", gone), grant("two")])), r = await b.run([b.source("one"), b.source("two")]);
  check("a refused first choice is never called; a permitted second answers", r.ok && r.from === "two" && !b.log.includes("read one"), b.log);
  const c = bench(policy([grant("one"), grant("two", "service", gone)]), { read: () => { throw new Error("down"); } }), q = await c.run([c.source("one"), c.source("two")]);
  check("a failed source never leads to a refused one, and costs nothing", !q.ok && !q.charged && c.log.join() === "cache,read one", c.log);
}
{
  const b = bench(one(), { onRead: (w) => { w.rec = one(gone); } }), r = await b.run([b.source("one")]);
  check("withdrawn while the source answers: not delivered, not charged", !r.ok && r.reason === "grant_withdrawn" && !b.log.includes("charge") && !b.log.includes("put"), [r, b.log]);
  const c = bench(one(), { onCharge: (w) => { w.rec = one(gone); } }), q = await c.run([c.source("one")]);
  check("withdrawn while charging: not delivered, and the charge is to be reversed", !q.ok && q.charged && q.reverse_charge.grants[0].grant_id === "one.service" && !("value" in q) && !c.log.includes("put"), q);
  const d = bench(one(), { onCharge: () => { throw new Error("declined"); } }), s = await d.run([d.source("one")]);
  check("a charge that fails: not delivered", !s.ok && s.reason === "charge_failed" && !("value" in s), s);
}
{
  const from = (rec) => { const b = bench(rec); return b.run([b.source("one", { artifact: art() })]).then((r) => [r, b.log]); };
  const [ok, log] = await from(one()), [bad, log2] = await from(one({ version: 2 }));
  check("stored history is served under its own grant and not put in the cache again", ok.ok && !log.includes("put"), log);
  check("stored history of a replaced grant: nothing is read or charged", !bad.ok && log2.length === 0, [bad, log2]);
}
// What a stored generation says about itself counts, and each candidate says what it is.
{
  const two = [part("one"), part("one", { method: "eth_getTransactionReceipt", data_type: "receipt" })], g1 = [{ grant_id: "one.service", version: 1 }];
  const try1 = async (rec, c, opts) => { const b = bench(rec, opts), r = await b.run([b.source("one", c)]); return [r.ok, r.reason, b.log.join(), r.charged]; };
  for (const [name, rec, over] of [["receipts that nobody granted", one(), { parts: two }], ["a second source without a grant", one(), { parts: both.parts, grants: g1 }], ["fewer parts than the candidate claims", policy([grant("one"), grant("two")]), { parts: [part("two")], grants: [{ grant_id: "two.service", version: 1 }] }], ["no list of parts", one(), { parts: undefined }]]) {
    const [ok, reason, log, charged] = await try1(rec, { artifact: art(over) });
    check(`a stored generation with ${name}, offered as source one only: nothing read or charged`, !ok && log === "" && !charged && ["parts_mismatch", "provenance_missing"].includes(reason), [ok, reason, log]);
  }
  const stores = one({ rights: { raw_history: "refused" } });
  for (const [name, over] of [["says nothing", { live: undefined }], ["says live and names an artifact", { live: true, artifact: art() }], ["says it is stored but names no artifact", { live: false }], ["says live with another word", { live: "yes" }]]) {
    const r = await try1(stores, over);
    check(`a candidate that ${name} is refused before anything is read`, !r[0] && r[1] === "origin_not_stated" && r[2] === "", r);
  }
  check("a stored candidate that is named needs the storage right", (await try1(stores, { artifact: art() }))[1] === "raw_history_refused" && (await try1(stores, {}))[0]);
  const late = await try1(one(), {}, { onCache: (w) => { w.rec = one(gone); } });
  check("withdrawn while the cache is read: no source call, no charge", !late[0] && late[1] === "rights_changed" && late[2] === "cache", late);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
