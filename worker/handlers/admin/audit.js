/* DeFiScoring – Admin: audit log read
 *
 *   GET /api/admin/audit?action=&actor=&target=&limit=&offset=&verify=1
 *
 * Rows written before migration 0028 have no reason, scope, request id,
 * outcome or chain position; they are returned with `recorded: false` and
 * those fields null — never backfilled. `verify=1` re-computes the hash
 * chain over every chained row and reports edited or missing rows (#236).
 */

import { requirePermission } from "../../lib/admin.js";
import { verifyAuditStore, presentAuditRow } from "../../lib/audit.js";
import { allWithOptionalColumns } from "../../lib/schema-window.js";

// Added by migrations 0028 and 0030 (step_up_json). On an older schema they
// read as null, like rows written before 0028 (#82).
const OPTIONAL = ["actor_role", "criticality", "scope_env", "reason", "request_id", "outcome", "completes_id", "step_up_json", "chain_seq"];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

export async function handleAdminAuditList(request, env, url) {
  const auth = await requirePermission(request, env, "audit.read");
  if (auth instanceof Response) return auth;

  const action = url.searchParams.get("action");
  const actor  = url.searchParams.get("actor");
  const target = url.searchParams.get("target");
  const limit  = Math.max(1, Math.min(500, parseInt(url.searchParams.get("limit")  || "100", 10) || 100));
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);

  const where = []; const binds = [];
  if (action) { where.push("action = ?"); binds.push(action); }
  if (actor)  { where.push("actor_id = ?"); binds.push(actor); }
  if (target) { where.push("target_id = ?"); binds.push(target); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  binds.push(limit, offset);
  const { result: rows, missing } = await allWithOptionalColumns((col) => env.HEALTH_DB.prepare(
    `SELECT id, actor_id, actor_wallet, ${col("actor_role")}, action, ${col("criticality")}, target_type, target_id,
            ${col("scope_env")}, before_json, after_json, ${col("reason")}, ${col("request_id")}, ${col("outcome")}, ${col("completes_id")}, ${col("step_up_json")},
            ${col("chain_seq")}, ip_hash, created_at
     FROM admin_audit_log ${whereSql}
     ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).bind(...binds).all(), OPTIONAL);

  const entries = (rows.results || []).map((r) => ({ ...presentAuditRow(r), recorded: r.chain_seq != null }));
  const out = { success: true, entries, limit, offset };
  if (url.searchParams.get("verify") === "1") {
    // Without the chain columns there is no chain to check: say so, never `ok`.
    out.chain = missing.includes("chain_seq")
      ? { ok: false, checked: 0, problems: [{ kind: "chain_unavailable" }] }
      : await verifyAuditStore(env.HEALTH_DB);
  }
  return json(out);
}
