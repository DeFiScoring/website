#!/usr/bin/env node
/* Collect hardware probe facts on the operator's machine (INT-050, #1118).
 *
 * Reads OS platform, architecture, release, CPU names and count, and memory.
 * On Linux it also reads Node's process memory counters. It runs no command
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

export function collectProbe({ gpuReportText } = {}) {
  const platform = os.platform();
  const probe = {
    platform,
    arch: os.arch(),
    os_release: os.release(),
    cpus: os.cpus().map((c) => ({ model: c.model })),
    total_memory_bytes: os.totalmem(),
    available_memory_bytes: os.freemem(),
  };
  if (platform === "linux") {
    const limit = process.constrainedMemory();
    if (limit > 0) probe.cgroup_memory_limit_bytes = limit;
    // Free host memory can exceed the remaining headroom in this cgroup.
    probe.available_memory_bytes = Math.min(probe.available_memory_bytes, process.availableMemory());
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
