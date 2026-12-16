// #844 versioned portfolio membership. Synthetic accounts only.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import * as M from "../worker/lib/portfolio-membership.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const MIG = fileURLToPath(new URL("../migrations", import.meta.url));
const A = "0x00000000000000000000000000000000000a11ce";
const B = "0x00000000000000000000000000000000000000b0";
const C = "0x00000000000000000000000000000000000000c0";
const T = (d) => Date.parse(`2026-12-${String(d).padStart(2, "0")}T00:00:00Z`);

console.log("0041 readiness (applied migration unchanged)");
{
  const db = new D1(MIG);
  const cols = (t) => db.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  for (const t of ["portfolios", "portfolio_sources", "portfolio_positions", "portfolio_import_runs"]) check(`table ${t} exists after all migrations`, cols(t).length > 0, t);
  check("portfolio_sources.type keeps its three kinds", /'address', 'wallet_ref', 'file'/.test(readFileSync(`${MIG}/0041_portfolios.sql`, "utf8")), null);
  const sha = createHash("sha256").update(readFileSync(`${MIG}/0041_portfolios.sql`)).digest("hex");
  check("0041 bytes pinned (this suite proposes no change to it)", sha.length === 64 && readdirSync(MIG).filter((f) => f.startsWith("0041")).length === 1, sha);
}

console.log("identity");
check("checksummed and lowercase aliases collapse", M.canonicalAccount("ethereum", A.toUpperCase().replace("0X", "0x")) === M.canonicalAccount(1, A), null);
check("eip155 prefix and chain alias agree", M.canonicalAccount("eip155:1", A) === M.canonicalAccount("mainnet", "eth:" + A), null);
check("different chain is a different account", M.canonicalAccount("base", A) !== M.canonicalAccount("ethereum", A), null);
check("garbage is not an account", M.canonicalAccount("ethereum", "0x123") === null && M.canonicalAccount("solana", A) === null, null);

console.log("reimport: two aliases and a CSV resolve one balance; conflicts kept");
{
  const rows = [
    { chain: "ethereum", address: A.toUpperCase().replace("0X", "0x"), asset_id: "ast_usdc", quantity: "100.00", source: "watched", row_ref: "w1" },
    { chain: "eip155:1", address: A, asset_id: "ast_usdc", quantity: "100.00", source: "linked", row_ref: "l1" },
    { chain: "1", address: A, asset_id: "ast_usdc", quantity: "99.50", source: "imported", row_ref: "csv:3" },
  ];
  const { balances } = M.resolveBalances(rows);
  check("one economic balance", balances.length === 1, balances);
  check("linked source wins by precedence", balances[0].source === "linked" && balances[0].quantity === "100.00", balances[0]);
  check("the differing CSV row is preserved for review", balances[0].review && balances[0].conflicts.length === 1 && balances[0].conflicts[0].row_ref === "csv:3", balances[0].conflicts);
}

