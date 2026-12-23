// #873's read-only rehearsal uses #871/#872's immutable two-wallet fixture.
import { readFileSync } from "node:fs";
import { reportFixture } from "./report.mjs";
import { buildRevision } from "../../../assets/js/pro/revision.js";
import { TEMPLATES } from "../../../assets/js/pro/library.js";
import { portfolioLoans } from "../../../worker/lib/loan-health.js";
import { chartPoints, resolveSelection } from "../../../worker/lib/flow-trace.js";
import { groupJobs, project } from "../../../worker/lib/shared-observation.js";
import { sideBySide } from "../../../assets/js/pro/news-impact.js";
import { STATEMENT, OBSERVATION } from "../../../assets/js/pro/news-samples.js";

export const fixture = JSON.parse(readFileSync(new URL("./two-wallet.json", import.meta.url), "utf8"));
export const ENTRY = "/fixture/launch-review/";
export const REPORT = "/dashboard/reports/";
export const REPORT_LINK = REPORT + "?from=portfolio";

export function launchDemo({ missingMarket = false } = {}) {
  const f = reportFixture(fixture);
  const loanRows = missingMarket ? f.loanRows.map((row) => ({ ...row, value_usd: null })) : f.loanRows;
  const read = missingMarket ? f.seal(f.book, f.snapshot, fixture.reads.filter((row) => row.kind !== "market")) : f.view;
  const basis = { view_hash: read.view_hash };
  const bridged = missingMarket ? f.bridge({ view: read,
    holdings: f.holdings.map((row) => ({ ...row, basis })), wrapped: { ...f.wrapped, basis },
    loans: { basis, positions: loanRows }, flows: { basis, result: f.flowResult },
  }) : { ok: true, input: f.input };
  if (!bridged.ok) throw new Error("fixture bridge refused: " + bridged.error);
  const input = { ...bridged.input, scenarios: f.scenarios };
  const reportSections = TEMPLATES.find((t) => t.id === "personal_risk_review").sections;
  const built = buildRevision({ ...input, sections: reportSections });
  if (!built.ok) throw new Error("fixture report refused: " + built.error);
  const { revision } = built;
  const portfolio = portfolioLoans(loanRows);
  const loans = portfolio.scopes.map((scope) => ({
    alias: f.aliases[scope.account_id], state: scope.state, hf: scope.health_factor,
    usd_buffer: scope.deficit_usd ? "-" + scope.deficit_usd : scope.buffer_usd,
  })).sort((a, b) => a.alias.localeCompare(b.alias));
  const chart = chartPoints(f.flowResult);
  const trade = resolveSelection(f.flowResult, { manifest_hash: chart.manifest_hash, point_id: chart.points.find((p) => p.kind === "swap").point_id });
  const [job] = groupJobs([fixture.book_id, "other_synthetic_book"].map((book_id) => ({
    book_id, source: "fixture_market", chain: "eip155:1", address: fixture.accounts.B,
  })));
  const rule = { rule_id: "fixture_breach", permitted: true, kind: "deterministic", fires: () => portfolio.breached.length > 0 };
  const monitored = project(job, { job_id: job.job_id, kind: missingMarket ? "interruption" : "chain_read", at: f.OBS }, [
    { book_id: fixture.book_id, members: new Set([fixture.accounts.B]), rules: [rule], monitored: true,
      ai: { authorized: true, balance_nano: 0 } },
    { book_id: "other_synthetic_book", members: new Set(), rules: [rule], monitored: true, ai: { authorized: false } },
  ]);
  const dispute = sideBySide(STATEMENT, OBSERVATION);
  return { read, revision, portfolio, loans, trade, monitored, dispute,
    handoff: { schema: "report-handoff/1", input, view: { source: "portfolio", route: ENTRY, book_id: input.book_id,
      cutoff: input.cutoff, selected: revision.positions.map((p) => ({ id: p.id, kind: p.kind, label: p.asset || p.kind })), excluded: revision.exclusions } } };
}
