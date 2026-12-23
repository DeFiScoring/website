import { HOSTS, hostConnections } from "../../../../test/fixtures/portfolio/host-connections.mjs";

const params = new URLSearchParams(location.search);
const scenarioField = document.querySelector("#scenario");
const scenario = [...scenarioField.options].some((o) => o.value === params.get("scenario")) ? params.get("scenario") : "owner";
const platform = matchMedia("(max-width: 640px)").matches ? "mobile" : params.get("platform") === "desktop" ? "desktop" : "web";
const connections = hostConnections({ platform, scenario });
const states = Object.fromEntries(Object.keys(HOSTS).map((id) => [id, { selection: "public" }]));
const receipts = document.querySelector("#receipts");

scenarioField.value = scenario;
scenarioField.addEventListener("change", () => {
  params.set("scenario", scenarioField.value);
  location.search = params.toString();
});

const escape = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const utc = (stamp) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(stamp)) + " UTC";
const item = (name, value) => `<div><dt>${escape(name)}</dt><dd>${escape(value)}</dd></div>`;
const button = (action, text, primary = false) => `<button type="button" data-action="${action}"${primary ? ' class="primary"' : ''}>${text}</button>`;

function setup(id, state, card, session) {
  const info = `<details><summary>Qualification details</summary><dl class="info">
    ${item("Plan", card.plan)}${item("Workspace policy", card.workspace_policy)}${item("Real client version", card.client_version)}
    ${card.protocol ? item("MCP protocol · fixture", card.protocol) + item("Fixture client revision", card.client_revision) + item("Fixture tested date", card.tested_at) : ""}
    ${item("Model location", card.model_location ?? "Remote assistant")}
  </dl></details>`;
  if (!card.enable) {
    return `<p class="notice">${escape(card.reason)}</p>
      ${card.handoff ? '<p>Use an eligible web or desktop client on a larger device. Your plan and workspace must allow custom connectors. No grant was issued.</p>' : ""}
      ${scenario === "workspace" && id === "claude" ? '<p>Ask a workspace admin to check connector access, or continue with an independently approved assistant.</p>' : ""}
      ${info}`;
  }
  return `<p>Uses read-only MCP with scoped OAuth. The fixture issues its own temporary authorization.</p>
    <label class="scope" for="${id}-scope">Data to share
      <select id="${id}-scope">
        <option value="public"${state.selection === "public" ? " selected" : ""}>Public ratings only</option>
        ${scenario === "restricted" ? "" : '<option value="portfolio"' + (state.selection === "portfolio" ? " selected" : "") + '>Book North</option>'}
      </select>
    </label>
    ${scenario === "restricted" ? '<p class="muted">This client can only preview public ratings.</p>' : ""}
    <div class="actions">${button("preview", session ? "Review reconnect" : "Review permissions", true)}
      ${session ? button("check", "Check revoked access") : ""}
    </div>${info}`;
}

function preview(p) {
  return `<section aria-label="Consent preview">
    <h4>Review before approving</h4>
    <dl class="info">
      ${item("Recipient", p.host.name)}${item("Scope", p.books.length ? "Book North" : "Public ratings only")}
      ${p.books.length ? item("Pinned revision", p.revision) : ""}
      ${item("Expires", utc(p.expires_at))}${item("Hosted inference", "0 tokens")}
    </dl>
    <details><summary>Exact outgoing fields</summary>
      ${Object.entries(p.outgoing_fields).map(([tool, fields]) => `<h4>${escape(tool)}</h4><ul>${fields.map((field) => `<li>${escape(field)}</li>`).join("")}</ul>`).join("")}
    </details>
    <p class="muted">OAuth uses no API key in chat.</p>
    <div class="actions">${button("approve", "Approve mock connection", true)}${button("cancel", "Cancel")}</div>
  </section>`;
}

function answer(response) {
  if (!response) return "";
  const read = response.model ?? response.rating;
  if (!read.ok) return '<p class="notice">Access denied. No result was shared.</p>';
  if (read.data.status === "stale_evidence") return '<p class="notice">Evidence is stale. Refresh the book before asking again. Portfolio values were withheld.</p>';
  if (!response.model) return `<p>Fixture asset rating: <strong>${escape(read.data.rating?.value ?? "Unavailable")}</strong> on a ${escape(read.data.rating?.scale)} scale.</p>
    <p class="muted">Observed ${escape(utc(read.data.timing.observed_at))} · ${escape(read.data.revision.id)}</p>`;
  if (!read.data.b || !response.claims?.ok) return '<p class="notice">The approved evidence is unavailable.</p>';
  const claim = response.claims.data.claims.find((c) => c.disagreement);
  return `<section aria-label="Test result"><h4>What changes if ETHX collateral drops 15%?</h4>
    <p class="muted">Cutoff ${escape(utc(read.data.cutoff))} · ${escape(read.data.revision)}. Debt and liquidation thresholds held fixed.</p>
    <ul>${read.data.differences.map((d) => `<li>${escape(d.scope.split("|")[1])} health factor <strong>${escape(d.a)} → ${escape(d.b)}</strong></li>`).join("")}</ul>
    ${claim ? `<p>${escape(claim.subject)} price sources disagree:</p><ul>${claim.sources.map((s) => `<li>${escape(s.origin)}: USD ${escape(s.value)}</li>`).join("")}</ul>` : ""}
    <p class="muted">Evidence: ${read.data.provenance.map((p) => escape(p.id)).join(", ")}</p>
  </section>`;
}

