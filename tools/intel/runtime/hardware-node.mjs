#!/usr/bin/env node
/* Collect hardware probe facts on the operator's machine (INT-050, #1118).
 *
 * Reads OS platform, architecture, release, CPU names and count, and memory.
 * On Linux it also reads Node's process memory counters and the memory limits
 * of every control group above this process. It runs no command
 * and never asks for the host name, user, network interfaces or any serial
 * number. A GPU report is accepted only as a file the operator produced
 * with NVIDIA_QUERY.
 *
 * Usage:
 *   node tools/intel/runtime/hardware-node.mjs [--gpu-report <file>]
 * Prints { profile, budget } as JSON. Exit 0 when the budget is ok, 3 when it
 * is refused, 2 on a usage error.
 */
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discover } from "./hardware.mjs";

const readText = (p) => { try { return fs.readFileSync(p, "utf8").trim(); } catch { return null; } };

/* The lowest memory limit and headroom over this process's control group and
 * every group above it. Node reads its own group only, so a limit set on a
 * parent (a container whose processes sit in sub-groups) would be missed.
 * Returns { limit, available } in bytes; null where nothing limits. The page
 * cache counts as used, which gives a low figure, never a high one. */
export function cgroupMemory(read = readText) {
  let limit = null, available = null;
  const lower = (a, b) => (a === null ? b : Math.min(a, b));
  for (const line of (read("/proc/self/cgroup") ?? "").split("\n")) {
    const m = line.match(/^\d+:([^:]*):(\/.*)$/);
    if (!m) continue;
    const v2 = m[1] === "";
    if (!v2 && !m[1].split(",").includes("memory")) continue;
    const root = v2 ? "/sys/fs/cgroup" : "/sys/fs/cgroup/memory";
    // Inside a container the path may be the host's and not exist; its root does.
    for (let dir = path.posix.normalize(m[2]); ; dir = path.posix.dirname(dir)) {
      const file = (name) => read(path.posix.join(root, dir, name));
      const max = (v2 ? ["memory.max", "memory.high"] : ["memory.limit_in_bytes"]).map(file).filter((t) => t !== null && /^\d+$/.test(t)).map(Number);
      const used = file(v2 ? "memory.current" : "memory.usage_in_bytes");
      for (const value of max) {
        limit = lower(limit, value);
        // A limit whose use cannot be read leaves no known headroom.
        available = lower(available, used !== null && /^\d+$/.test(used) ? Math.max(0, value - Number(used)) : 0);
      }
      if (dir === "/") break;
    }
  }
  return { limit, available };
}

export function collectProbe({ gpuReportText, read = readText } = {}) {
  const platform = os.platform();
  const probe = {
    platform,
    arch: os.arch(),
    os_release: os.release(),
    // Only the CPUs this process may use: affinity and a CPU quota lower the count.
    cpus: os.cpus().slice(0, os.availableParallelism()).map((c) => ({ model: c.model })),
    total_memory_bytes: os.totalmem(),
    available_memory_bytes: os.freemem(),
  };
  if (platform === "linux") {
    const group = cgroupMemory(read);
    const limits = [process.constrainedMemory(), group.limit].filter((n) => n > 0);
    if (limits.length) probe.cgroup_memory_limit_bytes = Math.min(...limits);
    // Free host memory can exceed the remaining headroom in this cgroup.
    probe.available_memory_bytes = Math.min(probe.available_memory_bytes, process.availableMemory(), group.available ?? Infinity);
  }
  if (typeof gpuReportText === "string") probe.gpu_report = { kind: "nvidia-smi-csv", text: gpuReportText };
  return probe;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let gpuReportText;
  if (args.length) {
    if (args[0] !== "--gpu-report" || args.length !== 2) { console.error("usage: hardware-node.mjs [--gpu-report <file>]"); process.exit(2); }
    gpuReportText = fs.readFileSync(args[1], "utf8");
  }
  const out = discover(collectProbe({ gpuReportText }));
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(out.budget.status === "ok" ? 0 : 3);
}
