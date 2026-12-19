#!/usr/bin/env node
// Production release attestation, independent of any deploy run (#133).
//
//   node scripts/attest.mjs --base https://defiscoring.com --repo owner/name --main <sha> [--json out.json]
//        [--offset-minutes <n>] [--after-run <run id>]
//
// --offset-minutes and --after-run label the observation as a settle check
// (#548): the attestation made n minutes after deploy run <id> completed, as
// in the 0/5/30-minute checks after a release (docs/release-evidence.md). They
// are written to attestation.json as `observation` and shown in the summary;
// they change nothing in how the state is decided or in the exit code.
//
// Reads GET /health (Worker `release`) and GET /release.json (static stamp),
// asks GitHub how each commit relates to main, and reports one state:
//
//   match                 Worker and static build both report main's head
//   behind                both report the same older commit that IS on main
//   ahead/unknown-commit  a reported commit is not in main's history (a
//                         branch build, or a publish from outside Actions)
//   unknown-release       `release` is null, /release.json is the HTML
//                         fallback or not JSON: an unidentifiable publisher
//   mixed                 Worker and static build report different commits
//   unreachable           no answer (network); never reported as a mismatch
//
// A mismatch that one endpoint states is kept when the other check gets no
// answer (#573): `/health` reporting `release: null` is `unknown-release`
// whether or not /release.json then times out, and two different commits are
// `mixed` whether or not the compare API answers. The same holds for one
// endpoint on a commit that is not on main, or on an older one, while the
// other gives no answer. Such a result carries `partial: true` and
// `unanswered` (what gave no answer). `unreachable` is left for the case
// where nothing that answered says production differs.
//
// Read-only: two public GETs and the GitHub compare API. No deploy credential.
// `attest` is pure (fetch and the commit relation are injected) so
// test/attest.mjs drives every state with fixtures.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STATES = ["match", "behind", "ahead/unknown-commit", "unknown-release", "mixed", "unreachable"];
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const VERSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function get(fetchImpl, url, { timeoutMs, retries, retryDelayMs }) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      if (res.status >= 500 && i < retries) { last = new Error(`HTTP ${res.status}`); }
      else return { status: res.status, type: (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(), body: await res.text() };
    } catch (e) { last = e; }
    if (i < retries) await new Promise((r) => setTimeout(r, retryDelayMs * (i + 1)));
  }
  return { error: `no answer after ${retries + 1} attempt(s): ${last && last.message}` };
}

// What one endpoint says: { sha } | { unknown: reason } | { unreachable: reason }
export function readWorker(r) {
  if (r.error) return { unreachable: r.error };
  if (r.status >= 500) return { unreachable: `HTTP ${r.status}` };
  if (r.status !== 200 || r.type !== "application/json") return { unknown: `/health answered ${r.status} ${r.type || "no type"}` };
  let j; try { j = JSON.parse(r.body); } catch { return { unknown: "/health body is not JSON" }; }
  if (!j.release) return { unknown: "/health reports release null (deployed without RELEASE_SHA)" };
  if (!SHA_RE.test(j.release)) return { unknown: `/health release ${JSON.stringify(j.release)} is not a commit id` };
  const out = { sha: j.release.toLowerCase() };
  // The Worker's own version id (#585, owner decision A of 2026-12-16): the
  // version_metadata binding's id, reported on /health as `version`. Absent
  // or null until the binding is deployed; anything else that is not a
  // version id is kept as `version_invalid`, never treated as one.
  if (j.version != null) {
    if (typeof j.version === "string" && VERSION_RE.test(j.version)) out.version_id = j.version.toLowerCase();
    else out.version_invalid = String(JSON.stringify(j.version)).slice(0, 80);
  }
  return out;
}
export function readSite(r) {
  if (r.error) return { unreachable: r.error };
  if (r.status >= 500) return { unreachable: `HTTP ${r.status}` };
  if (r.status === 200 && r.type === "text/html") return { unknown: "/release.json is the HTML fallback (a build without the release stamp)" };
  if (r.status !== 200 || r.type !== "application/json") return { unknown: `/release.json answered ${r.status} ${r.type || "no type"}` };
  let j; try { j = JSON.parse(r.body); } catch { return { unknown: "/release.json body is not JSON" }; }
  if (!j.sha || !SHA_RE.test(j.sha)) return { unknown: `/release.json sha ${JSON.stringify(j.sha ?? null)} is not a commit id` };
  return { sha: j.sha.toLowerCase() };
}

