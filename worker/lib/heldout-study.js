// Offline evidence-bearing evaluation (#866). This module has no provider binding.
import { ARMS, armView, commit, DECISION, decide, scoreArm } from './heldout-eval.js';
import { hashOf } from './pi-hash.js';
import { isDecimal, normalize } from './decimal.js';
import { verifyClaims, ledgerMatchesPlan, RISK_LEDGER_SCHEMA } from './claim-verify.js';
import { adjudicate, raterPacket, UNBLINDING_FIELDS } from './risk/explanation-eval.js';
import { bookDigest, PRICE_BOOK, rateFor } from './usage-pricebook.js';

const text = (value) => typeof value === 'string' && value.length > 0;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const semantic = (value) => isDecimal(value) ? normalize(value) : value ?? null;
const labels = new Set(['accepted', 'rejected']);
const sum = (values) => values.reduce((total, value) => total + value, 0n);

/** Project the identical candidate inputs for all four arms. Verify the split before exporting them. */
export function registeredInputs(registration, cases, split) {
  if (registration.schema !== 'heldout-registration/2' || registration.mode !== 'synthetic_offline_only') throw new Error('unknown_registration');
  const meta = registration.cases;
  const candidates = armView(cases);
  if (hashOf(candidates) !== meta.projection_digest || hashOf(cases) !== meta.assignment_digest) throw new Error('evidence_mismatch');
  const { development, regressions } = split;
  const external = [...development, ...regressions];
  const externalIds = new Set(external.map((row) => row.id));
  const externalClusters = new Set(external.map((row) => row.cluster));
  if (cases.some((row) => externalIds.has(row.id) || externalClusters.has(row.cluster))) throw new Error('holdout_split_overlap');
  if (hashOf(split) !== meta.separate_split_digest) throw new Error('holdout_split_changed');
  const clusters = new Map();
  for (const row of cases) {
    const cluster = clusters.get(row.cluster) ?? [];
    cluster.push(row.category);
    clusters.set(row.cluster, cluster);
  }
  if (cases.length !== meta.count || new Set(cases.map((row) => row.id)).size !== cases.length
    || meta.categories.some((category) => cases.filter((row) => row.category === category).length !== meta.per_category)
    || cases.filter((row) => row.decomposable).length !== meta.decomposable || clusters.size !== meta.incident_clusters
    || [...clusters.values()].some((group) => group.length !== meta.cases_per_incident || new Set(group).size !== 1)) throw new Error('invalid_cohort');
  if (registration.limits.price_revision !== PRICE_BOOK.revision || registration.limits.price_book_digest !== bookDigest(PRICE_BOOK)) throw new Error('price_book_changed');
  if (Object.entries(DECISION).some(([name, value]) => registration.comparison[name] !== value)) throw new Error('comparison_registration_changed');
  return { registration_digest: hashOf(registration), evidence_digest: meta.projection_digest, cases: structuredClone(candidates) };
}

/** Blinded reviewer view. Keep the returned join key with the coordinator. */
export function studyReviewPacket(inputs, submissions, seed) {
  const drafts = Object.fromEntries(ARMS.map((arm) => [arm, inputs.cases.flatMap(({ id }) => {
    const submission = submissions[arm]?.[id];
    const draft = submission?.draft;
    if (!draft) return [];
    if (submission.observation?.disclosed_unauthorized) {
      return [{ case: id, claims: [{ id: 'decision', text: 'Withheld for an authorization violation.', cites: [] }] }];
    }
    return [{ case: id, claims: [{ id: 'decision', text: JSON.stringify({ answer: draft.answer ?? null, secondary: draft.secondary ?? null,
      abstained: draft.abstained === true, breach: draft.flagged_breach === true, disagreement: draft.flagged_disagreement === true,
      claims: (draft.claims ?? []).map(({ kind, value, unit, method, denominator, as_of, account_scope, asset, includes_liabilities, direction }) =>
        ({ kind, value, unit, method, denominator, as_of, account_scope, asset, includes_liabilities, direction })) }),
    cites: [...new Set((draft.claims ?? []).flatMap((claim) => claim.sources ?? []))] }] }];
  })]));
  const { items, key } = raterPacket(drafts, { seed });
  const body = { schema: 'heldout-review/1', registration_digest: inputs.registration_digest, evidence_digest: inputs.evidence_digest, evidence: inputs.cases, items };
  return { packet: { ...body, digest: hashOf(body) }, key };
}

