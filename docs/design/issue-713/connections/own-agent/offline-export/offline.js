import { offlineExportFixture } from "../../../../../../test/fixtures/portfolio/offline-export.mjs";
import { readPacket, MAX_PACKET_BYTES } from "../../../../../../assets/js/pro/offline-reader.js";
import { esc, deliver, browserDownload } from "../../../../../../assets/js/pro/export.js";

const scenarioField = document.querySelector("#scenario");
const params = new URLSearchParams(location.search);
if ([...scenarioField.options].some((item) => item.value === params.get("scenario"))) scenarioField.value = params.get("scenario");
const fixture = offlineExportFixture({ scenario: scenarioField.value });
const panel = document.querySelector("#export-panel");
const exportFeedback = document.querySelector("#export-feedback");
const file = document.querySelector("#file");
const readFeedback = document.querySelector("#read-feedback");
const verified = document.querySelector("#verified");
let reviewing = false;
let readSequence = 0;
const format = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const metadata = (term, value) => `<div><dt>${esc(term)}</dt><dd>${esc(value)}</dd></div>`;

scenarioField.addEventListener("change", () => {
  params.set("scenario", scenarioField.value);
  location.search = params.toString();
});

function renderExport(ready, focus) {
  if (!ready.ok) {
    panel.innerHTML = ready.code === "source_restricted"
      ? '<p>Source permissions prevent this export. Review the book’s evidence permissions before trying again.</p>'
      : '<p>This book’s export policy does not allow a new packet. You can still verify a copy on this device.</p>';
    if (focus) document.querySelector("#export").focus();
    return;
  }
  const packet = ready.packet;
  panel.innerHTML = `<dl class="info">
      ${metadata("Book", packet.book.alias)}${metadata("Revision", packet.revision)}
      ${metadata("Data cutoff", format.format(Date.parse(packet.cutoff)) + " UTC")}
      ${metadata("Personal export", "Included with Pro")}
    </dl>
    <details><summary>Fields in the packet</summary>
      <p>Account aliases, holding values, loan inputs, cash flows, units, evidence references, and correction status at export.</p>
      <p>Excluded: client identifiers, internal notes, wallet addresses and authentication material.</p>
    </details>
    ${reviewing ? `<p class="notice">${esc(ready.warning)}</p>
      <p>Personal analysis only. This JSON includes a checksum and has no issuer signature.</p>
      <div class="actions"><button type="button" class="primary" data-action="download">Download JSON</button>
      <button type="button" data-action="cancel">Cancel</button></div>`
    : '<div class="actions"><button type="button" class="primary" data-action="review">Review offline export</button></div>'}`;
  if (focus) panel.querySelector(`[data-action="${focus}"]`)?.focus();
}

panel.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;
  if (action === "review") {
    reviewing = true;
    exportFeedback.textContent = "";
    renderExport(fixture.preview(), "download");
    return;
  }
  if (action === "cancel") {
    reviewing = false;
    exportFeedback.textContent = "Export cancelled.";
    renderExport(fixture.preview(), "review");
    return;
  }
  target.disabled = true;
  const result = fixture.download();
  reviewing = false;
  if (!result.ok) {
    exportFeedback.textContent = result.code === "export_denied_by_policy"
      ? "The export policy changed after review. No download started." : "The snapshot is unavailable. No download started.";
    renderExport(result, "review");
    return;
  }
  const download = await deliver({ download: browserDownload }, result.file);
  exportFeedback.textContent = download.delivered || download.outcome === "requested"
    ? "Download requested. Check your browser downloads." : "The browser did not start the download. Review the export and retry.";
  renderExport(fixture.preview(), "review");
});

const failures = {
  unreadable: "The file could not be read. Choose a complete JSON packet.",
  invalid_digest: "Checksum failed. The file changed or the checksum is missing.",
  unknown_version: "Unknown packet version. Use a reader that supports this schema or export a new packet.",
  invalid_packet: "The packet data is incomplete or invalid. Export a fresh authorized packet.",
};

function showResult(result) {
  if (result.state !== "checksum_ok" || !result.matches_published) {
    readFeedback.textContent = failures[result.state] ?? "Checksum passed, but the published figures did not match the recomputation.";
    verified.innerHTML = '<p class="muted">No portfolio values were displayed. <a href="#export">Return to export</a></p>';
    return;
  }
  readFeedback.textContent = "Checksum passed. Issuer unverified.";
  const r = result.recomputed;
  verified.innerHTML = `<p><strong>${result.freshness === "expired" ? "Expired snapshot" : "Historical snapshot"}</strong>
      · ${esc(format.format(Date.parse(result.as_of)))} UTC</p>
    <p class="muted">Current status is unknown offline.${result.correction_at_export === "superseded_at_export" ? " Already superseded at export." : result.correction_at_export === "unconfirmed_at_export" ? " Not confirmed as the latest version at export." : ""}</p>
    <dl class="info">
      ${metadata("Revision", result.revision)}${metadata("Supported subtotal", "USD " + r.subtotal_usd)}
      ${metadata("Flow-adjusted P&L", "USD " + r.pnl_usd)}${metadata("Linked return", r.linked_return_pct == null ? "Unavailable" : r.linked_return_pct + "%")}
      ${metadata("Unsupported holdings", r.unsupported.join(", ") || "None recorded")}
    </dl>
    ${r.loans.filter((loan) => loan.breached).map((loan) => `<p>Breached scope <strong>${esc(loan.scope)}</strong> · HF ${esc(loan.health_factor)} · USD ${esc(loan.deficit_usd)} deficit</p>`).join("")}
    <p><a href="#export">Review a fresh authorized export</a></p>`;
}

file.addEventListener("change", async () => {
  const selected = file.files[0];
  if (!selected) return;
  const latest = ++readSequence;
  readFeedback.textContent = "Reading the local file…";
  verified.replaceChildren();
  let result;
  try {
    result = selected.size <= MAX_PACKET_BYTES ? readPacket(await selected.text()) : { state: "unreadable" };
  } catch {
    result = { state: "unreadable" };
  }
  if (readSequence === latest) showResult(result);
});
document.querySelector("#examples").addEventListener("click", (event) => {
  const kind = event.target.closest("[data-example]")?.dataset.example;
  if (!kind) return;
  readSequence++;
  file.value = "";
  const { text, now } = fixture.example(kind);
  showResult(readPacket(text, { now }));
});

renderExport(fixture.preview());
