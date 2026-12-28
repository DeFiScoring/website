// worker/lib/ids.js
// ----------------------------------------------------------------------------
// Canonical identifiers for the asset registry: contract v1.0.0 in
// docs/data-contracts/identifiers.md (issue #149). Pure functions only: no
// I/O, no storage, no network. The registry tables (#150) store what these
// functions produce, and their unique constraints enforce what they promise.
//
// Two kinds of identifier, deliberately different:
//
//   1. Canonical IDs: opaque, prefixed, minted once, never reused.
//        ast_ economic asset          dep_ chain deployment
//        col_ NFT collection          ent_ issuer / entity
//        prt_ protocol
//      The body is 26 Crockford base32 characters encoding 128 random bits.
//      Nothing about the subject (ticker, name, chain, provider id) is in it.
//
//   2. Deployment natural keys: deterministic, derived from where the thing
//      lives on-chain, shaped after CAIP-2 / CAIP-19:
//        <chain namespace>:<chain reference>/<asset namespace>:<asset reference>
//      e.g. eip155:1/erc20:0x… or bip122:<genesis>/slip44:0 for a chain's
//      native asset (no contract). Two submissions of the same deployment
//      normalize to one key. That is what stops the registry minting it twice.
//
// Tickers, names and provider ids are attributes or mappings, never keys.
// ----------------------------------------------------------------------------

import { keccak_256 } from '@noble/hashes/sha3.js';

export const IDS_CONTRACT_VERSION = '1.0.1';

export const ID_KINDS = Object.freeze({
  asset: 'ast',
  deployment: 'dep',
  collection: 'col',
  entity: 'ent',
  protocol: 'prt',
});
const KIND_BY_PREFIX = Object.freeze(
  Object.fromEntries(Object.entries(ID_KINDS).map(([k, p]) => [p, k])));

// A table is asked only for its own names: "constructor" and "__proto__" are not kinds or namespaces.
const own = (table, name) => (Object.hasOwn(table, name) ? table[name] : undefined);

// Public paths keyed by canonical ID. Human-readable slugs are aliases that
// redirect to these; they are never the identity.
const PATH_SEGMENT = Object.freeze({
  asset: 'assets', deployment: 'deployments', collection: 'collections',
  entity: 'entities', protocol: 'protocols',
});

// Parse statuses (#149). Resolution states live in #152 / #157.
export const PARSE_STATUS = Object.freeze({
  valid: 'valid',
  malformed: 'malformed',
  unknownPrefix: 'unknown-prefix',
  unsupportedChainNamespace: 'unsupported-chain-namespace',
});

// Crockford base32: no I, L, O, U. Lower case is the canonical spelling;
// parse accepts upper case and the usual look-alikes are rejected, not
// silently mapped, so one ID has exactly one spelling.
const B32 = '0123456789abcdefghjkmnpqrstvwxyz';
const BODY_LEN = 26; // 130 bits of room for 128 bits of entropy
const BODY_RE = /^[0-9a-hjkmnp-tv-z]{26}$/;