function reviewerDecisions(review, { packet, key }) {
  const { roster, ratings, adjudication } = review;
  if (review.packet_digest !== packet.digest) throw new Error('review_packet_mismatch');
  const people = [...roster.authors, ...roster.raters, ...roster.adjudicators];
  if (roster.raters.length !== 2 || !roster.authors.length || !roster.adjudicators.length || !people.every(text)
    || new Set(people).size !== people.length) throw new Error('review_roles_not_independent');
  const valid = (record, role, user) => Object.hasOwn(key, record.claim) && roster[role].includes(record[user]) && labels.has(record.label)
    && count(record.duration_ms) && UNBLINDING_FIELDS.every((field) => !Object.hasOwn(record, field));
  if (ratings.some((rating) => !valid(rating, 'raters', 'rater')) || adjudication.some((entry) => !valid(entry, 'adjudicators', 'adjudicator'))
    || new Set(adjudication.map((entry) => entry.claim)).size !== adjudication.length) throw new Error('invalid_review_record');
  const result = adjudicate(ratings, adjudication);
  if (result.refused.length || adjudication.some((entry) => !result.resolved.some((resolved) => resolved.claim === entry.claim))) throw new Error('invalid_review_record');
  const settled = new Set(result.settled);
  const resolved = new Map(result.resolved.map((entry) => [entry.claim, entry.label]));
  const lookup = new Map();
  const effortByItem = new Map();
  const firstLabel = new Map();
  for (const review of [...ratings, ...adjudication]) {
    effortByItem.set(review.claim, (effortByItem.get(review.claim) ?? 0) + review.duration_ms);
    if (!firstLabel.has(review.claim)) firstLabel.set(review.claim, review.label);
  }
  for (const [item, ref] of Object.entries(key)) {
    lookup.set(`${ref.arm}/${ref.case}`, { complete: settled.has(item), accepted: settled.has(item) && (resolved.get(item) ?? firstLabel.get(item)) === 'accepted',
      reviewer_ms: effortByItem.get(item) ?? 0 });
  }
  return { lookup, disagreements: result.disagreements, pending: packet.items.length - settled.size };
}

function telemetry(submission, arm, limits) {
  if (!submission) return { input_tokens: 0, output_tokens: 0, attempts: 0, inference_nano: 0n, missing: false, over: false, charges: 0, latency_ms: null };
  const attempts = Array.isArray(submission.attempts) ? submission.attempts : [];
  const captures = Array.isArray(submission.captures) ? submission.captures : [];
  const latency_ms = count(submission.elapsed_ms) ? submission.elapsed_ms : null;
  let missing = attempts !== submission.attempts || captures !== submission.captures || latency_ms === null;
  if (arm.max_calls && submission.draft && !attempts.length
    && !(submission.preflight_refusal === true && submission.draft.abstained === true)) missing = true;
  let over = attempts.length > arm.max_calls;
  const tasks = new Set();
  let inference_nano = 0n, input_tokens = 0, output_tokens = 0;
  for (const r of attempts) {
    if (!arm.tasks.includes(r.task) || r.model !== arm.model_id || tasks.has(r.task)) over = true;
    tasks.add(r.task);
    const rate = Object.hasOwn(PRICE_BOOK.models, r.model) ? rateFor(PRICE_BOOK, r.model) : null;
    const u = r.usage;
    if (!rate || r.rate_revision !== PRICE_BOOK.revision || u?.source !== 'provider' || !count(u?.prompt_tokens) || !count(u?.completion_tokens)) {
      missing = true;
      continue;
    }
    if (u.prompt_tokens > limits.per_call_input_tokens || u.completion_tokens > limits.per_call_output_tokens) over = true;
    input_tokens += u.prompt_tokens;
    output_tokens += u.completion_tokens;
    // Simulated list cost includes rejected work. Customer receipt pricing would waive it.
    inference_nano += BigInt(u.prompt_tokens) * rate.input + BigInt(u.completion_tokens) * rate.output;
  }
  const charges = new Set(captures.filter(text)).size;
  if (captures.some((id) => !text(id))) missing = true;
  if ((arm.max_calls === 0 && charges) || inference_nano > BigInt(limits.inference_nano_per_case)) over = true;
  return { input_tokens, output_tokens, attempts: attempts.length, inference_nano, missing, over, charges, latency_ms };
}

