// assets/js/pro/library.js
// ----------------------------------------------------------------------------
// Reports library (#776): opt-in local drafts, templates and resume. Pure over
// an injected Storage (window.localStorage in the browser, a Map-backed shim
// in tests). Nothing here uploads: synchronized history is a separate grant
// (capabilities.js "sync") and a separate module.
//
//   createLibrary({ storage, accountId, now, random })
//     .list({ q, period, scope, revision, status })   newest first
//     .get(id) .save(draft) .rename(id, name) .duplicate(id) .discard(id, { confirm })
//     .storageInfo()                                  where drafts live
//     .templates() .saveTemplate(t) .renameTemplate(id, name) .deleteTemplate(id)
//                                                     personal templates: layout and settings only
//   draftFromView(view, { template, now })            carry subjects, cutoff and exclusions
//   switchBook(draft, bookId)                         clears scope, recipients and notes
//   TEMPLATES
// ----------------------------------------------------------------------------

import { sha256Hex } from "./canon.js";

export const LIBRARY_VERSION = "report-library/1";
const PREFIX = "defiscoring.pro.reports.v1";

export const TEMPLATES = Object.freeze([
  { id: "blank", label: "Blank report", sections: ["summary", "coverage", "methodology"], scenarios: [] },
  { id: "personal_risk_review", label: "Personal risk review",
    sections: ["summary", "exposure", "loans", "incidents", "coverage", "notes", "methodology", "appendix"], scenarios: [] },
  { id: "lending_stress", label: "Lending stress",
    sections: ["summary", "loans", "scenarios", "coverage", "methodology"],
    scenarios: [{ id: "shock_15", shock: "-0.15", label: "Collateral −15%" }, { id: "shock_20", shock: "-0.20", label: "Collateral −20%" }] },
  { id: "multi_asset_exposure", label: "Multi-asset exposure",
    sections: ["summary", "exposure", "coverage", "methodology", "appendix"], scenarios: [] },
  { id: "exceptions", label: "Exceptions only",
    sections: ["summary", "coverage", "incidents", "methodology"], scenarios: [], output_mode: "exceptions_only" },
]);

export const DRAFT_STATUSES = Object.freeze(["draft", "previewed", "exported", "superseded"]);

/** Storage failures become typed results; a save is reported only after read-back. */
function classify(e) {
  const n = (e && (e.name || e.code)) || "";
  if (n === "QuotaExceededError" || n === 22 || n === 1014 || /quota/i.test(String(e && e.message))) return "storage_full";
  if (n === "SecurityError" || /denied|security|disabled/i.test(String(e && e.message))) return "storage_denied";
  return "storage_error";
}

