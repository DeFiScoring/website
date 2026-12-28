// The client-report workflow's browser logic (#779, #781, #782), checked against the Worker's own rules.
// Synthetic data; no network. node test/client-work.mjs
import * as W from "../assets/js/pro/client-work.js";
import { checkIssuedFile } from "../assets/js/pro/issued-check.js";
import { nextPeriodOf, periodOf } from "../assets/js/pro/periods.js";
import { buildRevision } from "../assets/js/pro/revision.js";
import { comparePeriods } from "../assets/js/pro/compare.js";
import { sha256Hex } from "../assets/js/pro/canon.js";
import { parseCSV } from "../assets/js/pro/export.js";
import { SAMPLE_INPUT } from "../assets/js/pro/sample.js";
import { INBOX_BOOK } from "../assets/js/pro/screen-samples.js";
import { FLOW_SAMPLE } from "../assets/js/pro/flow-sample.js";
import { beforeClose, buildScheduled, figuresFor, layoutId, layoutOf, PERSONAL, templateOf } from "../assets/js/pro/scheduled-draft.js";
import { TEMPLATES } from "../assets/js/pro/library.js";
import { TRANSITIONS, REVIEW_STATES } from "../worker/lib/pro/books.js";
import { DISPOSITIONS } from "../worker/lib/risk/review-telemetry-writer.js";
import { ed25519Signer, signManifest, verifyIssued } from "../worker/lib/pro/issuance.js";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 600)}`); };
const copy = (x) => JSON.parse(JSON.stringify(x));
const input = (f = () => {}) => { const x = copy(SAMPLE_INPUT); f(x); return x; };
const rev = (f) => { const r = buildRevision(input(f)); if (!r.ok) throw new Error(JSON.stringify(r)); return r.revision; };

// ── steps equal the Worker's table ──────────────────────────────────────────
const offered = Object.entries(W.STEPS).map(([k, s]) => [k, [...s.roles].sort()]).sort();
const allowed = Object.entries(TRANSITIONS).map(([k, r]) => [k, [...r].sort()]).sort();
check("every step the page offers, and its roles, equals the Worker's table", JSON.stringify(offered) === JSON.stringify(allowed), { offered, allowed });
check("the outcomes the page offers equal the Worker's list", JSON.stringify(Object.keys(W.OUTCOMES)) === JSON.stringify(DISPOSITIONS), W.OUTCOMES);
{
  const rev = buildRevision(copy(SAMPLE_INPUT)).revision, bad = { ...rev, evidence: [{ ...rev.evidence[0], status: "retracted" }] };
  check("a stated outcome holds a choice, a count and a yes or no; no answer gives nothing", JSON.stringify(W.outcomeOf("deferred", rev)) === JSON.stringify({ disposition: "deferred", evidence_items: rev.evidence.length, evidence_permitted: true }) && rev.evidence.length > 0 &&
    W.outcomeOf(undefined, rev) === null && W.outcomeOf("toString", rev) === null && W.outcomeOf("deferred", null) === null, W.outcomeOf("deferred", rev));
  check("a withheld report or a retracted record is not permitted evidence", W.outcomeOf("deferred", bad).evidence_permitted === false && W.outcomeOf("deferred", { ...rev, state: "withheld" }).evidence_permitted === false, null);
}
check("every state has a label", REVIEW_STATES.every((s) => W.STATE_LABELS[s]), REVIEW_STATES);
check("a client viewer is offered nothing in any state; closed states offer nothing", REVIEW_STATES.every((s) => W.reviewActions("client_viewer", s).length === 0) && ["rejected", "withdrawn", "invalidated"].every((s) => ["owner", "analyst", "reviewer"].every((r) => !W.reviewActions(r, s).length)), null);
check("the author is never offered approval", !W.reviewActions("reviewer", "submitted", { is_author: true }).some((s) => s.to === "approved") && W.reviewActions("reviewer", "submitted").some((s) => s.to === "approved" && s.file), null);
const codes = [...readFileSync(new URL("../worker/handlers/client-books.js", import.meta.url), "utf8").matchAll(/refuse\("([a-z_]+)"/g)].map((m) => m[1]);
const generic = W.errorText("nonsense");
// These cannot follow from anything a person does on the page.
const INTERNAL = new Set(["invalid_json", "expected_version_required", "invalid_digest", "invalid_schedule", "invalid_period", "invalid_role", "invalid_kind", "workflow_unavailable"]);
check("every refusal a person can cause has its own text", codes.every((c) => INTERNAL.has(c) || W.errorText(c) !== generic), codes.filter((c) => !INTERNAL.has(c) && W.errorText(c) === generic));

// ── saved report → revision → review file ───────────────────────────────────
const base = rev();
const draft = { input: input(), layout: { sections: copy(SAMPLE_INPUT).sections || base.sections }, scenarios: [], revision_digest: base.digest };
check("a saved report gives back the revision that was previewed", W.revisionFromDraft(draft).revision?.digest === base.digest, W.revisionFromDraft(draft));
const old = rev((x) => { x.mode = "historical"; });
check("…a historical one too", W.revisionFromDraft({ ...draft, revision_digest: old.digest }).revision?.digest === old.digest, null);
check("a sample, an unpreviewed or an edited report is refused", ["sample_report", "not_previewed", "not_rebuilt", "not_rebuilt"].join() === [{ ...draft, input: null }, { ...draft, revision_digest: null }, { ...draft, input: input((x) => { x.positions[0].quantity = "9"; }) }, { ...draft, input: { broken: true } }].map((d) => W.revisionFromDraft(d).reason).join(), null);
const file = W.reviewFile(base);
check("the review file opens as the same revision", W.openReviewFile(file, base.digest).revision?.digest === base.digest, W.openReviewFile(file, base.digest));
const altered = (f) => { const d = JSON.parse(file); f(d); return JSON.stringify(d); };
const bad = {
  file_unreadable: "{", file_not_a_review_file: altered((d) => { d.schema = "x/1"; }),
  file_altered: altered((d) => { d.revision.positions[0].value = "1"; }),
};
for (const [reason, text] of Object.entries(bad)) check(`refused: ${reason}`, W.openReviewFile(text, base.digest).reason === reason, W.openReviewFile(text, base.digest));
check("a changed note, digest or manifest is an altered file", [(d) => { d.revision.notes = [{ id: "n", text: "new", visibility: "owner" }]; }, (d) => { d.revision.digest = "sha256:" + "0".repeat(64); }, (d) => { d.manifest_digest = "sha256:" + "0".repeat(64); }].every((f) => W.openReviewFile(altered(f), null).reason === "file_altered"), null);
check("an intact file of another revision is refused for this review", W.openReviewFile(W.reviewFile(rev((x) => { x.cutoff = "2026-12-02T00:00:00Z"; })), base.digest).reason === "file_other_revision", null);
check("null, a list and a number are not review files", ["null", "[]", "7"].every((t) => W.openReviewFile(t).reason === "file_not_a_review_file"), null);

// ── changes ─────────────────────────────────────────────────────────────────
check("the same revision has no changes", W.revisionChanges(base, base).length === 0, W.revisionChanges(base, base));
const assessed = SAMPLE_INPUT.positions.findIndex((p) => p.status === "assessed" && p.quantity && p.price);
const later = rev((x) => { x.positions[assessed].quantity = "123"; delete x.positions[assessed].value; x.notes = [{ id: "n_new", text: "Check this", visibility: "owner" }]; x.model = { id: x.model.id, version: "9.9.9" }; x.positions.push({ id: "p_added", kind: "holding", status: "missing", reason: "no price" }); });
const ch = W.revisionChanges(base, later);
const pid = SAMPLE_INPUT.positions[assessed].id;
check("a changed amount, note, model and new holding are each listed", ch.some((c) => c.item === `${pid} quantity` && c.to === "123") && ch.some((c) => c.area === "Note") && ch.some((c) => c.item === "model") && ch.some((c) => c.item === "p_added" && c.to === "added"), ch);
check("…and removal is reported the other way round", W.revisionChanges(later, base).some((c) => c.item === "p_added" && c.to === "removed"), null);

// ── comparison files ────────────────────────────────────────────────────────
const cmp = comparePeriods(base, later), at = { made_at: "2026-12-24T00:00:00Z" };
const j = JSON.parse(W.comparisonJSON(cmp, at));
const csv = W.comparisonCSV(cmp, at), rows = parseCSV(csv);
check("the JSON holds the comparison as shown, both exclusion lists included", JSON.stringify(j.exclusions) === JSON.stringify(cmp.exclusions) && j.trend.shown === false && j.made_at === at.made_at && /^sha256:/.test(j.integrity.content_digest), j);
const count = (t) => rows.filter((r) => (Array.isArray(r) ? r[0] : r.record_type) === t).length;
check("the CSV has a row for every cause, unresolved item and exclusion", count("change") === cmp.attribution.length && count("unresolved") === cmp.unresolved.length && count("exclusion") === cmp.exclusions.from.length + cmp.exclusions.to.length && count("trend") === 1, { csv });
check("both files name the currency of each period's totals", j.totals.from.currency === "USD" && j.totals.to.currency === "USD" && /\r\nperiod,currency,USD,USD,/.test(csv), csv.slice(0, 400));
const [bodyText, seal] = [csv.slice(1, csv.lastIndexOf("integrity,")), /sha256=([a-f0-9]{64})/.exec(csv)?.[1]];
check("the CSV's own digest covers every row before it", sha256Hex(bodyText) === seal, seal);
check("every trend reason and cause has words", [...cmp.trend.reasons, "same_cutoff", "stale_at_cutoff", "membership_changed", "zero_base"].every((r) => W.trendReason(r) !== r) && cmp.attribution.every((a) => W.causeText(a.cause) !== a.cause), cmp.attribution);

// ── periods and reminders ───────────────────────────────────────────────────
const nextKeys = [["weekly", "2026-12-24T12:00:00Z", "UTC"], ["monthly", "2026-12-31T23:30:00Z", "Pacific/Auckland"], ["quarterly", "2026-12-24T12:00:00Z", "UTC"], ["monthly", "2026-10-25T00:30:00Z", "Europe/Berlin"]]
  .map(([c, t, z]) => [periodOf(t, c, z).key, nextPeriodOf(t, c, z).key]);
check("the next period follows the one that closed, over a year end and a clock change", JSON.stringify(nextKeys) === JSON.stringify([["2026-W51", "2026-W52"], ["2026-12", "2027-01"], ["2026-Q3", "2026-Q4"], ["2026-09", "2026-10"]]), nextKeys);
const rem = { on: true, cadence: "monthly", tz: "UTC", since: "2026-11-10T00:00:00Z", handled: [] };
check("a reminder is due once after a period closes, and not for one that closed before it was set", W.dueReminder(rem, "2026-12-02T00:00:00Z")?.key === "2026-11" && !W.dueReminder(rem, "2026-11-20T00:00:00Z") && !W.dueReminder({ ...rem, handled: ["2026-11"] }, "2026-12-02T00:00:00Z"), null);
check("a paused, missing or broken reminder is never due", [null, { ...rem, on: false }, { ...rem, tz: "Nowhere/X" }].every((r) => W.dueReminder(r, "2026-12-02T00:00:00Z") === null), null);

// ── late answers ────────────────────────────────────────────────────────────
{
  const waiting = [];
  const api = W.createClient(() => new Promise((r) => waiting.push(r)));
  const answer = { ok: true, status: 200, json: async () => ({ members: ["client A"] }) };
  const a = api.call("GET", "/books/a/members"), shared = api.call("GET", "/books", undefined, { shared: true });
  api.next();
  const b = api.call("GET", "/books/b/members");
  waiting.forEach((r) => r(answer));
  check("an answer for the client that was open before is marked stale", (await a).stale && !(await shared).stale && !(await b).stale, null);
  const down = W.createClient(async () => { throw new TypeError("x"); });
  const out = W.createClient(async () => ({ status: 200, json: async () => { throw new Error("html"); } }));
  check("no connection and an unreadable answer are failures with text", (await down.call("GET", "/x")).error === "offline" && (await out.call("GET", "/x")).ok === false, null);
}

// ── checking an issued file ─────────────────────────────────────────────────
{
  const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "key_fixture");
  const bytes = new TextEncoder().encode('{"report":1}');
  const manifest = { schema: "issued-manifest/1", artifact_sha256: sha256Hex(bytes), format: "json", revision_digest: base.digest, key_id: signer.key_id };
  const signature = await signManifest(signer, manifest);
  const ok = { manifest, signature, public_key: signer.publicKeyHex, status: "issued" };
  const other = new TextEncoder().encode('{"report":2}');
  const cases = [["verified", bytes, ok], ["bytes_mismatch", other, ok], ["unknown_key", bytes, { ...ok, public_key: null }], ["bad_signature", bytes, { ...ok, signature: "0".repeat(128) }], ["bad_signature", other, { ...ok, manifest: { ...manifest, artifact_sha256: sha256Hex(other) } }]];
  const got = [];
  for (const [want, b, c] of cases) got.push([want, (await checkIssuedFile(b, c)).result, verifyIssued({ bytes: b, manifest: c.manifest, signature: c.signature }, c.public_key ? { [signer.key_id]: c.public_key } : {}).ok]);
  check("the browser check tells apart verified, changed, unknown key and bad signature, and agrees with the issuer's verifier", got.every(([w, r, v]) => w === r && v === (w === "verified")), got);
  const none = await checkIssuedFile(bytes, ok, { importKey: async () => { throw new DOMException("x", "NotSupportedError"); } });
  check("a browser without this signature type says so and never 'verified'", none.result === "not_supported" && !none.ok && none.file_ok, none);
  check("a changed file or a bad signature is never handed over", !(await checkIssuedFile(other, { ...ok, public_key: null })).file_ok && !(await checkIssuedFile(bytes, { ...ok, signature: "00" })).file_ok, null);
}

// ── a draft that a schedule prepared (#782) ─────────────────────────────────
{
  const prepared = { draft_id: "dr_s", book_id: PERSONAL, period_key: "2026-11", cutoff: "2026-12-01T00:00:00.000Z", cadence: "monthly", tz: "UTC", template_id: "lending_stress" };
  const client = "bk_1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed";
  const kept = (name, cutoff, book_id = "bk_w_1") => ({ name, scope: { cutoff, subjects: [], excluded: [{ id: "x", reason: "filtered_out" }] }, layout: { sections: base.sections }, input: input((x) => { x.cutoff = cutoff; x.book_id = book_id; x.notes = [{ id: "n", text: "earlier note", visibility: "owner" }]; x.parent_revision = base.digest; }) });
  const all = [kept("start", "2026-11-01T00:00:00Z"), kept("early", "2026-11-02T00:00:00Z"), kept("close", "2026-12-01T00:00:00Z"), kept("after", "2026-12-02T00:00:00Z"), kept("client", "2026-11-20T00:00:00Z", client), { name: "sample", input: null }];
  const f = figuresFor(all, prepared), names = (l) => l.map((d) => d.name).join();
  check("only figures dated inside the period count as the period's, newest first; a client's and a sample never do", names(f.inside) === "close" && names(f.other) === "after", [names(f.inside), names(f.other)]);
  check("two books are both offered; a client's draft takes only that client's figures", names(figuresFor([...all, kept("second", "2026-11-09T00:00:00Z", "bk_w_2")], prepared).inside) === "close,second" && names(figuresFor(all, { ...prepared, book_id: client }).inside) === "client" && figuresFor(all, { ...prepared, book_id: "bk_none" }).other.length === 0, null);
  const samples = [INBOX_BOOK.book_id, FLOW_SAMPLE.book.book_id, SAMPLE_INPUT.book_id].map((b) => kept("sample", "2026-11-20T00:00:00Z", b)), empty = kept("empty", "2026-11-30T00:00:00Z");
  empty.input.positions = [];
  const none = figuresFor([...samples, empty], prepared);
  check("a saved sample page and a report without positions are never the member's figures, and do not hide real ones", none.inside.length + none.other.length === 0 && names(figuresFor([...samples, empty, all[1]], prepared).inside) === "early", none);
  check("figures say how long before the end they are, and which are nearer the start", JSON.stringify([all[1], all[2], kept("x", "2026-11-15T23:00:00Z"), kept("y", "2026-11-16T01:00:00Z")].map((x) => beforeClose(x, prepared))) === JSON.stringify([{ days: 29, early: true }, { days: 0, early: false }, { days: 15, early: true }, { days: 14, early: false }]), null);
  const d = buildScheduled(prepared, f.inside[0], { inside: true });
  check("the draft follows the template, names the period, keeps figures and exclusions, and drops notes, history and approval", d.status === "draft" && d.name === "Lending stress · 2026-11" && d.layout.settings.period === "2026-11" && d.layout.sections.join() === TEMPLATES.find((t) => t.id === "lending_stress").sections.join()
    && d.scenarios.length === 2 && JSON.stringify(d.input.positions) === JSON.stringify(f.inside[0].input.positions) && d.scope.excluded.length === 1 && d.input.notes.length === 0 && d.input.parent_revision === null && d.revision_digest === null && f.inside[0].input.notes.length === 1, d);
  const o = buildScheduled(prepared, f.other[0], { inside: false });
  check("other figures keep their own date and never the period's name", o.name === "Lending stress · 2026-12-02" && !o.layout.settings && o.input.cutoff === "2026-12-02T00:00:00Z", o);
  const own = layoutId(["coverage", "summary", "methodology", "loans"]), b = buildScheduled({ ...prepared, template_id: own }, f.inside[0], { inside: true });
  check("the member's own section order is built as it was saved", b.layout.sections.join() === "coverage,summary,methodology,loans" && b.layout.notes_enabled === false && b.name === "Your own layout · 2026-11", b);
  check("every built-in order fits; an unknown template builds nothing; notes that are off are not in the order", TEMPLATES.every((t) => templateOf(layoutId(t.sections)).own) && buildScheduled({ ...prepared, template_id: "gone" }, f.inside[0], { inside: true }) === null && layoutOf({ layout: { sections: ["summary", "notes"], notes_enabled: false } }).join() === "summary", null);
}

console.log(`\nclient-work: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