// relation(sha) → "identical" (is main's head) | "behind" (an ancestor of main)
//               | "not-on-main" (diverged, ahead, or unknown to the repository)
//               | "error" (could not ask)
export async function attest({ base, mainSha, fetchImpl = fetch, relation, timeoutMs = 10000, retries = 2, retryDelayMs = 2000,
                               at = new Date().toISOString(), observation = null }) {
  const b = base.replace(/\/+$/, "");
  const opts = { timeoutMs, retries, retryDelayMs };
  const worker = readWorker(await get(fetchImpl, `${b}/health`, opts));
  const site = readSite(await get(fetchImpl, `${b}/release.json`, opts));
  const out = { schema: 1, base: b, main: mainSha, checked_at: at, worker, site, relation: {}, state: null, reason: null };
  if (observation) out.observation = observation;

  // What gave no answer. It is recorded beside a state decided from the part
  // that did answer, never instead of it (#573).
  const down = [worker.unreachable && `worker: ${worker.unreachable}`, site.unreachable && `site: ${site.unreachable}`].filter(Boolean);
  const partial = (...more) => {
    const unanswered = [...down, ...more];
    if (unanswered.length) { out.partial = true; out.unanswered = unanswered.join("; "); out.reason += `; no answer from ${out.unanswered}`; }
    return out;
  };
  if (down.length === 2) {
    out.state = "unreachable";
    out.reason = down.join("; ");
    return out;
  }
  if (worker.unknown || site.unknown) {
    out.state = "unknown-release";
    out.reason = [worker.unknown, site.unknown].filter(Boolean).join("; ");
    return partial();
  }
  const shas = [worker.sha, site.sha].filter(Boolean);
  const same = shas.length < 2 || worker.sha.startsWith(site.sha) || site.sha.startsWith(worker.sha);
  // relation() may answer a bare state, or { relation, missing } where
  // missing describes what main has that this commit lacks (the "missing
  // diff": commit count, newest subjects, migrations not yet shipped).
  for (const sha of new Set(shas)) {
    const r = await relation(sha);
    out.relation[sha] = typeof r === "string" ? r : r?.relation ?? "error";
    if (r && typeof r === "object" && r.missing) (out.missing ??= {})[sha] = r.missing;
  }
  const rel = Object.values(out.relation);
  const unplaced = Object.entries(out.relation).filter(([, r]) => r === "error").map(([s]) => s.slice(0, 12));
  const noCompare = unplaced.length ? [`GitHub compare API (${unplaced.join(", ")})`] : [];
  if (rel.includes("not-on-main")) {
    out.state = "ahead/unknown-commit";
    out.reason = Object.entries(out.relation).filter(([, r]) => r === "not-on-main").map(([s]) => `${s.slice(0, 12)} is not in main's history`).join("; ");
    return partial(...noCompare);
  }
  if (!same) {
    out.state = "mixed";
    out.reason = `Worker reports ${worker.sha.slice(0, 12)}, static build reports ${site.sha.slice(0, 12)}`;
    return partial(...noCompare);
  }
  const sha = shas[0], missing = () => {
    const m = out.missing?.[sha];
    return m ? `; ${m.commits} commit(s) not deployed${m.migrations.length ? `, including migration(s) ${m.migrations.join(", ")}` : ""}` : "";
  };
  if (down.length) {
    // One endpoint answered. An older commit there is a mismatch already;
    // main's head there, or a commit the compare API could not place, says
    // nothing about the endpoint that did not answer.
    if (rel[0] === "behind") {
      out.state = "behind";
      out.reason = `the ${worker.sha ? "Worker" : "static build"} reports ${sha.slice(0, 12)}, an ancestor of main's head ${mainSha.slice(0, 12)}${missing()}`;
      return partial();
    }
    out.state = "unreachable";
    out.reason = [...down, ...(unplaced.length ? ["GitHub compare API did not answer"] : [])].join("; ");
    return out;
  }
  if (unplaced.length) {
    // Could not ask GitHub: identity is known, its place in history is not.
    out.state = "unreachable";
    out.reason = "GitHub compare API did not answer; production identity read but not placed in main's history";
    return out;
  }
  if (rel.every((r) => r === "identical")) { out.state = "match"; out.reason = `both report main's head ${mainSha.slice(0, 12)}`; return out; }
  out.state = "behind";
  out.reason = `both report ${sha.slice(0, 12)}, an ancestor of main's head ${mainSha.slice(0, 12)}${missing()}`;
  return out;
}

