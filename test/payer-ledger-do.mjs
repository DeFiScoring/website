// #858 true concurrent reservations against one SQLite-backed Durable Object in
// a local workerd (Miniflare). Nothing is deployed and no AI binding exists.
// A deliberately racy control object shows the harness can detect a race.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { payerLedgerClient } from "../worker/lib/payer-ledger-client.js";
import { recurringDigest } from "../worker/lib/price-acceptance.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const dir = mkdtempSync(path.join(tmpdir(), "ledger-do-"));
const out = path.join(dir, "worker.js");
await build({ entryPoints: [new URL("./fixtures/usage-do/entry.js", import.meta.url).pathname], bundle: true, format: "esm", outfile: out, platform: "neutral", logLevel: "silent" });
const persist = path.join(dir, "do-state");
const NOW = Date.parse("2026-12-15T12:00:00Z");
const JAN = Date.parse("2027-01-01T00:00:00Z");
const M = 1_000_000n;
const authority = { period: "2026-12", policy_version: "pol-1", tariff_revision: "t1", caps: { payer: 100e6, members: { m1: 100e6, m2: 100e6 }, books: { b1: 100e6 } },
  memberships: { b1: { version: 1, members: ["m1", "m2"] } } };
const authorities = Object.fromEntries(["payer-fixture", "payer-two", "payer-idem", "payer-roll", "payer-exp", "payer-permission", "payer-revoked", "payer-live", "payer-workflow", "payer-auth", "payer-none", "payer-lapse"].map((payer) => [payer, authority]));
const reviewRules = { enabled: true, book_version: "book-4", billing_evidence_ok: true, rate_revision: "synthetic-2026-12-15", data_categories: ["positions", "flows"] };
const recurringAuthority = (rules = reviewRules, members = ["m1", "m2"]) => ({ ...authority, memberships: { b1: { version: 1, members, recurring_review: rules } } });
for (const payer of ["payer-scheduled", "payer-review-price", "payer-review-revoked", "payer-review-stopped", "payer-review-optout", "payer-review-waiting", "payer-review-lapse"]) authorities[payer] = recurringAuthority();
const reviewTerms = (payer_id, changes = {}) => ({ payer_id, consent_id: "weekly", version: 1, book_id: "b1", book_version: "book-4",
  models: ["@cf/openai/gpt-oss-20b"], data_categories: ["positions"], rate_revision: reviewRules.rate_revision,
  max_per_run_nano: "22950000", period_ceiling_nano: "50000000", weekday: "mon", local_time: "08:00", timezone: "Europe/Zurich", end_date: "2027-03-31", ...changes });
authorities["payer-nested"] = { ...authority, invoice_capacity_nano: 40e6, caps: { ...authority.caps, members: { m1: 12e6, m2: 40e6 }, books: { b1: 36e6, b2: 40e6 } },
  memberships: { ...authority.memberships, b2: { version: 1, members: ["m1", "m2"] } } };
const start = (config = authorities) => new Miniflare({ ...convertV4MiniflareOptions({ modules: true, modulesRoot: dir, scriptPath: out, compatibilityDate: "2026-01-01",
  durableObjects: { PAYER_LEDGER: { className: "PayerLedgerDO", useSQLite: true }, RACY: { className: "RacyLedgerDO" } },
  bindings: { PAYER_LEDGER_AUTHORITIES: config } }), cf: false, resourcePersistencePath: persist });
const enc = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? { $n: x.toString() } : x));
const scope0 = (o = {}) => ({ member_id: "m1", book_id: "b1", tariff_revision: "t1", rate_revision: "synthetic-2026-12-15", max_nano: 10n * M, plan_hash: "p",
  policy_version: "pol-1", membership_version: 1, quote_expires_at: NOW + 600_000, period: "2026-12", ...o });
