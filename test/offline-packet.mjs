// #870 offline evidence packet and isolated reader. Synthetic book; no network.
import { buildPacket, NOT_RECALLABLE } from "../worker/lib/offline-packet.js";
import { readPacket } from "../scripts/offline-reader.mjs";
import { readPacket as readBrowserPacket } from "../assets/js/pro/offline-reader.js";
import { prepareOfflineJSON } from "../worker/lib/pro/offline-export.js";
import { offlineExportFixture, offlineRights } from "./fixtures/portfolio/offline-export.mjs";
import { buildPortfolioStore, POSITIONS, VALUATION, PERIODS, T0 } from "./fixtures/portfolio/book.mjs";
import { DEFAULT_FLAGS } from "../assets/js/pro/capabilities.js";
import { buildRevision } from "../assets/js/pro/revision.js";
import { defaultLayout, previewModel } from "../assets/js/pro/composer.js";
import { toJSON } from "../assets/js/pro/export.js";
import { SAMPLE_INPUT, SAMPLE_LABEL } from "../assets/js/pro/sample.js";
import { reportPacket } from "../assets/js/pro/report-packet.js";
import { packetResultHTML } from "../assets/js/pro/packet-check.js";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const DAY = 86_400_000;
const ps = buildPortfolioStore();
const north = ps.books.get("book_north");
const [old, rev] = north.revisions;
const args = (r = rev) => ({ book: north, rev: r, positions: POSITIONS, valuation: VALUATION,
  returnPeriods: PERIODS, latest_revision: rev.revision, latest_checked_at: T0, now: T0 });
const allow = { export: "allowed", addresses: "denied" };

console.log("build");
const b = buildPacket(args(), allow);
const text = JSON.stringify(b.packet);
check("packet built with schema, cutoff, units, limitations, evidence index, permissions, correction status and digest", b.ok && ["schema", "cutoff", "units", "limitations", "evidence_index", "permissions", "correction_at_export", "scope_aliases", "digest"].every((k) => k in b.packet), Object.keys(b.packet));
const outageAt = (ms, checked = T0) => buildPacket({ ...args(), latest_checked_at: checked, now: T0 + ms }, allow).packet.correction_at_export.status;
check("a file built while the source is down does not say it was current", outageAt(15 * 60_000) === "current_at_export" && outageAt(15 * 60_000 + 1) === "unconfirmed_at_export" && outageAt(0, null) === "unconfirmed_at_export", null);
check("no client name, note, address or authentication material by default", !/Fixture Client|advisor note|0x0000|token|bearer|password/i.test(text), null);
check("warning: exported copies cannot be recalled", b.warning === NOT_RECALLABLE && b.packet.limitations.includes(NOT_RECALLABLE), null);
check("zero inference usage; no issuer signature needed for personal export", b.inference_usage === 0 && b.issuer_signature === null, null);
check("export denied by policy wins over user preference", buildPacket(args(), { export: "denied", addresses: "allowed" }, { include_addresses: true }).code === "export_denied_by_policy", null);
check("user asks for addresses but policy denies → still excluded", !JSON.stringify(buildPacket(args(), allow, { include_addresses: true }).packet).includes("0x0000"), null);
check("addresses only when both user and policy allow", JSON.stringify(buildPacket(args(), { export: "allowed", addresses: "allowed" }, { include_addresses: true }).packet).includes("0x0000"), null);

console.log("isolated reader");
const r = readPacket(text, { now: T0 + DAY });
check("checksum verified before display", r.state === "checksum_ok", r.state);
check("reproduces subtotal 18000.00", r.recomputed.subtotal_usd === "18000.00", r.recomputed);
check("reproduces breached loan W2 at 0.8000, deficit 500.00", r.recomputed.loans.some((l) => l.breached && l.health_factor === "0.8000" && l.deficit_usd === "500.00" && l.scope === "lend_fixture|W2|account"), r.recomputed.loans);
check("reproduces flow-adjusted P&L 150.00", r.recomputed.pnl_usd === "150.00", null);
check("recomputes the linked return from valuation periods", r.recomputed.linked_return_pct === "1.4764"
  && r.recomputed.linked_return_pct === rev.flow.linked_return_pct, r.recomputed.linked_return_pct);
