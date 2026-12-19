// Runtime and tool versions for the execution record (INT-009, #1077).
// Read from this process, the environment and node_modules; never from the
// network. A value that is unknown or not a plain version string is null.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const clean = (v) => (typeof v === "string" && VERSION.test(v) ? v : null);
const pkgVersion = (root, name) => {
  try { return clean(JSON.parse(fs.readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8")).version); } catch { return null; }
};

export function collectExecution({ root, env = process.env, coverage = "disabled", coverageScope = null }) {
  let lockfile_sha256 = null;
  try { lockfile_sha256 = createHash("sha256").update(fs.readFileSync(path.join(root, "package-lock.json"))).digest("hex"); } catch { /* none */ }
  const npm = /(?:^|\s)npm\/(\S+)/.exec(env.npm_config_user_agent || "")?.[1];
  const image = env.ImageOS ? `${env.ImageOS}${env.ImageVersion ? "/" + env.ImageVersion : ""}` : null;
  const release = os.release();
  return {
    node_version: clean(process.versions.node) ?? "unknown",
    v8_version: clean(process.versions.v8) ?? "unknown",
    platform: /^[a-z0-9]+$/.test(process.platform) ? process.platform : "other",
    arch: /^[a-z0-9_]+$/.test(process.arch) ? process.arch : "other",
    os_release: release && release.length <= 100 ? release : null,
    runner_os: env.RUNNER_OS && env.RUNNER_OS.length <= 32 ? env.RUNNER_OS : null,
    runner_image: image && image.length <= 100 ? image : null,
    cpu_count: Math.max(1, Math.min(4096, typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length || 1)),
    tools: { npm: clean(npm), wrangler: pkgVersion(root, "wrangler"), esbuild: pkgVersion(root, "esbuild"), playwright: pkgVersion(root, "playwright") },
    lockfile_sha256,
    coverage,
    coverage_method: coverage === "enabled" ? "v8-precise" : null,
    coverage_scope: coverage === "enabled" ? coverageScope : null,
  };
}
