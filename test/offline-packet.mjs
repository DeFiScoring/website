// #870 offline evidence packet and isolated reader. Synthetic book; no network.
import { buildPacket, NOT_RECALLABLE } from "../worker/lib/offline-packet.js";
import { readPacket } from "../scripts/offline-reader.mjs";
import { buildPortfolioStore, POSITIONS, VALUATION, T0 } from "./fixtures/portfolio/book.mjs";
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
const args = (r = rev) => ({ book: north, rev: r, positions: POSITIONS, valuation: VALUATION, latest_revision: rev.revision, now: T0 });
const allow = { export: "allowed", addresses: "denied" };

console.log("build");
const b = buildPacket(args(), allow);
const text = JSON.stringify(b.packet);
check("packet built with schema, cutoff, units, limitations, evidence index, permissions, correction status and digest", b.ok && ["schema", "cutoff", "units", "limitations", "evidence_index", "permissions", "correction_at_export", "scope_aliases", "digest"].every((k) => k in b.packet), Object.keys(b.packet));
check("no client name, note, address or authentication material by default", !/Fixture Client|advisor note|0x1111|0x2222|token|bearer|password/i.test(text), null);
check("warning: exported copies cannot be recalled", b.warning === NOT_RECALLABLE && b.packet.limitations.includes(NOT_RECALLABLE), null);
check("zero inference usage; no issuer signature needed for personal export", b.inference_usage === 0 && b.issuer_signature === null, null);
check("export denied by policy wins over user preference", buildPacket(args(), { export: "denied", addresses: "allowed" }, { include_addresses: true }).code === "export_denied_by_policy", null);
check("user asks for addresses but policy denies → still excluded", !JSON.stringify(buildPacket(args(), allow, { include_addresses: true }).packet).includes("0x1111"), null);
check("addresses only when both user and policy allow", JSON.stringify(buildPacket(args(), { export: "allowed", addresses: "allowed" }, { include_addresses: true }).packet).includes("0x1111"), null);

console.log("isolated reader");
const r = readPacket(text, { now: T0 + DAY });
check("checksum verified before display", r.state === "checksum_ok", r.state);
check("reproduces subtotal 18000.00", r.recomputed.subtotal_usd === "18000.00", r.recomputed);
check("reproduces breached loan W2 at 0.8000, deficit 500.00", r.recomputed.loans.some((l) => l.breached && l.health_factor === "0.8000" && l.deficit_usd === "500.00" && l.scope.endsWith("W2")), r.recomputed.loans);
check("reproduces flow-adjusted P&L 150.00", r.recomputed.pnl_usd === "150.00", null);
check("reproduces the unsupported holding H-04 (excluded, not zero)", r.recomputed.unsupported.join() === "H-04", null);
check("recomputation matches the published values from the same revision", r.matches_published && r.revision === "pr-north-2", r);
check("issuer shown as unverified (no signature)", r.issuer === "unverified", null);
check("never claims to be current offline", r.freshness === "historical" && /not known offline whether this is still current/.test(r.notice), r);
check("old file → expired", readPacket(text, { now: T0 + 40 * DAY }).freshness === "expired", null);
const hist = readPacket(JSON.stringify(buildPacket(args(old), allow).packet), { now: T0 + DAY });
check("packet from a superseded revision says so", hist.correction_at_export === "superseded_at_export", hist);
const tampered = text.replace('"12500.00"', '"13500.00"');
check("changed file → invalid_digest and nothing shown", readPacket(tampered, { now: T0 }).state === "invalid_digest" && readPacket(tampered, { now: T0 }).shown === null, null);
const p = JSON.parse(text); p.schema = "ds-offline-packet/9";
const { createHash } = await import("node:crypto");
const { canonical } = await import("../worker/lib/pi-hash.js");
const { digest, ...body } = p; p.digest = "sha256:" + createHash("sha256").update(canonical(body)).digest("hex");
check("unknown version (valid digest) → unknown_version, nothing shown", readPacket(JSON.stringify(p), { now: T0 }).state === "unknown_version", null);

console.log("reader in isolation");
const src = readFileSync(new URL("../scripts/offline-reader.mjs", import.meta.url), "utf8");
const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
check("reader imports only node:crypto and node:fs", imports.sort().join() === "node:crypto,node:fs", imports);
const dir = mkdtempSync(join(tmpdir(), "pkt-"));
writeFileSync(join(dir, "north.json"), text);
const run = spawnSync(process.execPath, [new URL("../scripts/offline-reader.mjs", import.meta.url).pathname, join(dir, "north.json"), "--now", new Date(T0 + DAY).toISOString()],
  { env: { PATH: process.env.PATH, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "" }, encoding: "utf8" });
check("reader runs as a separate process with the network pointed at a dead proxy and exits 0", run.status === 0 && JSON.parse(run.stdout).recomputed.pnl_usd === "150.00", run.stderr);

console.log("\nUNRUN: phone and desktop frames and #833 evidence (Claude Design); issuer signing (none issued; owner decision).");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
