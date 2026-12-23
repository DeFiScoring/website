import { desktopAgent } from "../../../../../test/fixtures/portfolio/desktop-agent.mjs";
import { browserDownload, deliver } from "../../../../../assets/js/pro/export.js";

const scenarioField = document.querySelector("#scenario");
const params = new URLSearchParams(location.search);
const scenario = [...scenarioField.options].some((o) => o.value === params.get("scenario")) ? params.get("scenario") : "owner";
const agent = desktopAgent({ scenario });
const card = agent.setup();
const setup = document.querySelector("#setup");
const results = document.querySelector("#results");
const history = document.querySelector("#history");
const offline = document.querySelector("#offline");
const feedback = document.querySelector("#feedback");
const fileFeedback = document.querySelector("#file-feedback");
const state = { online: true };
const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const utc = (stamp) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(stamp)) + " UTC";
const action = (id, label, primary = false) => `<button type="button" data-action="${id}"${primary ? ' class="primary"' : ""}>${label}</button>`;
const info = (label, value) => `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`;

scenarioField.value = scenario;
scenarioField.addEventListener("change", () => {
  params.set("scenario", scenarioField.value);
  location.search = params.toString();
});

const message = {
  network_unavailable: "Network unavailable. Restore the connection and run the check again.",
  renewal_failed: "Authorization renewal failed. Review a fresh grant to reconnect.",
  capability_missing: "The desktop client does not have the required read permission.",
  unsupported_protocol_version: "Protocol revision unsupported. Use a compatible client or the permitted offline file.",
  denied: "Access denied. No portfolio values were returned.",
  revoked: "Grant revoked. The next read disclosed zero fields.",
  stale_evidence: "The pinned evidence is stale. Refresh the book in DeFi Scoring and review a new grant.",
  evidence_unavailable: "Approved evidence is unavailable. Check the book's evidence coverage in DeFi Scoring before trying again.",
  no_authorized_portfolio: "This grant has no visible portfolio. Check book access in DeFi Scoring.",
  data_quota_exhausted: "The data quota is exhausted. Wait for the next quota window before running the check again.",
  resource_discovery_failed: "The configured Worker could not be verified. Check the approved endpoint.",
};

function renderSetup(focus) {
  const session = agent.inspect();
  if (state.preview) {
    const p = state.preview;
    setup.innerHTML = `<h3>Review permissions</h3><dl class="info">
      ${info("Recipient", p.host.name)}${info("Book", "North")}${info("Revision", p.revision)}${info("Expires", utc(p.expires_at))}
      </dl><details><summary>Exact outgoing fields</summary>${Object.entries(p.outgoing_fields).map(([tool, fields]) =>
        `<h4>${escape(tool)}</h4><ul>${fields.map((field) => `<li>${escape(field)}</li>`).join("")}</ul>`).join("")}</details>
      <div class="actions">${action("approve", "Approve fixture grant", true)}${action("cancel", "Cancel")}</div>`;
  } else if (session?.active) {
    setup.innerHTML = `<dl class="info active-grant">${info("Grant", session.grant_id)}${info("Approved scope", "North · " + session.revision)}
      ${info("Expires", utc(session.expires_at))}${info("MCP protocol", session.protocol)}
      ${info("Data units used", session.data_units)}${info("DeFi Scoring hosted tokens", session.hosted_tokens)}</dl>
      <div class="actions">${state.confirmRevoke ? action("revoke", "Confirm revoke") + action("keep", "Keep grant")
        : action("read", "Run compatibility check", true) + action("denied", "Check denied book")
          + action("network", state.online ? "Simulate network loss" : "Restore network") + action("confirm", "Revoke grant")}</div>`;
  } else {
    setup.innerHTML = card.enable ? `<details><summary>Client, transport and authorization</summary>
      <dl class="info">${info("Reference client version", card.client_version)}${info("Last fixture verification", card.tested_at)}
        ${info("Transport", "Outbound HTTPS · no inbound port")}${info("OAuth profile", card.oauth)}</dl></details>
      <div class="actions">${action("review", session ? "Review a new grant" : "Review desktop access", true)}
        ${session ? action("revoked", "Verify revoked read") : ""}</div>`
      : `<p class="notice">${escape(card.reason)}</p>`;
  }
  if (focus) setup.querySelector(`[data-action="${focus}"]`)?.focus();
}

