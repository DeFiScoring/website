#!/usr/bin/env node
// tools/intel/sandbox/cli.mjs — sandbox checks for an engineer's machine
// (INT-061, #1129)
//
//   node tools/intel/sandbox/cli.mjs check      backend availability (JSON)
//   node tools/intel/sandbox/cli.mjs canaries   run every canary (JSON)
//
// Exit codes: 0 available / every canary passed; 1 a canary failed;
// 2 usage; 3 the sandbox is unavailable here (refused, never degraded).
// Nothing here reads the network, downloads anything or needs a credential.

import { detectBackend, BACKENDS, TESTED_BACKENDS } from "./sandbox.mjs";
import { runCanaries } from "./canaries.mjs";

const cmd = process.argv[2];
const print = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");

if (cmd === "check" && process.argv.length === 3) {
  const backends = BACKENDS.map((b) => {
    const d = detectBackend(b);
    return { backend: b, available: d.available, tested: TESTED_BACKENDS.includes(b), mode: d.mode || null, reason: d.reason || null };
  });
  const usable = backends.some((b) => b.available && b.tested);
  print({ schema: "intel.sandbox-check.v1", usable, backends });
  process.exit(usable ? 0 : 3);
} else if (cmd === "canaries" && process.argv.length === 3) {
  const r = await runCanaries();
  print({ schema: "intel.sandbox-canaries.v1", ok: r.ok, run_status: r.status, code: r.code, results: r.results });
  process.exit(r.ok ? 0 : r.status === "refused" ? 3 : 1);
} else {
  process.stderr.write("usage: node tools/intel/sandbox/cli.mjs check|canaries\n");
  process.exit(2);
}
