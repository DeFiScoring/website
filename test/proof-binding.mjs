// Proof of control bound to account, network, purpose and membership
// generation (#846). Fabricated vectors; no signing, no network.
import * as M from "../worker/lib/portfolio-membership.js";
import { issueChallenge, completeProof, proofStatus, createChallengeStore } from "../worker/lib/proof-binding.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); } };
const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const T0 = Date.parse("2026-12-16T00:00:00Z");
let n = 0;
const random = () => `r${++n}`;
const join = (book, address, source, at, extra = {}) => M.applyChange(book, { op: "join", chain: 1, address, source, effective_at: at, known_at: at, ...extra }, { tenant_id: book.tenant_id, expected_version: book.version }).book;

let book = join(M.emptyBook("bk_1", "t_1"), A, "watched", T0);
book = join(book, B, "watched", T0);
const other = join(M.emptyBook("bk_2", "t_1"), A, "watched", T0);
const ctx = { tenant_id: "t_1", book, network: "eip155:1", address: A, purpose: "monitor", kind: "eoa" };
const completionFor = (c, over = {}) => ({ tenant_id: c.tenant_id, book_id: c.book_id, account_id: c.account_id, network: c.network, purpose: c.purpose, kind: c.kind, generation: c.generation, signature_ok: true, ...over });

console.log("one use: eight racing completions");
{
  const store = createChallengeStore();
  const { challenge: c } = issueChallenge(store, ctx, { now: T0, random });
  const results = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() => completeProof(store, c.challenge_id, completionFor(c), { now: T0 + 1000, book }))));
  check("exactly one of eight matching completions consumes the challenge", results.filter((r) => r.verified).length === 1 && results.filter((r) => r.reason === "already_used").length === 7, results.map((r) => r.reason || "ok"));
}

console.log("every bound field must match");
for (const [field, value] of [["tenant_id", "t_2"], ["book_id", "bk_2"], ["account_id", "eip155:1:" + B], ["network", "eip155:10"], ["purpose", "report"], ["generation", 99], ["kind", "contract"]]) {
  const store = createChallengeStore();
  const { challenge: c } = issueChallenge(store, ctx, { now: T0, random });
  const r = completeProof(store, c.challenge_id, completionFor(c, { [field]: value }), { now: T0 + 1000, book });
  check(`a mismatched ${field} is refused and leaves the challenge unused`, !r.ok && r.reason === "mismatch:" + field && !store.get(c.challenge_id).consumed, r);
}
{
  const store = createChallengeStore();
  const { challenge: c } = issueChallenge(store, ctx, { now: T0, random });
  const r = completeProof(store, c.challenge_id, completionFor(c), { now: c.expires_at, book });
  check("a completion at or after the expiry is refused (expired)", !r.ok && r.reason === "expired", r);
}

