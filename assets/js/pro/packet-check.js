// assets/js/pro/packet-check.js
// ----------------------------------------------------------------------------
// "Check an offline packet" on the Reports page (#870). Opens a file the person
// picks, checks its checksum and recomputes its figures on this device. Needs
// no account or plan. No figure is shown unless both the checksum and the
// recomputation agree.
// ----------------------------------------------------------------------------

import { esc } from "./export.js";
import { MAX_PACKET_BYTES, readPacket } from "./offline-reader.js";

const FAILED = {
  unreadable: "This file could not be read. Choose a complete offline packet.",
  invalid_digest: "The checksum does not match. The file was changed or is incomplete.",
  unknown_version: "This packet has a version this page does not know.",
  invalid_packet: "The packet is incomplete. Download a new one from the report.",
  mismatch: "The checksum matches, but the figures in the file do not add up to the totals it states.",
};
const LATER = {
  superseded_at_export: " A newer version already existed when it was downloaded.",
  unconfirmed_at_export: " It was not confirmed as the newest version when it was downloaded.",
};

/** What the page says about one file. */
export function packetResultHTML(result) {
  const state = result.state === "checksum_ok" && !result.matches_published ? "mismatch" : result.state;
  if (state !== "checksum_ok") return `<p class="pr-warn" data-packet="${esc(state)}">${esc(FAILED[state] || FAILED.unreadable)} No figures are shown.</p>`;
  const r = result.recomputed, row = (k, v) => `<dt class="pr-muted">${esc(k)}</dt><dd style="margin:0 0 8px">${esc(v)}</dd>`;
  return `<p data-packet="${esc(result.freshness)}"><strong>The checksum matches and the figures add up.</strong> The file does not prove who made it.</p>
  ${result.simulated ? `<p class="pr-muted">${esc(result.simulated)}</p>` : ""}
  <p class="${result.freshness === "expired" ? "pr-warn" : "pr-muted"}">${result.freshness === "expired" ? "Old data. " : ""}Figures as of ${esc(result.as_of)}. This page cannot tell whether they are still current.${esc(LATER[result.correction_at_export] || "")}</p>
  <dl aria-label="Recomputed figures">
  ${row("Assets counted", `${r.subtotal_usd} USD`)}
  ${row("Not counted", (r.unsupported_assets || r.unsupported).join(", ") || "None")}
  ${r.loans.map((l) => row(`Health factor, ${l.scope.split("|").slice(0, -1).join(" · ")}`, l.health_factor === null ? "Cannot be computed" : `${l.health_factor}${l.breached ? `, below the liquidation line by ${l.deficit_usd} USD` : ""}`)).join("")}
  ${r.pnl_usd === null ? "" : row("Profit or loss after deposits and withdrawals", `${r.pnl_usd} USD`)}
  </dl>`;
}

/** Adds the check to `parent`. */
export function mountPacketCheck(parent) {
  const box = document.createElement("details");
  box.className = "pr-card"; box.id = "pr-check";
  box.innerHTML = `<summary>Check an offline packet</summary>
  <p class="pr-muted">The file is read on this device and is not uploaded.</p>
  <label class="pr-label" for="pr-check-file">Offline packet (JSON)</label>
  <input id="pr-check-file" class="pr-input" type="file" accept=".json,application/json">
  <div id="pr-check-result" role="status"></div>`;
  parent.append(box);
  const input = box.querySelector("input"), out = box.querySelector("#pr-check-result");
  let latest = 0;
  input.addEventListener("change", async () => {
    const file = input.files[0], turn = ++latest;
    out.innerHTML = "";
    if (!file) return;
    let result = { state: "unreadable" };
    try { if (file.size <= MAX_PACKET_BYTES) result = readPacket(await file.text()); } catch { /* unreadable */ }
    // A second file may have been picked while this one was read.
    if (turn === latest) out.innerHTML = packetResultHTML(result);
  });
}
