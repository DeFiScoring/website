// worker/lib/reconcile.js
// ----------------------------------------------------------------------------
// Provider crosswalk reconciliation (issue #154). It is a pure diff: provider
// listings + registry state + the previous run's state → typed findings,
// proposed contract-exact mappings, a per-provider coverage summary and the
// next run's state. There is no network access and no writes. The scheduled
// job (deferred; see the PR) fetches the listings and applies accepted
// proposals through worker/lib/registry.js.
//
// Rules:
//   - A mapping is proposed only on an exact match of a contract or native
//     identifier (natural key, #149). Ticker or name similarity never creates
//     a mapping, and is never even compared.
//   - A conflict creates no mapping and blocks ranking of the subjects involved.
//   - A run that is partial, unavailable or empty ("silent") changes nothing:
//     no delisting finding, and no progress toward one. An outage is never
//     read as a mass delisting.
//   - Delisting needs two consecutive complete runs without the item, and
//     even then it is only a finding: mappings close on steward acceptance.
//   - Every finding has a stable dedupe key; replaying a listing adds nothing.
// ----------------------------------------------------------------------------

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { normalizeDeployment, PARSE_STATUS } from './ids.js';

export const RECONCILE_VERSION = '1.0.0';
export const DELIST_AFTER_COMPLETE_RUNS = 2;

export const FINDING_TYPES = Object.freeze([
  'new-candidate', 'mapping-conflict', 'attribute-divergence', 'delisted-at-provider', 'provider-silent',
]);
export const RUN_STATUS = Object.freeze({
  complete: 'complete', partial: 'partial', unavailable: 'unavailable', silent: 'provider-silent',
});

const keyOf = (parts) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(parts))));

/**
 * Classify a provider run from its fetch metadata.
 *   { ok, timedOut, pagesExpected, pagesReceived, items }
 */
export function runStatus(run) {
  if (!run || run.ok === false || run.timedOut) return RUN_STATUS.unavailable;
  if (Number.isInteger(run.pagesExpected) && run.pagesReceived < run.pagesExpected) return RUN_STATUS.partial;
  if (!Array.isArray(run.items) || run.items.length === 0) return RUN_STATUS.silent;
  return RUN_STATUS.complete;
}

function finding(type, provider, subjectKey, sides, extra = {}) {
  return {
    type, provider, state: 'open',
    dedupe_key: keyOf([type, provider, subjectKey, sides.map((s) => [s.source, s.value])]),
    subject_key: subjectKey, sides, ...extra,
  };
}

/**
 * @param listings  [{ provider, observedAt, run: { ok, timedOut, pagesExpected, pagesReceived },
 *                     items: [{ providerId, providerIdKind, ticker?, name?, deployments: [{ chainNamespace,
 *                     chainReference, assetNamespace, assetReference, decimals? }] }] }]
 * @param registry  { deployments: [{ id, natural_key, asset_id, decimals }],
 *                    retired: [{ natural_key, asset_id, status }] (ended deployments; optional),
 *                    mappings: [{ provider, provider_id_kind, provider_id, subject_id, state }] }
 * @param prior     { missing: { "<provider>|<kind>|<id>": consecutiveCompleteRunsMissing },
 *                    openFindingKeys: [dedupe keys already recorded] }
 */