console.log("residual check 18: a binding change invalidates pending challenges and issued proofs");
{
  const store = createChallengeStore();
  const { challenge: c } = issueChallenge(store, ctx, { now: T0, random });
  const relinked = M.applyChange(book, { op: "relink", chain: 1, address: A, source: "linked", effective_at: T0 + 10, known_at: T0 + 10 }, { tenant_id: "t_1", expected_version: book.version }).book;
  const r = completeProof(store, c.challenge_id, completionFor(c), { now: T0 + 1000, book: relinked });
  check("check 18: relinking the account after the challenge was issued refuses the completion (membership_changed)", !r.ok && r.reason === "membership_changed", r);
  const store2 = createChallengeStore();
  const { challenge: c2 } = issueChallenge(store2, ctx, { now: T0, random });
  const ok = completeProof(store2, c2.challenge_id, completionFor(c2), { now: T0 + 1000, book });
  check("check 18: a matching completion yields a proof bound to the account's generation", ok.verified && ok.proof.generation === M.generationOf(book, "eip155:1:" + A) && ok.proof.policy === "proof-binding/1", ok);
  check("check 18: the proof is valid while nothing about the account changes", proofStatus(ok.proof, { now: T0 + 2000, book }).valid);
  const bJoin = join(book, "0x" + "c3".repeat(20), "watched", T0 + 20);
  check("check 18: a change to another account in the book does not invalidate it", proofStatus(ok.proof, { now: T0 + 2000, book: bJoin }).valid);
  const withdrawn = M.applyChange(book, { op: "remove", chain: 1, address: A, effective_at: T0 + 30, known_at: T0 + 30 }, { tenant_id: "t_1", expected_version: book.version }).book;
  check("check 18: withdrawing the account invalidates the issued proof (membership_changed)", proofStatus(ok.proof, { now: T0 + 2000, book: withdrawn }).reason === "membership_changed");
  check("check 18: relinking invalidates it too", proofStatus(ok.proof, { now: T0 + 2000, book: relinked }).reason === "membership_changed");
  check("check 18: the proof expires at its expiry instant", !proofStatus(ok.proof, { now: ok.proof.expires_at, book }).valid && proofStatus(ok.proof, { now: ok.proof.expires_at, book }).reason === "expired");
  check("check 18: the proof is not valid for another book, even of the same tenant and account", proofStatus(ok.proof, { now: T0 + 2000, book: other }).reason === "other_book");
  const store3 = createChallengeStore();
  const { challenge: p1 } = issueChallenge(store3, ctx, { now: T0, random });
  const { challenge: p2 } = issueChallenge(store3, { ...ctx, book: other }, { now: T0, random });
  const killed = store3.invalidateAccount("t_1", "bk_1", "eip155:1:" + A, "withdrawn");
  check("check 18: withdrawal invalidates pending requests for that book only; an independent book's request stays open",
    killed === 1 && completeProof(store3, p1.challenge_id, completionFor(p1), { now: T0 + 1, book }).reason === "invalidated:withdrawn" &&
    completeProof(store3, p2.challenge_id, completionFor(p2), { now: T0 + 1, book: other }).verified, null);
}

console.log("account kinds and networks");
{
  const s = createChallengeStore();
  check("no network → refused, never defaulted to mainnet", issueChallenge(s, { ...ctx, network: undefined }, { now: T0, random }).reason === "network_required" && issueChallenge(s, { ...ctx, network: "mainnet" }, { now: T0, random }).reason === "network_required");
  check("a network that disagrees with the account id is refused", issueChallenge(s, { ...ctx, network: "eip155:10", account_id: "eip155:1:" + A, address: undefined }, { now: T0, random }).reason === "network_required");
  const cf = issueChallenge(s, { ...ctx, kind: "counterfactual" }, { now: T0, random }).challenge;
  check("a counterfactual account stays unverified with a reason", completeProof(s, cf.challenge_id, completionFor(cf), { now: T0 + 1, book }).reason === "counterfactual_unsupported");
  const ct = issueChallenge(s, { ...ctx, kind: "contract" }, { now: T0, random }).challenge;
  check("a contract account without an admitted state read stays unverified (state_read_required)", completeProof(s, ct.challenge_id, completionFor(ct), { now: T0 + 1, book }).reason === "state_read_required");
  const ct2 = issueChallenge(s, { ...ctx, kind: "contract" }, { now: T0, random }).challenge;
  check("a state read from another network is not accepted", completeProof(s, ct2.challenge_id, completionFor(ct2, { state_read: { network: "eip155:10", admitted: true, supports_proof: true, block: 5 } }), { now: T0 + 1, book }).reason === "state_read_wrong_network");
  const ct3 = issueChallenge(s, { ...ctx, kind: "contract" }, { now: T0, random }).challenge;
  const good = completeProof(s, ct3.challenge_id, completionFor(ct3, { state_read: { network: "eip155:1", admitted: true, supports_proof: true, block: 1234, code_hash: "0xabc" } }), { now: T0 + 1, book });
  check("an admitted exact-chain state read verifies a contract and records the policy and effective block", good.verified && good.proof.effective_block === 1234 && good.proof.policy === "proof-binding/1", good);
  check("a changed contract implementation invalidates the proof", proofStatus(good.proof, { now: T0 + 2, book, code_hash: "0xdef" }).reason === "implementation_changed");
  check("a proof grants identity only: no signing, transfer, beneficial owner or AI spend",
    JSON.stringify(proofStatus(good.proof, { now: T0 + 2, book }).grants) === JSON.stringify({ identity: true, sign: false, transfer: false, beneficial_owner: false, ai_spend: false }));
  const bad = issueChallenge(s, ctx, { now: T0, random }).challenge;
  const sig = completeProof(s, bad.challenge_id, completionFor(bad, { signature_ok: false }), { now: T0 + 1, book });
  check("a bad signature spends the challenge and verifies nothing", sig.ok && !sig.verified && sig.reason === "signature_invalid" && completeProof(s, bad.challenge_id, completionFor(bad), { now: T0 + 2, book }).reason === "already_used");
}

