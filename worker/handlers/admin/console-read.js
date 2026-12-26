/* DeFiScoring – Admin: routes of the read-only console sections (#244, #241)
 *
 *   GET /api/admin/nodes          registry.read   endpoints with workflow state
 *   GET /api/admin/nodes/{id}     registry.read   one endpoint and its history
 *   GET /api/admin/models         model.read      versions, gates, promotions
 *   GET /api/admin/incidents      audit.read      incident and rollback history
 *   GET /api/admin/universe       universe.read   universe, coverage, licences, freshness
 *
 * Off by default: until ADMIN_CONSOLE_READS_ENABLED is "true" these paths are
 * unknown, as before. Each handler checks its own permission. No path here
 * writes: register and transition of a node stay unrouted (owner decision on
 * #244: the console is read-only).
 */
import { handleAdminNodesList, handleAdminNodeDetail } from "./nodes.js";
import { handleAdminModelsRead } from "./models-read.js";
import { handleAdminIncidentsRead } from "./incidents-read.js";
import { handleAdminUniverseRead } from "./universe-read.js";

export const CONSOLE_READ_ROUTES = Object.freeze({
  "/api/admin/nodes": { action: "registry.read", handle: handleAdminNodesList },
  "/api/admin/nodes/{id}": { action: "registry.read", handle: handleAdminNodeDetail },
  "/api/admin/models": { action: "model.read", handle: handleAdminModelsRead },
  "/api/admin/incidents": { action: "audit.read", handle: handleAdminIncidentsRead },
  "/api/admin/universe": { action: "universe.read", handle: (request, env) => handleAdminUniverseRead(request, env) },
});

const answer = (error, status, extra) => new Response(JSON.stringify({ success: false, error }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

/** The answer, or null when the path is not one of these or the switch is off. */
export async function handleAdminConsoleRead(request, env, url) {
  if (env.ADMIN_CONSOLE_READS_ENABLED !== "true") return null;
  // Seeded ids hold a colon ("alchemy:ethereum"), which the page sends as %3A.
  const node = /^\/api\/admin\/nodes\/([A-Za-z0-9_.:-]{1,128})$/.exec(url.pathname.replace(/%3A/gi, ":"));
  const key = node ? "/api/admin/nodes/{id}" : url.pathname;
  if (!Object.hasOwn(CONSOLE_READ_ROUTES, key)) return null;
  if (request.method !== "GET") return answer("method_not_allowed", 405, { allow: "GET" });
  try {
    return await CONSOLE_READ_ROUTES[key].handle(request, env, node?.[1]);
  } catch (e) {
    console.warn("[admin-console-read] failed:", String(e?.message || e).slice(0, 200));
    return answer("unavailable", 503);
  }
}
