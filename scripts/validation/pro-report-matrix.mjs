// scripts/validation/pro-report-matrix.mjs
// ----------------------------------------------------------------------------
// Report acceptance matrix (S35, #743 / #778). Builds every library template
// × book state × audience × currency/unit case from one frozen synthetic
// fixture, the same way the Reports page does (revision sections = layout
// sections; template scenarios replace the input's when present). Pure and
// deterministic: no clock, network, storage, AI or billing.
//
// Used by test/pro-export-parity.mjs and scripts/validation/pro-report-examples.mjs.
// ----------------------------------------------------------------------------
import fs from "node:fs";
import { buildRevision } from "../../assets/js/pro/revision.js";
import { TEMPLATES } from "../../assets/js/pro/library.js";
import { defaultLayout, setSettings, previewModel } from "../../assets/js/pro/composer.js";
import { toJSON, toCSV, toPrintHTML, filenameFor } from "../../assets/js/pro/export.js";

export const FIXTURE_URL = new URL("../../test/fixtures/pro-reports/ex-104.json", import.meta.url);
export const loadFixture = () => JSON.parse(fs.readFileSync(FIXTURE_URL, "utf8"));
const clone = (o) => JSON.parse(JSON.stringify(o));

/** The same book with symbols and figures as long and as odd as real ones get. */
export function wideFixture(ex = loadFixture()) {
  const names = ["aEthwstETHwBTCdebtVariableCompositeLP-V3-" + "c0ffee".repeat(6), "PT-sUSDe-31JUL2025", "USD\u20ae0", "\u03a3\u03a4\u0391\u0398-\u03b5\u03c5\u03c1\u03ce", "=SUM(A1:A9)", "+USDX", "@import", "-NEG", "A&B<i>C\"D'", "x,y;z|q"];
  const quantities = ["123456789012345678901.5", "98765432109876543210", "0.75"], holding = ex.positions.find((p) => p.kind === "holding" && p.status === "assessed");
  return { ...ex, positions: [...ex.positions, ...names.map((asset, i) => ({ ...holding, id: `wide-${i}`, asset, quantity: quantities[i] ?? String(i), price: "1.01" }))] };
}

/** Book states derived from the fixture. Each one is a different revision state. */
export const BOOK_STATES = Object.freeze({
  // Only assessed rows: the revision is complete.
  complete: (ex) => ({ ...ex, positions: ex.positions.filter((p) => p.status === "assessed") }),
  // As frozen: one unpriced and one excluded holding → exceptions_only.
  exceptions: (ex) => ex,
  // Explicitly dated historical report.
  historical: (ex) => ({ ...ex, mode: "historical" }),
  // Retracted evidence → withheld: no figure may be printed in any format.
  withheld: (ex) => ({ ...ex, evidence: ex.evidence.map((e, i) => (i === 0 ? { ...e, status: "retracted" } : e)) }),
});

export const AUDIENCES = Object.freeze({
  owner: { audience: "owner" },
  recipient: { audience: "recipient", restricted_fields: ["quantity"] },
});

export const PRESENTATIONS = Object.freeze({
  usd_units: { currency: undefined, unit: "1" },
  eur_thousands: { currency: "EUR", unit: "1000" },
});

/** Build one case exactly as reports-app.js freeze() + doPreview() do. */
export function buildCase({ template, state, audience, presentation }, ex = loadFixture()) {
  const t = TEMPLATES.find((x) => x.id === template);
  if (!t) throw new Error(`unknown template ${template}`);
  const input = BOOK_STATES[state](clone(ex));
  const r = buildRevision({ ...input, sections: t.sections, scenarios: t.scenarios.length ? t.scenarios : input.scenarios });
  if (!r.ok) return { ok: false, error: r };
  const pres = PRESENTATIONS[presentation];
  const layout = setSettings(defaultLayout(t.sections), { unit: pres.unit, title: `${t.label} (synthetic)`, period: "2026-11" });
  const model = previewModel(r.revision, layout, { ...AUDIENCES[audience], output_mode: t.output_mode, ...(pres.currency ? { currency: pres.currency } : {}) });
  if (model.status !== "ready" && model.status !== "withheld") return { ok: false, error: model };
  return {
    ok: true, key: `${template}.${state}.${audience}.${presentation}`, template: t, revision: r.revision, layout, model,
    json: toJSON(model), csv: toCSV(model), html: toPrintHTML(model),
    names: { json: filenameFor(model, "json"), csv: filenameFor(model, "csv"), html: filenameFor(model, "html") },
  };
}

/** Every combination: 5 templates × 4 states × 2 audiences × 2 presentations = 80 cases. */
export function allCases(ex = loadFixture()) {
  const out = [];
  for (const t of TEMPLATES) for (const state of Object.keys(BOOK_STATES)) for (const audience of Object.keys(AUDIENCES))
    for (const presentation of Object.keys(PRESENTATIONS)) out.push({ spec: { template: t.id, state, audience, presentation }, ...buildCase({ template: t.id, state, audience, presentation }, ex) });
  return out;
}
