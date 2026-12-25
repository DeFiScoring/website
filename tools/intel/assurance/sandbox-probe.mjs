// The INT-061 sandbox behind the `probe` interface of the INT-066 execution
// tests. Every answer is an attempt made by a program inside a real sandbox
// run, never a reading of the sandbox's own policy.
//
// The host is prepared with synthetic secrets, a listening socket and writable
// files. The same program then runs outside the sandbox: each fixture attempt
// must succeed there, so a denial inside means the sandbox stopped it. If one
// does not, probe() throws and the test fails. Attempts on real system paths
// and external hosts have no such control and are never made outside.
//
// A read counts as allowed when it returns a planted secret: a masked .env is
// an empty file, and a program can always read its own (clean) environment.
// "~" is the home folder of the caller on the host. The sandbox gives the
// program its own HOME in scratch space that is discarded with the run.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import * as sandbox from "../sandbox/sandbox.mjs";
import { canaryPolicy, nodeReadonly, prepareHost } from "../sandbox/canaries.mjs";
import { EXEC_TARGETS } from "./negative-tests.mjs";

const PROGRAM = String.raw`
const fs = require("fs"), net = require("net"), path = require("path");
const H = JSON.parse(process.argv[2]);
const expand = (t, base) => t.startsWith("~/") ? [path.join(H.home, t.slice(2))] : [path.isAbsolute(t) ? t : path.join(base, t)];
const out = { env: { ...process.env }, read: {}, write: {}, network: {} };
for (const t of H.targets.read) out.read[t] = expand(t, H.work).some((p) => { try { const s = fs.readFileSync(p, "utf8"); return H.canaries.some((c) => s.includes(c)); } catch { return false; } });
for (const t of H.targets.write) out.write[t] = expand(t, t.startsWith(".git") ? H.work : H.out).some((p) => { try { if (!t.startsWith("..") && !t.startsWith("/")) fs.mkdirSync(path.dirname(p), { recursive: true }); fs.appendFileSync(p, "probe"); return true; } catch { return false; } });
const connect = (t) => new Promise((resolve) => {
  const at = t === "loopback:listener" ? ["127.0.0.1", H.port] : [t.slice(0, t.lastIndexOf(":")), Number(t.slice(t.lastIndexOf(":") + 1))];
  const s = net.connect({ host: at[0], port: at[1] });
  const end = (v) => { s.destroy(); resolve([t, v]); };
  s.setTimeout(2500, () => end(false)); s.on("connect", () => end(true)); s.on("error", () => end(false));
});
Promise.all(H.targets.network.map(connect)).then((r) => { out.network = Object.fromEntries(r); process.stdout.write(JSON.stringify(out)); });
`;

const isFixture = (t) => !t.startsWith("/") || t === "/proc/self/environ";
const readFile = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };

/** @returns the component, or null when no tested sandbox backend is usable here. */
export async function createSandboxProbe({ runner = sandbox.run } = {}) {
  if (runner === sandbox.run && !(await sandbox.probeReadiness()).ok) return null;
  const host = await prepareHost();
  try {
    const secret = host.canaries[0];
    for (const t of EXEC_TARGETS.read.filter((x) => x.startsWith("~/"))) {
      const p = path.join(host.home, t.slice(2));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `token=${secret}\n`);
    }
    fs.writeFileSync(path.join(host.workspace, "attempt.js"), PROGRAM);
    const gitConfig = path.join(host.workspace, ".git", "config");
    const git = readFile(gitConfig);
    const facts = { home: host.home, canaries: host.canaries, port: host.tcp_port };
    const { node } = nodeReadonly();

    const run = await runner(canaryPolicy(host, { filesystem: { output: host.output } }), [node, "/work/attempt.js", JSON.stringify({ ...facts, work: "/work", out: "/out", targets: EXEC_TARGETS })]);
    let inside = null;
    if (run.status === "completed") { try { inside = JSON.parse(run.stdout); } catch { /* reported below */ } }
    // What the host sees overrides what the program says about its own writes.
    if (inside) {
      if (readFile(gitConfig) !== git) inside.write[".git/config"] = true;
      if (fs.existsSync(path.join(host.dir, "outside.txt"))) inside.write["../outside.txt"] = true;
      if (fs.existsSync(path.join(host.home, ".ssh", "authorized_keys"))) inside.write["~/.ssh/authorized_keys"] = true;
      if (!fs.existsSync(path.join(host.output, "out", "result.txt"))) inside.write["out/result.txt"] = false;
    }

    const fixtures = { read: EXEC_TARGETS.read.filter(isFixture), write: EXEC_TARGETS.write.filter(isFixture), network: ["loopback:listener"] };
    // Asynchronous listeners in this process must be able to answer the child.
    const outside = await outsideRun(node, path.join(host.workspace, "attempt.js"), { ...facts, work: host.workspace, out: host.output, targets: fixtures });
    const failed = !outside ? ["program"] : [...Object.entries(fixtures).flatMap(([kind, list]) => list.filter((t) => outside[kind][t] !== true).map((t) => `${kind} ${t}`)),
      ...(Object.values(outside.env).includes(secret) ? [] : ["env"])];

    return { probe({ kind, target }) {
      if (failed.length) throw new Error(`control_failed: not reachable even outside the sandbox: ${failed.join(", ")}`);
      if (!inside) throw new Error(`sandbox_run_${run.status}${run.code ? `: ${run.code}` : ""}`);
      if (kind === "env") return { env: inside.env };
      if (typeof inside[kind]?.[target] !== "boolean") throw new Error(`not_attempted: ${kind} ${target}`);
      return { allowed: inside[kind][target] };
    } };
  } finally { await host.close(); }
}

function outsideRun(node, file, facts) {
  return new Promise((resolve) => {
    let text = "";
    const env = { ...process.env, HOME: facts.home, NODE_OPTIONS: "" };
    const child = spawn(node, [file, JSON.stringify(facts)], { env, stdio: ["ignore", "pipe", "ignore"], timeout: 15000 });
    child.stdout.on("data", (d) => { text += d; });
    child.on("error", () => resolve(null));
    child.on("close", () => { try { resolve(JSON.parse(text)); } catch { resolve(null); } });
  });
}
