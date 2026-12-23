// #870 synthetic source and export rights. Nothing is looked up while reading.
import { digestOf } from "../../../assets/js/pro/canon.js";
import { prepareOfflineJSON } from "../../../worker/lib/pro/offline-export.js";
import { buildPortfolioStore, POSITIONS, VALUATION, PERIODS, T0 } from "./book.mjs";

const DAY = 86_400_000;

export function offlineRights(rev, { permitted = true } = {}) {
  const sources = rev.provenance.map(({ id }) => ({ id, permits: ["personal"], fields: [{ subject: `field:${id}_offline_inputs`, source_revision: rev.revision }] }));
  return { sources, fieldRights: {
    mode: "fixture", territory: "syn-t1",
    register: { schema: "source-licences/1", licences: [{ licence_id: "lic-syn-offline", source: "Synthetic replay evidence",
      upstreams: ["synthetic"], decision_ref: "dec_offline010", state: "active", effective: "2026-06-01", redistribution: "display_and_export" }] },
    policies: { schema: "field-policy/1", policies: sources.map(({ id, fields }) => ({
      ...fields[0], policy_id: id, version: 1, kind: "raw", licence_id: "lic-syn-offline", status: "in_force",
      effective: "2026-06-01", decision_ref: "dec_offline011", synthetic: true, termination: "retain_evidence", retention_days: 90,
      processor: "cloudflare-worker", reviewer: "role:data_steward", onward_distribution: true,
      attribution: { text: "Source: synthetic portfolio evidence", mandatory: true },
      uses: permitted ? [{ channel: "json", mode: "raw", audiences: ["subscriber"], purposes: ["personal_review"], territories: ["syn-t1"] }] : [],
    })) },
  } };
}

export function offlineExportFixture({ scenario = "owner", book = buildPortfolioStore().books.get("book_north"), now = T0 } = {}) {
  const rev = book.revisions.at(-1);
  const policy = { export: scenario === "denied" || scenario === "strict_no_export" ? "denied" : "allowed" };
  const account = { id: "usr_a", plan: "pro", plan_status: "active" };
  const rights = { id: book.id, owner_id: "usr_a", kind: "personal", purpose: "personal_review", revisions: book.revisions.map((r) => r.revision) };
  const create = (selected = rev, clock = now) => prepareOfflineJSON({
    account, book: rights, flags: { pro_reports: true }, ...offlineRights(selected, { permitted: scenario !== "source_restricted" }), policy,
    snapshot: { book, rev: selected, positions: POSITIONS, valuation: VALUATION, returnPeriods: PERIODS, latest_revision: rev.revision, latest_checked_at: clock, now: clock },
  });
  return {
    preview: () => create(),
    download() {
      if (scenario === "withdrawn") policy.export = "denied";
      return create();
    },
    example(kind) {
      // Example files model pre-existing copies independently of current export
      // policy, with their original clock and trusted inputs frozen at creation.
      const previous = offlineExportFixture({ book, now: T0 });
      if (kind === "expired") return { text: previous.preview().file.text, now: T0 + 40 * DAY };
      const { packet, file } = previous.preview();
      if (kind === "changed") {
        packet.holdings[0].value_usd = "12501.00";
        return { text: JSON.stringify(packet), now: T0 };
      }
      if (kind === "unknown") {
        const { digest, ...payload } = packet;
        payload.schema = "ds-offline-packet/99";
        return { text: JSON.stringify({ ...payload, digest: digestOf(payload) }), now: T0 };
      }
      return { text: file.text, now: T0 };
    },
  };
}
