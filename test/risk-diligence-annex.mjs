// Validation S8 (#808): optional institutional diligence annex (fictional assets only).
import * as D from '../worker/lib/risk/diligence-annex.js';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)?.slice(0, 400)));
}
const base = { source: 'src:attestation-1', observed_at: '2026-11-20', effective_at: '2026-11-01', restriction: 'none', reviewer: 'rev:R1', verification: 'verified', recheck_at: '2027-02-01' };
const subjects = [
  { id: 'NAT', kind: 'native_asset' }, { id: 'rNAT', kind: 'lending_receipt' },
  { id: 'USDX', kind: 'stablecoin' }, { id: 'GOV', kind: 'governance_token' }, { id: 'TBILL', kind: 'tokenized_rwa' },
];
const facts = [
  { ...base, subject: 'NAT', attribute: 'chain', value: 'L1-A' },
  { ...base, subject: 'NAT', attribute: 'issuance_policy', value: 'fixed schedule' },
  { ...base, subject: 'rNAT', attribute: 'underlying', value: 'NAT' },
  { ...base, subject: 'rNAT', attribute: 'market', value: 'M1' },
  { ...base, subject: 'USDX', attribute: 'issuer', value: 'Issuer X (fictional)' },
  { ...base, subject: 'USDX', attribute: 'reserve_composition', value: 'bills and cash', restriction: 'restricted_raw' },
  { ...base, subject: 'USDX', attribute: 'redemption_access', value: 'unknown for non-members', verification: 'unverified' },
  { ...base, subject: 'USDX', attribute: 'transfer_restrictions', value: 'freeze function present' },
  { ...base, subject: 'USDX', attribute: 'transfer_restrictions', value: 'none', source: 'src:site' },
  { ...base, subject: 'GOV', attribute: 'issuer', value: 'Foundation G (fictional)' },
  { ...base, subject: 'GOV', attribute: 'legal_wrapper', value: 'Foundation G Ltd — enforceable, bankruptcy-remote', verification: 'unverified' },
  { ...base, subject: 'GOV', attribute: 'governance_role', value: 'votes on parameters', recheck_at: '2026-11-30' },
  { ...base, subject: 'TBILL', attribute: 'jurisdictional_interpretation', value: 'treated as a security in J1', verification: 'unverified' },
  { ...base, subject: 'TBILL', attribute: 'fx_rate', value: 'n/a' },
];
const inventory = [
  { id: 'recon-1', kind: 'deterministic_reconciliation', version: '2026.11', validation_state: 'validated', approved_use: 'position reconciliation', owner: 'owner:ops' },
  { id: 'stat-1', kind: 'statistical_model', version: 'tail/0.3', validation_state: 'under_validation', approved_use: 'internal review only', owner: 'owner:risk' },
  { id: 'ai-1', kind: 'ai_explanation', version: 'research-assistant/1', validation_state: 'unrun', approved_use: 'draft for human review', owner: 'owner:research' },
];
const annex = D.buildAnnex({ subjects, facts, inventory, as_of: '2026-12-15', revision: 1 });
const row = (s, a) => annex.sections.find((x) => x.subject === s).rows.find((r) => r.attribute === a);

