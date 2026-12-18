// #852 flow explorer: the frozen sample equals the reconcile and trace
// contracts' output, and the view model keeps the rules the screen relies on.
// Synthetic movements only; no network.
import fs from "node:fs";
import { render as renderSample } from "../scripts/flow-sample.mjs";
import { FLOW_SAMPLE as S } from "../assets/js/pro/flow-sample.js";
import { flowRows, flowSummary, compareRevisions, flowAttachment, revisionOf } from "../assets/js/pro/flow-view.js";
import { attachmentDraft, attachmentHandoff } from "../assets/js/pro/attachments.js";
import { buildRevision } from "../assets/js/pro/revision.js";
import { previewModel, defaultLayout } from "../assets/js/pro/composer.js";
import { TEMPLATES } from "../assets/js/pro/library.js";
import { toCSV, parseCSV, toPrintHTML } from "../assets/js/pro/export.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  " + String(JSON.stringify(d)).slice(0, 400)}`); };

check("the committed sample is exactly what the generator produces from the contracts",
  fs.readFileSync(new URL("../assets/js/pro/flow-sample.js", import.meta.url), "utf8") === renderSample());
check("the sample is labelled simulated", S.simulated === true && /simulated/.test(S.label));
check("no address appears in the sample the browser loads", !/0x[0-9a-f]{40}/i.test(renderSample()) && renderSample().includes("outside_book"));

const all = flowRows(S, {});
const swaps = all.rows.filter((r) => r.kind === "swap");
check("the 200-unit swap is one row", swaps.length === 1 && swaps[0].swap.gave.amount === "200" && swaps[0].swap.gave.symbol === "USDC", swaps);
check("its pool-leg detail is 399.50 over 3 hops, kept as venue activity", swaps[0].swap.pool_leg_inputs_total === "399.50" && swaps[0].swap.hops === 3 && /not member volume/.test(swaps[0].swap.venue_note));
check("the swap row's amount is the member's input, never input plus pool legs", swaps[0].amount === "200" && !JSON.stringify(all.rows).includes("599.5"));
check("no pool leg is a row of its own", !all.rows.some((r) => r.kind === "venue_leg"));
const cex = all.rows.find((r) => r.cites[0] === "eip155:1:0xcex:0");
check("a transfer to a labelled exchange deposit stays 'purpose not established' and says it is not a sale",
  cex.kind === "unresolved" && /does not make this a sale/.test(cex.notes.join(" ")), cex);
const unk = all.rows.find((r) => r.cites[0] === "eip155:1:0xunk:0");
check("unknown intent stays visible as its own row", unk && unk.kind === "unresolved" && unk.class_label === "Purpose not established");
const br = all.rows.find((r) => r.cites[0] === "eip155:1:0xbr:0");
check("the bridge send is pending, not received", /pending, not received/.test(br.notes.join(" ")));
const q = all.rows.find((r) => r.kind === "quarantine");
check("missing trace coverage is quarantined, shown and left out of totals", q && /Trace coverage missing/i.test(q.notes.join(" ")) && /Left out/.test(q.notes.join(" ")));

const sm = flowSummary(all.rows);
check("totals: 500 in, 40 out, fees 1.40 (0.40 swap fee + 1.00 fee on transfer)",
  sm.sums["contribution|USDC"] === "500" && sm.sums["withdrawal|USDC"] === "40" && sm.sums["cost|USDC"] === "1.40", sm.sums);
check("quarantined and swap rows are counted, never summed", sm.count.quarantine === 1 && sm.count.swap === 1 && !Object.keys(sm.sums).some((k) => k.startsWith("quarantine") || k.startsWith("swap")));

// One wallet: filter and re-read the boundary, never change membership.
const before = JSON.stringify(S.book);
const a = flowRows(S, { wallet: "wal_a" });
check("Wallet A view shows only flows that touch Wallet A", a.rows.length > 0 && a.rows.every((r) => r.wallets.includes("wal_a")), a.rows.map((r) => r.wallets));
const int = a.rows.find((r) => r.cites[0] === "eip155:1:0xint:0");
check("the A→B transfer is internal combined and crosses Wallet A's boundary alone, with the reason",
  int.kind === "internal_transfer" && int.own_kind === "unresolved" && /internal transfer/.test(int.boundary) && /not a deposit, withdrawal or sale/.test(int.boundary) && /membership is unchanged \(version 4\)/.test(int.boundary), int);
check("switching view does not mutate the historical membership", JSON.stringify(S.book) === before && S.book.membership_version === 4);
check("the combined view carries no boundary notes", all.rows.every((r) => r.boundary === null));

// Date and wallet filters.
const nov10 = flowRows(S, { from: "2026-11-10", to: "2026-11-20" });
check("a date filter keeps only rows inside the window", nov10.rows.length === 3 && nov10.rows.every((r) => r.at >= "2026-11-10" && r.at <= "2026-11-20"), nov10.rows.map((r) => r.at));
const bOnly = flowRows(S, { wallet: "wal_b", from: "2026-11-10" });
check("date and wallet filters combine", bOnly.rows.every((r) => r.wallets.includes("wal_b") && r.at >= "2026-11-10") && bOnly.rows.length === 4, bOnly.rows.map((r) => [r.at, r.wallets]));
const eth = flowRows(S, { asset: "ast_eth" });
check("an asset filter on the received token still finds the swap once", eth.rows.length === 1 && eth.rows[0].kind === "swap");
check("rows are in date order", all.rows.every((r, i, xs) => i === 0 || xs[i - 1].at <= r.at));

// Superseded revision.
const c = compareRevisions(S, "rev_2", "rev_1");
check("the comparison names the replaced receipt on each side", c.added.length === 1 && c.added[0].cites[0] === "eip155:1:0xunk:0" && c.added[0].amount === "75"
  && c.removed.length === 1 && c.removed[0].cites[0] === "eip155:1:0xunk_old:0" && c.removed[0].amount === "70", c);
check("both manifests are kept and differ", c.current.manifest_hash !== c.superseded.manifest_hash && /never merged/.test(c.note));
check("the superseded revision can be viewed and is marked superseded", revisionOf(S, "rev_1").superseded === true && flowRows(S, { revision: "rev_1" }).rows.some((r) => r.cites[0] === "eip155:1:0xunk_old:0"));
check("an unknown revision id falls back to the current one", revisionOf(S, "nope").revision_id === "rev_2");

// Local report: currency, units, fees and omissions stay visible.
const att = flowAttachment(S, a, { book_id: S.book.book_id });
const input = attachmentDraft({ book_id: S.book.book_id, cutoff: att.as_of, attachments: [att] });
const rev = buildRevision(input);
check("the flow section freezes into a report revision", rev.ok, rev);
const model = previewModel(rev.revision, defaultLayout(TEMPLATES.find((t) => t.id === "personal_risk_review").sections), { audience: "owner" });
const html = toPrintHTML(model);
check("print keeps the currency and units note", /token units/.test(html) && /Book currency USD/.test(html));
check("print keeps fees, the boundary reason and the left-out receipt",
  /Fee/.test(html) && /crosses that wallet&#39;s boundary|crosses that wallet's boundary/.test(html) && /left out/.test(html), html.slice(0, 200));
check("print names the revision, manifest and membership version", html.includes(a.revision.manifest_hash) && /membership version 4/.test(html));
check("print says the source range is incomplete", /incomplete: Base 2026-11-12/.test(html));
const csv = parseCSV(toCSV(model));
check("CSV carries the flow rows with evidence refs", csv.filter((r) => r.record_type === "attachment_row").length === att.rows.length && csv.some((r) => /eip155:1:0x/.test(r.detail || "")), csv.slice(0, 3));
const allAtt = flowAttachment(S, all, { book_id: S.book.book_id });
check("the combined report shows the swap once with its pool-leg row labelled", allAtt.rows.filter((r) => /Swap: gave/.test(r.label)).length === 1 && allAtt.rows.some((r) => /Pool-leg inputs/.test(r.label) && r.value === "399.50" && /not member volume/.test(r.state)));
const h = attachmentHandoff({ source: "flows", route: "/dashboard/flows/", book_id: S.book.book_id, cutoff: att.as_of, attachments: [att] });
check("the hand-off is a valid report-handoff/1 for the same book", h.schema === "report-handoff/1" && h.view.book_id === h.input.book_id);

console.log(`\npro-flows: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