console.log("check 48: wallet-link revocation survives a restore");
{
  const AID = "eip155:1:" + A;
  const store = createChallengeStore();
  const { challenge: c } = issueChallenge(store, ctx, { now: T0, random });
  const ok = completeProof(store, c.challenge_id, completionFor(c), { now: T0 + 1000, book });
  const backup = book; // taken before the link was revoked
  const live = M.applyChange(book, { op: "remove", account_id: AID, effective_at: T0 + 5000, known_at: T0 + 5000 }, { tenant_id: "t_1", expected_version: book.version }).book;
  const log = M.removalsOf(live);
  check("48: (fixture) restoring the old backup brings the revoked link and its proof back", M.membersAt(backup, T0 + 6000).some((m) => m.account_id === AID) && proofStatus(ok.proof, { now: T0 + 6000, book: backup }).valid, null);
  const r = M.reconcileAfterRestore(backup, log, { tenant_id: "t_1" });
  check("48: reconciling against the outside removal log revokes the link again", r.ok && r.applied === 1 && !M.membersAt(r.book, T0 + 6000).some((m) => m.account_id === AID), r);
  check("48: the proof bound to the restored state is invalid again", proofStatus(ok.proof, { now: T0 + 6000, book: r.book }).reason === "membership_changed", proofStatus(ok.proof, { now: T0 + 6000, book: r.book }));
  check("48: the other account is untouched and a second pass applies nothing", M.membersAt(r.book, T0 + 6000).some((m) => m.account_id === "eip155:1:" + B) && M.reconcileAfterRestore(r.book, log, { tenant_id: "t_1" }).applied === 0, null);
  check("48: the re-applied removal is attributed to the restore, not to a user", r.book.events.at(-1).op === "remove" && typeof r.book.events.at(-1).actor === "string", r.book.events.at(-1));
}

console.log("check 49: recovery stays inside the tenant");
{
  const AID = "eip155:1:" + A;
  let pb = M.applyChange(M.emptyBook("bk_p", "t_1"), { op: "join", chain: 1, address: A, source: "linked", role: "primary_login", effective_at: T0, known_at: T0 }, { tenant_id: "t_1", expected_version: 0 }).book;
  const foreign = M.reconcileAfterRestore(pb, [{ book_id: "bk_p", account_id: AID, effective_at: T0 + 1, known_at: T0 + 1 }], { tenant_id: "t_2" });
  check("49: another tenant cannot run restore reconciliation on the book (not_found, nothing applied)", !foreign.ok && foreign.code === "not_found" && !("book" in foreign), foreign);
  check("49: the recovery path cannot remove another tenant's primary login", M.applyChange(pb, { op: "remove", account_id: AID, effective_at: T0 + 1, known_at: T0 + 1 }, { tenant_id: "t_2", expected_version: pb.version, recovery_path: true }).code === "not_found", null);
  check("49: a recovery revert from another tenant is not_found", M.revertChange(pb, 1, { tenant_id: "t_2", expected_version: pb.version, effective_at: T0 + 1, known_at: T0 + 1, recovery_path: true }).code === "not_found", null);
  const mixed = M.reconcileAfterRestore(pb, [{ book_id: "bk_other", account_id: AID, effective_at: T0 + 1, known_at: T0 + 1 }], { tenant_id: "t_1" });
  check("49: removals logged for another book are ignored during recovery", mixed.ok && mixed.applied === 0 && mixed.book.version === pb.version, mixed);
  const books = new Map([["bk_p", pb], ["bk_2", other]]);
  check("49: after recovery a tenant resolves only its own books by id", M.bookForTenant(books, "t_1", "bk_p").ok && !M.bookForTenant(books, "t_2", "bk_p").ok, null);
  const store = createChallengeStore();
  const { challenge: c } = issueChallenge(store, { ...ctx, book: pb }, { now: T0, random });
  check("49: a proof challenge from one tenant cannot be completed as another", completeProof(store, c.challenge_id, completionFor(c, { tenant_id: "t_2" }), { now: T0 + 10, book: pb }).reason === "mismatch:tenant_id", null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