check('typed attributes exist for the six asset kinds', Object.keys(D.ASSET_KINDS).length === 6);
check('a fact missing a required field is rejected', D.validateFact('stablecoin', { subject: 'USDX', attribute: 'issuer', value: 'x' }).includes('missing_reviewer'));
check('an attribute not typed for the kind is rejected', annex.rejected.some((r) => r.subject === 'TBILL' && r.errors.includes('attribute_not_typed_for_kind')));
check('native asset and its receipt: verified rows with source, dates and reviewer', row('NAT', 'chain').state === 'verified' && row('rNAT', 'underlying').value === 'NAT' && row('rNAT', 'underlying').reviewer === 'rev:R1' && row('rNAT', 'underlying').recheck_at === '2027-02-01');
check('missing records stay explicit', row('NAT', 'governance_role').state === 'missing' && row('rNAT', 'redemption_access').state === 'missing');
check('stablecoin unresolved redemption access stays unverified, not resolved', row('USDX', 'redemption_access').state === 'unverified');
check('conflicting records stay explicit', row('USDX', 'transfer_restrictions').state === 'conflicting' && row('USDX', 'transfer_restrictions').sources.length === 2);
check('a wrapper name cannot imply enforceability or bankruptcy remoteness', row('GOV', 'legal_wrapper').state === 'missing' && annex.rejected.some((r) => r.errors.includes('legal_implication_from_name')));
check('an unreviewed jurisdictional interpretation is suppressed', row('TBILL', 'jurisdictional_interpretation').reason === 'unreviewed_jurisdictional_interpretation');
check('a stale rule mapping (recheck date passed) is suppressed', row('GOV', 'governance_role').reason === 'stale_rule_mapping');
check('restricted raw material is omitted with an explicit limitation', row('USDX', 'reserve_composition').value === null && /citation only/.test(row('USDX', 'reserve_composition').limitation));
check('inventory distinguishes deterministic, statistical and AI with version, state, use and owner', annex.inventory_errors.length === 0 && new Set(annex.inventory.map((m) => m.kind)).size === 3);
check('an inventory entry without an owner is flagged', D.validateInventory([{ id: 'x', kind: 'ai_explanation', version: '1', validation_state: 'unrun', approved_use: 'draft' }])[0].error === 'missing_owner');
const pdf = D.renderPdfModel(annex), pkg = D.renderPackage(annex);
check('PDF and machine-readable package carry the same permitted annex', D.exportParity(pdf, pkg).equal);
check('neither export contains the restricted raw value', !JSON.stringify(pdf).includes('bills and cash') && !pkg.includes('bills and cash'));
const pdf2 = JSON.parse(JSON.stringify(pdf)); pdf2.pages[2].lines[0][2] = 'Issuer Y';
check('an export divergence is detected', !D.exportParity(pdf2, pkg).equal);
check('no approval badge or compliance conclusion appears', !/approved for|compliant|capital treatment|tax/i.test(pkg));
const corrected = D.buildAnnex({ subjects, facts: facts.map((f) => f.subject === 'NAT' && f.attribute === 'issuance_policy' ? { ...f, value: 'capped schedule' } : f), inventory, as_of: '2026-12-16', revision: 2, supersedes: 1 });
check('a correction is a linked version', corrected.supersedes === 1 && corrected.revision === 2);
check('a historical annex presented as current is rejected', D.present(annex, { chain: [annex, corrected], as_current: true }).reason === 'historical_annex_presented_as_current');
check('a historical annex may be shown labelled historical', D.present(annex, { chain: [annex, corrected], as_current: false }).label.startsWith('historical'));
check('external use is disabled until scope, rights, intended use and independent sign-off pass', !D.externalUse({ scope_review: 'passed', source_rights: 'passed', intended_use_review: 'passed' }).enabled && D.externalUse({ scope_review: 'passed', source_rights: 'passed', intended_use_review: 'passed', independent_signoff: 'passed' }).enabled);
const core = { id: 'rep1', as_of: '2026-12-15', subjects: subjects.map((x) => x.id), claims: [{ id: 'c1', text: 'Health factor 1.42 as of the cutoff' }] };
check('core Pro report is usable without the module', D.buildReport({ id: 'rep1', positions: 3 }).appendix === null && D.buildReport(core, { annex, entitled: false }).appendix === null && D.buildReport(core, { annex, entitled: true }).appendix.title.startsWith('Institutional'));
{
  const before = JSON.stringify(core);
  const w = D.buildReport(core, { annex, entitled: true }), wo = D.buildReport(core);
  const strip = ({ appendix, annex_status, ...r }) => JSON.stringify(r);
  check('the annex never changes the base report claims (#808 residual)', JSON.stringify(core) === before && strip(w) === strip(wo) && w.core_digest === wo.core_digest && w.annex_status === 'appended');
  const dg = (c) => D.buildReport(c).core_digest;
  const claim = (over) => ({ ...core, claims: [{ ...core.claims[0], ...over }] });
  check('core_digest changes when a nested claim value changes', dg(claim({ text: 'Health factor 1.12 as of the cutoff' })) !== dg(core));
  check('core_digest changes when a nested key is added, or a claim is added, removed or reordered',
    new Set([core, claim({ withdrawn: true }), { ...core, claims: [] }, { ...core, claims: [...core.claims, { id: 'c2' }] }, { ...core, claims: [{ id: 'c2' }, ...core.claims] }].map(dg)).size === 5);
  check('core_digest does not depend on key order at any depth',
    dg({ claims: [{ text: core.claims[0].text, id: 'c1' }], subjects: core.subjects, as_of: core.as_of, id: core.id }) === dg(core));
  check('core_digest is a SHA-256, not a copy of the report', /^sha256:[0-9a-f]{64}$/.test(dg(core)));
  check('a core holding a number JSON cannot carry is refused, not digested as null', (() => { try { dg(claim({ value: NaN })); return false; } catch (e) { return e instanceof TypeError; } })());
  check('an annex cannot overwrite a core field (#808 residual)', D.buildReport({ ...core, appendix: 'core-owned' }, { annex, entitled: true }).appendix === 'core-owned');
  check('an annex dated after the report cutoff is withheld (#808 residual)', D.buildReport({ ...core, as_of: '2026-12-10' }, { annex, entitled: true }).annex_reason === 'annex_after_report_cutoff');
  check('an annex covering a subject outside the report scope is withheld (#808 residual)', D.buildReport({ ...core, subjects: ['NAT'] }, { annex, entitled: true }).annex_reason === 'annex_subject_outside_report_scope');
}