export function createLibrary({ storage, accountId, now = () => new Date().toISOString(), random } = {}) {
  if (!accountId) throw new TypeError("library requires an account id");
  // The namespace is a hash of the account id: one account never lists
  // another's keys, and the raw id is not written into key names.
  const ns = `${PREFIX}:${sha256Hex("acct:" + accountId).slice(0, 24)}`;
  const indexKey = `${ns}:index`;
  const rnd = random || (() => {
    const b = new Uint8Array(8);
    (globalThis.crypto?.getRandomValues ? globalThis.crypto.getRandomValues(b) : b.forEach((_, i) => (b[i] = Math.floor(Math.random() * 256))));
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  });

  function readIndex() {
    if (!storage) return { ok: false, reason: "storage_denied" };
    try {
      const raw = storage.getItem(indexKey);
      return { ok: true, ids: raw ? JSON.parse(raw) : [] };
    } catch (e) { return { ok: false, reason: classify(e) }; }
  }
  function write(key, value) {
    try {
      const s = JSON.stringify(value);
      storage.setItem(key, s);
      if (storage.getItem(key) !== s) return { ok: false, reason: "storage_error" };
      return { ok: true };
    } catch (e) { return { ok: false, reason: classify(e) }; }
  }
  const draftKey = (id) => `${ns}:draft:${id}`;

  function get(id) {
    try {
      const raw = storage?.getItem(draftKey(id));
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function save(draft) {
    if (!storage) return { ok: false, saved: false, reason: "storage_denied", fallback: ["export_json", "retry"] };
    const idx = readIndex();
    if (!idx.ok) return { ok: false, saved: false, reason: idx.reason, fallback: ["export_json", "retry"] };
    const rec = { ...draft, id: draft.id || "dr_" + rnd(), account_ns: ns, storage: "local", updated_at: now() };
    if (!rec.created_at) rec.created_at = rec.updated_at;
    if (!DRAFT_STATUSES.includes(rec.status)) rec.status = "draft";
    const w = write(draftKey(rec.id), rec);
    if (!w.ok) return { ok: false, saved: false, reason: w.reason, fallback: ["export_json", "retry"], draft: rec };
    if (!idx.ids.includes(rec.id)) {
      const wi = write(indexKey, [...idx.ids, rec.id]);
      if (!wi.ok) {
        try { storage.removeItem(draftKey(rec.id)); } catch { /* best effort */ }
        return { ok: false, saved: false, reason: wi.reason, fallback: ["export_json", "retry"], draft: rec };
      }
    }
    return { ok: true, saved: true, draft: rec };
  }

  function list({ q, period, scope, revision, status } = {}) {
    const idx = readIndex();
    if (!idx.ok) return { ok: false, reason: idx.reason, drafts: [] };
    const needle = q ? String(q).toLowerCase() : null;
    const drafts = idx.ids.map(get).filter(Boolean).filter((d) => {
      if (status && d.status !== status) return false;
      if (period && !(d.scope?.cutoff || "").startsWith(period)) return false;
      if (scope && !(d.scope?.subjects || []).some((s) => s.id === scope || s.label === scope)) return false;
      if (revision && !(d.revision_digest || "").includes(revision)) return false;
      if (needle && !`${d.name} ${d.template_id} ${(d.scope?.subjects || []).map((s) => s.label).join(" ")}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    drafts.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : (a.id < b.id ? -1 : 1)));
    return { ok: true, drafts };
  }

  function rename(id, name) {
    const d = get(id);
    if (!d) return { ok: false, reason: "not_found" };
    const clean = String(name || "").trim().slice(0, 120);
    if (!clean) return { ok: false, reason: "name_required" };
    return save({ ...d, name: clean });
  }

  /** A duplicate is a new draft: new id, no frozen revision, parent recorded. */
  function duplicate(id) {
    const d = get(id);
    if (!d) return { ok: false, reason: "not_found" };
    const { id: _id, created_at: _c, revision_digest, revision: _r, exported: _e, ...rest } = d;
    return save({ ...rest, name: `${d.name} (copy)`, status: "draft", parent_revision: revision_digest || d.parent_revision || null, revision_digest: null });
  }

  /** Discard needs the draft id typed back as confirmation. */
  function discard(id, { confirm } = {}) {
    if (confirm !== id) return { ok: false, reason: "confirmation_required" };
    const idx = readIndex();
    if (!idx.ok) return { ok: false, reason: idx.reason };
    if (!idx.ids.includes(id)) return { ok: false, reason: "not_found" };
    const w = write(indexKey, idx.ids.filter((x) => x !== id));
    if (!w.ok) return { ok: false, reason: w.reason };
    try { storage.removeItem(draftKey(id)); } catch { /* index already excludes it */ }
    return { ok: true };
  }

  /** Mark older revisions of the same draft lineage superseded when a new one is exported. */
  function supersede(id) {
    const d = get(id);
    if (!d) return { ok: false, reason: "not_found" };
    return save({ ...d, status: "superseded" });
  }

  /* Personal templates: a named layout with its settings. Never a book, a figure, a note or a recipient. */
  const templatesKey = `${ns}:templates`;
  function templates() {
    if (!storage) return { ok: false, reason: "storage_denied", templates: [] };
    try {
      const list = JSON.parse(storage.getItem(templatesKey) || "[]");
      return { ok: true, templates: (Array.isArray(list) ? list : []).filter((t) => t && typeof t.id === "string" && typeof t.name === "string" && t.layout) };
    } catch (e) { return { ok: false, reason: classify(e), templates: [] }; }
  }
  function writeTemplates(id, name, change) {
    const cur = templates();
    if (!cur.ok) return { ok: false, reason: cur.reason };
    const clean = String(name || "").trim().slice(0, 60);
    if (!clean) return { ok: false, reason: "name_required" };
    if (cur.templates.some((t) => t.id !== id && t.name.toLowerCase() === clean.toLowerCase())) return { ok: false, reason: "name_taken" };
    return change(cur.templates, clean);
  }
  const saveTemplate = ({ name, template_id, layout, scenarios = [], output_mode = "standard", currency = null }) =>
    writeTemplates(null, name, (list, clean) => {
      const t = { id: "tp_" + rnd(), name: clean, template_id, layout, scenarios, output_mode, currency };
      const w = write(templatesKey, [...list, t]);
      return w.ok ? { ok: true, template: t } : w;
    });
  const renameTemplate = (id, name) => writeTemplates(id, name, (list, clean) =>
    (list.some((t) => t.id === id) ? write(templatesKey, list.map((t) => (t.id === id ? { ...t, name: clean } : t))) : { ok: false, reason: "not_found" }));
  function deleteTemplate(id) {
    const cur = templates();
    if (!cur.ok) return { ok: false, reason: cur.reason };
    if (!cur.templates.some((t) => t.id === id)) return { ok: false, reason: "not_found" };
    return write(templatesKey, cur.templates.filter((t) => t.id !== id));
  }

  function storageInfo() {
    return { location: storage ? "this browser only (local storage)" : "unavailable", synced: false, namespace: ns };
  }

  return { list, get, save, rename, duplicate, discard, supersede, templates, saveTemplate, renameTemplate, deleteTemplate, storageInfo, namespace: ns };
}

/**
 * Start a draft from a filtered view (position, watchlist, research evidence,
 * portfolio). Selected subjects, the cutoff and the rows the filter excluded
 * all carry over; excluded rows stay visible as exclusions, never dropped.
 */
export function draftFromView(view, { template = "personal_risk_review", now = new Date().toISOString(), name } = {}) {
  const t = TEMPLATES.find((x) => x.id === template) || TEMPLATES[0];
  const subjects = (view.selected || []).map((s) => ({ id: s.id, kind: s.kind, label: s.label }));
  const excluded = (view.excluded || []).map((s) => ({ id: s.id, kind: s.kind, label: s.label, reason: s.reason || "filtered_out" }));
  return {
    name: name || `${t.label} · ${(view.cutoff || now).slice(0, 10)}`,
    status: "draft",
    template_id: t.id,
    origin: { source: view.source || "direct", route: view.route || null, filters: view.filters || {} },
    book_id: view.book_id || null,
    scope: { subjects, excluded, cutoff: view.cutoff || null },
    layout: { sections: t.sections.slice(), notes_enabled: t.sections.includes("notes") },
    scenarios: t.scenarios.map((s) => ({ ...s })),
    output_mode: t.output_mode || "standard",
    recipients: [],
    notes: [],
    revision_digest: null,
  };
}

/** Switching book clears every piece of book-bound context. */
export function switchBook(draft, bookId) {
  return {
    ...draft,
    book_id: bookId,
    scope: { subjects: [], excluded: [], cutoff: null },
    recipients: [],
    notes: [],
    revision_digest: null,
    revision: null,
    status: "draft",
  };
}

/** Map-backed Storage for tests and for browsers that deny localStorage. */
export function memoryStorage({ quotaBytes = Infinity, deny = false } = {}) {
  const m = new Map();
  const size = () => [...m.entries()].reduce((n, [k, v]) => n + k.length + v.length, 0);
  const err = (name) => Object.assign(new Error(name), { name });
  return {
    getItem(k) { if (deny) throw err("SecurityError"); return m.has(k) ? m.get(k) : null; },
    setItem(k, v) {
      if (deny) throw err("SecurityError");
      const prev = m.get(k);
      m.set(k, String(v));
      if (size() > quotaBytes) { if (prev == null) m.delete(k); else m.set(k, prev); throw err("QuotaExceededError"); }
    },
    removeItem(k) { if (deny) throw err("SecurityError"); m.delete(k); },
    key(i) { return [...m.keys()][i] ?? null; },
    get length() { return m.size; },
    _map: m,
  };
}
