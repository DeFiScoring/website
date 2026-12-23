/* DeFiScoring – Admin: backfill controls (#145)
 *
 *   POST /api/admin/backfill                 plan (body: spec); ?dry_run=1 only reports
 *   GET  /api/admin/backfill/:id             completion record (partitions, gaps, rows)
 *   POST /api/admin/backfill/:id/start|pause|resume|cancel
 *
 * Gated by permission (#239): backfill.read for GET, backfill.run for the
 * plan and every control. Every write (plan and each control) commits an
 * admin_audit_log row through recordAudited (#236) with the before and
 * after status, in one batch with the checkpoint writes: if the audit row
 * cannot be written the request fails (503) and nothing changed, and a lost
 * compare-and-swap (409 version_conflict) leaves no audit row. A pause takes
 * effect at the next invocation: the tick re-reads the plan before each
 * claim.
 */
import { requirePermission, recordAudited, readReason } from "../../lib/admin.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";
import { planBackfill, controlBackfill, backfillReport, dryRun, specProblems } from "../../lib/backfill.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const ACTIONS = new Set(["start", "pause", "resume", "cancel"]);

export async function handleAdminBackfill(request, env, url) {
  try { return await route(request, env, url); }
  catch (e) { if (e instanceof AuditError) return auditErrorResponse(e); throw e; }
}

async function route(request, env, url) {
  const auth = request.method === "GET"
    ? await requirePermission(request, env, "backfill.read")
    : await requirePermission(request, env, "backfill.run");
  if (auth instanceof Response) return auth;
  const rest = url.pathname.slice("/api/admin/backfill".length).replace(/^\/|\/$/g, "");
  const [id, action] = rest ? rest.split("/") : [];

  if (!id && request.method === "POST") {
    let spec;
    try { spec = await request.json(); } catch { return json({ success: false, error: "invalid_json" }, 400); }
    if (!spec || !Array.isArray(spec.partitions)) return json({ success: false, error: "invalid_spec" }, 400);
    // Refuse a malformed spec before a dry run, a plan or an audit row.
    const problems = specProblems(spec);
    if (problems.length) return json({ success: false, error: "invalid_spec", reasons: problems }, 400);
    if (url.searchParams.get("dry_run") === "1") {
      try { return json({ success: true, dry_run: dryRun({ ...spec, partitions: spec.partitions }) }); } catch (e) { return json({ success: false, error: e.message }, 400); }
    }
    let r;
    const commit = (statements, { status, dry_run }) =>
      recordAudited(env, request, auth, { action: "backfill.plan", targetId: spec.id, before: null, after: { status, dry_run }, reason: readReason(request, spec) }, statements);
    try { r = await planBackfill(env, spec, { commit }); } catch (e) { if (e instanceof AuditError) throw e; return json({ success: false, error: e.message }, 400); }
    if (r.available === false) return json({ success: false, error: "tables_missing" }, 503);
    if (!r.ok) return json({ success: false, error: r.state }, 409);
    return json({ success: true, plan: r.plan, dry_run: r.dry_run }, 201);
  }
  if (id && !action && request.method === "GET") {
    const rep = await backfillReport(env, id);
    if (rep.available === false) return json({ success: false, error: "tables_missing" }, 503);
    if (!rep.plan && !rep.status) return json({ success: false, error: "not_found" }, 404);
    return json({ success: true, backfill: rep });
  }
  if (id && ACTIONS.has(action) && request.method === "POST") {
    const commit = (statements, { status, from }) =>
      recordAudited(env, request, auth, { action: `backfill.${action}`, targetId: id, before: { status: from }, after: { status }, reason: readReason(request, null) }, statements);
    const r = await controlBackfill(env, id, action, { commit });
    if (!r.ok) return json({ success: false, ...r }, r.error === "not_found" ? 404 : 409);
    return json({ success: true, status: r.status });
  }
  return json({ success: false, error: "not_found" }, 404);
}
