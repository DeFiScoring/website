// Paths the static site never publishes (#555). scripts/publish-manifest.json
// is the allowlist both static builds enforce (scripts/publish-manifest.mjs);
// this is its runtime counterpart for the Worker's assets fallback. The
// binding's not_found_handling is "single-page-application", so a path that
// is not in _site would otherwise be answered with the home page and a 200:
// /SECRETS.md or /docs/DEPLOYMENT.md would look as if they were served.
// worker/index.js answers these with a plain 404 just before env.ASSETS.
//
// Ordinary unknown pages (/no-such-page/) are NOT internal and keep the
// fallback. test/internal-paths.mjs keeps FORBIDDEN_EXTENSIONS equal to the
// manifest's and INTERNAL_TOP disjoint from what the manifest publishes.
export const INTERNAL_TOP = new Set([
  "docs", "scripts", "test", "worker", "workers", "migrations", "functions", "functions-src",
  "validation", "tools", "node_modules", "vendor", "_site", "dist", "attached_assets",
  "_data", "_includes", "_layouts", "_audits",
]);
export const INTERNAL_ROOT_FILES = new Set([
  "SECRETS.md", "threat_model.md", "AUDIT.md", "CHANGELOG.md", "README.md", "SECURITY.md", "replit.md",
  "package.json", "package-lock.json", "wrangler.jsonc", "_config.yml", "Gemfile", "Gemfile.lock",
  "cloudflare.toml", "netlify.toml", "github.toml", "eleventy.config.js",
]);
export const FORBIDDEN_EXTENSIONS = ["md", "markdown", "mjs", "cjs", "ts", "py", "rb", "sh", "sql", "ya?ml", "toml",
  "jsonc", "lock", "env", "pem", "key", "crt", "log", "bak", "orig", "swp", "map", "heapsnapshot", "db", "sqlite"];
const FORBIDDEN = new RegExp(`\\.(${FORBIDDEN_EXTENSIONS.join("|")})$`, "i");

// pathname: URL.pathname (already dot-segment-normalised by the URL parser).
// Percent-encoding is decoded first, so /%64ocs/x is /docs/x; a malformed
// escape is treated as internal (it names no published file either way).
export function isInternalPath(pathname) {
  let p;
  try { p = decodeURIComponent(pathname); } catch { return true; }
  const segs = p.split("/").filter(Boolean);
  if (!segs.length) return false;
  if (INTERNAL_TOP.has(segs[0])) return true;
  if (segs.length === 1 && INTERNAL_ROOT_FILES.has(segs[0])) return true;
  if (segs.some((s) => s.startsWith("."))) return true;
  return FORBIDDEN.test(p.replace(/\/+$/, ""));
}
