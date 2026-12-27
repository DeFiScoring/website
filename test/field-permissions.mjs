// #744 field permissions from report preview through distribution and source exit.
// Offline, synthetic fixtures only (test/fixtures/field-permissions/specimens.json).
// No value, source, decision or territory here describes a real account or agreement.
//
//   node test/field-permissions.mjs            run
//   node test/field-permissions.mjs --write    regenerate docs/data-contracts/field-permissions-matrix.json
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../worker/lib/field-permissions.js";
import { registerProblems } from "../worker/lib/licence-register.js";
import { D1 } from "./d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok ? "" : "  → " + JSON.stringify(detail)}`); };
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/field-permissions/specimens.json"), "utf8"));
const clone = (v) => JSON.parse(JSON.stringify(v));
const ctx = { register: fx.register, policies: fx.policies };
const AT = Date.parse("2026-12-16T10:00:00Z");
const FORMAT = { internal_display: "pdf", pdf_private: "pdf", pdf_shared: "pdf", csv: "csv", json: "json", api: "json", embed: "embed", mcp: "mcp" };
const req = (spec, channel, over = {}) => ({ ...spec.request, channel, at: AT, mode: "fixture", ...over });
const S1 = fx.specimens.pro_review, S2 = fx.specimens.advisor_report;

// ── 0. Fixtures are well formed, and the register is the #195 register schema ──
check("fixture register passes the #195 register check (one registry, its schema)", registerProblems(fx.register).length === 0, registerProblems(fx.register));
check("fixture policies are valid against that register", F.policyProblems(fx.policies, fx.register).length === 0, F.policyProblems(fx.policies, fx.register));
const realRegister = JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/source-licences.json"), "utf8"));
check("the real register is still valid and unchanged in schema", registerProblems(realRegister).length === 0, registerProblems(realRegister));
{
  const bad = clone(fx.policies);
  const p = bad.policies[0];
  Object.assign(p, { redistribution: "api", decision_ref: "https://private.example/contract", reviewer: "A Person", contract: "x" });
  p.uses[0].audiences = ["*"];
  bad.policies.push({ ...clone(fx.policies.policies[1]), policy_id: "pol-ghost", licence_id: "lic-not-in-register" });
  bad.policies.push({ ...clone(fx.policies.policies[3]), policy_id: "pol-leaky", uses: [{ channel: "csv", mode: "raw", audiences: ["recipient"], purposes: ["portfolio_review"], territories: ["syn-t1"] }] });
  const probs = F.policyProblems(bad, fx.register).join(" | ");
  for (const [what, re] of [
    ["a register-owned fact restated in a policy", /redistribution belongs to the source register/],
    ["a decision_ref that is text or a link", /decision_ref must be opaque/],
    ["a reviewer named as a person", /reviewer must be a role/],
    ["a private term in a public record", /private field contract/],
    ["a wildcard audience", /wildcards are not allowed/],
    ["a licence that is not in the register", /lic-not-in-register is not in the source register/],
    ["external use without onward distribution", /external use without onward_distribution/],
  ]) check(`policy check refuses ${what}`, re.test(probs), probs);
}

