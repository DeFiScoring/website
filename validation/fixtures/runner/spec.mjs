// Walk-forward spec for running the #251 baselines and a fixture model
// through the #248 runner. SYNTHETIC: events are placed by the planted outcome
// of validation/fixtures/baselines/generate.mjs; nothing describes a real asset.
// min_events / min_subjects / horizon here are fixture rule exercises, not
// proposed thresholds (those are pending baseline measurement).
import { admit, buildArchive } from "../../lib/pit-archive.js";
import { generateScenario, SOURCES, UNIVERSE } from "../baselines/generate.mjs";

const DAY = 86400;
export const day = (d, hm = "12:00") => new Date(Date.parse("2026-01-01T00:00:00Z") + (d - 1) * DAY * 1000).toISOString().slice(0, 10) + `T${hm}:00.000Z`;
export const EVENT_DAY = 41;

export function scenario(name = "composite") {
  const f = generateScenario(name);
  const archive = buildArchive(f.deliveries.map((d) => admit(d, { licences: SOURCES })));
  // Worst quarter by planted outcome (among subjects still listed) gets an event on day 41.
  const listed = f.subjects.filter((s) => s !== f.defects.delisted);
  const cut = [...listed].sort((a, b) => f.outcome[b] - f.outcome[a])[Math.floor(listed.length / 4) - 1];
  const eventSubjects = new Set(listed.filter((s) => f.outcome[s] >= f.outcome[cut]));
  return { f, archive, eventSubjects };
}

export function spec({ eventSubjects, model, folds = null, embargo_days = 5, horizon_days = 5 }) {
  return {
    model,
    universe: UNIVERSE,
    class_of: () => "fixture",
    folds: folds || [
      { id: "f1", train: { start: day(1), end: day(18) }, test: { start: day(25), end: day(28) } },
      { id: "f2", train: { start: day(1), end: day(30) }, test: { start: day(35), end: day(38) } },
    ],
    step_seconds: DAY,
    embargo_seconds: embargo_days * DAY,
    horizon_seconds: horizon_days * DAY,
    regimes: { version: "fixture-regime-1", frozen: true, labels: ["all"], params: {}, classify: () => "all" },
    warning_rule: { min_severity: Number.MAX_SAFE_INTEGER },
    outcome: { definition_version: "fixture-event-1", label: (_e, s) => (eventSubjects.has(s) ? [{ type: "fixture_event", start: day(EVENT_DAY, "00:00") }] : []) },
    min_events: 3, min_subjects: 10,
    data_range: { start: day(1, "00:00"), end: day(45, "23:59") },
  };
}

/** Fixture class model: realised vol x small-cap tilt, read only through the runner's view. */
export const fixtureModel = {
  id: "fixture.composite", version: "1", params_hash: "sha256:fixture-composite-1",
  score(view, s) {
    const px = view.series(s, "price_usd").filter((e) => e.status === "observed" && Date.parse(e.observed_at) > Date.parse(view.decision_time) - 30 * DAY * 1000);
    const cap = view.series(s, "circulating_market_cap_usd").filter((e) => e.status === "observed").pop();
    if (px.length < 20 || !cap) return { severity: null, abstained: true, reason: "fixture_inputs_missing" };
    const r = []; for (let i = 1; i < px.length; i++) r.push(Math.log(px[i].value / px[i - 1].value));
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const vol = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
    return { severity: vol * (25 - Math.log(Number(cap.value))), abstained: false };
  },
};