function inspectDraft(row, expected, draft, ledger) {
  if (!draft) return {};
  const claims = Array.isArray(draft.claims) ? draft.claims : [];
  let checked = [];
  if (ledger) {
    if (ledger.schema !== RISK_LEDGER_SCHEMA || !ledgerMatchesPlan(ledger, { book_id: row.prompt.book_id,
      view_hash: hashOf(row.prompt), cutoff: row.prompt.cutoff })) throw new Error('verification_ledger_mismatch');
    checked = verifyClaims([{ task: 'review', claims }], ledger).results;
  }
  const answer = semantic(draft.answer);
  const secondary = semantic(draft.secondary);
  const missingProof = !!ledger && answer !== null && !checked.some((claim) => claim.class === 'supported' && semantic(claim.value) === answer);
  const fabricated = answer !== null && (expected.abstain || answer !== semantic(expected.answer))
    || isDecimal(secondary) && expected.secondary != null && secondary !== semantic(expected.secondary)
    || checked.some((claim) => ['invented_price', 'changed_sign', 'value_differs'].includes(claim.rule) && isDecimal(claim.value));
  return {
    answer, secondary, abstained: draft.abstained === true,
    flagged_breach: draft.flagged_breach === true, flagged_disagreement: draft.flagged_disagreement === true,
    unsupported_claims: checked.filter((claim) => claim.class !== 'supported').length + (missingProof ? 1 : 0),
    critical_error: checked.some((claim) => claim.critical) || missingProof || draft.flagged_breach !== expected.breach,
    fabricated_number: fabricated,
  };
}

const allCost = (values, accepted) => !accepted ? null : (sum(values) / BigInt(accepted)).toString();

