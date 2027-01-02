/**
 * worker/lib/review-incidents-d1.js — the incident part of the ReviewerStore
 * contract (worker/lib/reviewer-store.js) on migration 0073 (#232), and what
 * the scan needs to raise incidents.
 *
 * append() must be synchronous for applyAction(), so it queues. casIncident()
 * writes the queued entry and the change in one batch, both under the same
 * version condition: a writer that lost the race changes nothing and leaves no
 * entry that claims it did. A caller awaits flush() before it answers, so a
 * refusal is stored before the caller hears of it.
 *
 * Reports live in the store of #234 (report_records). An attached report is an
 * `attach_report` entry in the history of the incident, so the link is as
 * lasting as the history, and there is no second copy of it.
 */

import { ReviewHistory } from "./review-queue-d1.js";
import { GENESIS, refOf } from "./reviewer-store.js";
import { hashOf, readInBlocks } from "./review-queue-producers.js";
import { D1ReportRecords } from "./report-records-d1.js";

const ref = (id) => `incident:${id}`;

const base = (r) => ({
  id: r.id, subject: r.subject_id, subject_type: r.subject_type, class: r.class, kind: r.kind, rating_change_asserted: r.rating_change_asserted === 1,
  severity: r.severity, status: r.status, opened_at: r.opened_at, last_event_at: r.last_event_at, assignee: r.assignee, version: r.version,
});

export class D1IncidentStore extends ReviewHistory {
  /** role: written to the history in place of the contract's word "reviewer". */
  constructor(db, { role = null } = {}) { super(db); this.role = role; this.queued = []; }

  append(entry) {
    this.queued.push([refOf(entry), entry.role === "reviewer" ? { ...entry, role: this.role } : { ...entry }]);
  }

  async flush() {
    const entries = this.queued;
    this.queued = [];
    if (entries.length) await this.retry(async () => this.db.batch((await this.next(entries)).map((r) => this.insert(r))));
  }

  /** For the list: every column, no snapshots, history or event ids (their number is right). */
  async scanIncidents() {
    const rows = await readInBlocks(this.db, "SELECT id, subject_type, subject_id, class, kind, rating_change_asserted, severity, status, opened_at, last_event_at, event_count, attribution_status, assignee, version FROM review_incidents WHERE id > ? ORDER BY id LIMIT ?", "", "id");
    return rows.sort((a, b) => a.opened_at - b.opened_at || (a.id < b.id ? -1 : 1)).map((r) => ({ ...base(r), event_ids: new Array(r.event_count).fill(null), attribution: r.attribution_status ? { status: r.attribution_status } : null }));
  }

  async getIncident(id) {
    const r = await this.db.prepare("SELECT * FROM review_incidents WHERE id = ?").bind(id).first();
    if (!r) return null;
    const events = await this.events(id);
    const history = (await this.history(ref(id))).map((h) => h.entry).filter((e) => e.after?.version && !e.refused);
    return { ...base(r), ...JSON.parse(r.detail_json), events, event_ids: events.map((e) => e.id), history,
      dispositions: history.filter((e) => e.action === "disposition"),
      reports: history.filter((e) => e.action === "attach_report").map((e) => ({ report_id: e.report_id, content_hash: e.content_hash, attached_at: e.at, attached_by: e.actor })) };
  }

  getReport(id) { return new D1ReportRecords(this.db).get(id); }

  async events(id) {
    return (await this.db.prepare("SELECT event_json FROM review_incident_events WHERE incident_id = ? ORDER BY at, id").bind(id).all()).results.map((e) => JSON.parse(e.event_json));
  }

