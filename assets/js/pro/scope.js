// assets/js/pro/scope.js
// ----------------------------------------------------------------------------
// Preserve user scope through onboarding, privacy and team changes (#816).
// A saved return path is restored only after access is rechecked for the
// account that is signed in now. Switching workspace or account drops every
// piece of private state. The consent center keeps sync, client sharing and
// AI separate, each with its own receipt and withdrawal.
//
//   saveReturn(storage, { account_id, workspace_id, path, filters, focus, now })
//   resumeReturn(storage, { account_id, workspace_id, now, check(path) → { ok } }) → path | fallback
//   switchWorkspace(state, to)            → state with private context purged
//   inviteState(invite, { now, account }) → valid | expired | wrong_account | revoked
//   consentCenter(receipts)               → per-scope state, effect on requests, retention text
//   draftLocationLabel(draft)             local vs synced
// ----------------------------------------------------------------------------

import { safeReturn } from "./shell.js";

const KEY = "defiscoring.pro.return.v1";
const RETURN_TTL_MS = 30 * 60e3;

export function saveReturn(storage, { account_id, workspace_id, path, filters = {}, focus = null, now }) {
  const rec = { account_id, workspace_id, path: safeReturn(path), filters, focus, at: now };
  try { storage.setItem(KEY, JSON.stringify(rec)); return true; } catch { return false; }
}

export async function resumeReturn(storage, { account_id, workspace_id, now, check, fallback = "/dashboard/" }) {
  let rec = null;
  try { rec = JSON.parse(storage.getItem(KEY) || "null"); } catch { rec = null; }
  try { storage.removeItem(KEY); } catch { /* ignore */ }
  if (!rec) return { path: fallback, restored: false, reason: "none" };
  if (rec.account_id !== account_id || rec.workspace_id !== workspace_id) return { path: fallback, restored: false, reason: "different_account_or_workspace" };
  if (Date.parse(now) - Date.parse(rec.at) > RETURN_TTL_MS) return { path: fallback, restored: false, reason: "expired" };
  const ok = await check(rec.path);
  if (!ok?.ok) return { path: fallback, restored: false, reason: ok?.reason || "access_denied" };
  return { path: rec.path, filters: rec.filters, focus: rec.focus, restored: true };
}

export const PRIVATE_STATE = Object.freeze(["drafts_cache", "preview", "recipients", "notes", "ai_state", "filters", "scope_cache", "staff_notes"]);
export function switchWorkspace(state, to) {
  const out = { ...state, workspace_id: to };
  for (const k of PRIVATE_STATE) delete out[k];
  return out;
}

export function inviteState(invite, { now, account }) {
  if (!invite) return { state: "invalid" };
  if (invite.revoked_at) return { state: "revoked" };
  if (!(invite.expires_at > now)) return { state: "expired", message: "This invitation has expired. Ask the workspace owner for a new one." };
  if (invite.for_account && invite.for_account !== account) return { state: "wrong_account" };
  return { state: "valid", role: invite.role, scope: invite.scope };
}

/** Viewer roles never receive staff notes, whatever the route. */
export function notesFor(role, notes) {
  return ["owner", "analyst", "reviewer"].includes(role) ? notes : [];
}

export const RETENTION = Object.freeze({
  sync: "Synced drafts are deleted from our storage within 30 days after you withdraw. Copies on your devices stay until you remove them.",
  client_share: "Recipients lose access immediately. Files they already downloaded cannot be recalled.",
  ai: "No further book data is sent to the assistant. Earlier assistant responses stay in your drafts until you delete them.",
  archive: "Archived issued copies stay until their retention period ends; withdrawn copies stop being served immediately.",
});

export function consentCenter(receipts) {
  return ["sync", "client_share", "ai", "archive"].map((scope) => {
    const active = receipts.find((r) => r.scope === scope && !r.revoked_at);
    const last = receipts.filter((r) => r.scope === scope).sort((a, b) => (a.granted_at < b.granted_at ? 1 : -1))[0];
    return {
      scope, granted: !!active, receipt: last ? { id: last.receipt_id, granted_at: last.granted_at, revoked_at: last.revoked_at || null } : null,
      effect: active ? "allowed" : "subsequent requests are refused",
      retention: RETENTION[scope],
    };
  });
}

export function draftLocationLabel(draft) {
  return draft.storage === "synced" ? "Synced to your account" : "Only on this device";
}
