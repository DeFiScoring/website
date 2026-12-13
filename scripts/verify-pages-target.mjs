// Which base URLs scripts/verify-pages.mjs may verify. Kept apart from the
// CLI so test/verify-pages.mjs can exercise it without running checks.
//
// With a project: the production alias <project>.pages.dev, an immutable
// deployment <8 hex>.<project>.pages.dev, or a preview alias
// pr-<n>.<project>.pages.dev, over https on the default port, origin only.
// With local: http on 127.0.0.1 or localhost only.
// Returns null when the target is acceptable, otherwise the reason.
export function targetProblem(base, { project, local }) {
  let u;
  try { u = new URL(base); } catch { return `not a URL: ${JSON.stringify(base)}`; }
  if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) return "the base must be an origin with no path, query or credentials";
  if (local) {
    return u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname) ? null
      : `--local only accepts http://127.0.0.1 or http://localhost, got ${u.origin}`;
  }
  if (!/^[a-z0-9-]+$/.test(project)) return `bad project name ${JSON.stringify(project)}`;
  if (u.protocol !== "https:" || u.port) return `expected https on the default port, got ${u.origin}`;
  const suffix = `.${project}.pages.dev`;
  if (u.hostname === `${project}.pages.dev`) return null;
  if (u.hostname.endsWith(suffix) && /^([0-9a-f]{8}|pr-[0-9]+)$/.test(u.hostname.slice(0, -suffix.length))) return null;
  return `${u.hostname} is not a ${project} pages.dev deployment, preview alias or production alias`;
}