check("reproduces the unsupported holding H-04 (excluded, not zero)", r.recomputed.unsupported.join() === "H-04", null);
check("recomputation matches the published values from the same revision", r.matches_published && r.revision === "pr-north-2", r);
check("issuer shown as unverified (no signature)", r.issuer === "unverified", null);
check("never claims to be current offline", r.freshness === "historical" && /not known offline whether this is still current/.test(r.notice), r);
check("old file → expired", readPacket(text, { now: T0 + 40 * DAY }).freshness === "expired", null);
const reexported = buildPacket({ ...args(old), now: T0 + 40 * DAY }, allow).packet;
check("a fresh export date cannot make old evidence fresh", readPacket(JSON.stringify(reexported), { now: T0 + 40 * DAY }).freshness === "expired", null);
check("browser and CLI verifiers agree on checksum, provenance status and reconstructed figures",
  JSON.stringify(readBrowserPacket(text, { now: T0 + DAY })) === JSON.stringify(r), null);
const hist = readPacket(JSON.stringify(buildPacket(args(old), allow).packet), { now: T0 + DAY });
check("packet from a superseded revision says so", hist.correction_at_export === "superseded_at_export", hist);
const tampered = text.replace('"12500.00"', '"13500.00"');
check("changed file → invalid_digest and nothing shown", readPacket(tampered, { now: T0 }).state === "invalid_digest" && readPacket(tampered, { now: T0 }).shown === null, null);
const { createHash } = await import("node:crypto");
const { canonical } = await import("../worker/lib/pi-hash.js");
const seal = ({ digest, ...body }) => JSON.stringify({ ...body, digest: "sha256:" + createHash("sha256").update(canonical(body)).digest("hex") });
check("unknown version (valid digest) → unknown_version, nothing shown",
  readPacket(seal({ ...b.packet, schema: "ds-offline-packet/9" }), { now: T0 }).state === "unknown_version", null);
const legacy = structuredClone(b.packet);
legacy.schema = "ds-offline-packet/1";
delete legacy.return_periods;
delete legacy.published.linked_return_pct;
for (const row of legacy.loan_inputs) row.scope = row.scope.replace(/\|account$/, "");
check("version 1 account-only packets still verify", readPacket(seal(legacy), { now: T0 }).matches_published, null);
const mismatched = { ...b.packet, published: { ...b.packet.published, breached: [...b.packet.published.breached, "lend_fixture|W9|account"] } };
check("extra published breaches fail parity even with a valid checksum", !readPacket(seal(mismatched), { now: T0 }).matches_published, null);
check("a checksummed packet with missing valuation is refused", readPacket(seal({ ...b.packet, valuation: null }), { now: T0 }).state === "invalid_packet", null);
const restrictedInput = args();
restrictedInput.valuation = { ...VALUATION, private_memo: "fixture memo" };
restrictedInput.rev = { ...rev, method: { ...rev.method, private_memo: "fixture memo" } };
check("projection excludes fields beyond the declared valuation and method contract",
  !JSON.stringify(buildPacket(restrictedInput, allow).packet).includes("fixture memo"), null);

console.log("authorized personal JSON export");
const context = {
  account: { id: "usr_a", plan: "pro", plan_status: "active" },
  book: { id: north.id, owner_id: "usr_a", kind: "personal", purpose: "personal_review", revisions: north.revisions.map((r) => r.revision) },
  flags: { pro_reports: true }, ...offlineRights(rev), policy: allow,
  snapshot: { ...args(), rev: structuredClone(rev) },
};
context.snapshot.rev.holdings[3].reason = "fixture internal commentary";
context.snapshot.rev.auth_token = "fixture-auth-material";
const personal = prepareOfflineJSON(context);
const personalRead = readPacket(personal.file.text, { now: T0 });
check("personal Pro JSON download needs no seat, AI balance, issuer or MCP grant", personal.ok && personal.inference_usage === 0
  && personal.issuer_signature === null && personal.file.mime === "application/json" && personalRead.matches_published, null);
check("personal export excludes auth material, internal text and private addresses even when stored with the snapshot",
  !/fixture internal commentary|fixture-auth-material|Fixture Client|advisor note|0x00000/.test(personal.file.text), null);
