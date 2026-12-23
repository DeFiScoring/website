// Bundled by build-prototype-risk-pro.mjs after the shared page script.
import { cmp, isDecimal, mul } from "../worker/lib/decimal.js";
import { hashOf } from "../worker/lib/pi-hash.js";
import { Q } from "../worker/lib/risk/liquidation-journal.js";
import { dryRun, exportDecisionPair, importSession, validatePolicy } from "../worker/lib/risk/mandate.js";

const el = (id) => document.getElementById(id);
const words = (s) => s.replaceAll("_", " ");

function renderMandate() {
  reportControls("policy_comparison");
  if (role === "denied") {
    for (const section of [...el("mandate-workspace").children]) if (!section.contains(el("report"))) section.remove();
    document.querySelector("h1").textContent = "Access denied";
    el("mandate-scope").remove();
    el("report").querySelector("a").setAttribute("href", "mandate.html");
    el("report").querySelector("a").textContent = "Return to the prototype";
    return;
  }

  const form = el("draft");
  const csv = el("csv");
  const notes = el("import-notes");
  const confirmLots = el("keep-duplicates");
  const usePositions = el("use-csv");
  const keepRevision = el("keep-revision");
  const download = el("decision-pair");
  const fixtures = new Map(DATA.positions.map((position) => [position.asset_id, position]));
  const context = {
    source_id: "x7-local-csv",
    chains: ["ethereum"],
    resolver: {
      byId: (id) => fixtures.has(id) ? { asset_id: id, chain: "ethereum" } : null,
      byContract: () => null,
      bySymbol: () => [],
    },
  };
  let positions = DATA.positions;
  let acceptedCsv = csv.value;
  let staged = null;
  let revisionKept = false;

  const setReportEnabled = (enabled) => {
    if (role !== "pro") return;
    for (const button of el("report").querySelectorAll("button")) button.disabled = !enabled;
    download.disabled = !enabled;
    keepRevision.disabled = !enabled;
  };
  const invalidate = () => {
    mandateSection = null;
    revisionKept = false;
    el("next").replaceChildren();
    el("revision-status").textContent = "";
    setReportEnabled(false);
  };
  const decisions = (result) => result.decisions.length ? result.decisions.map((d) => {
    const cls = d.state === "breach" ? "s-bad" : d.state === "clear" ? "s-ok" : "s-warn";
    const detail = d.excepted ? ` · active exception ${d.exception.id}` : d.reason ? ` · ${words(d.reason)}` : "";
    const share = d.share == null ? "" : ` · ${Q.of(d.share).mul(100).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}%`;
    return `<li><span class="${cls}">${esc(d.key)}: ${esc(d.state + share + detail)}</span></li>`;
  }).join("") : "<li>No group decision. Review exposure coverage.</li>";

  function compare() {
    const fields = form.elements;
    const result = validatePolicy({ ...DATA.next, scope: { group_by: fields.group.value }, denominator: fields.denominator.value,
      threshold: { percent: fields.percent.value.trim(), op: fields.operator.value } });
    if (!result.ok) {
      invalidate();
      fields.percent.setAttribute("aria-invalid", "true");
      el("comparison-basis").textContent = "Enter a decimal limit, then run the comparison again.";
      fields.percent.focus();
      say(el("comparison-basis").textContent);
      return false;
    }
    fields.percent.removeAttribute("aria-invalid");
    const run = dryRun(DATA.prior, result.policy, positions, { at: DATA.at });
    const current = positions === DATA.positions ? DATA.current : run.current;
    const evidence = positions === DATA.positions ? DATA.evidence_ids : [DATA.evidence_ids[1], "EV-X7-LOCAL-CSV"];
    const pair = { ...exportDecisionPair(current, run.proposed, evidence), policies: { original: DATA.prior, proposed: result.policy },
      frozen_exposure: { source: positions === DATA.positions ? "synthetic-fixture" : "reviewed-local-positions", positions } };
    mandateSection = { section_hash: hashOf(pair), rows: pair.rows, pair };
    revisionKept = false;
    el("prior").innerHTML = decisions(current);
    el("next").innerHTML = decisions(run.proposed);
    el("comparison-basis").textContent = `${result.policy.version} · ${result.policy.scope.group_by} · ${words(result.policy.denominator)} · ${positions.length} frozen positions`;
    el("revision-status").textContent = "Comparison ready for review.";
    setReportEnabled(true);
    return true;
  }

  function renderExposure(announce = false) {
    const by = el("grp").value;
    let covered = 0;
    for (const p of positions) if (p.value != null && p.groups?.[by]) covered++;
    el("coverage").textContent = `${covered} of ${positions.length} positions valued and grouped at the cutoff.`;
    el("exp").tBodies[0].innerHTML = positions.map((p) => `<tr><td>${esc(p.groups?.[by] ?? "Unassessed")}</td>
      <th scope="row">${esc(p.label ?? p.position_id)}</th><td class="num">${p.value == null ? "Not valued" : esc(p.value)}</td></tr>`).join("");
    if (announce) say("Grouped by " + by + ".");
  }

  function clearReview() {
    staged = null;
    confirmLots.checked = false;
    el("duplicate-confirm").hidden = true;
    usePositions.disabled = true;
    notes.replaceChildren();
  }

  function reviewCsv() {
    clearReview();
    const session = importSession(csv.value, context);
    if (!session.ok) {
      const errors = session.rows?.map((row) => `Row ${row.row}, ${row.field}: ${words(row.code)}`) ?? [words(session.error)];
      notes.innerHTML = errors.map((error) => `<li>${esc(error)}</li>`).join("");
      say("CSV review found errors. Correct the listed rows and review again.");
      return;
    }
    const { positions: reviewed, needs_choice: unresolved, warnings } = session.state;
    const duplicates = warnings.filter((w) => w.code === "duplicate_asset");
    const rows = [
      ...reviewed.map((row) => [row.provenance.row, row.raw_ref, row.quantity, row.asset_id ? "valued at the fixture mark" : "unassessed"]),
      ...unresolved.map((row) => [row.row, row.symbol, row.quantity, "unassessed, asset ID required"]),
    ].sort((a, b) => a[0] - b[0]);
    if (rows.length === 0) {
      say("Add at least one position, then review the CSV again.");
      return;
    }
    notes.innerHTML = rows.map(([n, asset, qty, state]) => `<li>Row ${n} · ${esc(asset)} · ${esc(qty)} · ${state}</li>`).join("")
      + duplicates.map((w) => `<li>Duplicate asset on rows ${w.rows.join(", ")}.</li>`).join("");
    staged = session;
    el("duplicate-confirm").hidden = duplicates.length === 0;
    usePositions.disabled = duplicates.length > 0;
    say(`${rows.length} rows ready for review.`);
  }

  function applyCsv() {
    if (!staged || usePositions.disabled) return;
    const reviewed = staged.accept();
    positions = [
      ...reviewed.positions.map((row) => {
        const fixture = fixtures.get(row.asset_id);
        return { position_id: row.position_id, label: row.label ?? fixture?.position_id ?? row.raw_ref,
          value: fixture ? mul(fixture.value, row.quantity) : null, groups: fixture?.groups ?? {}, provenance: row.provenance };
      }),
      ...staged.state.needs_choice.map((row) => ({ position_id: row.position_id, label: row.symbol, value: null, groups: {}, provenance: row.provenance })),
    ];
    acceptedCsv = csv.value;
    clearReview();
    renderExposure();
    if (compare()) say("Reviewed positions frozen. Both policies were compared on the same positions.");
    el("grp").focus();
  }

  const resetCsv = (message) => {
    staged?.cancel();
    clearReview();
    csv.value = acceptedCsv;
    csv.focus();
    say(message);
  };

  el("grp").onchange = () => renderExposure(true);
  renderExposure();
  compare();
  const exception = DATA.current.decisions.find((d) => d.exception).exception;
  el("exc").innerHTML = `<p>${esc(exception.id)} · assigned to ${esc(exception.assigned_to)} · ${esc(exception.state)}
    · expires ${esc(exception.expires_at.slice(0, 10))}. The recorded breach stays visible.</p><ol>`
    + exception.trace.map((t) => `<li>${esc(t.at)} · ${esc(t.by)} · ${esc(t.action)}</li>`).join("") + "</ol>";
  if (role !== "pro") {
    el("import-review").hidden = true;
    for (const control of form.elements) control.disabled = true;
    return;
  }

  form.oninput = () => {
    invalidate();
    el("comparison-basis").textContent = "Run a comparison to review your changes.";
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (compare()) say("Draft compared with the current policy. Review the results before keeping the revision.");
  };
  el("reset-draft").onclick = () => {
    form.reset();
    compare();
    say("Draft reset. The current policy stays active.");
  };
  keepRevision.onclick = () => {
    revisionKept = true;
    el("revision-status").textContent = "Draft kept for risk committee review. Current policy remains active.";
    say(el("revision-status").textContent);
  };
  el("rows").remove();
  el("add").onclick = () => {
    const { pair, section_hash } = mandateSection;
    const report = el("attached-report");
    const label = (state, reason) => state == null ? "Outside this grouping" : state + (reason ? ` · ${words(reason)}` : "");
    report.innerHTML = `<h3>Policy comparison added to the prototype report</h3>
      <p class="k">Frozen at ${esc(pair.original.at)} · ${esc(pair.original.policy_version)} → ${esc(pair.revised.policy_version)}
      · ${esc(section_hash.slice(0, 19))}…</p>
      <div class="tablewrap"><table><caption class="k">Evidence: ${esc(pair.evidence_ids.join(", "))}</caption>
      <thead><tr><th scope="col">Group</th><th scope="col">Original</th><th scope="col">Proposed</th></tr></thead>
      <tbody>` + pair.rows.map((row) => `<tr><th scope="row">${esc(row.key)} (${esc(row.group_by)})</th>
        <td>${esc(label(row.original_state, row.original_reason))}</td>
        <td>${esc(label(row.revised_state, row.revised_reason))}</td></tr>`).join("") + "</tbody></table></div>";
    report.hidden = false;
    say("Frozen comparison added to the prototype report.");
  };
  download.hidden = false;
  download.onclick = () => {
    const { pair, section_hash } = mandateSection;
    const record = { ...pair, section_hash, review_state: revisionKept ? "pending_review" : "dry_run" };
    const url = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "mandate-decision-comparison.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    say("Decision comparison ready.");
  };
  el("entry").onsubmit = (event) => {
    event.preventDefault();
    const { asset, quantity } = event.currentTarget.elements;
    const value = quantity.value.trim();
    if (!isDecimal(value) || cmp(value, "0") < 0) {
      quantity.focus();
      say("Enter a non-negative decimal quantity without units.");
      return;
    }
    clearReview();
    csv.value = csv.value.trimEnd() + `\n${asset.value},${value}\n`;
    quantity.value = "";
    say("Position added to the local CSV. Review the rows to use them.");
  };
  csv.oninput = clearReview;
  el("review-csv").onclick = reviewCsv;
  confirmLots.onchange = () => { usePositions.disabled = !confirmLots.checked; };
  usePositions.onclick = applyCsv;
  el("undo-csv").onclick = () => resetCsv("Edits undone. Showing the last accepted CSV.");
  el("cancel-csv").onclick = () => resetCsv("CSV review canceled. The frozen positions are unchanged.");
}

renderMandate();
