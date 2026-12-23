// worker/lib/risk/tenant-assurance.js
// ----------------------------------------------------------------------------
// Assurance X2 (#822): reference checks for tenant separation, encrypted
// private records and controlled data exit.
//
// Accounts on main are per-user. No organisation or tenant model, R2 bucket,
// payload encryption or enterprise sign-in exists yet, and the prerequisites
// #236, #239, #745 and #751 are open. This module defines the behaviour those
// features must meet and tests it with a synthetic two-tenant matrix:
//   - a tenant guard used by every channel (ui, api, queue, viewer, admin);
//   - envelope encryption with versioned keys (WebCrypto AES-GCM);
//   - a deletion-restriction list that survives the restore of an older
//     snapshot;
//   - a portable exit manifest that excludes restricted records.
// Nothing here is wired to a route or a binding. Unsupported options stay
// disabled.
// Contract: docs/data-contracts/risk-tenant-assurance.md.
// ----------------------------------------------------------------------------

export const TENANT_ASSURANCE_VERSION = "tenant-assurance/1";
export const CHANNELS = Object.freeze(["ui", "api", "queue", "viewer", "admin"]);
export const UNSUPPORTED = Object.freeze({ enterprise_sso: "disabled", regional_processing: "disabled", customer_managed_keys: "disabled" });

/**
 * One guard for every channel. A cross-tenant read returns the same 404 as
 * a missing record. It leaks no id, count or file name. Admin access needs
 * a current access review and is logged.
 * principal: { user_id, tenant_id, roles: [], channel, access_review_valid_until? }
 */
export function guard(store, principal, { now, audit }) {
  const deny = (status, error) => ({ status, body: { error } });
  // No tenant on the principal matches nothing, a record without a tenant included.
  const allowed = (rec) => rec && principal.tenant_id != null && rec.tenant_id === principal.tenant_id && !rec.deleted;
  const adminOk = () => principal.roles?.includes("tenant_admin") && principal.access_review_valid_until && Date.parse(principal.access_review_valid_until) > Date.parse(now);
  if (!CHANNELS.includes(principal.channel)) return { read: () => deny(400, "unknown_channel"), list: () => deny(400, "unknown_channel"), count: () => deny(400, "unknown_channel") };
  const log = (action, id, outcome) => audit?.push({ at: now, actor: principal.user_id, tenant: principal.tenant_id, channel: principal.channel, action, target: outcome === "allowed" ? id : "redacted", outcome });
  return {
    read(id) {
      const rec = store.get(id);
      if (!allowed(rec)) { log("read", id, "denied"); return deny(404, "not_found"); }
      if (rec.restricted && !(principal.roles ?? []).includes("restricted_reader")) { log("read", id, "denied"); return deny(404, "not_found"); }
      if (principal.channel === "admin" && !adminOk()) { log("read", id, "denied"); return deny(403, "access_review_required"); }
      log("read", id, "allowed");
      return { status: 200, body: { id: rec.id, kind: rec.kind, file_name: rec.file_name ?? null } };
    },
    list() {
      if (principal.channel === "admin" && !adminOk()) { log("list", null, "denied"); return deny(403, "access_review_required"); }
      const rows = [...store.values()].filter((r) => allowed(r) && (!r.restricted || (principal.roles ?? []).includes("restricted_reader")));
      return { status: 200, body: { items: rows.map((r) => ({ id: r.id, kind: r.kind })) } };
    },
    count() {
      const r = this.list();
      return r.status === 200 ? { status: 200, body: { count: r.body.items.length } } : r;
    },
  };
}

/* ---------- envelope encryption with key versions ---------- */

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** keyring: { current: "k2", keys: { k1: CryptoKey, k2: CryptoKey }, retired: Set } */
export async function seal(keyring, tenant_id, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(tenant_id) }, keyring.keys[keyring.current], enc.encode(plaintext)));
  return { kid: keyring.current, iv: b64(iv), ct: b64(ct), aad: "tenant_id" };
}
export async function open(keyring, tenant_id, env) {
  if (keyring.retired?.has(env.kid) || !keyring.keys[env.kid]) return { ok: false, error: "key_unavailable" };
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(env.iv), additionalData: enc.encode(tenant_id) }, keyring.keys[env.kid], unb64(env.ct));
    return { ok: true, plaintext: dec.decode(pt) };
  } catch { return { ok: false, error: "decrypt_failed" }; }
}
/** Rotate: re-seal every envelope under the new current key; the old key can then be retired. */
export async function rotate(keyring, records, newKid) {
  const next = { ...keyring, current: newKid };
  const out = [];
  for (const r of records) {
    const o = await open(keyring, r.tenant_id, r.envelope);
    if (!o.ok) { out.push({ ...r, rotation: "failed" }); continue; }
    out.push({ ...r, envelope: await seal(next, r.tenant_id, o.plaintext) });
  }
  return { keyring: next, records: out };
}

/* ---------- restore with deletion restriction ---------- */

/**
 * Restore an older snapshot, then re-apply the deletion and restriction list
 * kept outside the snapshot. A deleted record never reappears, and a
 * restricted record stays restricted. A kind this version does not know
 * restricts the record: it was put on the list to limit access.
 */
export function restoreSnapshot(snapshot, restrictions) {
  const m = new Map(snapshot.map((r) => [r.id, { ...r }]));
  for (const x of restrictions) {
    const r = m.get(x.id);
    if (!r) continue;
    if (r.deleted) continue;
    if (x.kind === "deleted") m.set(x.id, { id: r.id, tenant_id: r.tenant_id, deleted: true, envelope: null });
    else m.set(x.id, { ...r, restricted: true });
  }
  return m;
}

/* ---------- portable data exit ---------- */

/** Exit manifest for one tenant: portable records listed with digests; restricted and deleted ones are excluded with a reason. */
export async function exitManifest(store, tenant_id, { requested_at }) {
  const included = [], excluded = [];
  for (const r of store.values()) {
    if (r.tenant_id !== tenant_id) continue;
    if (r.deleted) { excluded.push({ ref: "deleted_record", reason: "deleted" }); continue; }
    if (r.restricted) { excluded.push({ ref: "restricted_record", reason: "restricted" }); continue; }
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify({ id: r.id, kind: r.kind, envelope: r.envelope })))), (b) => b.toString(16).padStart(2, "0")).join("");
    included.push({ id: r.id, kind: r.kind, sha256: digest });
  }
  return { version: TENANT_ASSURANCE_VERSION, tenant_id, requested_at, included, excluded, format: "json-lines", unsupported: UNSUPPORTED };
}

/** Offboarding: revoke every session and role for a user; afterwards every channel denies. */
export function offboard(principals, user_id) {
  return principals.map((p) => (p.user_id === user_id ? { ...p, roles: [], revoked: true, tenant_id: null } : p));
}