// ── 1. Table-driven: every output field on every channel resolves to one decision ──
const CH = F.OUTPUT_CHANNELS;
const row = (...d) => Object.fromEntries(CH.map((c, i) => [c, d[i]]));
const A = "allow", R = "redact", W = (r) => `withhold:${r}`;
const AUD = W("audience_not_permitted"), NOPOL = W("no_policy_record"), NOCH = W("channel_not_permitted");
const EXPECT = {
  pro_review: {
    position_value: row(A, A, A, A, A, A, A, A),
    venue_quote:    row(A, A, R, R, R, R, R, R),
    quote_median:   row(A, A, A, A, A, A, A, A),
    venue_depth:    row(A, NOCH, NOCH, NOCH, NOCH, NOCH, NOCH, NOCH),
    oracle_spread:  row(NOPOL, NOPOL, NOPOL, NOPOL, NOPOL, NOPOL, NOPOL, NOPOL),
    portfolio_total: row(A, A, A, A, A, A, A, A),
  },
  advisor_report: {
    position_value: row(A, AUD, A, A, A, AUD, A, AUD),
    venue_quote:    row(AUD, AUD, R, R, R, AUD, R, AUD),
    quote_median:   row(A, AUD, A, A, A, AUD, A, AUD),
    oracle_spread:  row(NOPOL, NOPOL, NOPOL, NOPOL, NOPOL, NOPOL, NOPOL, NOPOL),
    portfolio_total: row(A, AUD, A, A, A, AUD, A, AUD),
  },
};
let cells = 0;
const rendered = {};
for (const [name, spec] of Object.entries({ pro_review: S1, advisor_report: S2 })) {
  rendered[name] = {};
  for (const ch of CH) {
    const r = F.renderArtifact(spec, ctx, req(spec, ch));
    rendered[name][ch] = r;
    for (const [key, byChannel] of Object.entries(EXPECT[name])) {
      const want = byChannel[ch];
      const d = r.decisions[key];
      const got = d.decision === "withhold" ? `withhold:${d.reason}` : d.decision;
      cells++;
      check(`${name} · ${ch} · ${key} → ${want}`, got === want, d);
      if (d.policy_id) check(`${name} · ${ch} · ${key} names its policy version and replay class`, Number.isInteger(d.policy_version) && F.REPLAY_ORDER.includes(d.replay_class), d);
    }
  }
}
check(`decision table covers 2 specimens × ${CH.length} channels (${cells} field cells, 0 unresolved)`, cells === 2 * CH.length * 6 - CH.length);
// Other audiences on the same fixture: API consumer, AI host.
{
  const api = F.renderArtifact(S1, ctx, req(S1, "api", { audience: "api_consumer" })).decisions;
  check("api consumer: exportable amount allowed, display-only value only as its derivative", api.position_value.decision === "allow" && api.venue_quote.decision === "redact" && api.venue_quote.derivative === "bucket_1k");
  const ai = F.renderArtifact(S1, ctx, req(S1, "mcp", { audience: "ai_host", purpose: "advisor_report" })).decisions;
  check("AI host: a purpose outside the record withholds the field (purpose_not_permitted)", ai.venue_quote.decision === "withhold" && ai.venue_quote.reason === "purpose_not_permitted", ai.venue_quote);
  const terr = F.evaluateField(ctx, S1.fields[0], req(S1, "csv", { territory: "syn-t2" }));
  check("a territory outside the record withholds the field", terr.decision === "withhold" && terr.reason === "territory_not_permitted", terr);
  // The register's redistribution class is an upper bound the policy cannot exceed.
  const over = clone(fx.policies);
  over.policies[1].uses.push({ channel: "csv", mode: "raw", audiences: ["subscriber"], purposes: ["portfolio_review"], territories: ["syn-t1"] });
  const o1 = F.evaluateField({ register: fx.register, policies: over }, S1.fields[1], req(S1, "csv"));
  check("a raw use the register class does not cover falls back to the permitted derivative", o1.decision === "redact" && o1.reason === "raw_not_covered_by_register_derivative_permitted", o1);
  over.policies[1].uses = over.policies[1].uses.filter((u) => !(u.channel === "csv" && u.mode === "derivative"));
  const o2 = F.evaluateField({ register: fx.register, policies: over }, S1.fields[1], req(S1, "csv"));
  check("without a derivative, a raw use beyond the register class is withheld with the register reason", o2.decision === "withhold" && o2.reason === "licence_redistribution_excludes_export", o2);
  const badCh = F.evaluateField(ctx, S1.fields[0], req(S1, "fax"));
  const badAud = F.evaluateField(ctx, S1.fields[0], req(S1, "csv", { audience: "public" }));
  check("an unknown channel or audience is denied, not withheld", badCh.decision === "deny" && badAud.decision === "deny", { badCh, badAud });
}

