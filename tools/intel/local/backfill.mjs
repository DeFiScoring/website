// tools/intel/local/backfill.mjs: the historical CI backfill command (INT-012, #1080).
//
//   node --no-warnings tools/intel/local/backfill.mjs --repo owner/name \
//     --workflow .github/workflows/tests.yml --artifact 'ci-intel-{attempt}' \
//     --from 2026-12-01T00:00:00Z --to 2026-12-15T00:00:00Z --workspace DIR [--create] [--deliver]
//
// Runs, or resumes, one range. Records and the checkpoint are files in the
// workspace, written as the work goes on, so the same command line again goes
// on where the last one stopped, however it stopped. With --deliver each trusted
// artifact also goes through the local pipeline to staged evidence.
//
// GH_TOKEN reads the GitHub API. Exit code: 0 the range is done, 1 it is not
// (paused, with resume_after; failed; or refused), 2 wrong usage. Missing
// evidence does not stop it: it is recorded and summed up in the report.
// Docs: docs/intel/backfill.md.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION, newCheckpoint, runBackfill } from "../lib/backfill.mjs";
import { canonicalJson } from "../lib/collector.mjs";
import { redact } from "../lib/failures.mjs";
import { openPipeline, PipelineError } from "./pipeline.mjs";
import { openRecordStore } from "./records.mjs";
import { openWorkspace, WorkspaceError } from "./workspace.mjs";

/** Gaps listed one by one in the report; the totals always count all of them. */
export const MAX_LISTED_GAPS = 200;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function options(argv) {
  let v;
  try {
    v = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      repo: { type: "string" }, workflow: { type: "string" }, artifact: { type: "string", multiple: true }, from: { type: "string" }, to: { type: "string" },
      workspace: { type: "string" }, create: { type: "boolean" }, deliver: { type: "boolean" },
    } }).values;
  } catch { return { problems: ["unknown or incomplete option"] }; }
  return v.workspace ? { ...v, artifact: (v.artifact ?? []).flatMap((a) => a.split(",")), problems: [] } : { problems: ["--workspace names no directory"] };
}

/** What the store holds as missing for this repository, by reason. Details are free text and stay in the store. */
function gapSummary(store, repo) {
  const gaps = store.records("ci.evidence-gap").filter((g) => g.repo === repo), by_reason = {};
  for (const g of gaps) by_reason[g.reason] = (by_reason[g.reason] ?? 0) + 1;
  return { total: gaps.length, by_reason, listed: gaps.slice(0, MAX_LISTED_GAPS).map(({ scope, reason, cause }) => ({ scope, reason, cause })) };
}

/** deps: { fetchImpl, clock (ms), sleep (ms), env }, and for tests openWorkspace and openPipeline. Returns { code, report }. */
export async function main(argv, deps = {}) {
  const { fetchImpl, clock, sleep, env } = { fetchImpl: fetch, clock: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), env: process.env, ...deps };
  const report = { command: "backfill", state: "failed" };
  const open = [];
  try {
    const o = options(argv);
    const fresh = o.problems.length ? o : newCheckpoint({ repo: o.repo, workflow_path: o.workflow, expected_artifacts: o.artifact, from: o.from, to: o.to, now: iso(clock()) });
    if (fresh.problems.length) return { code: 2, report: { ...report, reason: "usage", detail: fresh.problems.join("; ") } };
    const { repo, workflow_path, expected_artifacts, range } = fresh.checkpoint, expect = { repo, workflow_path, expected_artifacts, range };
    Object.assign(report, { ...expect, delivered: o.deliver === true });
    if (!env.GH_TOKEN) return { code: 1, report: { ...report, reason: "no-token", detail: "GH_TOKEN is not set" } };

    const ws = (deps.openWorkspace ?? openWorkspace)(o.workspace, { create: o.create === true });
    open.push(ws);
    const store = openRecordStore(ws, { delivered: o.deliver === true });
    open.push(store);
    const request = createHash("sha256").update(canonicalJson(expect)).digest("hex");
    const evidence = {};
    let retry_after_s = null, ingest = null;
    if (o.deliver) {
      const pipe = (deps.openPipeline ?? openPipeline)(ws, { sleep });
      open.push(pipe);
      ingest = async (batches, envelope) => {
        let r;
        try { r = await pipe.deliver(batches); } catch (e) {
          // Not settled: the library stops on this artifact and hands it over again next time.
          if (!(e instanceof PipelineError) || !e.final) { retry_after_s = e.retry_after_s ?? null; throw e; }
          r = { state: "refused", reason: e.code };
        }
        evidence[r.state] = (evidence[r.state] ?? 0) + 1;
        // Settled, but no evidence came of it. Handing it over again would change nothing, so it is a gap.
        if (r.state !== "staged") {
          const scope = `artifact:${envelope.artifact.id}`, reason = `not-ingested:${r.state}`;
          store.put({ kind: "ci.evidence-gap", schema_version: SCHEMA_VERSION, id: `gap:${repo}:${scope}:${reason}`, repo, scope, reason, cause: r.reason, detail: "", observed_at: iso(clock()) });
        }
      };
    }
    let r = { checkpoint: store.loadCheckpoint(request) ?? fresh.checkpoint, state: "running" };
    // "running" is only the library's own limit on bytes per call: go on.
    while (r.state === "running") {
      r = await runBackfill({ checkpoint: r.checkpoint, expect, store, fetchImpl, token: env.GH_TOKEN, clock, sleep, ingest, onCheckpoint: (cp) => store.saveCheckpoint(request, cp) });
    }
    const cp = r.checkpoint, resume_after = cp.resume_after ?? (retry_after_s ? iso(clock() + retry_after_s * 1000) : null);
    return { code: r.state === "done" ? 0 : 1, report: {
      ...report, state: r.state, ...(r.problems ? { problems: r.problems } : {}), ...(r.detail ? { detail: r.detail } : {}), ...(resume_after ? { resume_after } : {}),
      done_until: cp.cursor?.window_start ?? null, stats: cp.stats ?? null, ...(o.deliver ? { evidence } : {}),
      gaps: gapSummary(store, repo), conflicts: store.conflicts.length,
    } };
  } catch (e) {
    return { code: 1, report: { ...report, state: "failed", reason: e instanceof WorkspaceError ? e.code : "internal", detail: redact(e?.message).text ?? "unknown error" } };
  } finally { for (const x of open.reverse()) x.close(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  // The Workers' log lines go to stderr: stdout holds the report and nothing else.
  console.log = console.error;
  const { code, report } = await main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exitCode = code;
}
