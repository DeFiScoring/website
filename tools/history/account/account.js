// One organization's Chain History account: members, projects, keys (#1883)
//
// PROPOSED and not connected. It keeps its state in memory, because its tables
// wait for the migration hold (#82). Limits and money live in the ledger (#1882);
// the gateway (#1881) asks resolve() who a key belongs to, at every step.
//
//   draftKey → confirmKey, which returns the key once | cancelDraft
//   rotateKey → a new key; the old one ends after an overlap that the caller names
//   revokeKey, closeProject → refused from the next question on
//   setRole, removeMember → the person's keys end for good when they lose key rights
//
// Only the SHA-256 of a key is kept, so nobody can read one back.
// A project, key or member that does not exist, or that the person may not
// manage, gets the same `not_found`.
import { KEY } from "../gateway/authority.js";
import { ROLES, can } from "./roles.js";

const DAY = 86_400_000;
export const KEY_PREFIX = "dfs_hst_", MAX_KEY_MS = 365 * DAY, MAX_OVERLAP_MS = 7 * DAY, DRAFT_MS = 600_000;
const no = (code) => ({ ok: false, code });
const label = (v) => typeof v === "string" && v.trim().length > 0 && v.length <= 60 && !/[\p{Cc}<>]/u.test(v) && !/dfs_[a-z]+_/i.test(v);
const part = (list, whole) => Array.isArray(list) && list.length > 0 && new Set(list).size === list.length && list.every((v) => whole.includes(v));

