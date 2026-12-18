// #744 probe (S33): independent expectations for PR #940 field-permissions.js.
// Usage: node docs/verification/s33/probe-744-distribution-gate.mjs <path to a checkout of #940>
// Read-only: imports the module, writes nothing.
const W = process.argv[2];
const F = await import(W + "/worker/lib/field-permissions.js");
const ok = { entitlement: { allowed: true }, tenant: { authorized: true } };
const r = [];
const probe = (name, got, expectBlocked) => { const blocked = got.ok === false; r.push({ name, expect: expectBlocked ? "blocked" : "proceed", got: blocked ? `blocked:${got.reason}` : `proceed`, pass: blocked === expectBlocked }); };
probe("rights omitted", F.distributionGate({ ...ok }), true);
probe("rights null", F.distributionGate({ ...ok, rights: null }), true);
probe("field decision unknown string", F.distributionGate({ ...ok, rights: { amount: { decision: "maybe" } } }), true);
probe("field decision missing", F.distributionGate({ ...ok, rights: { amount: {} } }), true);
probe("field decision 'Deny' (case)", F.distributionGate({ ...ok, rights: { amount: { decision: "Deny" } } }), true);
probe("rights is an array", F.distributionGate({ ...ok, rights: [{ decision: "deny" }] }), true);
probe("all allow (control)", F.distributionGate({ ...ok, rights: { amount: { decision: "allow" } } }), false);
probe("one deny (control)", F.distributionGate({ ...ok, rights: { amount: { decision: "deny" } } }), true);
probe("tenant missing (control)", F.distributionGate({ entitlement: { allowed: true }, rights: {} }), true);
// evaluateField independent expectations
const ev = (field, req, ctx = { register: { licences: [] }, policies: [] }) => { try { return F.evaluateField(ctx, field, req).decision; } catch (e) { return "THROW:" + e.message.slice(0, 40); } };
const req = { channel: "mcp", audience: "ai_host", purpose: "x", territory: "x", at: Date.parse("2026-12-18") };
for (const [name, field, rq, exp] of [
  ["null field", null, req, "withhold"],
  ["no policies", { subject: "s", source_revision: "r" }, req, "withhold"],
  ["unknown channel", { subject: "s" }, { ...req, channel: "email" }, "deny"],
  ["no decision time", { subject: "s" }, { ...req, at: undefined }, "deny"],
  ["policies undefined", { subject: "s" }, req, "withhold"],
]) { const got = ev(field, rq, name === "policies undefined" ? { register: {} } : undefined); r.push({ name: "evaluateField " + name, expect: exp, got, pass: got === exp }); }
console.log(JSON.stringify(r, null, 1));
