// Optional personal JSON export for a prepared, frozen portfolio snapshot.
// The live export caller supplies the current book, tenant, source rights and
// release flags; a flag it leaves out counts as off (#1019).
import { resolveCapabilities } from '../../../assets/js/pro/capabilities.js';
import { readPacket, MAX_PACKET_BYTES } from '../../../assets/js/pro/offline-reader.js';
import { evaluateField } from '../field-permissions.js';
import { buildPacket } from '../offline-packet.js';

const fail = (code) => ({ ok: false, code });
const publicId = (value) => typeof value === 'string' && /^(?!0x)[a-z0-9_.:-]{1,100}$/i.test(value);

export function prepareOfflineJSON({ account, book, sources, flags, fieldRights, policy, snapshot }) {
  if (policy?.export !== 'allowed') return fail('export_denied_by_policy');
  if (!book?.id || book.kind !== 'personal' || snapshot?.book?.id !== book.id || !snapshot.rev
      || !Array.isArray(book.revisions) || !book.revisions.includes(snapshot.rev.revision)) return fail('snapshot_not_authorized');
  const permission = resolveCapabilities({ account, book, sources, flags });
  if (!permission.allowed.includes('export_json')) return fail(permission.denied.export_json);

  // A missing source decision is a denial, even when the plan includes JSON.
  const bySource = new Map((sources ?? []).map((source) => [source.id, source]));
  if (!fieldRights || !Array.isArray(snapshot.rev.provenance) || !snapshot.rev.provenance.length) return fail('source_restricted');
  const attribution = new Map();
  for (const ref of snapshot.rev.provenance) {
    const source = bySource.get(ref?.id);
    if (!source || !Array.isArray(source.fields) || !source.fields.length) return fail('source_restricted');
    const required = new Set();
    for (const field of source.fields) {
      const decision = evaluateField(fieldRights, field, { channel: 'json', audience: 'subscriber', purpose: book.purpose,
        territory: fieldRights.territory, at: snapshot.now, mode: fieldRights.mode });
      // A derivative would change the replay inputs, so this format needs an
      // authorized raw projection rather than a partially redacted packet.
      if (decision.decision !== 'allow') return fail('source_restricted');
      if (decision.attribution_mandatory) required.add(decision.attribution);
    }
    if (required.size) attribution.set(source.id, [...required]);
  }
  if (typeof snapshot.book.mcp_alias !== 'string' || !/^(?!0x)[a-z0-9][a-z0-9 _-]{0,63}$/i.test(snapshot.book.mcp_alias)) return fail('alias_unavailable');
  const rev = snapshot.rev;
  if (!publicId(rev.revision) || !publicId(snapshot.latest_revision) || !publicId(rev.method?.id) || !publicId(rev.method?.version)
      || !Array.isArray(rev.holdings) || !rev.holdings.every((row) => publicId(row.id) && publicId(row.alias) && publicId(row.asset))
      || !Array.isArray(snapshot.positions) || !snapshot.positions.every((row) => publicId(row.account_id) && publicId(row.protocol)
        && publicId(row.asset_id) && (row.scope !== 'market' || publicId(row.market)))
      || !rev.provenance.every((row) => publicId(row.id) && ['chain', 'price', 'ledger', 'report'].includes(row.class))) {
    return fail('invalid_snapshot');
  }

  let sealed;
  try {
    // This personal format projects only the packet fields. It does not copy the
    // original report JSON, notes, or addresses from a source snapshot.
    const holdings = rev.holdings.map((row) => ({ ...row, reason: row.supported ? undefined
      : ['chain not supported', 'price unavailable'].includes(row.reason) ? row.reason : 'unavailable' }));
    sealed = buildPacket({ ...snapshot, book: { alias: snapshot.book.mcp_alias }, rev: { ...rev, holdings } },
      { export: 'allowed', addresses: 'denied' }, { attribution });
  } catch {
    return fail('invalid_snapshot');
  }
  if (!sealed.ok) return sealed;
  const text = JSON.stringify(sealed.packet, null, 2) + '\n';
  if (new TextEncoder().encode(text).length > MAX_PACKET_BYTES) return fail('packet_too_large');
  const verified = readPacket(text, { now: snapshot.now });
  if (verified.state !== 'checksum_ok' || !verified.matches_published) return fail('snapshot_unreproducible');

  const day = sealed.packet.cutoff.slice(0, 10);
  const digest = sealed.packet.digest.slice(7, 19);
  return { ...sealed, file: { name: `defiscoring-offline-${day}-${digest}.json`, mime: 'application/json', text } };
}
