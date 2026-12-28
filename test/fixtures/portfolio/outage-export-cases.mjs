// #742: the price source stops while a report is being exported. One clock and one last source check feed
// the badge, the API, two MCP reads, the offline file and the Pro report; none may call an old figure current.
// Synthetic; no live host, browser or device.
import fs from "node:fs";
import * as V from "../../../worker/lib/ratings-v2.js";
import { renderCard } from "../../../worker/lib/rating-card.js";
import { readPacket } from "../../../assets/js/pro/offline-reader.js";
import { buildRevision, verifyRevision } from "../../../assets/js/pro/revision.js";
import { defaultLayout, previewModel, sourceFreshness } from "../../../assets/js/pro/composer.js";
import { toJSON, toCSV, toPrintHTML } from "../../../assets/js/pro/export.js";
import { prepareOfflineJSON } from "../../../worker/lib/pro/offline-export.js";
import { offlineRights } from "./offline-export.mjs";
import { mcpEnv } from "./mcp-env.mjs";
import { POSITIONS, VALUATION, PERIODS } from "./book.mjs";
import { AUTH_A, quotaCounter } from "../distribution/store.mjs";

const MIN = 60_000, H = 60 * MIN;
const iso = (t) => new Date(t).toISOString().replace(".000Z", "Z");
const EX = JSON.parse(fs.readFileSync(new URL("../pro-reports/ex-104.json", import.meta.url), "utf8"));

export async function outageExportCases(check) {
  const env = mcpEnv(), start = env.clock, subject = env.ratingSubject, store = env.ratingStore;
  const g = env.grant({ host: { id: "host_x", name: "Host X" }, scopes: ["portfolio:read", "rating:read"] });
  const mcp = async (name, args) => (await (await env.server.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { authorization: `Bearer ${g.token_for_oauth_layer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }))).json()).result;
  const api = async () => {
    const r = await V.routeV2(new Request(`https://fixture.invalid/v2/ratings/asset/${subject}`), { store, ctxFor: () => ({ auth: AUTH_A, quota: quotaCounter(), now: env.clock }) });
    return { status: r.status, body: await r.json() };
  };
  // The report's inputs were read at the source check the other channels use.
  const shift = start - Date.parse(EX.cutoff);
  const at = (t) => iso(Date.parse(t) + shift);
  const moved = JSON.parse(JSON.stringify(EX), (k, v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT[\d:]+(\.\d+)?Z$/.test(v) ? at(v) : v));
  const built = buildRevision(moved);
  const report = built.revision, layout = defaultLayout();
  const files = (preview) => [toJSON(preview), toCSV(preview), toPrintHTML(preview)].map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
  const book = env.pstore.books.get("book_north"), rev = book.revisions.at(-1);
  const download = () => prepareOfflineJSON({ account: { id: "usr_a", plan: "pro", plan_status: "active" }, flags: { pro_reports: true }, policy: { export: "allowed" },
    book: { id: book.id, owner_id: "usr_a", kind: "personal", purpose: "personal_review", revisions: book.revisions.map((r) => r.revision) }, ...offlineRights(rev),
    snapshot: { book, rev, positions: POSITIONS, valuation: VALUATION, returnPeriods: PERIODS, latest_revision: rev.revision, latest_checked_at: store.publication.checked_at, now: env.clock } });

  let held = null; // the page's copy of the API answer, as a badge that is already on screen has it
  const read = async () => {
    const a = await api(), offline = download();
    if (a.status === 200) held = a.body;
    const card = (body) => renderCard(body, { now: env.clock, max_age_ms: 365 * 24 * H, rights: { display: true } });
    return { api: a, badge: card(a.body), open_badge: card(held), rating: (await mcp("get_rating", { kind: "asset", subject })), portfolio: (await mcp("get_portfolio_snapshot", { book: "book_north" })).structuredContent,
      offline, opened: readPacket(offline.file.text, { now: env.clock }), report: sourceFreshness(report, { now: iso(env.clock) }), preview: previewModel(report, layout, { now: iso(env.clock) }) };
  };

  const before = await read(), value = String(before.api.body.rating?.value);
  check("control: badge, API, MCP and offline file all serve the figure while the source is checked", before.api.status === 200 && before.badge.state === "live" && before.badge.html.includes(value)
    && before.rating.structuredContent?.rating?.value === before.api.body.rating.value && before.portfolio.status !== "stale_evidence" && before.offline.packet.correction_at_export.status === "current_at_export", before);
  check("control: the report can be exported and is dated at the same check", built.ok && before.report.status === "current" && Date.parse(report.cutoff) === start, [built.error, before.report]);
  const firstFiles = files(before.preview);

  // The export was opened at the check above. The source stops; the reader presses Download 16 minutes later.
  env.clock = start + 16 * MIN;
  const out = await read();
  const none = (x) => !JSON.stringify(x).includes(`"${value}"`) && !JSON.stringify(x).includes(`>${value}<`);
  check("outage: the API answers stale without the figure", out.api.status === 503 && out.api.body.error?.code === "stale" && !out.api.body.rating && none(out.api.body), out.api);
  check("outage: the badge withholds the figure from the page and from a screen reader", ["badge", "open_badge"].every((k) => out[k].state === "withheld" && !out[k].html.includes(value) && !out[k].sr_text.includes(value)), [out.badge, out.open_badge]);
  check("outage: MCP gives neither the rating nor the portfolio figure", out.rating.structuredContent?.rating?.value == null && /stale/.test(JSON.stringify(out.rating)) && out.portfolio.status === "stale_evidence" && !out.portfolio.holdings, [out.rating, out.portfolio]);
  check("outage: the file finished during it does not call itself current, and still verifies", out.offline.ok && out.offline.packet.correction_at_export.status === "unconfirmed_at_export" && out.opened.state === "checksum_ok" && out.offline.packet.cutoff === before.offline.packet.cutoff, out.offline.packet?.correction_at_export);
  check("outage: the report's three files are the same bytes, with the time of the last good check", files(out.preview) === firstFiles && firstFiles.includes(report.cutoff) && verifyRevision(report).ok !== false, null);

  env.clock = start + 25 * H;
  const later = await read();
  check("a day later the report is stale too, and can only go out as a historical one", later.report.status === "stale" && later.preview.status === "choose_historical_or_refresh"
    && previewModel(report, layout, { now: iso(env.clock), mode: "historical" }).status !== "choose_historical_or_refresh", [later.report, later.preview.status]);
  check("…and the other channels still withhold", later.api.status === 503 && later.badge.state === "withheld" && later.portfolio.status === "stale_evidence", null);

  env.confirm();
  const back = await read();
  check("recovery: a new source check brings the figure back on badge, API, MCP and file", back.api.status === 200 && back.badge.state === "live" && back.rating.structuredContent?.rating?.value === before.api.body.rating.value
    && back.portfolio.status !== "stale_evidence" && back.offline.packet.correction_at_export.status === "current_at_export", back);
  check("recovery: the old report does not become current by itself", back.report.status === "stale" && back.preview.status === "choose_historical_or_refresh", back.report);
}
