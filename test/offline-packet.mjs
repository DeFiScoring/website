// #870 offline evidence packet and isolated reader. Synthetic book; no network.
import { buildPacket, NOT_RECALLABLE } from "../worker/lib/offline-packet.js";
import { readPacket } from "../scripts/offline-reader.mjs";
import { readPacket as readBrowserPacket } from "../assets/js/pro/offline-reader.js";
import { prepareOfflineJSON } from "../worker/lib/pro/offline-export.js";
import { offlineExportFixture, offlineRights } from "./fixtures/portfolio/offline-export.mjs";
import { buildPortfolioStore, POSITIONS, VALUATION, PERIODS, T0 } from "./fixtures/portfolio/book.mjs";
import { DEFAULT_FLAGS } from "../assets/js/pro/capabilities.js";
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
