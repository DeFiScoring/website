// #847 sealed view with a common cutoff. Synthetic reads only.
import * as M from "../worker/lib/portfolio-membership.js";
import * as V from "../worker/lib/portfolio-cutoff.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const A = "0x00000000000000000000000000000000000a11ce", B = "0x00000000000000000000000000000000000000b0";
const T0 = Date.parse("2026-12-15T12:00:00Z"), MIN = 60e3;

let book = M.emptyBook("book_1", "tenant_a");
for (const c of [
  { op: "join", chain: 1, address: A, source: "linked", effective_at: T0 - 86400e3, known_at: T0 - 86400e3 },
  { op: "join", chain: 59144, address: B, source: "watched", effective_at: T0 - 86400e3, known_at: T0 - 86400e3 },
]) book = M.applyChange(book, c, { tenant_id: "tenant_a", expected_version: book.version }).book;
const snap = M.snapshotAt(book, T0);
const policy = { revision: "pol-1", market: ["ast_eth"], token: ["ast_usdc"], fx: ["EUR"], supported_chains: ["eip155:1", "eip155:59144"] };
const br = (height, hash, parent_hash) => ({ height, hash, parent_hash });
const okReads = (over = {}) => [
  { kind: "wallet", key: `eip155:1:${A}`, outcome: "ok", observed_at: T0 - 5 * MIN, chain: "eip155:1", branch: br(100, "0xh100"), rows: [{ asset_id: "ast_eth", quantity: "1.5" }], input_hash: "in1" },
  { kind: "wallet", key: `eip155:59144:${B}`, outcome: "ok", observed_at: T0 - 4 * MIN, chain: "eip155:59144", branch: br(7, "0xl7"), rows: [], input_hash: "in2" },
  { kind: "market", key: "ast_eth", outcome: "ok", observed_at: T0 - 3 * MIN, chain: "eip155:1", branch: br(101, "0xh101", "0xh100"), rows: [{ price: "3000.00" }], input_hash: "in3" },
  { kind: "token", key: "ast_usdc", outcome: "ok", observed_at: T0 - 3 * MIN, rows: [{ decimals: 6 }], input_hash: "in4" },
  { kind: "fx", key: "EUR", outcome: "ok", observed_at: T0 - 2 * MIN, rows: [{ rate: "0.92" }], input_hash: "in5" },
].map((r) => ({ ...r, ...(over[r.key] || {}) }));
const seal = (reads, extra = {}) => V.sealView({ tenant_id: "tenant_a", snapshot: snap, membership_version: book.version, cutoff: T0, policy, reads, ...extra });

console.log("two successful refreshes");
const v1 = seal(okReads()), v2 = seal(okReads());
check("a full refresh is complete", v1.status === "complete" && v1.coverage.unread === 0, v1.missing);
check("repeated requests converge on the same job id and view hash", v1.job_id === v2.job_id && v1.view_hash === v2.view_hash, null);
check("the view is immutable", Object.isFrozen(v1), null);
check("an empty wallet read is absent (known zero), not unread", v1.partitions.find((p) => p.key.endsWith(B)).state === "absent", null);

console.log("missing oracle, unsupported chain, late job");
const noOracle = seal(okReads({ ast_eth: { outcome: "failed" } }));
check("a missing oracle makes the view partial, never complete", noOracle.status === "partial" && noOracle.missing.some((m) => m.key === "ast_eth" && m.reason === "failed"), noOracle.missing);
check("the failed price is unread with no rows (not zero)", noOracle.partitions.find((p) => p.key === "ast_eth").rows === null, null);
const unsupported = V.sealView({ tenant_id: "tenant_a", snapshot: snap, membership_version: book.version, cutoff: T0, policy: { ...policy, supported_chains: ["eip155:1"] }, reads: okReads() });
check("a member on an unsupported chain is unread with reason unsupported_chain", unsupported.status === "partial" && unsupported.missing.some((m) => m.reason === "unsupported_chain"), unsupported.missing);
const late = seal(okReads({ EUR: { observed_at: T0 + MIN } }));
check("an observation after the cutoff is excluded as late", late.status === "partial" && late.missing.some((m) => m.key === "EUR" && m.reason === "late"), late.missing);
check("the late value is not carried in the view", late.partitions.find((p) => p.key === "EUR").rows === null, null);

console.log("one branch per chain");
const mixed = seal(okReads({ ast_eth: { branch: br(101, "0xh101b", "0xOTHER") } }));
check("a market read on a different branch rejects the view", mixed.status === "rejected" && mixed.branch_problems.length === 1, mixed.branch_problems);
check("a rejected view serves no rows to any client", V.clientProjection(mixed, "browser").partitions === null && V.clientProjection(mixed, "assistant").reason === "mixed_branch_inputs", null);