// ── 2. Unknown, expired or mismatched terms block the use, even on a paid plan ──
{
  const f = S1.fields[0];
  const late = F.evaluateField(ctx, f, req(S1, "csv", { at: Date.parse("2027-06-01T00:00:00Z") }));
  check("expired policy → withhold policy_expired (at the expiry instant)", late.decision === "withhold" && late.reason === "policy_expired", late);
  const early = F.evaluateField(ctx, f, req(S1, "csv", { at: Date.parse("2026-05-31T23:59:59Z") }));
  check("not yet effective → withhold policy_not_yet_effective", early.reason === "policy_not_yet_effective", early);
  const rev = F.evaluateField(ctx, { ...f, source_revision: "r2" }, req(S1, "csv"));
  check("source revision mismatch → withhold policy_revision_mismatch", rev.reason === "policy_revision_mismatch", rev);
  const reg = clone(fx.register); reg.licences[0].expires = "2026-12-01";
  const lexp = F.evaluateField({ register: reg, policies: fx.policies }, f, req(S1, "csv"));
  check("register licence expired → withhold licence_expired, though the policy is in force", lexp.reason === "licence_expired", lexp);
  const reg2 = clone(fx.register); reg2.licences = reg2.licences.filter((l) => l.licence_id !== "lic-syn-export");
  const lunk = F.evaluateField({ register: reg2, policies: fx.policies }, f, req(S1, "csv"));
  check("licence missing from the register → withhold licence_unknown", lunk.reason === "licence_unknown", lunk);
  const pol = clone(fx.policies);
  pol.policies.push({ ...clone(pol.policies[0]), version: 2, status: "revoked", decision_ref: "dec_syn0101" });
  const revoked = F.evaluateField({ register: fx.register, policies: pol }, f, req(S1, "csv"));
  check("newest version revoked → withhold policy_revoked; the older version does not revive the right", revoked.reason === "policy_revoked" && revoked.policy_version === 2, revoked);
  const pend = clone(fx.policies);
  pend.policies.push({ ...clone(pend.policies[0]), version: 2, status: "pending_owner_review", decision_ref: null });
  check("terms pending owner review → withhold", F.evaluateField({ register: fx.register, policies: pend }, f, req(S1, "csv")).reason === "policy_pending_owner_review");
  const prod = F.renderArtifact(S1, ctx, req(S1, "pdf_shared", { mode: "production" }));
  check("production mode: every synthetic policy is out of force, so a fixture pass enables no external use", Object.values(prod.decisions).every((d) => d.decision === "withhold"), prod.decisions);
  // Paid plan, tenant and rights are separate checks.
  const proPlan = { allowed: true, plan: "pro" };
  const g1 = F.distributionGate({ entitlement: proPlan, tenant: { authorized: true }, rights: prod.decisions });
  check("a paid plan does not upgrade data rights: the gate proceeds with every field still withheld", g1.ok && g1.withheld.length === Object.keys(prod.decisions).length, g1);
  const g2 = F.distributionGate({ entitlement: proPlan, tenant: { authorized: false }, rights: rendered.pro_review.csv.decisions });
  check("an unauthorized tenant is denied with no field detail, even on a paid plan", !g2.ok && g2.reason === "tenant_not_authorized" && !("fields" in g2) && !("withheld" in g2), g2);
  const g3 = F.distributionGate({ entitlement: { allowed: false }, tenant: { authorized: true }, rights: rendered.pro_review.csv.decisions });
  check("data rights do not grant a plan feature", !g3.ok && g3.reason === "plan_not_entitled", g3);
  const g4 = F.distributionGate({ entitlement: proPlan, tenant: { authorized: true }, rights: rendered.pro_review.csv.decisions });
  check("all three pass: proceed and list the withheld fields", g4.ok && g4.withheld.join() === "oracle_spread,venue_depth", g4);
  // Rights fail closed (S33-F06): no decision, or one the evaluator never returns, is not permission.
  const gate = (rights) => F.distributionGate({ entitlement: proPlan, tenant: { authorized: true }, rights });
  for (const [label, rights] of [["omitted", undefined], ["null", null], ["empty", {}], ["an array", [{ decision: "allow" }]], ["a string", "allow"]]) {
    const g = gate(rights);
    check(`rights ${label}: denied as rights_missing`, !g.ok && g.decision === "deny" && g.reason === "rights_missing", g);
  }
  for (const [label, d] of [["an unknown decision", { decision: "maybe" }], ["no decision", {}], ["a null entry", null], ["\"Deny\" in another case", { decision: "Deny" }], ["\"allow \" with a space", { decision: "allow " }]]) {
    const g = gate({ ok_field: { decision: "allow" }, bad_field: d });
    check(`one field with ${label}: the whole request is denied and only that field is named`, !g.ok && g.reason === "field_decision_unknown" && g.fields.join() === "bad_field", g);
  }
  const gd = gate({ a: { decision: "allow" }, b: { decision: "deny" } });
  check("an explicit deny still blocks as field_denied", !gd.ok && gd.reason === "field_denied" && gd.fields.join() === "b", gd);
  const gp = gate({ a: { decision: "allow" }, b: { decision: "redact" }, c: { decision: "withhold" } });
  check("allow, redact and withhold still proceed, listing only the withheld field", gp.ok && gp.withheld.join() === "c", gp);
  const gt = F.distributionGate({ entitlement: proPlan, tenant: { authorized: false }, rights: { secret_field: { decision: "maybe" } } });
  check("an unauthorized tenant learns nothing about malformed rights", gt.reason === "tenant_not_authorized" && !("fields" in gt), gt);
  check("called with nothing, the gate denies instead of throwing", F.distributionGate().ok === false);
}