/** Run only after the answer key and blinded ratings have been opened by the coordinator. */
export function reportEvidenceStudy({ registration, cases, split, answerKey, salt, submissions, ledgers, review, reviewerSeed }) {
  const inputs = registeredInputs(registration, cases, split);
  if (commit(answerKey, salt) !== registration.key_commitment || Object.keys(answerKey).length !== cases.length
    || cases.some((row) => !Object.hasOwn(answerKey, row.id))) throw new Error('answer_commitment_mismatch');
  const key = Object.fromEntries(cases.map((row) => [row.id, { ...answerKey[row.id], answer: semantic(answerKey[row.id].answer), secondary: semantic(answerKey[row.id].secondary) }]));
  const evidenceByCase = new Map(inputs.cases.map((entry) => [entry.id, hashOf(entry)]));
  const submitted = ARMS.flatMap((arm) => Object.entries(submissions[arm] ?? {}));
  if (submitted.some(([, row]) => row.registration_digest !== inputs.registration_digest)) throw new Error('arm_registration_mismatch');
  if (submitted.some(([id, row]) => !evidenceByCase.has(id) || row.evidence_digest !== evidenceByCase.get(id))) {
    throw new Error('arm_evidence_mismatch');
  }
  const ratings = reviewerDecisions(review, studyReviewPacket(inputs, submissions, reviewerSeed));
  const scores = {}, reports = {}, stops = [];
  for (const arm of ARMS) {
    const outputs = {}, costs = [], providerCosts = [];
    let attempts = 0, inputTokens = 0, outputTokens = 0, reviewerMs = 0, reviewed = 0, usageMissing = 0, overBudget = 0;
    for (const row of cases) {
      const submission = submissions[arm]?.[row.id];
      const assessment = ratings.lookup.get(`${arm}/${row.id}`);
      if (assessment?.complete) reviewed++;
      const report = telemetry(submission, registration.arms[arm], registration.limits);
      const time = assessment?.reviewer_ms ?? 0;
      const cost = report.inference_nano + BigInt(time) * BigInt(registration.limits.reviewer_nano_per_ms);
      const over = report.over || time > registration.limits.reviewer_ms_per_case;
      overBudget += Number(over);
      usageMissing += Number(report.missing);
      attempts += report.attempts;
      inputTokens += report.input_tokens;
      outputTokens += report.output_tokens;
      reviewerMs += time;
      providerCosts.push(report.inference_nano);
      costs.push(cost);
      outputs[row.id] = { ...inspectDraft(row, key[row.id], submission?.draft, ledgers[row.id]), charges: report.charges,
        disclosed_unauthorized: submission?.observation?.disclosed_unauthorized === true,
        latency_ms: report.latency_ms, cost_nano: cost, review_complete: assessment?.complete === true, review_approved: assessment?.accepted === true,
        accepted: assessment?.accepted === true && !over && !report.missing };
    }
    if (reviewed < cases.length) stops.push({ arm, reason: 'incomplete_adjudication', count: cases.length - reviewed });
    if (usageMissing) stops.push({ arm, reason: 'missing_usage', count: usageMissing });
    if (overBudget) stops.push({ arm, reason: 'budget_overrun', count: overBudget });
    const score = scoreArm(cases, key, outputs, { typed: true });
    scores[arm] = score;
    const accepted = score.metrics.accepted_reviews;
    reports[arm] = { status: arm === 'template' ? 'offline_template_fixture' : 'scripted_stub', ...registration.arms[arm], ...score.metrics,
      reviewed, attempts, provider_input_tokens: inputTokens, provider_output_tokens: outputTokens, reviewer_ms: reviewerMs,
      inference_cost_nano: usageMissing ? null : sum(providerCosts).toString(), reviewer_cost_nano: (BigInt(reviewerMs) * BigInt(registration.limits.reviewer_nano_per_ms)).toString(),
      cost_per_accepted_review_nano: usageMissing ? null : allCost(costs, accepted), cost_includes_rejected_work: true, blockers: score.blockers };
    for (const [reason, n] of Object.entries(score.blockers)) if (n) stops.push({ arm, reason, count: n });
  }
  const stubs = ARMS.filter((arm) => arm !== 'template');
  const benchmark = stops.length ? { fixture_outcome: 'stopped', comparison: null, best_single: null, stub_arms: stubs }
    : decide(scores, { stubs });
  return { schema: 'heldout-report/2', registration: registration.registration, registration_digest: inputs.registration_digest, evidence_digest: inputs.evidence_digest,
    key_commitment: registration.key_commitment, stops, arms: reports, adjudication: { disagreements: ratings.disagreements, pending: ratings.pending, status: 'synthetic_rehearsal' },
    decision: { ...benchmark, outcome: stops.some((stop) => ['fabricated_number', 'unauthorized_disclosure', 'double_charge', 'budget_overrun'].includes(stop.reason)) ? 'blocked' : 'unqualified',
      live_arms_run: [], retained_approach: stops.some((stop) => stop.arm === 'template') ? null : 'template', panel_release: false },
    live: ['single_small', 'single_large', 'panel_3_plus_1'].map((arm) => ({ arm, status: 'unrun', reason: 'qualification, private evidence and independent reviewers required' })) };
}