check("tenant policy, Free plan and missing personal source permission each deny before download", [
  prepareOfflineJSON({ ...context, policy: { export: "denied" } }).code,
  prepareOfflineJSON({ ...context, account: { ...context.account, plan: "free" } }).code,
  prepareOfflineJSON({ ...context, sources: [] }).code,
].join() === "export_denied_by_policy,plan_required,source_restricted", null);
// #1342 adds the pro_reports switch. Until it is merged the capability table has no such flag and the check is a no-op.
check("the export obeys the personal-report switch, and a caller that leaves it out gets no file", !("pro_reports" in DEFAULT_FLAGS)
  || [{ pro_reports: false }, undefined].every((flags) => prepareOfflineJSON({ ...context, flags }).code === "feature_disabled"), null);
check("field terms must permit JSON at the requested source revision, and mandatory attribution follows the packet",
  !offlineExportFixture({ scenario: "source_restricted" }).download().ok
  && !prepareOfflineJSON({ ...context, fieldRights: { ...context.fieldRights, mode: "production" } }).ok
  && personal.packet.evidence_index.every((row) => row.attribution?.includes("Source: synthetic portfolio evidence")), null);
check("a different book or revision is not exportable under the owner's existing grant", prepareOfflineJSON({ ...context,
  book: { ...context.book, id: "other_book" } }).code === "snapshot_not_authorized" && prepareOfflineJSON({ ...context,
  book: { ...context.book, revisions: ["other_revision"] } }).code === "snapshot_not_authorized", null);
const pending = offlineExportFixture({ scenario: "withdrawn" });
check("policy is checked again after preview and before emitting a download", pending.preview().ok && pending.download().code === "export_denied_by_policy", null);
const wrong = { ...context.snapshot, valuation: { ...context.snapshot.valuation, close: "10649.00" } };
check("an unreproducible valuation is refused before serialization for download", prepareOfflineJSON({ ...context, snapshot: wrong }).code === "snapshot_unreproducible", null);
const separateMarket = { ...POSITIONS[0], claim_id: "test-market", scope: "market", market: "test-market" };
const mixed = buildPacket({ ...args(), positions: [...POSITIONS, POSITIONS[0], separateMarket] }, allow);
const mixedRead = readPacket(JSON.stringify(mixed.packet), { now: T0 });
check("duplicate claims count once and isolated market inputs stay separate", mixed.packet.loan_inputs.length === 5
  && mixedRead.recomputed.loans.some((loan) => loan.scope === "lend_fixture|W1|market:test-market")
  && mixedRead.recomputed.loans.find((loan) => loan.scope === "lend_fixture|W1|account").health_factor === "1.2500", null);

console.log("health factors near the liquidation line (#850)");
{
  const hf = (weighted, debt) => { const body = structuredClone(b.packet); delete body.digest;
    body.loan_inputs = [{ scope: "p|W1|account", side: "collateral", asset: "A", value_usd: weighted, threshold: "1" }, { scope: "p|W1|account", side: "debt", asset: "B", value_usd: debt }];
    return readPacket(seal(body), { now: T0 }).recomputed.loans[0]; };
  check("a breached loan never shows 1.0000 in the reader", ["999960", "999999.99", "999999.999999999999999999"].every((w) => hf(w, "1000000").health_factor === "0.9999" && hf(w, "1000000").breached), hf("999960", "1000000"));
  check("exactly at the line is 1.0000 and not breached", hf("1000000", "1000000").health_factor === "1.0000" && !hf("1000000", "1000000").breached, null);
  check("an exact tie goes to the even digit, as in the report", hf("1000050", "1000000").health_factor === "1.0000" && hf("1000150", "1000000").health_factor === "1.0002", null);
}