// ── 3. Display-only input: no forbidden raw value on any surface or format ──
{
  let outputs = 0;
  for (const [name, byCh] of Object.entries(rendered)) {
    for (const [ch, r] of Object.entries(byCh)) {
      const text = F.serialize(r, FORMAT[ch]);
      const all = text + "\n" + JSON.stringify(r.surfaces);
      outputs++;
      const hits = F.findForbidden(all, r.forbidden);
      check(`${name} · ${ch}: no forbidden raw value in body, captions, chart data, notes, metadata, export, AI context or accessible labels`, hits.length === 0, hits);
    }
  }
  // Positive control: the detector sees the raw value where it is permitted.
  const internal = F.serialize(rendered.pro_review.internal_display, "pdf");
  check("control: the internal preview shows the display-only value and the detector finds it", F.findForbidden(internal, [987654.32]).length > 0);
  const shared = rendered.pro_review.pdf_shared;
  check("derivative is emitted only where expressly permitted: shared PDF shows the 1k bucket", shared.surfaces.body.some((l) => l.startsWith("Venue quote (USD): ≈ 988,000.00")), shared.surfaces.body);
  const unsup = clone(fx.policies); unsup.policies[1].derivatives.bucket_1k.supported = false;
  const u = F.evaluateField({ register: fx.register, policies: unsup }, S1.fields[1], req(S1, "csv"));
  check("a derivative no longer supported is withheld, not emitted", u.decision === "withhold" && u.reason === "derivative_unsupported", u);
  // Subtotals.
  check("internal preview: the subtotal is complete (2 of 2)", rendered.pro_review.internal_display.subtotals.portfolio_total.state === "full" && rendered.pro_review.internal_display.subtotals.portfolio_total.text === "1,399,999.99");
  const rv = rendered.advisor_report.pdf_shared.subtotals.portfolio_total;
  check("recipient copy: the affected subtotal is revised and labelled with its coverage", rv.state === "revised" && rv.coverage === "1 of 2" && rv.excludes.join() === "venue_quote" && rv.text === "412,345.67", rv);
  check("the revised subtotal cannot be differenced back to the hidden value (full total absent)", F.findForbidden(F.serialize(rendered.advisor_report.pdf_shared, "pdf"), [1399999.99]).length === 0);
  check(`leak check ran over ${outputs} outputs (2 specimens × ${CH.length} channels)`, outputs === 2 * CH.length);
}

// ── 4. Mandatory attribution follows the field across every allowed format ──
{
  let n = 0, missing = [];
  for (const [name, byCh] of Object.entries(rendered)) for (const [ch, r] of Object.entries(byCh)) {
    for (const fmt of ["pdf", "csv", "json", "embed", "mcp"]) {
      const text = F.serialize(r, fmt);
      for (const [key, d] of Object.entries(r.decisions)) {
        if ((d.decision === "allow" || d.decision === "redact") && d.attribution_mandatory) {
          n++;
          if (!text.includes(d.attribution)) missing.push(`${name}/${ch}/${fmt}/${key}`);
        }
      }
    }
  }
  check(`mandatory attribution present in every allowed format (${n} placements)`, missing.length === 0 && n > 100, missing.slice(0, 5));
}

