// worker/lib/holder-access.js
// ----------------------------------------------------------------------------
// Can the person who holds a review item or incident still act on it? (#232,
// #235, #239). Work held by an account that was suspended, deleted or has lost
// its role would stay locked, because only the holder can give it back. The
// routes let another reviewer who may do the work take it over, and nothing
// else. A holder who still has access keeps it.
//
// Read from the database for each request, by the same authorize() as the
// caller. If it cannot be read it throws, and the route answers 503: a failed
// read never makes someone's work available.
// ----------------------------------------------------------------------------

import { authorize } from "./permissions.js";
import { loadAssignments } from "./roles.js";

/**
 * → async (user_id, permission, resource?) → true when that account may not
 * use the permission now. Each account is read once per instance.
 */
export function holderAccess(db, { mode, now }) {
  const known = new Map();
  const load = (id) => {
    if (!known.has(id)) known.set(id, (async () => {
      const user = await db.prepare("SELECT id, is_admin, suspended_at FROM users WHERE id = ?").bind(id).first();
      if (!user || user.suspended_at != null) return null;
      return { id, is_admin: user.is_admin, assignments: mode === "legacy" ? [] : await loadAssignments(db, id) };
    })());
    return known.get(id);
  };
  return async (id, permission, resource = {}) => {
    const principal = await load(id);
    return !principal || !authorize(principal, permission, resource, { mode, now }).allow;
  };
}
