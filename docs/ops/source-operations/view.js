import { createRehearsal, projectCatalog } from "./rehearsal.js";

const form = document.querySelector("#selection");
const status = document.querySelector("#message");
const controls = document.querySelector("#actions");
const incident = document.querySelector("#incident");
const audit = document.querySelector("#audit");
const narrow = matchMedia("(max-width: 42rem)");
const text = (tag, value) => Object.assign(document.createElement(tag), { textContent: value });
const messages = {
  role_denied: "This role cannot perform the selected action.",
  elevation_expired: "The simulated elevation expired. Select fresh elevation to retry.",
  independent_review_required: "Select an independent reviewer for this replay.",
  checksum_mismatch: "The checksums disagree. Publication remains frozen.",
  replay_incomplete: "The range still has a gap. Publication remains frozen.",
  desktop_review_required: "Open this rehearsal at desktop width to use reviewed controls.",
  action_out_of_order: "Complete the preceding stage before taking this action.",
};
let rehearsal;

function render(state) {
  const report = state.report.affected_reports[0];
  const rows = [
    ["Stage", state.stage], ["Publication", state.publication], ["As of", state.asOf],
    ["Lag (blocks)", state.lag], ["Affected blocks", state.affected.join("–")],
    ["Oldest queued work (seconds)", state.queueAge], ["Dead-letter items", state.deadLetters],
    ["Acknowledgment", state.acknowledged ? "Recorded" : "Pending"],
    ["Active report generation", state.activeGeneration], ["Affected report generation", report.generation],
    ["Original checksum", report.original_sha256], ["Replacement checksum", report.replacement_sha256 ?? "Pending"],
    ["Operator audit reference", state.report.audit_refs.operator ?? "Pending"],
    ["Reviewer audit reference", state.report.audit_refs.reviewer ?? "Pending"],
  ];
  incident.replaceChildren(...rows.flatMap(([name, value]) => [text("dt", name), text("dd", value)]));
  audit.replaceChildren(...state.audit.map(item => text("li", [item.reference, item.action, item.actor].join(" · "))));
}

async function loadIncident() {
  controls.hidden = true;
  const selected = form.elements.incident.value;
  rehearsal = await createRehearsal(selected === "stale" ? "stale" : "fork", {
    mismatch: selected === "mismatch", gap: selected === "gap",
  });
  render(rehearsal.view());
  controls.hidden = false;
  status.textContent = "Incident loaded.";
}

try {
  const response = await fetch("../../decisions/cloudflare-network-admission.json", { cache: "no-store" });
  if (!response.ok) throw new Error("Admission unavailable");
  const catalog = projectCatalog(await response.json());
  document.querySelector("#revision").textContent = "Admission revision " + catalog.revision;
  document.querySelector("#production tbody").replaceChildren(...catalog.production.map(row => {
    const tr = document.createElement("tr");
    const name = text("th", row.network);
    name.scope = "row";
    tr.append(name, ...[row.decision, row.requested, row.effective, row.publication].map(value => text("td", value.replaceAll("_", " "))));
    return tr;
  }));
  document.querySelector("#tests").replaceChildren(...catalog.tests.map(row =>
    text("li", row.network + " · " + row.namespace + " · never published")));
  await loadIncident();
} catch {
  status.textContent = "The local fixture could not load. Check the local server and reload.";
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (rehearsal) await loadIncident();
});
controls.addEventListener("click", async event => {
  const action = event.target.closest("button")?.dataset.action;
  if (!action) return;
  const selected = rehearsal;
  const result = await selected.act({
    action, role: form.elements.role.value, elevation: form.elements.elevation.value,
    surface: narrow.matches ? "phone" : "desktop",
  });
  if (selected !== rehearsal) return;
  render(result.state);
  status.textContent = result.ok
    ? result.duplicate ? "Already recorded." : "Action recorded."
    : messages[result.reason] ?? "Action could not be completed.";
});