// ── 5. Distribution: recipient mismatch and a revocation between enqueue and render ──
{
  const store = new Map();
  const job = await F.enqueueDistribution(S2, ctx, req(S2, "pdf_shared"));
  check("enqueue records the decisions it was made under and stores nothing", /^dist_[0-9a-f]{20}$/.test(job.job_id) && store.size === 0 && Object.keys(job.snapshot).length === 5);
  const wrong = await F.renderDistribution(job, S2, ctx, { recipient_id: "tenant-syn-1/recipient-r8", at: AT + 60_000, store });
  check("recipient mismatch → refused, no download", wrong.disposition === "refused" && wrong.reason === "recipient_mismatch" && wrong.download === null && store.size === 0, wrong);
  const revoked = clone(fx.policies);
  revoked.policies.push({ ...clone(revoked.policies[1]), version: 2, status: "revoked", decision_ref: "dec_syn0201" });
  const rv = await F.renderDistribution(job, S2, { register: fx.register, policies: revoked }, { recipient_id: job.request.recipient_id, at: AT + 60_000, store });
  check("permission revoked between enqueue and render → refused, names the field, no download", rv.disposition === "refused" && rv.reason === "permission_changed_since_enqueue" && rv.fields.join() === "venue_quote" && rv.download === null && store.size === 0, rv);
  const ex = await F.renderDistribution(job, S2, ctx, { recipient_id: job.request.recipient_id, at: Date.parse("2027-06-01T00:00:01Z"), store });
  check("terms expiring between enqueue and render → refused, no download", ex.disposition === "refused" && ex.download === null && store.size === 0, ex.reason);
  const ok = await F.renderDistribution(job, S2, ctx, { recipient_id: job.request.recipient_id, at: AT + 60_000, store });
  check("unchanged decisions → rendered with one download", ok.disposition === "rendered" && /^dl_[0-9a-f]{24}$/.test(ok.download.token) && store.size === 1, ok.download);
  check("the stored download contains no forbidden raw value", F.findForbidden(store.get(ok.download.token).bytes, ok.rendered.forbidden).length === 0);
}

// ── a withheld amount typed into free text ──
{
  const spec = structuredClone(S2), req = { ...S2.request, channel: "pdf_shared", at: AT, mode: "fixture" };
  const hidden = F.renderArtifact(spec, ctx, req).forbidden[0], shapes = F.representations(hidden);
  spec.notes = [{ text: `Our quote was ${shapes.join(" or ")}. Reviewed in 2026 by 2 people.`, refs: [] }];
  spec.fields[0].label = `Position (${shapes[0]})`;
  const job = await F.enqueueDistribution(spec, ctx, req), texts = [];
  for (const channel of CH) texts.push(F.serialize(F.renderArtifact(spec, ctx, { ...req, channel }), channel === "csv" ? "csv" : channel === "embed" ? "embed" : channel === "mcp" ? "mcp" : channel.startsWith("pdf") ? "pdf" : "json"));
  const store = new Map(), done = await F.renderDistribution(job, spec, ctx, { recipient_id: req.recipient_id, at: AT, store });
  const pdf = [...store.values()][0]?.bytes ?? "";
  check("a withheld amount typed into a note or a label is taken out in every format; other numbers stay", done.disposition === "rendered" && F.findForbidden(pdf, [hidden]).length === 0 && texts.every((t) => !shapes.some((s) => t.includes(s))) && /\[withheld\]/.test(pdf) && /Reviewed in 2026 by 2 people/.test(pdf), { shapes, pdf });
  const big = structuredClone(S2), at = big.fields.findIndex((f) => f.value === hidden);
  big.fields[at].value = 1e21;
  big.notes = [{ text: "Our quote was 1e+21 today.", refs: [] }];
  check("so is one that is long enough to be written with an exponent", at >= 0 && F.renderArtifact(big, ctx, req).surfaces.notes[0] === "Our quote was [withheld] today.", F.renderArtifact(big, ctx, req).surfaces.notes);
}