export function reconcile(listings, registry, prior = {}) {
  const byKey = new Map((registry.deployments || []).map((d) => [d.natural_key, d]));
  const retiredKey = new Map((registry.retired || []).map((d) => [d.natural_key, d]));
  const current = (registry.mappings || []).filter((m) => m.state === 'current');
  const mapOf = new Map(current.map((m) => [`${m.provider}|${m.provider_id_kind}|${m.provider_id}`, m]));
  const seenKeys = new Set(prior.openFindingKeys || []);
  const missing = { ...(prior.missing || {}) };

  const findings = [];
  const proposals = [];
  const blocked = new Set();
  const coverage = {};
  const runs = {};
  // natural key → [{ provider, providerId, subject, decimals }] across all providers
  const claims = new Map();
  const pendingMismatch = [];
  const crossConflictKeys = new Set();

  for (const listing of listings || []) {
    const { provider } = listing;
    const status = runStatus({ ...listing.run, items: listing.items });
    runs[provider] = { status, observedAt: listing.observedAt };
    const cov = coverage[provider] = { as_of: listing.observedAt, run: status, mapped: 0, unmapped: 0, conflicting: 0, by_chain: {} };
    const bump = (chain, field) => {
      const c = cov.by_chain[chain] || (cov.by_chain[chain] = { mapped: 0, unmapped: 0, conflicting: 0 });
      c[field]++;
    };

    if (status === RUN_STATUS.silent) {
      findings.push(finding('provider-silent', provider, provider, [{ source: provider, value: 'empty listing' }], { observed_at: listing.observedAt }));
    }
    if (status !== RUN_STATUS.complete) continue; // partial/unavailable/silent: change nothing

    const listed = new Set();
    for (const item of listing.items) {
      const kind = item.providerIdKind || 'asset';
      const mkey = `${provider}|${kind}|${item.providerId}`;
      listed.add(mkey);
      const existing = mapOf.get(mkey);
      // Resolve every listed deployment by exact natural key.
      const resolved = [];
      const unknown = [];
      const retired = [];
      for (const d of item.deployments || []) {
        const n = normalizeDeployment(d);
        if (n.status !== PARSE_STATUS.valid) continue;
        const reg = byKey.get(n.key);
        if (reg) resolved.push({ key: n.key, reg, decimals: d.decimals });
        else if (retiredKey.has(n.key)) retired.push({ key: n.key, reg: retiredKey.get(n.key) });
        else unknown.push(n.key);
      }
      const chain = (item.deployments?.[0] && `${item.deployments[0].chainNamespace}:${item.deployments[0].chainReference}`) || 'unknown';
      const subjects = [...new Set(resolved.map((r) => r.reg.asset_id))];

      // The provider still lists a contract the registry has retired (migrated or
      // withdrawn). It is known, so it is not a candidate for a new asset.
      for (const r of retired) {
        findings.push(finding('attribute-divergence', provider, r.key, [
          { source: 'registry', value: r.reg.status, attribute: 'status', subject_id: r.reg.asset_id },
          { source: provider, value: 'listed', attribute: 'status', provider_id: item.providerId },
        ], { observed_at: listing.observedAt }));
      }
      // Attribute divergence: decimals vs the registry.
      for (const r of resolved) {
        if (r.decimals != null && r.reg.decimals != null && Number(r.decimals) !== Number(r.reg.decimals)) {
          findings.push(finding('attribute-divergence', provider, r.key, [
            { source: 'registry', value: String(r.reg.decimals), attribute: 'decimals' },
            { source: provider, value: String(r.decimals), attribute: 'decimals', provider_id: item.providerId },
          ], { observed_at: listing.observedAt }));
        }
        const list = claims.get(r.key) || [];
        list.push({ provider, providerId: item.providerId, subject: existing ? existing.subject_id : r.reg.asset_id, decimals: r.decimals });
        claims.set(r.key, list);
      }

      let conflict = false;
      if (subjects.length > 1) {
        conflict = true;
        findings.push(finding('mapping-conflict', provider, mkey,
          subjects.map((s) => ({ source: provider, value: s, provider_id: item.providerId })),
          { reason: 'one provider id lists deployments of several registry assets', observed_at: listing.observedAt }));
        subjects.forEach((s) => blocked.add(s));
      } else if (existing && subjects.length === 1 && existing.subject_id !== subjects[0]) {
        conflict = true;
        // Reported once: if another provider claims the same contract, the
        // cross-provider finding below covers it instead.
        pendingMismatch.push({ keys: resolved.map((r) => r.key), f: finding('mapping-conflict', provider, mkey, [
          { source: 'registry-mapping', value: existing.subject_id },
          { source: provider, value: subjects[0], provider_id: item.providerId },
        ], { reason: 'current mapping disagrees with the contracts the provider lists', observed_at: listing.observedAt }) });
        blocked.add(existing.subject_id); blocked.add(subjects[0]);
      }

      if (conflict) { cov.conflicting++; bump(chain, 'conflicting'); }
      else if (existing) { cov.mapped++; bump(chain, 'mapped'); }
      else {
        cov.unmapped++; bump(chain, 'unmapped');
        if (subjects.length === 1) {
          proposals.push({ provider, provider_id_kind: kind, provider_id: item.providerId, subject_id: subjects[0],
            method: 'contract-exact', evidence: resolved.map((r) => r.key) });
        }
      }
      // Contracts the registry does not have: a new asset, or a further chain of
      // one it knows (then that asset is named; nothing is added to it here).
      if (unknown.length) {
        const keys = unknown.slice().sort().join(',');
        findings.push(finding('new-candidate', provider, keys, [
          { source: provider, value: keys, provider_id: item.providerId, ticker: item.ticker ?? null, name: item.name ?? null },
          ...(subjects.length === 1 ? [{ source: 'registry', value: subjects[0] }] : []),
        ], { ...(subjects.length === 1 ? { reason: 'the provider lists further contracts for a registered asset' } : {}), observed_at: listing.observedAt }));
      }
    }

    // Delisting: current mappings of this provider not in a complete listing. A
    // counter for an id that is listed, or no longer mapped, starts again at zero:
    // a mapping made later must not inherit the absences of the one before it.
    const mapped = new Set(current.map((m) => `${m.provider}|${m.provider_id_kind}|${m.provider_id}`));
    for (const k of Object.keys(missing)) if (k.startsWith(`${provider}|`) && (listed.has(k) || !mapped.has(k))) delete missing[k];
    for (const m of current.filter((x) => x.provider === provider)) {
      const mkey = `${m.provider}|${m.provider_id_kind}|${m.provider_id}`;
      if (listed.has(mkey)) continue;
      missing[mkey] = (missing[mkey] || 0) + 1;
      if (missing[mkey] >= DELIST_AFTER_COMPLETE_RUNS) {
        findings.push(finding('delisted-at-provider', provider, mkey, [
          { source: 'registry-mapping', value: m.subject_id }, { source: provider, value: 'absent' },
        ], { complete_runs_missing: missing[mkey], action: 'steward-review: close mapping on acceptance', observed_at: listing.observedAt }));
      }
    }
  }

  // Cross-provider conflict: one contract attached to different subjects.
  for (const [key, list] of claims) {
    const subs = [...new Set(list.map((c) => c.subject))];
    if (subs.length > 1) {
      crossConflictKeys.add(key);
      findings.push(finding('mapping-conflict', list.map((c) => c.provider).sort().join('+'), key,
        list.map((c) => ({ source: c.provider, value: c.subject, provider_id: c.providerId })),
        { reason: 'providers attach one contract to different assets' }));
      subs.forEach((s) => blocked.add(s));
    }
    // Decimals disagreement between providers.
    const decs = [...new Set(list.filter((c) => c.decimals != null).map((c) => String(c.decimals)))];
    if (decs.length > 1) {
      findings.push(finding('attribute-divergence', list.map((c) => c.provider).sort().join('+'), key,
        list.filter((c) => c.decimals != null).map((c) => ({ source: c.provider, value: String(c.decimals), attribute: 'decimals', provider_id: c.providerId }))));
    }
  }

  for (const pm of pendingMismatch) if (!pm.keys.some((k) => crossConflictKeys.has(k))) findings.push(pm.f);

  // No proposal survives for a blocked subject.
  const keptProposals = proposals.filter((p) => !blocked.has(p.subject_id));
  // Dedupe within this run and against already-open findings.
  const out = [];
  const runKeys = new Set();
  for (const f of findings) {
    if (seenKeys.has(f.dedupe_key) || runKeys.has(f.dedupe_key)) continue;
    runKeys.add(f.dedupe_key);
    out.push(f);
  }

  return {
    version: RECONCILE_VERSION,
    runs,
    findings: out,
    proposals: keptProposals,
    blocked_subjects: [...blocked].sort(),
    coverage,
    next: { missing, openFindingKeys: [...seenKeys, ...runKeys] },
  };
}