function renderResult() {
  const result = state.result;
  if (!result) {
    results.innerHTML = "<p>Run the read check to verify portfolio access.</p>";
  } else if (!result.ok) {
    results.innerHTML = `<p class="notice">${escape(message[result.outcome] ?? "The check stopped without returning portfolio values.")}</p>`;
  } else {
    results.innerHTML = `<p><strong>Read check passed</strong> · ${escape(result.snapshot.revision)} · ${escape(utc(result.snapshot.cutoff))}</p>
      <dl class="info">${info("Authorized aliases", result.list.items.map((b) => b.alias).join(", "))}
      ${info("Supported subtotal", "USD " + result.snapshot.subtotal_usd)}
      ${info("Flow entries read", result.flows.items.length)}${info("Holdings assessed", result.snapshot.coverage.holdings_assessed + " / " + result.snapshot.coverage.holdings_total)}</dl>
      <p>ETHX −15% health factors</p><ul>${result.models.differences.map((r) =>
        `<li>${escape(r.scope.split("|")[1])} · ${escape(r.a)} → ${escape(r.b)}</li>`).join("")}</ul>
      <p class="muted">Source references: ${escape(result.snapshot.provenance.map((p) => p.id).join(", "))}</p>`;
  }
  const rows = agent.history();
  if (rows.length) history.innerHTML = rows.map((r) => `<div class="receipt">
    <p><strong>${escape(r.tool)}</strong></p><p class="meta">${escape(utc(r.at))} · ${escape(r.revision)}</p>
    <p>${r.fields} fields · ${escape(r.outcome.replaceAll("_", " "))}</p></div>`).join("");
}

function renderFile(focus) {
  const file = agent.fileScope;
  offline.innerHTML = file.allowed ? `<dl class="info">${info("Book and revision", file.alias + " · " + file.revision)}
    ${info("Cutoff", utc(file.cutoff))}</dl><div class="actions">${state.confirmFile
      ? action("download", "Download JSON", true) + action("cancel-file", "Cancel") : action("export", "Review offline export")}</div>`
    : '<p class="notice">Your organization has disabled file export.</p>';
  if (focus) offline.querySelector(`[data-action="${focus}"]`)?.focus();
}

setup.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-action]");
  if (!target || state.busy) return;
  state.busy = true;
  target.disabled = true;
  let focus = target.dataset.action;
  try {
    switch (focus) {
      case "review": {
        feedback.textContent = "Checking the Worker and OAuth scopes…";
        const result = await agent.begin();
        state.preview = result.preview;
        feedback.textContent = result.ok ? "" : message[result.code] ?? "Unable to prepare the grant.";
        if (result.ok) focus = "approve";
        break;
      }
      case "approve": {
        feedback.textContent = "Authorizing the reference client…";
        const result = await agent.approve();
        state.preview = null;
        feedback.textContent = result.ok ? "Fixture grant active." : message[result.code] ?? "Authorization interrupted. Review a new grant.";
        focus = result.ok ? "read" : "review";
        break;
      }
      case "cancel":
        agent.cancel();
        state.preview = null;
        feedback.textContent = "Cancelled. No grant was issued.";
        focus = "review";
        break;
      case "read":
      case "revoked":
        feedback.textContent = "Checking approved reads…";
        state.result = await agent.read();
        feedback.textContent = state.result.ok ? "Compatibility check complete." : "Read check stopped. See the compatibility result.";
        break;
      case "denied": {
        const result = await agent.deny();
        feedback.textContent = result.code === "not_available" ? "Different book denied. Zero fields disclosed." : message[result.outcome] ?? "Unexpected permission result.";
        break;
      }
      case "network":
        state.online = !state.online;
        agent.setOnline(state.online);
        if (!state.online) state.result = await agent.read();
        feedback.textContent = state.online ? "Network restored. Run a fresh check." : "Desktop connection interrupted.";
        break;
      case "confirm":
        state.confirmRevoke = true;
        focus = "revoke";
        break;
      case "keep":
        state.confirmRevoke = false;
        focus = "confirm";
        break;
      case "revoke":
        agent.revoke();
        agent.setOnline(true);
        state.online = true;
        state.confirmRevoke = false;
        state.result = null;
        feedback.textContent = "Grant revoked in DeFi Scoring.";
        focus = "revoked";
        break;
    }
  } catch {
    feedback.textContent = "The fixture was interrupted. Try this step again.";
  } finally {
    state.busy = false;
    renderSetup(focus);
    renderResult();
  }
});

offline.addEventListener("click", async (event) => {
  const id = event.target.closest("[data-action]")?.dataset.action;
  if (!id) return;
  state.confirmFile = id === "export";
  if (state.confirmFile) {
    fileFeedback.textContent = "This snapshot does not update. Exported copies cannot be recalled.";
  } else if (id === "download") {
    const result = agent.exportFile();
    if (!result.ok) { fileFeedback.textContent = "File export is not permitted."; renderFile(); return; }
    const download = await deliver({ download: browserDownload }, result.file);
    fileFeedback.textContent = download.delivered || download.outcome === "requested"
      ? "Download requested. Check your browser downloads." : "The browser did not start the download. Review the export and retry.";
  } else {
    fileFeedback.textContent = "Export cancelled.";
  }
  renderFile(state.confirmFile ? "download" : "export");
});

renderSetup();
renderFile();