// ── 6. Source exit: per-artifact reconciliation and no regeneration from newer values ──
{
  const obs = Date.parse("2026-12-16T09:55:00Z");
  const bucket = F.DERIVATIVES.bucket_1k;
  const withObs = (spec, keys) => ({ artifact_id: spec.artifact_id + (keys ? "-" + keys.join("-") : ""), fields: spec.fields.filter((f) => !keys || keys.includes(f.key))
    .map((f) => ({ key: f.key, subject: f.subject, licence_id: f.licence_id, source_revision: f.source_revision, value: f.value, observed_at: obs, derivative: f.key === "venue_quote" ? bucket(f.value) : undefined })) });
  const arts = [withObs(S1, ["position_value"]), withObs(S1, ["venue_quote"]), withObs(S2, ["venue_quote", "quote_median"]), withObs(S1, ["position_value", "venue_quote", "quote_median", "venue_depth"])];
  const exitAt = Date.parse("2027-01-10T00:00:00Z");
  const { reconciliation, retained } = await F.reconcileSourceExit(arts, { policies: fx.policies, licence_id: "lic-syn-display", exit_at: exitAt });
  const classes = reconciliation.map((r) => r.replay_class);
  check("per-artifact reconciliation: full-input, derivative-only, evidence-only and unavailable", classes.join() === "full_input,derivative_only,evidence_only,unavailable", reconciliation);
  const four = reconciliation[3].fields.map((f) => `${f.key}:${f.replay_class}`).join();
  check("per-field classes follow each policy's termination treatment; other licences untouched", four === "position_value:full_input,venue_quote:derivative_only,quote_median:evidence_only,venue_depth:unavailable", four);
  const kept = JSON.stringify(retained);
  check("restricted content is discarded: no raw value of the exited source is retained", F.findForbidden(kept, [987654.32, 975310.55, 5551212.08]).length === 0);
  check("permitted evidence is kept (input digest and policy reference)", retained[2].fields.find((f) => f.key === "quote_median").input_digest?.length === 64 && retained[2].fields.find((f) => f.key === "quote_median").policy === "pol-quote-median@1");
  // Someone who holds the retained record tries amounts until the digest matches.
  const quote = S1.fields.find((f) => f.key === "quote_median"), plain = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`{"at":${obs},"rev":${JSON.stringify(quote.source_revision)},"v":${quote.value}}`));
  const digestOf = (r) => r.retained[2].fields.find((f) => f.key === "quote_median").input_digest;
  const run = (evidence_key) => F.reconcileSourceExit(arts, { policies: fx.policies, licence_id: "lic-syn-display", exit_at: exitAt, ...(evidence_key && { evidence_key }) });
  const first = await run(), same = await run(first.evidence_key), other = await run();
  check("the evidence digest cannot be guessed from the amount; with its key it still proves the amount", digestOf({ retained }) !== Buffer.from(plain).toString("hex") && digestOf(first) === digestOf(same) && digestOf(first) !== digestOf(other) && !JSON.stringify(first.retained).includes(first.evidence_key));
  check("the unaffected source keeps its full input", retained[0].fields[0].value === 412345.67);
  const newer = F.regenerateAfterExit(retained[3], [{ key: "venue_quote", licence_id: "lic-syn-display", observed_at: exitAt + 3_600_000, value: 1 }], { licence_id: "lic-syn-display", exit_at: exitAt });
  check("regeneration from a value observed after the exit is refused", !newer.ok && newer.reason === "source_exited_no_newer_values" && newer.fields.join() === "venue_quote", newer);
  const regen = F.regenerateAfterExit(retained[3], [], { licence_id: "lic-syn-display", exit_at: exitAt });
  const rg = Object.fromEntries(regen.fields.map((f) => [f.key, f]));
  check("regeneration uses only what was retained", regen.ok && rg.position_value.value === 412345.67 && rg.venue_quote.value === 988000 && rg.quote_median.value === null && rg.quote_median.withheld === "source_exited" && !rg.venue_depth, regen);
  const old = [{ artifact_id: "a-old", fields: [{ key: "position_value", subject: "field:position_value_usd", licence_id: "lic-syn-export", source_revision: "r1", value: 1234.5, observed_at: exitAt - 401 * 86_400_000 }] }];
  const aged = await F.reconcileSourceExit(old, { policies: fx.policies, licence_id: "lic-syn-export", exit_at: exitAt });
  check("past its retention period, a full-input field is reduced to evidence", aged.reconciliation[0].replay_class === "evidence_only", aged.reconciliation);
}