async function sha256(text) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** grant: what the organization bought, as in gateway/authority.js. random(n) gives n bytes as hex. */
export function createAccount({ organization, grant, members, projects, now, random }) {
  const people = new Map(members.map((m) => [m.id, { state: "active", ...m }])), places = new Map(projects.map((p) => [p.id, { state: "active", ...p }]));
  const keys = new Map(), drafts = new Map(), log = [];
  const allowed = (actor, action) => can(people.get(actor), action);
  const note = (actor, action, id) => log.push({ at: now(), actor, action, id });
  const live = (k) => k.revoked_at === null && now() < k.expires_at;
  const state = (k) => (k.maker_ended ? "maker_removed" : k.revoked_at !== null ? "revoked" : now() >= k.expires_at ? "expired" : places.get(k.project)?.state !== "active" ? "project_closed" : k.rotated_to ? "ending" : "active");
  // No digest and no part of the key beyond its last four characters.
  const shown = (k) => ({ id: k.id, label: k.label, project: k.project, chains: [...k.chains], methods: [...k.methods], ending_in: k.ending_in, made_by: k.made_by, made_at: k.made_at, expires_at: k.expires_at, state: state(k) });

  function problem(r) {
    if (places.get(r.project)?.state !== "active") return "not_found";
    if (!label(r.label)) return "invalid_label";
    if (!part(r.chains, grant.chains)) return "chain_not_covered";
    if (!part(r.methods, grant.methods)) return "method_not_covered";
    return Number.isSafeInteger(r.expires_at) && r.expires_at > now() && r.expires_at - now() <= MAX_KEY_MS ? null : "invalid_expiry";
  }
  async function make(r, actor) {
    const raw = KEY_PREFIX + random(20);
    if (!KEY.test(raw)) throw new TypeError("random() must return hex");
    const digest = await sha256(raw);
    // Asked here, because a draft and hashing both wait. Who lost the right meanwhile gets no key.
    if (!allowed(actor, "manage_keys")) return no("not_allowed");
    if (places.get(r.project)?.state !== "active") return no("not_found");
    const k = { id: "key_" + random(6), digest, ending_in: raw.slice(-4), label: r.label.trim(), project: r.project, chains: [...r.chains], methods: [...r.methods], expires_at: r.expires_at, made_by: actor, made_at: now(), revoked_at: null, maker_ended: false, rotated_to: null };
    keys.set(k.id, k);
    return { ok: true, key_once: raw, key: shown(k) };
  }

  return {
    role: (actor) => (people.get(actor)?.state === "active" ? people.get(actor).role : null),
    can: allowed,
    members: () => [...people.values()].map((m) => ({ ...m })),
    projects: () => [...places.values()].map((p) => ({ ...p })),
    log: () => log.map((e) => ({ ...e })),
    keys: (actor) => (allowed(actor, "manage_keys") ? { ok: true, keys: [...keys.values()].map(shown) } : no("not_allowed")),

    draftKey(actor, r) {
      if (!allowed(actor, "manage_keys")) return no("not_allowed");
      const why = problem(r);
      if (why) return no(why);
      const id = "draft_" + random(6);
      drafts.set(id, { actor, ends: now() + DRAFT_MS, label: r.label, project: r.project, chains: [...r.chains], methods: [...r.methods], expires_at: r.expires_at });
      return { ok: true, draft: id };
    },
    cancelDraft(actor, id) { if (drafts.get(id)?.actor === actor) drafts.delete(id); return { ok: true }; },
    async confirmKey(actor, id) {
      const d = drafts.get(id);
      if (!d || d.actor !== actor) return no("not_found");
      drafts.delete(id);   // before anything waits, so a second click makes no second key
      if (now() >= d.ends) return no("draft_ended");
      const why = problem(d);
      if (why) return no(why);
      const made = await make(d, actor);
      if (made.ok) note(actor, "key_made", made.key.id);
      return made;
    },
    async rotateKey(actor, id, { overlap_ms }) {
      const old = keys.get(id);
      if (!allowed(actor, "manage_keys")) return no("not_allowed");
      if (!old || !live(old) || places.get(old.project)?.state !== "active") return no("not_found");
      if (old.rotated_to) return no("already_rotated");
      if (!Number.isSafeInteger(overlap_ms) || overlap_ms < 0 || overlap_ms > MAX_OVERLAP_MS) return no("invalid_overlap");
      old.rotated_to = "pending";
      const made = await make(old, actor);   // same project, networks, methods and end date
      if (!made.ok) { old.rotated_to = null; return made; }
      old.rotated_to = made.key.id; old.expires_at = Math.min(old.expires_at, now() + overlap_ms);
      note(actor, "key_rotated", id);
      return made;
    },
    revokeKey(actor, id) {
      const k = keys.get(id);
      if (!allowed(actor, "manage_keys")) return no("not_allowed");
      if (!k) return no("not_found");
      if (k.revoked_at === null) { k.revoked_at = now(); note(actor, "key_revoked", id); }
      return { ok: true, key: shown(k) };
    },

    setRole(actor, id, role) {
      const m = people.get(id);
      if (!allowed(actor, "manage_members")) return no("not_allowed");
      if (m?.state !== "active") return no("not_found");
      if (!ROLES.includes(role)) return no("invalid_role");
      if (m.role === "owner" && role !== "owner" && lastOwner(id)) return no("last_owner");
      m.role = role; note(actor, "role_set", id);
      return { ok: true, keys_ended: endKeys(actor, m) };
    },
    removeMember(actor, id) {
      const m = people.get(id);
      if (!allowed(actor, "manage_members")) return no("not_allowed");
      if (m?.state !== "active") return no("not_found");
      if (m.role === "owner" && lastOwner(id)) return no("last_owner");
      m.state = "removed"; note(actor, "member_removed", id);
      return { ok: true, keys_ended: endKeys(actor, m) };
    },
    /** There is no way back: a new project gets new keys. */
    closeProject(actor, id) {
      if (!allowed(actor, "manage_members")) return no("not_allowed");
      if (places.get(id)?.state !== "active") return no("not_found");
      places.get(id).state = "closed"; note(actor, "project_closed", id);
      return { ok: true };
    },

    /** For the gateway: the record of authority.js, or null. The key's own networks and methods narrow the grant. */
    async resolve(digest) {
      const k = [...keys.values()].find((x) => x.digest === digest), m = k && people.get(k.made_by);
      if (!k) return null;
      // endKeys() has ended these already. This asks again, so that one missed write opens nothing.
      const maker = can(m, "manage_keys") ? "active" : "ended";
      return { key: { id: k.id, state: k.revoked_at === null ? "active" : "revoked", expires_at: k.expires_at }, organization: { ...organization }, project: { id: k.project, state: places.get(k.project)?.state ?? "closed" }, member: { id: k.made_by, state: maker },
        grant: { ...grant, chains: grant.chains.filter((c) => k.chains.includes(c)), methods: grant.methods.filter((x) => k.methods.includes(x)) } };
    },
  };
  /** Kept as an end, with a log entry, so that a key does not work again when its maker gets the right back. */
  function endKeys(actor, m) {
    if (can(m, "manage_keys")) return 0;
    const mine = [...keys.values()].filter((k) => k.made_by === m.id && live(k));
    for (const k of mine) { k.revoked_at = now(); k.maker_ended = true; note(actor, "key_ended", k.id); }
    return mine.length;
  }
  function lastOwner(id) { return ![...people.values()].some((m) => m.id !== id && m.role === "owner" && m.state === "active"); }
}