function encodeBody(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 16) {
    throw new TypeError('canonical id body needs exactly 16 random bytes');
  }
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  for (let i = 0; i < BODY_LEN; i++) {
    out = B32[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

function defaultRandom() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return b;
}

/**
 * Mint a new canonical ID.
 *   kind      one of Object.keys(ID_KINDS)
 *   random    () => Uint8Array(16); injectable for deterministic tests
 *   isTaken   (id) => boolean; must return true for every ID ever issued,
 *             tombstoned ones included. IDs are never reused (§3 of the
 *             contract), so a collision is rejected, not retried silently.
 */
export function mintId(kind, { random = defaultRandom, isTaken = () => false } = {}) {
  const prefix = own(ID_KINDS, kind);
  if (!prefix) throw new TypeError(`unknown id kind: ${String(kind)}`);
  const id = `${prefix}_${encodeBody(random())}`;
  if (isTaken(id)) {
    const e = new Error(`id ${id} was already issued and cannot be reused`);
    e.code = 'ID_REUSE';
    throw e;
  }
  return id;
}

/** Format an existing body under a kind (e.g. when reading from storage). */
export function formatId(kind, body) {
  const prefix = own(ID_KINDS, kind);
  if (!prefix) throw new TypeError(`unknown id kind: ${String(kind)}`);
  const b = String(body || '').toLowerCase();
  if (!BODY_RE.test(b)) throw new TypeError('malformed id body');
  return `${prefix}_${b}`;
}

/**
 * Parse a canonical ID. Returns { status, kind?, id? }, where id is the
 * canonical (lower-case) spelling. Never throws.
 */
export function parseId(input) {
  if (typeof input !== 'string') return { status: PARSE_STATUS.malformed };
  const m = /^([a-z]{3})_([0-9a-z]+)$/i.exec(input.trim());
  if (!m) return { status: PARSE_STATUS.malformed };
  const prefix = m[1].toLowerCase();
  const kind = own(KIND_BY_PREFIX, prefix);
  if (!kind) return { status: PARSE_STATUS.unknownPrefix, prefix };
  const body = m[2].toLowerCase();
  if (!BODY_RE.test(body)) return { status: PARSE_STATUS.malformed, kind };
  // 26 chars × 5 bits = 130; the top two bits must be zero for a 128-bit
  // body, so there is exactly one spelling per value.
  if (B32.indexOf(body[0]) > 7) return { status: PARSE_STATUS.malformed, kind };
  return { status: PARSE_STATUS.valid, kind, id: `${prefix}_${body}` };
}

export function isCanonicalId(input, kind) {
  const p = parseId(input);
  return p.status === PARSE_STATUS.valid && (!kind || p.kind === kind);
}

/** Public path for a canonical ID: /assets/ast_…, /api/v1/assets/ast_… */
export function canonicalPath(id, { api = false } = {}) {
  const p = parseId(id);
  if (p.status !== PARSE_STATUS.valid) throw new TypeError(`not a canonical id: ${id}`);
  return `${api ? '/api/v1' : ''}/${PATH_SEGMENT[p.kind]}/${p.id}`;
}

// ----------------------------------------------------------------------------
// Deployment natural keys
// ----------------------------------------------------------------------------

// Chain families this contract version can normalize. Anything else parses
// as `unsupported-chain-namespace` rather than being guessed at.
const BASE58 = '[1-9A-HJ-NP-Za-km-z]';
const CHAIN_NAMESPACES = Object.freeze({
  // EVM. Reference: the EIP-155 chain id in decimal, no leading zeros.
  eip155: {
    reference: (r) => (/^[1-9][0-9]{0,31}$/.test(r) ? r : null),
    assets: {
      erc20: normalizeEvmAddress,
      erc721: normalizeEvmAddress,
      erc1155: normalizeEvmAddress,
      slip44: normalizeSlip44,
    },
  },
  // Bitcoin-family UTXO chains. Reference: first 32 hex chars of the genesis
  // block hash, lower case. Only the native asset is representable.
  bip122: {
    reference: (r) => (/^[0-9a-fA-F]{32}$/.test(r) ? r.toLowerCase() : null),
    assets: { slip44: normalizeSlip44 },
  },
  // Solana. Reference: first 32 chars of the base58 genesis hash. Base58 is
  // case-sensitive, so it is never case-folded.
  solana: {
    reference: (r) => (new RegExp(`^${BASE58}{32}$`).test(r) ? r : null),
    assets: {
      token: (a) => (new RegExp(`^${BASE58}{32,44}$`).test(a) ? a : null),
      slip44: normalizeSlip44,
    },
  },
});

export const SUPPORTED_CHAIN_NAMESPACES = Object.freeze(Object.keys(CHAIN_NAMESPACES));

// Native assets use asset namespace `slip44` with the SLIP-44 coin type.
// No reserved address (0x0, 0xeeee…) stands in for "native", because those
// collide with real contract-address space on some chains.
function normalizeSlip44(a) {
  return /^(0|[1-9][0-9]{0,9})$/.test(a) ? a : null;
}

/** EIP-55 checksum spelling of a lower-case 0x address. */
export function toChecksumAddress(lower) {
  const hex = lower.slice(2);
  const hash = keccak_256(new TextEncoder().encode(hex));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const nibble = (hash[i >> 1] >> (i % 2 === 0 ? 4 : 0)) & 0xf;
    out += nibble >= 8 ? hex[i].toUpperCase() : hex[i];
  }
  return out;
}

// EVM addresses are stored lower case. All-lower and all-upper input is
// accepted as is; mixed case is an EIP-55 checksum claim and must verify,
// so a typo is rejected rather than minted as a new deployment.
function normalizeEvmAddress(a) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return null;
  const body = a.slice(2);
  const lower = '0x' + body.toLowerCase();
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  if (mixed && toChecksumAddress(lower) !== a) return null;
  return lower;
}

/**
 * Normalize the parts of a deployment natural key.
 * Returns { status, key?, parts? }. Idempotent: normalizing a returned key
 * returns the same key.
 */
export function normalizeDeployment({ chainNamespace, chainReference, assetNamespace, assetReference } = {}) {
  const ns = String(chainNamespace ?? '').trim().toLowerCase();
  if (!/^[-a-z0-9]{3,8}$/.test(ns)) return { status: PARSE_STATUS.malformed };
  const fam = own(CHAIN_NAMESPACES, ns);
  if (!fam) return { status: PARSE_STATUS.unsupportedChainNamespace, chainNamespace: ns };
  const ref = fam.reference(String(chainReference ?? '').trim());
  if (!ref) return { status: PARSE_STATUS.malformed };
  const ans = String(assetNamespace ?? '').trim().toLowerCase();
  const norm = own(fam.assets, ans);
  if (!norm) return { status: PARSE_STATUS.malformed };
  const aref = norm(String(assetReference ?? '').trim());
  if (!aref) return { status: PARSE_STATUS.malformed };
  const parts = { chainNamespace: ns, chainReference: ref, assetNamespace: ans, assetReference: aref };
  return { status: PARSE_STATUS.valid, key: formatDeploymentKey(parts), parts };
}

export function formatDeploymentKey({ chainNamespace, chainReference, assetNamespace, assetReference }) {
  return `${chainNamespace}:${chainReference}/${assetNamespace}:${assetReference}`;
}

/** Parse and normalize a natural key string. Never throws. */
export function parseDeploymentKey(input) {
  if (typeof input !== 'string') return { status: PARSE_STATUS.malformed };
  const m = /^([^:/\s]+):([^:/\s]+)\/([^:/\s]+):([^:/\s]+)$/.exec(input.trim());
  if (!m) return { status: PARSE_STATUS.malformed };
  return normalizeDeployment({
    chainNamespace: m[1], chainReference: m[2], assetNamespace: m[3], assetReference: m[4],
  });
}

/** True when the deployment is a chain's native asset (no contract). */
export function isNativeDeployment(key) {
  const p = parseDeploymentKey(key);
  return p.status === PARSE_STATUS.valid && p.parts.assetNamespace === 'slip44';
}