{
  // S18-F11, F12, F13 regression checks (independent verification record 2026-12-18).
  const subj = [{ id: 'GOVX', kind: 'governance_token' }];
  const one = (over) => D.buildAnnex({ subjects: subj, facts: [{ ...base, subject: 'GOVX', attribute: 'legal_wrapper', value: 'Plain Name Ltd', ...over }], inventory: [], as_of: '2026-12-10', revision: 'a1' }).sections[0].rows.find((r) => r.attribute === 'legal_wrapper');
  check('S18-F11 names implying investor protection, accounting treatment or a cash equivalent are withheld',
    ['Investor-protected Trust', 'Off-balance-sheet vehicle', 'Cash-equivalent note'].every((v) => one({ value: v }).state === 'missing'));
  check('S18-F11 an implication inside a structured value is withheld too', one({ value: { name: 'Enforceable Claim Trust' } }).state === 'missing');
  check('S18-F11 a plain name is still shown', one({}).state === 'verified' && one({}).value === 'Plain Name Ltd');
  check('S18-F12 a null reviewer, verification or recheck date is missing, never verified',
    one({ reviewer: null }).state === 'missing' && one({ verification: null }).state === 'missing' && one({ recheck_at: null }).state === 'missing');
  check('S18-F12 an unparseable recheck date is rejected', D.validateFact('governance_token', { ...base, subject: 'GOVX', attribute: 'legal_wrapper', value: 'x', recheck_at: 'soon' }).includes('bad_date_recheck_at'));
  const inv = [{ id: 'm1', kind: 'statistical_model', version: '1', validation_state: 'validated', approved_use: 'ranking', owner: 'owner_role' }];
  const a2 = D.buildAnnex({ subjects: subj, facts: [{ ...base, subject: 'GOVX', attribute: 'legal_wrapper', value: 'Plain Name Ltd' }], inventory: inv, as_of: '2026-12-10', revision: 'a2', supersedes: 'a1' });
  const pdf = D.renderPdfModel(a2);
  check('S18-F13 the PDF model names the revision it supersedes', pdf.supersedes === 'a1');
  const tampered = { ...pdf, inventory: pdf.inventory.map((r) => [...r]) };
  tampered.inventory[0][3] = 'unvalidated';
  const par = D.exportParity(tampered, D.renderPackage(a2));
  check('S18-F13 parity compares the model inventory cell by cell', !par.equal && par.diffs.includes('inventory.m1.validation_state'), par);
  check('S18-F13 parity reports a missing correction link', D.exportParity({ ...pdf, supersedes: null }, D.renderPackage(a2)).diffs.includes('supersedes'));
  check('S18-F13 untouched renderings are still at parity', D.exportParity(pdf, D.renderPackage(a2)).equal);
}

// Read back the permitted data without using the renderer's projection.
{
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const a = D.buildAnnex({ subjects, facts, inventory, as_of: '2026-12-15', revision: 1 });
  const print = D.renderPdfModel(a), saved = D.renderPackage(a);
  const source = print.pages[0].lines[0][4];
  check('PDF model includes the permitted fact provenance and dates',
    source?.source === 'src:attestation-1' && source.observed_at === '2026-11-20' && source.effective_at === '2026-11-01'
    && source.reviewer === 'rev:R1' && source.recheck_at === '2027-02-01');
  const conflict = print.pages[2].lines.find((r) => r[0] === 'transfer_restrictions');
  check('PDF conflict provenance matches the permitted sources', conflict[4]?.sources?.join() === 'src:attestation-1,src:site');
  check('PDF model carries the classification limitation beside the subject',
    print.pages.every((p) => p.classification_note === 'Classification remains with the reviewer.'));
  const badSource = clone(print);
  badSource.pages[0].lines[0][4] = { ...source, source: 'src:different' };
  check('parity detects a changed source even when the figure is unchanged', !D.exportParity(badSource, saved).equal);
  const badHeader = clone(print); badHeader.pages[0].heading = 'Another asset (native_asset)';
  check('parity detects mismatched subject and asset kind', !D.exportParity(badHeader, saved).equal);
  const extraRow = clone(print); extraRow.pages[0].lines.push(['extra', 'verified', 'different', '']);
  check('parity detects an extra PDF row', !D.exportParity(extraRow, saved).equal);
  const wrongLimitation = clone(print); wrongLimitation.pages[0].classification_note = 'Classification unknown';
  check('parity detects a changed classification limitation', !D.exportParity(wrongLimitation, saved).equal);
  const value = { type: 'schedule', items: ['test-1', 'test-2'] };
  const structured = D.buildAnnex({ subjects: [{ id: 'NAT', kind: 'native_asset' }],
    facts: [{ ...base, subject: 'NAT', attribute: 'issuance_policy', value }], inventory: [], as_of: '2026-12-15', revision: 1 });
  const sp = D.renderPdfModel(structured), sm = D.renderPackage(structured);
  check('a permitted structured value compares by contents after JSON round trip', D.exportParity(clone(sp), sm).equal);
  sp.pages[0].lines.find((r) => r[0] === 'issuance_policy')[2].items[0] = 'test-changed';
  check('editing a print model neither changes the annex nor validates a changed cell',
    D.renderPackage(structured) === sm && !D.exportParity(sp, sm).equal);
  check('an incomplete or invalid package cannot be reported as equal', !D.exportParity(print, '{}').equal && !D.exportParity(print, 'not json').equal && !D.exportParity(print, '{"value":1e999}').equal);
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