  async #change(id, expected, entry, statement) {
    return this.retry(async () => {
      const [row] = await this.next([[ref(id), entry]]);
      const out = await this.db.batch([
        this.db.prepare(`INSERT INTO review_queue_history (seq, ref, entry_json, prev_hash, entry_hash)
          SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM review_incidents WHERE id = ? AND version = ?)`).bind(...row, id, expected),
        ...statement(),
      ]);
      return out[out.length - 1].meta.changes === 1;
    });
  }

  async casIncident(id, expected, next) {
    if (next.id !== id || next.version !== expected + 1) throw new TypeError("next must keep the id and advance the version by one");
    const [, entry] = this.queued.pop() ?? [];
    if (!entry) throw new Error("a change needs its history entry");
    await this.flush();
    return this.#change(id, expected, entry, () => [
      this.db.prepare("UPDATE review_incidents SET status = ?, assignee = ?, version = ? WHERE id = ? AND version = ?").bind(next.status, next.assignee ?? null, next.version, id, expected),
    ]);
  }

  async history(r) {
    return (await this.db.prepare("SELECT * FROM review_queue_history WHERE ref = ? ORDER BY seq").bind(r).all()).results.map(stored);
  }

  async verifyChain() {
    let prev = GENESIS, n = 0;
    for (const e of (await readInBlocks(this.db, "SELECT * FROM review_queue_history WHERE seq > ? ORDER BY seq LIMIT ?", 0, "seq")).map(stored)) {
      const { entry_hash, ...body } = e;
      if (e.prev_hash !== prev || hashOf(body) !== entry_hash) return { ok: false, broken_at: e.seq };
      prev = entry_hash; n++;
    }
    return { ok: true, length: n, head: prev };
  }

  /* ---------- raising incidents ---------- */

  async hasEvent(id) { return !!(await this.db.prepare("SELECT 1 AS x FROM review_incident_events WHERE id = ?").bind(id).first()); }

  /** The subject's latest incident that is not dispositioned, or null. */
  async active(subject_type, subject_id) {
    const r = await this.db.prepare("SELECT id FROM review_incidents WHERE subject_type = ? AND subject_id = ? AND status <> 'dispositioned' ORDER BY last_event_at DESC, id LIMIT 1").bind(subject_type, subject_id).first();
    return r ? this.getIncident(r.id) : null;
  }

  #event(incidentId, e) {
    return this.db.prepare("INSERT INTO review_incident_events (id, incident_id, type, at, event_json) VALUES (?, ?, ?, ?, ?)").bind(e.id, incidentId, e.type, e.at, JSON.stringify(e));
  }

  /** A new incident, its first event and its "create" entry: all or none. */
  async create(i, event, entry) {
    await this.retry(async () => {
      const [row] = await this.next([[ref(i.id), entry]]);
      await this.db.batch([
        this.insert(row),
        this.db.prepare(`INSERT INTO review_incidents (id, subject_type, subject_id, class, kind, rating_change_asserted, severity, status, opened_at, last_event_at, event_count, attribution_status, assignee, version, detail_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, 1, ?, NULL, 1, ?)`)
          .bind(i.id, i.subject_type, i.subject, i.class, i.kind, i.rating_change_asserted ? 1 : 0, i.severity, i.opened_at, i.last_event_at, i.attribution?.status ?? null, detail(i)),
        this.#event(i.id, event),
      ]);
    });
  }

  /** An event added to an incident a reviewer may be looking at: false when its version moved. */
  async join(from, to, event, entry) {
    return this.#change(from.id, from.version, entry, () => [
      this.db.prepare(`INSERT INTO review_incident_events (id, incident_id, type, at, event_json)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM review_incidents WHERE id = ? AND version = ?)`).bind(event.id, from.id, event.type, event.at, JSON.stringify(event), from.id, from.version),
      this.db.prepare(`UPDATE review_incidents SET kind = ?, rating_change_asserted = ?, severity = ?, last_event_at = ?, event_count = ?, attribution_status = ?, detail_json = ?, version = version + 1
        WHERE id = ? AND version = ?`).bind(to.kind, to.rating_change_asserted ? 1 : 0, to.severity, to.last_event_at, to.event_ids.length, to.attribution?.status ?? null, detail(to), from.id, from.version),
    ]);
  }

  async cursor(cohort) { return (await this.db.prepare("SELECT event_id FROM review_incident_cursors WHERE cohort_id = ?").bind(cohort).first())?.event_id ?? null; }
  async advance(cohort, event_id, now) {
    await this.db.prepare(`INSERT INTO review_incident_cursors (cohort_id, event_id, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (cohort_id) DO UPDATE SET event_id = excluded.event_id, updated_at = excluded.updated_at WHERE excluded.event_id > event_id`).bind(cohort, event_id, now).run();
  }
}

const detail = (i) => JSON.stringify({ snapshots: i.snapshots ?? null, attribution: i.attribution ?? null, evidence_diff: i.evidence_diff ?? null });
const stored = (r) => ({ seq: r.seq, ref: r.ref, prev_hash: r.prev_hash, entry: JSON.parse(r.entry_json), entry_hash: r.entry_hash });