const scope = (o = {}) => accepted(scope0(o));
// Explicit price acceptance (price-acceptance.js): fixtures accept exactly the scope they reserve,
// unless a test passes its own `acceptance` (null for none).
const accepted = (s) => ("acceptance" in s ? s : { ...s, acceptance: { kind: "quote", ref: "fixture-quote", member_id: s.member_id, book_id: s.book_id,
  max_nano: String(s.max_nano), rate_revision: s.rate_revision, tariff_revision: s.tariff_revision, accepted_at: 0, expires_at: Number.MAX_SAFE_INTEGER } });


let mf = start();
try {
  const send = async (op, args, payer = "payer-fixture", extra = {}) => (await mf.dispatchFetch(`http://ledger.invalid/?payer=${payer}`, { method: "POST", body: enc({ op, args, ...extra }) })).json();
  // A reservation asks for its decision first, as the coordinator does. A test that names its own reference keeps it.
  const call = async (op, args, payer, extra) => {
    if (op !== "reserve" || "entitlement_ref" in args.scope) return send(op, args, payer, extra);
    const { entitlement_ref } = await send("hosted_entitlement", { scope: args.scope }, payer);
    return send(op, { ...args, scope: { ...args.scope, entitlement_ref } }, payer, extra);
  };
  const hosted = (o = {}) => ({ member_id: "m1", book_id: "b1", account_kind: "pro", policy_version: "pol-1", flag: true, hosted_opt_in: true, plan_ends_at: null, version: 1, ...o });
  for (const payer of Object.keys(authorities)) {
    if (payer === "payer-none") continue;
    for (const member_id of ["m1", "m2"]) for (const book_id of ["b1", "b2"]) await send("set_hosted_authority", hosted({ member_id, book_id }), payer);
  }
  const argumentsFor = (key, sc = scope()) => ({ key, scope: sc, now: NOW });

  console.log("true concurrent reserves (one object, many in-flight requests)");
  const t0 = Date.now();
  const res = await Promise.all(Array.from({ length: 40 }, (_, i) => call("reserve", { key: "k" + i, scope: scope({ member_id: i % 2 ? "m1" : "m2" }), now: NOW })));
  const okN = res.filter((r) => r.ok).length;
  check("40 concurrent 10M reserves against a 100M payer cap: exactly 10 succeed", okN === 10 && res.filter((r) => r.code === "over_payer_cap").length === 30, { okN, codes: [...new Set(res.map((r) => r.code))] });
  const st = await call("state", {});
  check("committed total equals the cap, never above", st.committed && BigInt(st.committed.$n) === 100n * M, st);
  check("journal reconciles after the burst", st.reconcile.ok, st.reconcile);

  const two = await Promise.all([call("reserve", { key: "a", scope: scope({ max_nano: 60n * M }), now: NOW }, "payer-two"), call("reserve", { key: "b", scope: scope({ max_nano: 60n * M }), now: NOW }, "payer-two")]);
  check("two competing runs over the combined limit: only one reserves", two.filter((r) => r.ok).length === 1, two);

  const same = await Promise.all(Array.from({ length: 20 }, () => call("reserve", { key: "same", scope: scope({ max_nano: 5n * M }), now: NOW }, "payer-idem")));
  check("20 concurrent requests with one idempotency key: one job, the rest are replays", same.every((r) => r.ok) && new Set(same.map((r) => r.job.job_id)).size === 1 && same.filter((r) => r.replay).length === 19, same.slice(0, 3));
  const conflict = await call("reserve", { key: "same", scope: scope({ max_nano: 6n * M }), now: NOW }, "payer-idem");
  check("same key with a changed maximum conflicts", conflict.code === "idempotency_conflict", conflict);
  for (const change of [{ tariff_revision: "t2" }, { rate_revision: "other" }, { membership_version: 2 }, { period: "2027-01" }]) {
    const changed = await call("reserve", argumentsFor("same", scope({ max_nano: 5n * M, ...change })), "payer-idem");
    check(`same key with changed ${Object.keys(change)[0]} conflicts`, changed.code === "idempotency_conflict", changed);
  }

  console.log("hosted entitlement: decided in the object, bound to the hold (#1020)");
  const decide = (s = scope0(), payer = "payer-auth") => send("hosted_entitlement", { scope: s }, payer);
  const none = await decide(scope0(), "payer-none");
  const bare = await send("reserve", argumentsFor("bare"), "payer-auth");
  const claimed = await send("reserve", argumentsFor("claimed", scope({ permission: true, account_kind: "pro", hosted_opt_in: true, flag: true })), "payer-none");
  check("no record means no decision, and a caller cannot supply one", none.code === "authority_unavailable" && claimed.code === "entitlement_required" && bare.code === "entitlement_required", { none, bare, claimed });
  const auth = await decide();
  const beforeHold = await send("state", {}, "payer-auth");
  check("asking for a decision places no hold", auth.ok && beforeHold.jobs === 0 && beforeHold.committed.$n === "0", { auth, beforeHold });
  const decided = scope({ entitlement_ref: auth.entitlement_ref });
  const otherPlan = await send("reserve", argumentsFor("other-plan", scope({ entitlement_ref: auth.entitlement_ref, plan_hash: "p2" })), "payer-auth");
  const otherMember = await send("reserve", argumentsFor("other-member", scope({ entitlement_ref: auth.entitlement_ref, member_id: "m2" })), "payer-auth");
  const otherPayer = await send("reserve", argumentsFor("other-payer", decided), "payer-two");
  check("a decision covers one payer, member and plan", [otherPlan, otherMember, otherPayer].every((r) => r.code === "stale_entitlement"), { otherPlan, otherMember, otherPayer });
  const held = await send("reserve", argumentsFor("started", decided), "payer-auth");
  const waiting = await send("reserve", argumentsFor("waiting", decided), "payer-auth");
  for (const key of ["started", "waiting"]) await send("allocate", { key, tasks: [{ task: "a", max_nano: 10n * M }] }, "payer-auth");
  await send("dispatch", { key: "started", now: NOW }, "payer-auth");
  const optOut = hosted({ hosted_opt_in: false, version: 2 });
  const update = await send("set_hosted_authority", optOut, "payer-auth");
  const replayed = await send("set_hosted_authority", optOut, "payer-auth");
  const stale = await send("set_hosted_authority", hosted(), "payer-auth");
  const malformed = await Promise.all([{ version: -1 }, { version: 1.5 }, { flag: "true" }, { hosted_opt_in: 1 }, { member_id: "" }, { account_kind: null }, { plan_ends_at: undefined }, { plan_ends_at: "2027-01-01" }, { plan_ends_at: -1 }].map((o) => send("set_hosted_authority", hosted({ version: 9, ...o }), "payer-auth")));
  check("the record only moves forward, and a malformed one is refused", update.ok && replayed.replay === true && stale.code === "stale_hosted_authority" && malformed.every((r) => r.code === "invalid_hosted_authority"), { update, replayed, stale, malformed });
  const noStart = await send("dispatch", { key: "waiting", now: NOW }, "payer-auth");
  const noNew = await send("reserve", argumentsFor("late", decided), "payer-auth");
  const noReplay = await send("reserve", argumentsFor("waiting", decided), "payer-auth");
  check("an opt-out stops a waiting run, its replay and any new hold", held.ok && waiting.ok && [noStart, noNew, noReplay].every((r) => r.code === "separate_opt_in_required"), { noStart, noNew, noReplay });
  const startedReplay = await send("reserve", argumentsFor("started", decided), "payer-auth");
  const settledAfter = await send("settle", { key: "started", priced: { nano: 0n, accepted_digest: null, delivered: false, callback_id: "cb-started", rate_revision: "synthetic-2026-12-15" }, now: NOW }, "payer-auth");
  check("work that already started can still be closed, so its hold is released", startedReplay.replay === true && settledAfter.ok && settledAfter.released_nano.$n === "10000000", { startedReplay, settledAfter });
  const kinds = {};
  for (const [i, [account_kind, flag]] of [["expired", true], ["restricted", true], ["constructor", true], ["plus", false]].entries()) {
    await send("set_hosted_authority", hosted({ account_kind, flag, version: 3 + i }), "payer-auth");
    kinds[account_kind] = (await send("reserve", argumentsFor("kind-" + i, decided), "payer-auth")).code;
  }
  check("an expired, restricted, unknown or switched-off account gets no hold", kinds.expired === "not_entitled" && kinds.restricted === "not_entitled" && kinds.constructor === "unknown_account" && kinds.plus === "not_offered_before_flag", kinds);

  const noAuthority = await call("reserve", argumentsFor("absent"), "payer-absent", { init: { ...authority, payer_id: "payer-absent" } });
  check("request-provided caps never substitute for unavailable authority", noAuthority.code === "authority_unavailable", noAuthority);
  const forgedMembership = await call("reserve", argumentsFor("forged", scope({ membership_version: 2, current_membership_version: 2 })), "payer-exp");
  check("the object checks the authoritative membership version", forgedMembership.code === "stale_membership", forgedMembership);
  for (const [change, code] of [[{ quote_expires_at: NOW }, "quote_expired"], [{ policy_version: "pol-old" }, "stale_policy"], [{ tariff_revision: "t2" }, "stale_tariff"]]) {
    const denied = await call("reserve", argumentsFor(code, scope(change)), "payer-exp");
    check(`new reservation enforces ${code}`, denied.code === code, denied);
  }
  const nested = (key, change) => call("reserve", argumentsFor(key, scope(change)), "payer-nested");
  const member = await nested("member", { max_nano: 13n * M });
  const book = await nested("book", { member_id: "m2", max_nano: 37n * M });
  const accepted = await nested("open", { max_nano: 10n * M });
  const invoice = await nested("invoice", { member_id: "m2", book_id: "b2", max_nano: 31n * M });
  check("member, book and invoice capacity are independent nested caps", member.code === "over_member_cap" && book.code === "over_book_cap" && accepted.ok && invoice.code === "over_invoice_cap", { member, book, invoice });

  // Ten of the 40 racing reserves win, and which ones is not fixed: use one that did.
  const won = res.findIndex((r) => r.ok);
  const okAlloc = won >= 0 ? "k" + won : null;
  const alloc = await call("allocate", { key: okAlloc, tasks: [{ task: "a", max_nano: 6n * M }, { task: "b", max_nano: 5n * M }] });
  check("allocations above the signed maximum are refused in the object", alloc.code === "allocations_exceed_maximum", alloc);
  await call("allocate", { key: okAlloc, tasks: [{ task: "a", max_nano: 10n * M }] });
  const early = await call("dispatch", { key: "no-hold", now: NOW });
  check("dispatch cannot claim work without a persisted hold", early.code === "no_reservation", early);
  const disp = await Promise.all(Array.from({ length: 10 }, () => call("dispatch", { key: okAlloc, now: NOW })));
  check("10 concurrent dispatches of one job: exactly one starts inference", disp.filter((d) => d.ok).length === 1, disp.map((d) => d.code || "ok"));
  const namespace = await mf.getDurableObjectNamespace("PAYER_LEDGER");
  const client = payerLedgerClient(namespace, "payer-live");
  const viaDecision = await client.hostedEntitlement(scope0());
  const viaClient = await client.reserve(argumentsFor("client", scope({ entitlement_ref: viaDecision.entitlement_ref })));
  check("the internal client returns the signed maximum from the SQLite reservation", viaClient.ok && viaClient.job.max_nano === 10n * M, viaClient.job?.state);
  await client.allocate("client", [{ task: "mock", max_nano: 10n * M }]);
  const expired = await client.dispatch("client", NOW + 600_000);
  check("a reserved quote remains bounded by expiry at dispatch", expired.code === "quote_expired", expired);
  const workflow_id = `analysis-${"a".repeat(64)}`;
  const workflow = (op, args = {}) => call(op, { key: "workflow", workflow_id, now: NOW, ...args }, "payer-workflow");
  await workflow("reserve", { scope: scope() });
  await workflow("allocate", { tasks: [{ task: "portfolio", max_nano: 10n * M }] });
  const started = await workflow("dispatch");
  const claims = await Promise.all(Array.from({ length: 10 }, () => workflow("claim_attempt", { task: "portfolio" })));
  check("the workflow can claim each allocated task only once across concurrent requests", started.ok
    && claims.filter((claim) => claim.ok && claim.request_id === `${started.job_id}:portfolio`).length === 1
    && claims.filter((claim) => claim.code === "attempt_already_claimed").length === 9, claims);
  check("a task outside the authorized allocation cannot claim inference", (await workflow("claim_attempt", { task: "editor" })).code === "task_not_allocated", null);
  const premature = await workflow("settle", { priced: { nano: 0, delivered: false, rate_revision: scope().rate_revision, callback_id: "fixture-workflow-settle" } });
  check("an outstanding task claim keeps the hold open even after a request to settle without delivery", premature.code === "reconciliation_required"
    && premature.pending_tasks.join() === "portfolio", premature);
  const trusted = ["payer-permission", "payer-roll", "payer-revoked"];
  for (const payer of trusted) {
    await call("reserve", argumentsFor("dec"), payer);
    await call("allocate", { key: "dec", tasks: [{ task: "mock", max_nano: 10n * M }] }, payer);
  }
  await call("dispatch", { key: "dec", now: NOW }, "payer-roll");
  await call("dispatch", { key: "dec", now: NOW }, "payer-revoked");

  const confirm = (payer, c = reviewTerms(payer), extra = {}) => call("recurring", { key: "weekly", action: "confirm", consent: c, member_id: "m1",
    confirmed: true, shown_digest: recurringDigest(c), now: Date.parse("2026-12-05T07:00:00Z"), ...extra }, payer);
  const review = (payer, action, now) => call("recurring", { key: "weekly", action, now, member_id: "m1" }, payer);
  const [firstWeek, secondWeek, thirdWeek] = ["07", "14", "21"].map((day) => Date.parse(`2026-12-${day}T07:30:00Z`));
  const mismatched = await confirm("payer-scheduled", reviewTerms("payer-scheduled"), { shown_digest: "obsolete" });
  check("recurring consent rejects a digest that differs from the shown scope", mismatched.code === "consent_changed_since_shown", mismatched);
  for (const payer of ["payer-scheduled", "payer-review-price", "payer-review-revoked"]) await confirm(payer);
  const batch = await Promise.all(Array.from({ length: 15 }, () => review("payer-scheduled", "tick", firstWeek)));
  check("15 simultaneous clock deliveries reserve one recurring run and one unissued draft", batch.filter((r) => r.result?.action === "reserved").length === 1 && batch.every((r) => r.drafts.length === 1 && !r.drafts[0].issued && !r.drafts[0].sent), batch[0]);
  const second = await review("payer-scheduled", "tick", secondWeek);
  const depleted = await review("payer-scheduled", "tick", thirdWeek);
  const deniedRun = await review("payer-review-revoked", "tick", firstWeek);
  check("a separate 50M recurring ceiling holds 45.9M, skips once and previews the next month", second.result?.action === "reserved" && depleted.result?.reason === "over_ceiling_cap" && depleted.result.alerts === "continued" && depleted.notices.length === 1 && depleted.notices[0].billable === false && depleted.drafts.length === 3 && /^2027-01-04 08:00/.test(depleted.preview.next?.local), depleted);
  await call("allocate", { key: deniedRun.result.key, tasks: [{ task: "mock", max_nano: 22_950_000n }] }, "payer-review-revoked");
  // Stopped between two tasks of a dispatched weekly review.
  await confirm("payer-review-stopped");
  const running = await review("payer-review-stopped", "tick", firstWeek);
  const step = (op, args = {}) => call(op, { key: running.result.key, workflow_id: `analysis-${"c".repeat(64)}`, now: firstWeek + 1_000, ...args }, "payer-review-stopped");
  await step("allocate", { tasks: [{ task: "portfolio", max_nano: 10n * M }, { task: "source", max_nano: 10n * M }] });
  const runningStarted = await step("dispatch");
  const firstTask = await step("claim_attempt", { task: "portfolio" });
  await review("payer-review-stopped", "cancel", firstWeek + 2_000);
  const nextTask = await step("claim_attempt", { task: "source" });
  check("a weekly review canceled mid-run cannot start its next model call", runningStarted.ok && firstTask.ok && nextTask.code === "recurring_inactive", { runningStarted, firstTask, nextTask });
  // The member turns hosted AI off: a dispatched run stops, and the next weekly occurrence places no hold.
  await confirm("payer-review-optout");
  const beforeOptOut = await review("payer-review-optout", "tick", firstWeek);
  const out = (op, args = {}) => call(op, { key: beforeOptOut.result.key, workflow_id: `analysis-${"d".repeat(64)}`, now: firstWeek + 1_000, ...args }, "payer-review-optout");
  await out("allocate", { tasks: [{ task: "portfolio", max_nano: 10n * M }, { task: "source", max_nano: 10n * M }] });
  await out("dispatch");
  const claimedFirst = await out("claim_attempt", { task: "portfolio" });
  await send("set_hosted_authority", hosted({ hosted_opt_in: false, version: 2 }), "payer-review-optout");
  const claimedAfter = await out("claim_attempt", { task: "source" });
  const nextWeek = await review("payer-review-optout", "tick", secondWeek);
  const optConfirm = await confirm("payer-review-optout", reviewTerms("payer-review-optout", { version: 2 }), { now: secondWeek });
  check("turning hosted AI off stops the next model call, pauses the weekly review (#861) and blocks a new confirmation", claimedFirst.ok && claimedAfter.ok === false && claimedAfter.code === "plan_downgraded"
    && nextWeek.status === "paused" && nextWeek.runs.length === 1 && optConfirm.code === "plan_downgraded", { claimedFirst, claimedAfter, nextWeek, optConfirm });
  // The hold of a review that has not started yet is given back.
  await confirm("payer-review-waiting");
  const notStarted = await review("payer-review-waiting", "tick", firstWeek);
  await send("set_hosted_authority", hosted({ hosted_opt_in: false, version: 2 }), "payer-review-waiting");
  const paused = await review("payer-review-waiting", "tick", secondWeek);
  const optState = await call("state", {}, "payer-review-waiting");
  check("an opt-out releases the hold of a review still waiting to run", notStarted.result?.action === "reserved" && paused.status === "paused" && optState.committed.$n === "0" && optState.reconcile.ok, { notStarted, paused, optState });
  {
  // A paid period can run out with no message from the payment provider. The object reads its own clock, not the caller's.
  const ends = Date.now() + 1500;
  await send("set_hosted_authority", hosted({ plan_ends_at: ends, version: 2 }), "payer-lapse");
  const inTime = await decide(scope0(), "payer-lapse"), paid = scope({ entitlement_ref: inTime.entitlement_ref });
  const run = (op, key, args = {}) => send(op, { key, workflow_id: `analysis-${"e".repeat(64)}`, now: NOW, ...args }, "payer-lapse");
  const holds = [await run("reserve", "running", { scope: paid }), await run("reserve", "queued", { scope: paid })];
  for (const key of ["running", "queued"]) await run("allocate", key, { tasks: [{ task: "a", max_nano: 4n * M }, { task: "b", max_nano: 4n * M }] });
  const running = await run("dispatch", "running"), firstCall = await run("claim_attempt", "running", { task: "a" });
  await send("set_hosted_authority", hosted({ plan_ends_at: ends, version: 2 }), "payer-review-lapse");
  await confirm("payer-review-lapse");
  const weekInTime = await review("payer-review-lapse", "tick", firstWeek);
  await new Promise((r) => setTimeout(r, Math.max(0, ends - Date.now()) + 20));
  const lapsed = { decision: await decide(scope0(), "payer-lapse"), hold: await run("reserve", "new", { scope: paid }), start: await run("dispatch", "queued"), next: await run("claim_attempt", "running", { task: "b" }) };
  check("a paid period that runs out ends the decision, new holds, waiting runs and the next model call", inTime.ok && holds.every((h) => h.ok) && running.ok && firstCall.ok
    && [lapsed.decision, lapsed.hold, lapsed.start].every((r) => r.code === "not_entitled") && lapsed.next.ok === false && lapsed.next.reason === "not_entitled", { inTime, holds, running, firstCall, lapsed });
  const weekAfter = await review("payer-review-lapse", "tick", secondWeek), lapseState = await call("state", {}, "payer-review-lapse");
  check("and it pauses a weekly review and gives its hold back", weekInTime.result?.action === "reserved" && weekAfter.status === "paused" && lapseState.committed.$n === "0", { weekInTime, weekAfter, lapseState });
  }
  console.log(`  – burst wall time ${Date.now() - t0} ms in local workerd`);

  console.log("persistence across a runtime restart");
  await mf.dispose();
  const revokedMember = { ...authority, memberships: { b1: { version: 2, members: ["m2"] } } };
  const afterRollover = { ...authorities, "payer-roll": { ...authority, period: "2027-01" }, "payer-permission": revokedMember, "payer-revoked": revokedMember,
    "payer-review-price": recurringAuthority({ ...reviewRules, rate_revision: "synthetic-2027-01-01" }), "payer-review-revoked": recurringAuthority(reviewRules, ["m2"]) };
  delete afterRollover["payer-live"];
  mf = start(afterRollover);
  const workflowReplay = await workflow("dispatch");
  const otherWorkflow = await workflow("dispatch", { workflow_id: `analysis-${"b".repeat(64)}` });
  const attemptReplay = await workflow("claim_attempt", { task: "portfolio" });
  check("after restarting workerd only the original workflow can resume and its consumed task claim remains consumed", workflowReplay.duplicate
    && otherWorkflow.code === "already_dispatched" && attemptReplay.code === "attempt_already_claimed", { workflowReplay, otherWorkflow, attemptReplay });
  const after = await call("state", {});
  check("after restarting workerd the object restores its holds from SQLite", BigInt(after.committed.$n) === 100n * M && after.reconcile.ok, after);
  const stillOut = await send("hosted_entitlement", { scope: scope0() }, "payer-auth");
  check("the hosted record survives a restart", stillOut.code === "not_offered_before_flag", stillOut);
  const more = await call("reserve", { key: "late", scope: scope(), now: NOW });
  check("and still refuses over-cap work", more.code === "over_payer_cap", more);
  const revoked = await call("dispatch", { key: "dec", now: NOW }, "payer-permission");
  check("a membership change before dispatch invalidates the pending effect", revoked.code === "stale_membership", revoked);
  const denied = await call("reserve", argumentsFor("revoked", scope({ membership_version: 2 })), "payer-permission");
  check("a current version alone cannot authorize a revoked member", denied.code === "permission_denied", denied);
  const offline = await call("dispatch", { key: "client", now: NOW }, "payer-live");
  const offlineReserve = await call("reserve", argumentsFor("later"), "payer-live");
  check("a persisted ledger cannot approve dispatch or further reserves after authority is lost", offline.code === "authority_unavailable" && offlineReserve.code === "authority_unavailable", { offline, offlineReserve });
  const jan = { scope: scope({ period: "2027-01", max_nano: 100n * M, quote_expires_at: JAN + 600_000 }), now: JAN };
  const rollover = await call("reserve", { ...jan, key: "jan" }, "payer-roll");
  const oldKey = await call("reserve", { ...jan, key: "dec" }, "payer-roll");
  check("a current quote cannot reassign the previous month's idempotency key", oldKey.code === "idempotency_conflict", oldKey);
  const priced = { nano: 2n * M, accepted_digest: "fixture-digest", callback_id: "callback-dec", rate_revision: "synthetic-2026-12-15" };
  const repeated = await Promise.all(Array.from({ length: 10 }, () => call("settle", { key: "dec", priced, now: JAN }, "payer-roll")));
  const old = await call("state", { period: "2026-12" }, "payer-roll");
  const current = await call("state", { period: "2027-01" }, "payer-roll");
  check("month rollover isolates new capacity and preserves the earlier open hold for settlement", rollover.ok && BigInt(current.committed.$n) === 100n * M && BigInt(old.committed.$n) === 2n * M && old.reconcile.ok && current.reconcile.ok, { old, current });
  check("ten concurrent redeliveries capture only once", repeated.filter((r) => r.ok && !r.duplicate).length === 1 && repeated.filter((r) => r.duplicate).length === 9 && BigInt(old.captured.$n) === 2n * M, repeated);
  const crossPeriod = await call("settle", { key: "jan", priced, now: JAN }, "payer-roll");
  check("one callback cannot be reused on a different job across the month boundary", crossPeriod.code === "callback_conflict", crossPeriod);
  const lost = await call("settle", { key: "dec", priced, now: JAN }, "payer-revoked");
  check("permission withdrawn after dispatch prevents a capture and releases the hold", lost.ok && lost.reason === "permission lost" && lost.charged_nano.$n === "0" && lost.released_nano.$n === "10000000", lost);
  const adj = { key: "dec", adjustment_id: "adj-dec", nano: 500_000n, reason: "fixture correction", now: JAN + 1 };
  const applied = await call("adjust", adj, "payer-roll");
  const redundant = await call("adjust", adj, "payer-roll");
  const amended = await call("state", { period: "2026-12" }, "payer-roll");
  check("an adjustment is durable and replay-safe in the original billing period", applied.ok && redundant.duplicate && amended.captured.$n === "1500000" && amended.reconcile.ok, amended);
  const replayedReview = await review("payer-scheduled", "tick", thirdWeek);
  const version = reviewTerms("payer-scheduled", { version: 2, period_ceiling_nano: "70000000" });
  const widened = await confirm("payer-scheduled", version, { confirmed: false, now: thirdWeek });
  await confirm("payer-scheduled", version, { now: thirdWeek });
  const reconfirmed = await review("payer-scheduled", "tick", thirdWeek + 60_000);
  check("restart and reauthorization preserve the weekly claim and the one notice", replayedReview.runs.length === 2 && replayedReview.notices.length === 1 && widened.code === "not_confirmed" && reconfirmed.runs.length === 2 && reconfirmed.notices.length === 1, reconfirmed);
  const changedPrice = await review("payer-review-price", "tick", secondWeek);
  check("a new authoritative price revision pauses scheduled spending", changedPrice.status === "paused" && changedPrice.paused_reason === "price_changed" && changedPrice.runs.length === 0, changedPrice);
  const lostGrant = await call("dispatch", { key: deniedRun.result.key, now: firstWeek + 60_000 }, "payer-review-revoked");
  const releasedReview = await call("state", {}, "payer-review-revoked");
  check("a withdrawn grant is rechecked at dispatch and releases pending scheduled capacity", lostGrant.code === "permission_withdrawn" && releasedReview.committed.$n === "0" && releasedReview.reconcile.ok, releasedReview);

  console.log("control: a racy object (await between read and write)");
  const racy = await Promise.all(Array.from({ length: 40 }, () => mf.dispatchFetch("http://ledger.invalid/racy?payer=racy", { method: "POST", body: JSON.stringify({ max: 10, cap: 100 }) }).then((r) => r.json())));
  const racyOk = racy.filter((r) => r.ok).length;
  check(`the harness detects a race in the control (${racyOk} of 40 holds against a cap of 10)`, racyOk > 10, racyOk);
} finally {
  await mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
console.log("  – scope: one object in one local workerd process. Cross-colo routing and object migration are not exercised.");
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