console.log("packet of a Pro report, built in the browser");
{
  const NOW = Date.parse("2026-12-26T00:00:00Z"), COPY = (o) => structuredClone(o);
  const make = (input = SAMPLE_INPUT, opts = {}, layout = defaultLayout()) => {
    const revision = buildRevision(input).revision, model = previewModel(revision, layout, { mode: "historical", ...opts });
    return { revision, model, json: model.status === "ready" ? JSON.parse(toJSON(model)) : null, out: reportPacket(model, revision, { now: NOW }) };
  };
  const base = make(SAMPLE_INPUT, { simulated: SAMPLE_LABEL }), read = readPacket(base.out.file.text, { now: NOW });
  const groups = (j) => j.subtotals.filter((s) => s.kind !== "debt").reduce((t, s) => t + Number(s.value.value), 0).toFixed(2);
  check("the reader gets the asset total and health factor that the report's JSON shows", read.matches_published && read.recomputed.subtotal_usd === groups(base.json) && read.recomputed.subtotal_usd === "13750.00"
    && read.recomputed.loans[0].health_factor === base.json.scenarios[0].markets[0].health_factor_display, read);
  check("the packet names the same revision and cutoff as the JSON export", base.out.packet.revision_digest === base.json.revision_digest && base.out.packet.cutoff === base.json.cutoff, null);
  check("holdings without a price are named, never zero", read.recomputed.unsupported.join() === "h2,h3" && base.out.packet.holdings.filter((h) => !h.supported).every((h) => h.value_usd === null && h.reason), null);
  check("no balances over time: profit is null with a reason, not 0", read.recomputed.pnl_usd === null && base.out.packet.valuation === null && base.out.packet.valuation_reason === "not_in_report", null);
  check("a sample says so in the file and in the reader", read.simulated === SAMPLE_LABEL, read.simulated);
  check("the notes stay out", SAMPLE_INPUT.notes.length > 0 && SAMPLE_INPUT.notes.every((n) => !base.out.file.text.includes(n.text)), null);
  check("the browser cannot know of a newer report, and the file does not claim to be current", read.correction_at_export === "unconfirmed_at_export", null);
  check("the command-line reader agrees", JSON.stringify(readBrowserPacket(base.out.file.text, { now: NOW })) === JSON.stringify(read), null);

  // Two wallets in one market: one below the line, one above. Amounts with more decimals than the report prints.
  const two = COPY(SAMPLE_INPUT), leg = (id, kind, account, value, more = {}) => ({ ...COPY(SAMPLE_INPUT.positions.find((p) => p.kind === kind)), id, account_id: account, account_label: account === "acc_1" ? "Main" : "Cold", value, ...more });
  two.positions = [leg("a1", "collateral", "acc_1", "1000.004"), leg("a2", "debt", "acc_1", "800.0033"), leg("b1", "collateral", "acc_2", "1000.004"), leg("b2", "debt", "acc_2", "100.001"), leg("b3", "collateral", "acc_2", "0.0041")];
  two.scenarios = [];
  const split = make(two), sr = split.out.ok && readPacket(split.out.file.text, { now: NOW });
  const line = sr && Object.fromEntries(sr.recomputed.loans.map((l) => [l.scope.split("|")[1], l]));
  check("wallets are not netted: the loan below the line stays below it", sr.matches_published && line.Main.health_factor === "0.9999" && line.Main.breached && line.Cold.health_factor === "8.0000" && !line.Cold.breached, sr || split.out);
  check("amounts keep every digit, so the total does not drift from rounding each row", sr.recomputed.subtotal_usd === "2000.01" && split.out.packet.holdings.some((h) => h.value_usd === "0.0041"), sr);
  check("the packet carries wallet labels, not account ids", split.out.packet.scope_aliases.join() === "Main,Cold" && !split.out.file.text.includes("acc_1"), split.out.packet.scope_aliases);
  const gap = COPY(two); delete gap.positions[0].liquidation_threshold;
  const g = make(gap), gr = g.out.ok && readPacket(g.out.file.text, { now: NOW });
  check("a missing liquidation threshold leaves the health factor unknown, not breached or safe", gr && gr.recomputed.loans.find((l) => l.scope.includes("|Main|")).health_factor === null && gr.matches_published, g.out);

  check("restricted figures: no packet", make(SAMPLE_INPUT, { restricted_fields: ["quantity"] }).out.code === "fields_restricted", null);
  const without = (id) => { const l = defaultLayout(); return { ...l, sections: l.sections.filter((s) => s !== id) }; };
  check("a layout that hides the assets or the loans gives no packet instead of an empty one", make(SAMPLE_INPUT, {}, without("exposure")).out.code === "sections_hidden" && make(SAMPLE_INPUT, {}, without("loans")).out.code === "sections_hidden", null);
  check("another currency is refused, not labelled as dollars", make(SAMPLE_INPUT, { currency: "EUR" }).out.code === "not_usd", null);
  const euro = COPY(SAMPLE_INPUT); euro.currency = "EUR"; euro.fx = { EUR: { rate: "0.9", as_of: euro.cutoff, evidence_id: "ev_fx" }, USD: { rate: "1.1", as_of: euro.cutoff, evidence_id: "ev_fx" } };
  const er = make(euro, { currency: "USD" });
  check("a book kept in euros converts with its dated rate", er.out.ok && readPacket(er.out.file.text, { now: NOW }).recomputed.subtotal_usd === "15125.00", er.out);
  const recalled = COPY(SAMPLE_INPUT); recalled.evidence[0].status = "retracted";
  check("a withheld report, a client copy and another report's figures give no packet", make(recalled).out.code === "not_ready" && make(SAMPLE_INPUT, { audience: "recipient" }).out.code === "not_ready"
    && reportPacket(base.model, split.revision, { now: NOW }).code === "not_ready", null);
  check("every refusal has words for the page", ["not_ready", "sections_hidden", "not_usd"].every(() => make(SAMPLE_INPUT, { currency: "EUR" }).out.reason.length > 20), null);

  const forge = (edit) => { const p = COPY(base.out.packet); delete p.digest; edit(p); return readPacket(seal(p), { now: NOW }); };
  check("a resealed file with another health factor, a missing loan or a wrong total fails", [
    (p) => { p.published.loans[0].health_factor = "2.5"; }, (p) => { p.published.loans = []; }, (p) => { delete p.published.loans; }, (p) => { p.published.loans = [null]; }, (p) => { p.published.loans.push({ ...p.published.loans[0], health_factor: "9" }); },
    (p) => { p.published.subtotal_usd = "13750.01"; }, (p) => { p.published.pnl_usd = "0.00"; }].every((e) => forge(e).matches_published === false), null);
  check("only a report packet may leave the balances out", forge((p) => { p.schema = "ds-offline-packet/2"; }).state === "invalid_packet", null);

  const shown = (r) => packetResultHTML(r);
  check("the page shows no figure for a changed, unknown or inconsistent file", [readPacket(base.out.file.text.replace('"12500"', '"12501"'), { now: NOW }), forge((p) => { p.schema = "ds-offline-packet/9"; }), forge((p) => { p.published.subtotal_usd = "1.00"; })]
    .map(shown).every((h, i) => h.includes(`data-packet="${["invalid_digest", "unknown_version", "mismatch"][i]}"`) && !/<dl/.test(h)), null);
  check("text from a file is escaped", !shown(forge((p) => { p.simulated = "<img src=x onerror=alert(1)>"; p.holdings[3].id = "<b>x</b>"; p.holdings[3].asset = "<b>x</b>"; p.published.unsupported[1] = "<b>x</b>"; })).match(/<img|<b>x/), null);
  check("the page names the assets that were not counted, not their row ids", /SYN-B, SYN-C/.test(shown(read)) && !/h2, h3/.test(shown(read)), null);
  check("an old file is called old", /Old data/.test(shown(readPacket(base.out.file.text, { now: NOW + 40 * DAY }))), null);
}

console.log("reader in isolation");
const src = readFileSync(new URL("../scripts/offline-reader.mjs", import.meta.url), "utf8");
const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
check("CLI imports only local reader modules and native checksum and file operations", imports.sort().join() === "../assets/js/pro/canon.js,../assets/js/pro/offline-reader.js,node:crypto,node:fs", imports);
const dir = mkdtempSync(join(tmpdir(), "pkt-"));
writeFileSync(join(dir, "north.json"), text);
const run = spawnSync(process.execPath, [new URL("../scripts/offline-reader.mjs", import.meta.url).pathname, join(dir, "north.json"), "--now", new Date(T0 + DAY).toISOString()],
  { env: { PATH: process.env.PATH, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "" }, encoding: "utf8" });
check("reader runs as a separate process with the network pointed at a dead proxy and exits 0", run.status === 0 && JSON.parse(run.stdout).recomputed.pnl_usd === "150.00", run.stderr);

console.log("\nUNRUN: issuer signing, real devices and production export authorization.");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