// GitHub compare: base=<production commit>, head=<main>. "identical" or
// "ahead" (main is ahead of it) place the commit on main; "behind" or
// "diverged" mean main does not contain it; 404 means GitHub does not know it.
export function githubRelation({ repo, mainSha, token, fetchImpl = fetch }) {
  return async (sha) => {
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/compare/${sha}...${mainSha}`, {
        headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404 || res.status === 422) return "not-on-main";
      if (!res.ok) return "error";
      const j = await res.json();
      if (j.status === "identical") return "identical";
      if (j.status === "ahead") return { relation: "behind", missing: missingDiff(j) };
      return "not-on-main";
    } catch { return "error"; }
  };
}

// What main has that production lacks, from a compare response. GitHub
// lists at most 250 commits and 300 files; `truncated` says so rather than
// presenting a partial list as complete.
export function missingDiff(j) {
  const commits = Array.isArray(j.commits) ? j.commits : [];
  const files = Array.isArray(j.files) ? j.files : [];
  return {
    commits: j.ahead_by ?? commits.length,
    newest: commits.slice(-10).reverse().map((c) => ({ sha: String(c.sha).slice(0, 12), subject: String(c.commit?.message ?? "").split("\n")[0] })),
    files: files.length,
    migrations: files.map((f) => f.filename).filter((f) => /^migrations\/\d{4}_.+\.sql$/.test(f)).sort(),
    truncated: (j.ahead_by ?? 0) > commits.length || files.length >= 300,
  };
}

function missingSection(a) {
  const sha = a.worker?.sha ?? a.site?.sha;
  const m = a.state === "behind" && sha ? a.missing?.[sha] : null;
  if (!m) return [];
  return [
    `### Not deployed: ${m.commits} commit(s), ${m.files}${m.truncated ? "+" : ""} file(s)`,
    "",
    m.migrations.length ? `**Migrations on main but not behind production's commit:** ${m.migrations.map((f) => `\`${f}\``).join(", ")}. Apply them before (or with) the next deploy.` : "No migration files in the difference.",
    "",
    ...m.newest.map((c) => `- \`${c.sha}\` ${c.subject}`),
    m.truncated ? "- _…list truncated by the compare API_" : "",
  ];
}

// The settle-check label (#548): { offset_minutes, after_run_id, label }.
// `offset` must be a whole number of minutes, 0 or more; `afterRun` a run id
// (digits). Either may be absent; with neither there is no label. Throws a
// TypeError for a value that is not one, so the CLI can refuse it.
export function observationLabel({ offset = null, afterRun = null } = {}) {
  if (offset == null && afterRun == null) return null;
  if (offset != null && !/^\d{1,4}$/.test(String(offset))) throw new TypeError(`--offset-minutes ${JSON.stringify(offset)} is not a whole number of minutes, 0 or more`);
  if (afterRun != null && !/^[1-9]\d{0,19}$/.test(String(afterRun))) throw new TypeError(`--after-run ${JSON.stringify(afterRun)} is not a run id`);
  const offset_minutes = offset == null ? null : Number(offset), after_run_id = afterRun == null ? null : String(afterRun);
  return { offset_minutes, after_run_id,
           label: `${offset_minutes == null ? "settle check" : `+${offset_minutes} min check`}${after_run_id ? ` after run ${after_run_id}` : ""}` };
}

export function summaryMarkdown(a) {
  const icon = { match: "✅", behind: "🟡", "ahead/unknown-commit": "❌", "unknown-release": "❌", mixed: "❌", unreachable: "⚪" }[a.state];
  const show = (x) => (x.sha ? `\`${x.sha.slice(0, 12)}\`` : x.unknown ? `unknown — ${x.unknown}` : `unreachable — ${x.unreachable}`);
  return [
    `## ${icon} Production release: \`${a.state}\``,
    "",
    a.reason ? `${a.reason}.` : "",
    "",
    "| | |", "|---|---|",
    `| Target | \`${a.base}\` |`,
    `| main head | \`${String(a.main).slice(0, 12)}\` |`,
    `| Worker (/health) | ${show(a.worker)} |`,
    `| Static build (/release.json) | ${show(a.site)} |`,
    `| Checked at | ${a.checked_at} |`,
    ...(a.observation ? [`| Observation | ${a.observation.label} |`] : []),
    "",
    a.state === "unreachable" ? "_Unreachable is not a mismatch; the next scheduled run re-checks._" : "",
    a.partial ? `_Part of this check got no answer (${a.unanswered}). The state comes from the part that answered._` : "",
    ...missingSection(a),
  ].join("\n");
}

// Exit code: 0 for match; 0 with a warning for unreachable (network is not a
// release finding); 1 for every state that says production is not main,
// including one decided from the part of the check that answered (`partial`).
export const exitCodeFor = (state) => (state === "match" || state === "unreachable" ? 0 : 1);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k, d = "") => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  const usage = "usage: attest.mjs --base <url> --repo <owner/name> --main <sha> [--json <file>] [--offset-minutes <n>] [--after-run <run id>]";
  const base = arg("--base"), repo = arg("--repo"), mainSha = arg("--main");
  if (!base || !repo || !mainSha) { console.error(usage); process.exit(2); }
  // A flag given with no value is refused, not read as "no label".
  const given = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] ?? "" : null);
  let observation;
  try { observation = observationLabel({ offset: given("--offset-minutes"), afterRun: given("--after-run") }); }
  catch (e) { console.error(`${e.message}\n${usage}`); process.exit(2); }
  const a = await attest({ base, mainSha, observation, relation: githubRelation({ repo, mainSha, token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN }) });
  const md = summaryMarkdown(a);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  if (arg("--json")) fs.writeFileSync(arg("--json"), JSON.stringify(a, null, 2) + "\n");
  if (a.state === "unreachable") console.log(`::warning::production attestation unreachable: ${a.reason}`);
  else if (a.state !== "match") console.log(`::error::production release is ${a.state}: ${a.reason}`);
  if (a.partial) console.log(`::warning::production attestation got no answer from ${a.unanswered}`);
  process.exit(exitCodeFor(a.state));
}