function active(s, state) {
  return `<dl class="info">
      ${item("Approved data", s.book ? "Book North · " + s.revision : "Public ratings only")}
      ${item("Expires", utc(s.expires_at))}${item("Units used on this grant", s.data_units)}
    </dl>
    <details><summary>Inspect tools and protocol</summary><p>MCP ${escape(s.protocol)}</p><ul>${s.tools.map((tool) => `<li>${escape(tool)}</li>`).join("")}</ul></details>
    <div class="actions">
      ${state.confirming ? button("disconnect", "Confirm disconnect") + button("keep", "Keep connection")
        : button("ask", s.book ? "Run stress and source check" : "Read public rating", true)
          + (s.book ? button("deny", "Test a denied read") : "") + button("revoke", "Disconnect")}
    </div>
    ${answer(state.response)}`;
}

function renderReceipts() {
  const rows = connections.receipts();
  if (!rows.length) return;
  receipts.innerHTML = rows.map((row) => `<article class="receipt">
    <h3>${escape(row.recipient)}</h3><p>${escape(row.tool)}</p>
    <p class="meta">${escape(utc(row.at))} · ${escape(row.grant_id)}</p>
    <p class="meta">Approved scope: ${row.book ? "Book North · " + escape(row.revision) : "Public ratings"}</p>
    <p><strong>${row.fields} fields disclosed</strong> · ${escape(row.outcome.replaceAll("_", " "))}</p>
  </article>`).join("");
}

function render(id, focus) {
  const root = document.getElementById(id), state = states[id];
  const card = connections.card(id, state.selection);
  const session = connections.inspect(id);
  const qualifier = platform === "mobile" ? "Mobile setup unverified"
    : card.qualification === "mock_verified" ? "Fixture verified · real host unverified" : "Host setup unverified";
  root.querySelector(".content").innerHTML = `<p class="qualification">${qualifier}</p>`
    + (state.preview ? preview(state.preview) : session?.active ? active(session, state) : setup(id, state, card, session));
  if (focus) root.querySelector(`[data-action="${focus}"]`)?.focus();
  renderReceipts();
}

for (const id of Object.keys(HOSTS)) {
  const root = document.getElementById(id), state = states[id];
  const feedback = root.querySelector(".feedback");
  root.addEventListener("change", (event) => { if (event.target.id === id + "-scope") state.selection = event.target.value; });
  root.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target || state.busy) return;
    const action = target.dataset.action;
    const actions = {
      async preview() {
        feedback.textContent = "Checking connection and scopes…";
        const result = await connections.begin(id, state.selection);
        state.preview = result.preview;
        feedback.textContent = result.ok ? "" : "Setup could not start. Check access and retry.";
        return result.ok ? "approve" : "preview";
      },
      cancel() {
        connections.cancel(id);
        state.preview = null;
        feedback.textContent = "Cancelled. No connection or disclosure was created.";
        return "preview";
      },
      async approve() {
        feedback.textContent = "Authorizing simulated connection…";
        const result = await connections.approve(id);
        state.preview = null;
        feedback.textContent = result.ok ? "Mock connection active." : "Authorization interrupted. Review permissions to retry.";
        return result.ok ? "ask" : "preview";
      },
      async ask() {
        feedback.textContent = "Reading approved facts…";
        state.response = await connections.ask(id);
        feedback.textContent = "Test complete. See the result and disclosure receipts.";
        return "ask";
      },
      async deny() {
        const result = await connections.denyBook(id);
        feedback.textContent = result.code === "not_available" ? "Different book denied. Zero fields disclosed." : "The fixture returned an unexpected permission result.";
        return "deny";
      },
      revoke() { state.confirming = true; return "disconnect"; },
      keep() { state.confirming = false; return "revoke"; },
      disconnect() {
        connections.disconnect(id);
        state.confirming = false;
        state.response = null;
        feedback.textContent = "Connection revoked. Future reads will be refused.";
        return "preview";
      },
      async check() {
        const result = await connections.ask(id);
        feedback.textContent = (result.model ?? result.rating).outcome === "revoked"
          ? "Revoked access denied. Zero fields disclosed." : "The fixture returned an unexpected permission result.";
        return "check";
      },
    };
    state.busy = true;
    target.disabled = true;
    try {
      render(id, await actions[action]());
    } catch {
      feedback.textContent = "The fixture was interrupted. Retry this step.";
      target.disabled = false;
      target.focus();
    } finally {
      state.busy = false;
    }
  });
  render(id);
}