console.log("corrections stay distinct");
const corrected = seal(okReads({ ast_eth: { rows: [{ price: "3001.00" }], input_hash: "in3b" } }), { supersedes: v1.view_hash });
check("a corrected view has its own hash and names the original", corrected.view_hash !== v1.view_hash && corrected.supersedes === v1.view_hash, null);
check("the original view is unchanged", v1.partitions.find((p) => p.key === "ast_eth").rows[0].price === "3000.00", null);

console.log("client contract (positive and negative)");
const pb = V.clientProjection(v1, "browser"), pa = V.clientProjection(noOracle, "assistant");
check("browser projection: complete, ISO cutoff, opaque job id", pb.status === "complete" && pb.cutoff === "2026-12-15T12:00:00.000Z" && /^job_[0-9a-f]{24}$/.test(pb.job_id), pb);
check("assistant projection of a partial view is labelled partial with its missing list", pa.status === "partial" && pa.missing.length === 1, pa);
check("projections never carry tenant or account-holder identity beyond the account key", !JSON.stringify(pb).includes("tenant_a"), null);
check("an unknown audience is refused", V.clientProjection(v1, "public").error === "unknown_audience", null);
check("a different membership version is a different job", V.jobIdFor({ tenant_id: "tenant_a", book_id: "book_1", membership_version: 9, cutoff: T0, policy_revision: "pol-1" }) !== v1.job_id, null);

console.log("check 19: cross-tenant portfolio ids (#847)");
{
  let other = M.emptyBook("book_b", "tenant_b");
  other = M.applyChange(other, { op: "join", chain: 1, address: B, source: "linked", effective_at: T0 - 86400e3, known_at: T0 - 86400e3 }, { tenant_id: "tenant_b", expected_version: 0 }).book;
  const books = new Map([["book_1", book], ["book_b", other]]);
  const own = M.bookForTenant(books, "tenant_a", "book_1");
  const cross = M.bookForTenant(books, "tenant_a", "book_b");
  const none = M.bookForTenant(books, "tenant_a", "book_zz");
  check("a tenant resolves its own book", own.ok && own.book.book_id === "book_1", own);
  check("another tenant's book id answers exactly like an unknown id", !cross.ok && JSON.stringify(cross) === JSON.stringify(none), { cross, none });
  check("a missing tenant or a non-string id is refused", !M.bookForTenant(books, undefined, "book_1").ok && !M.bookForTenant(books, "tenant_a", ["book_1"]).ok, null);
  const otherSnap = M.snapshotAt(other, T0);
  check("a snapshot carries an opaque tenant binding, not the tenant id", typeof otherSnap.tenant_ref === "string" && !JSON.stringify(otherSnap).includes("tenant_b"), otherSnap.tenant_ref);
  const stolen = V.sealView({ tenant_id: "tenant_a", snapshot: otherSnap, membership_version: other.version, cutoff: T0, policy, reads: okReads() });
  check("sealing another tenant's snapshot is refused as not_found", stolen.ok === false && stolen.code === "not_found" && !("partitions" in stolen), stolen);
  const { tenant_ref, ...unbound } = snap;
  const unscoped = V.sealView({ tenant_id: "tenant_a", snapshot: unbound, membership_version: book.version, cutoff: T0, policy, reads: okReads() });
  check("a snapshot without a tenant binding is refused rather than trusted", unscoped.ok === false, unscoped);
  check("the owner still seals its own snapshot", seal(okReads()).status === "complete", null);
}

console.log("membership version bound to the snapshot (#1018)");
{
  check("the snapshot records the membership version it was taken from", snap.membership_version === book.version, snap.membership_version);
  const relabelled = V.sealView({ tenant_id: "tenant_a", snapshot: snap, membership_version: book.version + 1, cutoff: T0, policy, reads: okReads() });
  check("a view cannot claim another membership version than its snapshot's", relabelled.ok === false && relabelled.code === "snapshot_version_mismatch", relabelled);
  const implied = V.sealView({ tenant_id: "tenant_a", snapshot: snap, cutoff: T0, policy, reads: okReads() });
  check("with no version given, the view takes the snapshot's", implied.status === "complete" && implied.membership_version === snap.membership_version && implied.view_hash === v1.view_hash, implied.membership_version);
  const { snapshot_hash, membership_version, ...rest } = snap;
  const unversioned = V.sealView({ tenant_id: "tenant_a", snapshot: { ...rest, snapshot_hash }, membership_version: book.version, cutoff: T0, policy, reads: okReads() });
  check("an unversioned snapshot is refused", unversioned.ok === false && unversioned.code === "snapshot_unversioned", unversioned);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