// ── 7. Redacted policy-fixture matrix, output comparison and pending review ──
{
  const subjects = [...S1.fields, ...S1.subtotals].map((f) => ({ subject: f.subject, source_revision: f.source_revision }));
  const fixtureMatrix = F.policyMatrix(ctx, subjects, { purpose: "advisor_report", territory: "syn-t1", at: AT, mode: "fixture" });
  const prodMatrix = F.policyMatrix(ctx, subjects, { purpose: "advisor_report", territory: "syn-t1", at: AT, mode: "production" });
  const realPending = F.policyMatrix({ register: realRegister, policies: { schema: F.POLICY_SCHEMA, policies: [] } }, [], { purpose: "advisor_report", territory: "syn-t1", at: AT, mode: "production" }).pending_owner_review;
  check("matrix has one row per subject × channel × audience, with no value", fixtureMatrix.rows.length === subjects.length * CH.length * F.AUDIENCES.length && !JSON.stringify(fixtureMatrix).includes("987654"));
  check("production matrix: every row withheld (synthetic terms are not actual terms)", prodMatrix.rows.every((r) => r.decision === "withhold" || r.decision === "deny"));
  check(`real register: all ${realRegister.licences.length} licences recorded as pending owner review (no actual terms recorded)`, realPending.length === realRegister.licences.length && realPending.every((p) => p.status === "pending_owner_review"), realPending);
  const comparison = {};
  for (const [name, spec] of [["pro_review", S1], ["advisor_report", S2]]) {
    comparison[name] = {
      internal_preview: F.renderArtifact(spec, ctx, req(spec, "internal_display", { audience: "internal" })).surfaces.body,
      recipient_or_shared: rendered[name].pdf_shared.surfaces.body.concat(Object.values(rendered[name].pdf_shared.surfaces.subtotals)),
    };
  }
  const doc = {
    _doc: "Generated by `node test/field-permissions.mjs --write` (#744). Synthetic fixtures only: no row describes a real source, agreement or account. A synthetic pass does not enable external use; actual terms for every real register licence are pending owner review.",
    generated_from: "test/fixtures/field-permissions/specimens.json",
    as_of: new Date(AT).toISOString(),
    pending_owner_review: realPending,
    fixture_matrix: fixtureMatrix,
    production_summary: { rows: prodMatrix.rows.length, withheld: prodMatrix.rows.filter((r) => r.decision === "withhold").length, reasons: [...new Set(prodMatrix.rows.map((r) => r.reason))].sort() },
    output_comparison: comparison,
  };
  const file = path.join(root, "docs/data-contracts/field-permissions-matrix.json");
  const text = JSON.stringify(doc, null, 1) + "\n";
  if (process.argv.includes("--write")) fs.writeFileSync(file, text);
  check("the committed matrix matches the generator (run with --write to refresh)", fs.existsSync(file) && fs.readFileSync(file, "utf8") === text);
}

// ── 8. Proposed persistence: append-only versions, opaque references, roles only ──
{
  const db = new D1(path.join(root, "migrations"));
  db.db.exec(fs.readFileSync(path.join(root, "test/fixtures/field-permissions/proposed-field-policies.sql"), "utf8"));
  const ins = (p) => db.db.prepare(`INSERT INTO field_policies (policy_id, version, kind, licence_ids_json, subject, source_revision, status, decision_ref, effective, expires, synthetic,
      attribution_text, attribution_mandatory, transformations_json, derivatives_json, onward_distribution, processor, retention_days, termination, reviewer, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.policy_id, p.version, p.kind, JSON.stringify(p.kind === "derived" ? p.input_licence_ids : [p.licence_id]),
      p.subject, p.source_revision, p.status, p.decision_ref, p.effective, p.expires, p.synthetic ? 1 : 0, p.attribution?.text ?? null, p.attribution?.mandatory ? 1 : 0,
      JSON.stringify(p.transformations), JSON.stringify(p.derivatives), p.onward_distribution ? 1 : 0, p.processor, p.retention_days, p.termination, p.reviewer, AT);
  const err = (fn) => { try { fn(); return null; } catch (e) { return String(e.message); } };
  for (const p of fx.policies.policies) ins(p);
  const n = db.db.prepare("SELECT COUNT(*) AS n FROM field_policies").get().n;
  check("proposed table stores every fixture policy", n === fx.policies.policies.length, n);
  check("policy rows are append-only (update and delete refused)", !!err(() => db.db.prepare("UPDATE field_policies SET status = 'revoked'").run()) && !!err(() => db.db.prepare("DELETE FROM field_policies").run()));
  check("in force without an opaque decision reference is refused", !!err(() => ins({ ...fx.policies.policies[0], version: 9, decision_ref: null })) && !!err(() => ins({ ...fx.policies.policies[0], version: 10, decision_ref: "see contract" })));
  check("a reviewer that is not a role is refused", !!err(() => ins({ ...fx.policies.policies[0], version: 11, reviewer: "A Person" })));
  check("a wildcard audience in a use row is refused", !!err(() => db.db.prepare("INSERT INTO field_policy_uses (policy_id, version, channel, mode, audiences_json, purposes_json, territories_json) VALUES ('pol-position-value', 1, 'csv', 'raw', '[\"*\"]', '[\"p\"]', '[\"t\"]')").run()));
}

console.log(`\nfield-permissions: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