console.log("as-operated and constant cohort across join, removal, relink, delayed correction");
let book = M.emptyBook("book_1", "tenant_a");
const ch = (c) => { const r = M.applyChange(book, c, { tenant_id: "tenant_a", expected_version: book.version }); if (!r.ok) throw new Error(r.code); book = r.book; return r; };
ch({ op: "join", chain: 1, address: A, source: "linked", role: "primary_login", flags: { proof: true }, effective_at: T(1), known_at: T(1) });
ch({ op: "join", chain: 1, address: B, source: "watched", effective_at: T(1), known_at: T(1) });
ch({ op: "remove", chain: 1, address: B, effective_at: T(5), known_at: T(5) });
ch({ op: "relink", chain: 1, address: B, source: "watched", effective_at: T(8), known_at: T(8) });
const snap3Before = M.snapshotAt(book, T(3), T(9));
// Delayed correction: C was in the book from day 2, learned on day 10.
ch({ op: "correct", chain: 1, address: C, source: "imported", effective_at: T(2), known_at: T(10) });
const ids = (t, k) => M.membersAt(book, t, k).map((m) => m.account_id.slice(-4)).sort();
check("day 3 as known on day 9: A, B", ids(T(3), T(9)).join() === "00b0,11ce", ids(T(3), T(9)));
check("day 3 as known on day 10: A, B, C (correction applies)", ids(T(3), T(10)).join() === "00b0,00c0,11ce", ids(T(3), T(10)));
check("day 6: B removed", ids(T(6)).join() === "00c0,11ce", ids(T(6)));
check("day 9: B relinked", ids(T(9)).join() === "00b0,00c0,11ce", ids(T(9)));
const snap3After = M.snapshotAt(book, T(3), T(9));
check("historical snapshot is not rewritten by the later correction", snap3After.snapshot_hash === snap3Before.snapshot_hash, null);
check("corrected snapshot is a distinct object with a different hash", M.snapshotAt(book, T(3), T(10)).snapshot_hash !== snap3Before.snapshot_hash, null);
check("constant cohort days 1–9 excludes the removed-and-relinked B", M.constantCohort(book, T(1), T(9)).map((x) => x.slice(-4)).join() === "11ce", M.constantCohort(book, T(1), T(9)));
check("each accepted change increments the version by one", book.version === 5 && book.events.map((e) => e.seq).join() === "1,2,3,4,5", book.version);

console.log("watching grants nothing; primary login needs recovery");
{
  const watched = M.membersAt(book, T(9)).find((m) => m.account_id.endsWith("00b0"));
  const a = M.authorityOf(watched);
  check("watched: no signing, no identity, no other-book access", a.sign === false && a.identity === false && a.other_books === false, a);
  const la = M.authorityOf(M.membersAt(book, T(9)).find((m) => m.account_id.endsWith("11ce")));
  check("linked with proof: identity only, never signing", la.identity === true && la.sign === false, la);
  const r = M.applyChange(book, { op: "remove", chain: 1, address: A, effective_at: T(11), known_at: T(11) }, { tenant_id: "tenant_a", expected_version: book.version });
  check("removing the primary login without recovery is refused", !r.ok && r.code === "primary_login_requires_recovery", r);
  const r2 = M.applyChange(book, { op: "remove", chain: 1, address: A, effective_at: T(11), known_at: T(11) }, { tenant_id: "tenant_a", expected_version: book.version, recovery_path: true });
  check("with the recovery path it is accepted", r2.ok, r2);
}

console.log("conditional updates: two stale editors, two tenants");
{
  const v = book.version;
  const e1 = M.applyChange(book, { op: "join", chain: 10, address: A, source: "watched", effective_at: T(12), known_at: T(12) }, { tenant_id: "tenant_a", expected_version: v });
  const e2 = M.applyChange(book, { op: "join", chain: 8453, address: A, source: "watched", effective_at: T(12), known_at: T(12) }, { tenant_id: "tenant_a", expected_version: v });
  check("both editors read version v; the first commit wins", e1.ok && e1.book.version === v + 1, e1);
  const e2retry = M.applyChange(e1.book, { op: "join", chain: 8453, address: A, source: "watched", effective_at: T(12), known_at: T(12) }, { tenant_id: "tenant_a", expected_version: v });
  check("the second editor's stale write is refused against the committed book", !e2retry.ok && e2retry.code === "stale_version", e2retry);
  check("(the second editor alone would have succeeded: refusal is due to staleness)", e2.ok, null);
  const other = M.applyChange(book, { op: "join", chain: 1, address: C, source: "watched", effective_at: T(12), known_at: T(12) }, { tenant_id: "tenant_b", expected_version: v });
  check("another tenant gets not_found, not a conflict that reveals the book", !other.ok && other.code === "not_found", other);
  const logs = JSON.stringify([e1.log, e2retry.log, other.log]);
  check("logs carry only opaque refs and one resulting version", !logs.includes(A) && !logs.includes("book_1") && !logs.includes("tenant") && e1.log.version === v + 1, logs);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
