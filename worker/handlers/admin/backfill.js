/* DeFiScoring – Admin: backfill controls (#145)
 *
 *   POST /api/admin/backfill                 plan (body: spec); ?dry_run=1 only reports
 *   GET  /api/admin/backfill/:id             completion record (partitions, gaps, rows)
 *   POST /api/admin/backfill/:id/start|pause|resume|cancel
 *
 * Admin session only. Every write (plan and each control) appends an
 * admin_audit_log row with the before and after status. A pause takes
 * effect at the next invocation: the tick re-reads the plan before each
 * claim.
 */
import { requireAdmin, auditLog } from "../../lib/admin.js";
import { planBackfill, controlBackfill, backfillReport, readPlan, dryRun, specProblems } from "../../lib/backfill.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const ACTIONS = new Set(["start", "pause", "resume", "cancel"]);

export async function handleAdminBackfill(request, env, url) {
  const auth = await requireAdmin(request, env);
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
    try { r = await planBackfill(env, spec); } catch (e) { return json({ success: false, error: e.message }, 400); }
    if (r.available === false) return json({ success: false, error: "tables_missing" }, 503);
    if (!r.ok) return json({ success: false, error: r.state }, 409);
    await auditLog(env, { actor: auth.user, action: "backfill.plan", targetType: "backfill", targetId: spec.id, before: null, after: { status: "planned", dry_run: r.dry_run }, request });
    return json({ success: true, plan: r.plan, dry_run: r.dry_run }, 201);
  }
  if (id && !action && request.method === "GET") {
    const rep = await backfillReport(env, id);
    if (rep.available === false) return json({ success: false, error: "tables_missing" }, 503);
    if (!rep.plan && !rep.status) return json({ success: false, error: "not_found" }, 404);
    return json({ success: true, backfill: rep });
  }
  if (id && ACTIONS.has(action) && request.method === "POST") {
    const before = await readPlan(env, id);
    const r = await controlBackfill(env, id, action);
    if (!r.ok) return json({ success: false, ...r }, r.error === "not_found" ? 404 : 409);
    await auditLog(env, { actor: auth.user, action: `backfill.${action}`, targetType: "backfill", targetId: id, before: { status: before.plan?.status ?? null }, after: { status: r.status }, request });
    return json({ success: true, status: r.status });
  }
  return json({ success: false, error: "not_found" }, 404);
}
