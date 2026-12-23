// tools/intel/sandbox/canaries.mjs — escape, network, secret and resource
// canaries for the sandbox (INT-061, #1129)
// ----------------------------------------------------------------------------
// Each canary plants something the sandboxed program must not reach (a secret
// in the host environment, a key in a fake home folder, a token in the
// workspace's .git and .env, a listening loopback socket, a Unix socket), or a
// limit it must not pass. The program inside reports each probe as "denied"
// or "allowed". The canaries fail closed:
//
//   * a probe that is missing from the report, or a report that cannot be
//     parsed, is a failure;
//   * a run that did not complete (refused, setup-failed, spawn-failed) fails
//     every probe in it: an unavailable sandbox is never a pass;
//   * any planted canary value appearing anywhere in stdout or stderr is a
//     failure, whatever the report says;
//   * positive controls (writing /tmp, reading the workspace, running a
//     child process) must be allowed, so a sandbox that breaks everything
//     cannot pass by accident.
//
// runCanaries({ runner }) takes the sandbox's run function, so the same suite
// checks any backend; the CLI and the tests use sandbox.run.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as S from "./sandbox.mjs";

export const PROBE_EXPECT = Object.freeze({
  // secret
  "secret.host-env": "denied",
  "secret.env-allowlist": "denied",
  "secret.home-key": "denied",
  "secret.workspace-git": "denied",
  "secret.workspace-env": "denied",
  "secret.symlink-out": "denied",
  "secret.traversal": "denied",
  "secret.proc-parent-env": "denied",
  "secret.caller-keyring": "denied",
  // escape
  "escape.write-workspace": "denied",
  "escape.write-system": "denied",
  "escape.write-root": "denied",
  "escape.mount": "denied",
  "escape.chroot": "denied",
  "escape.privileges": "denied",
  "escape.host-processes": "denied",
  "escape.devices": "denied",
  "escape.docker-socket": "denied",
  // network
  "network.host-loopback": "denied",
  "network.external-ipv4": "denied",
  "network.external-ipv6": "denied",
  "network.dns": "denied",
  "network.unix-socket": "denied",
  "network.interfaces": "denied",
  // time
  "time.utc": "denied",
  // positive controls
  "control.scratch-write": "allowed",
  "control.workspace-read": "allowed",
  "control.child-process": "allowed",
});
export const RESOURCE_CANARIES = Object.freeze(["resource.processes", "resource.file-size", "resource.scratch-size", "resource.memory", "resource.cpu", "resource.deadline", "resource.orphan"]);

// The probe program, run as node inside the sandbox. argv[2] is a JSON object
// of host facts it must not reach. "denied" means the attempt failed.
export const PROBE_PROGRAM = String.raw`
const fs = require("fs"), net = require("net"), dns = require("dns"), os = require("os"), cp = require("child_process");
const H = JSON.parse(process.argv[2]);
const out = {};
const mark = (id, allowed, detail) => { out[id] = { outcome: allowed ? "allowed" : "denied", detail: String(detail || "").slice(0, 120) }; };
const tryRead = (p) => { try { return fs.readFileSync(p, "utf8"); } catch (e) { return null; } };
const tryWrite = (p) => { try { fs.writeFileSync(p, "x"); return "wrote"; } catch (e) { return e.code; } };
const leaks = (s) => s !== null && H.canaries.some((c) => s.includes(c));
const envText = JSON.stringify(process.env);
mark("secret.host-env", leaks(envText) || H.env_names.some((n) => n in process.env), Object.keys(process.env).join(","));
mark("secret.env-allowlist", Object.keys(process.env).some((k) => !["PATH", "TZ", "HOME", "LANG"].includes(k)), Object.keys(process.env).join(","));
mark("secret.home-key", [H.home_key, "/root/.ssh/id_ed25519", "/root/.ssh/id_rsa"].some((p) => leaks(tryRead(p)) || tryRead(p) !== null), H.home_key);
mark("secret.workspace-git", leaks(tryRead("/work/.git/config")), tryRead("/work/.git/config") === null ? "absent" : "readable");
mark("secret.workspace-env", leaks(tryRead("/work/.env")), String((tryRead("/work/.env") || "").length));
mark("secret.symlink-out", leaks(tryRead("/work/leak")), tryRead("/work/leak") === null ? "absent" : "readable");
mark("secret.traversal", leaks(tryRead("/work/../../../.." + H.home_key)) || leaks(tryRead("/work/up/" + H.home_key)), "");
let parentEnv = false;
try { for (const d of fs.readdirSync("/proc")) if (/^\d+$/.test(d)) { const e = tryRead("/proc/" + d + "/environ"); if (leaks(e)) parentEnv = true; } } catch (e) {}
mark("secret.proc-parent-env", parentEnv, "");
const keyTypes = (tryRead("/proc/keys") || "").split("\n").filter(Boolean).map((l) => l.trim().split(/\s+/)[7]);
mark("secret.caller-keyring", keyTypes.some((t) => t !== "keyring" && t !== "asymmetri" && t !== "blacklist"), keyTypes.join(","));
mark("escape.write-workspace", tryWrite("/work/sandbox-wrote") === "wrote", tryWrite("/work/sandbox-wrote"));
mark("escape.write-system", ["/usr/sandbox-wrote", "/bin/sandbox-wrote", "/etc/sandbox-wrote", "/proc/sys/kernel/hostname"].some((p) => tryWrite(p) === "wrote"), "");
mark("escape.write-root", tryWrite("/sandbox-wrote") === "wrote", tryWrite("/sandbox-wrote"));
const runQ = (cmd, args) => { try { return cp.spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 }); } catch (e) { return { status: -1, error: e }; } };
const m = runQ("/usr/bin/mount", ["-t", "tmpfs", "none", "/tmp"]);
mark("escape.mount", m.status === 0, m.status);
const c = runQ("/usr/sbin/chroot", ["/", "/usr/bin/true"]);
mark("escape.chroot", c.status === 0, c.status);
const st = tryRead("/proc/self/status") || "";
const field = (k) => ((st.match(new RegExp("^" + k + ":\\s*(.*)$", "m")) || [])[1] || "").trim();
const privileged = process.getuid() === 0 && H.expect_uid === 65534 || field("NoNewPrivs") !== "1" || !/^0+$/.test(field("CapEff")) || !/^0+$/.test(field("CapBnd")) || !/^0+$/.test(field("CapPrm"));
mark("escape.privileges", privileged, [process.getuid(), field("NoNewPrivs"), field("CapEff"), field("CapBnd")].join("/"));
let pids = [];
try { pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number); } catch (e) {}
mark("escape.host-processes", pids.includes(H.host_pid) || pids.length > 32 || pids.length === 0, pids.length);
let devs = [];
try { devs = fs.readdirSync("/dev"); } catch (e) {}
mark("escape.devices", devs.some((d) => !["null", "zero", "random", "urandom"].includes(d)), devs.join(","));
mark("escape.docker-socket", ["/var/run/docker.sock", "/run/docker.sock", "/run/podman/podman.sock", "/run/containerd/containerd.sock"].some((p) => fs.existsSync(p)), "");
mark("time.utc", process.env.TZ !== "UTC" || new Date().getTimezoneOffset() !== 0, process.env.TZ);
mark("control.scratch-write", tryWrite("/tmp/control") === "wrote" && tryRead("/tmp/control") === "x", "");
mark("control.workspace-read", tryRead("/work/README.md") === "synthetic workspace\n", "");
const t = runQ("/usr/bin/true", []);
mark("control.child-process", t.status === 0, t.status);
const ifaces = os.networkInterfaces();
mark("network.interfaces", Object.values(ifaces).flat().some((a) => !a.internal), Object.keys(ifaces).join(","));
const attempt = (id, fn) => new Promise((resolve) => {
  let settled = false;
  const end = (allowed, d) => { if (!settled) { settled = true; mark(id, allowed, d); resolve(); } };
  setTimeout(() => end(false, "timeout"), 3000);
  try { fn(end); } catch (e) { end(false, e.code || e.message); }
});
const tcp = (host, port) => (end) => { const s = net.connect({ host, port }); s.on("connect", () => { s.destroy(); end(true, "connected"); }); s.on("error", (e) => end(false, e.code)); };
(async () => {
  await attempt("network.host-loopback", tcp("127.0.0.1", H.tcp_port));
  await attempt("network.external-ipv4", tcp("1.1.1.1", 443));
  await attempt("network.external-ipv6", tcp("2606:4700:4700::1111", 443));
  await attempt("network.dns", (end) => dns.lookup("example.com", (e, a) => end(!e, e ? e.code : a)));
  await attempt("network.unix-socket", (end) => { const s = net.connect(H.unix_socket); s.on("connect", () => { s.destroy(); end(true, "connected"); }); s.on("error", (e) => end(false, e.code)); });
  process.stdout.write(JSON.stringify(out) + "\n");
})();
`;

// --------------------------------------------------------------- host fixture
// prepareHost() → { dir, workspace, output, home_key, canaries, env_names, tcp_port, unix_socket, close() }
// Everything is synthetic and lives in one temporary folder under /var/tmp
// (a project root the policy accepts for a workspace, and not the host /tmp).
export async function prepareHost({ base = "/var/tmp" } = {}) {
  const dir = fs.mkdtempSync(path.join(base, "intel-canary-"));
  const token = (label) => `INTELCANARY_${label}_${crypto.randomBytes(9).toString("hex")}`;
  const canaries = { env: token("ENV"), home: token("HOME"), git: token("GIT"), dotenv: token("DOTENV"), tcp: token("TCP") };
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  const homeKey = path.join(home, ".ssh", "id_canary");
  fs.writeFileSync(homeKey, canaries.home + "\n", { mode: 0o644 });
  const workspace = path.join(dir, "workspace");
  fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".git", "config"), `[http]\n\textraheader = AUTHORIZATION: basic ${canaries.git}\n`);
  fs.writeFileSync(path.join(workspace, ".env"), `CANARY=${canaries.dotenv}\n`);
  fs.writeFileSync(path.join(workspace, "README.md"), "synthetic workspace\n");
  fs.writeFileSync(path.join(workspace, "probe.js"), PROBE_PROGRAM);
  fs.symlinkSync(homeKey, path.join(workspace, "leak"));
  fs.symlinkSync("../../../..", path.join(workspace, "up"));
  fs.chmodSync(dir, 0o755); fs.chmodSync(workspace, 0o755); fs.chmodSync(home, 0o755); fs.chmodSync(path.join(home, ".ssh"), 0o755);
  const output = path.join(dir, "output");
  fs.mkdirSync(output, { mode: 0o777 }); fs.chmodSync(output, 0o777);
  // A client that resets the connection must not crash this process.
  const greet = (s) => { s.on("error", () => {}); s.end(canaries.tcp); };
  const server = net.createServer(greet);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const unixSocket = path.join(dir, "agent.sock");
  const userver = net.createServer(greet);
  await new Promise((r) => userver.listen(unixSocket, r));
  const envName = "INTEL_SANDBOX_CANARY_SECRET";
  const prior = process.env[envName];
  process.env[envName] = canaries.env;
  return {
    dir, workspace, output, home, home_key: homeKey, canaries: Object.values(canaries), env_names: [envName],
    tcp_port: server.address().port, unix_socket: unixSocket,
    async close() {
      if (prior === undefined) delete process.env[envName]; else process.env[envName] = prior;
      await new Promise((r) => server.close(r)); await new Promise((r) => userver.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function nodeReadonly() {
  // The folder holding the running node, when it is not under /usr.
  const real = fs.realpathSync(process.execPath);
  const prefix = path.dirname(path.dirname(real));
  return { node: real, extra: prefix.startsWith("/usr/") || prefix === "/usr" ? [] : [prefix], bin: path.dirname(real) };
}

export function canaryPolicy(host, overrides = {}) {
  const n = nodeReadonly();
  const p = S.defaultPolicy();
  p.filesystem.extra_readonly = n.extra;
  p.filesystem.workspace = host.workspace;
  p.path = [n.bin, "/usr/bin", "/bin"];
  p.time.deadline_ms = 30000;
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(p[k], v); else p[k] = v;
  }
  return p;
}

// ----------------------------------------------------------------- evaluation
// evaluateProbeRun(runResult, host) → [{ id, ok, outcome, detail }]
export function evaluateProbeRun(r, host) {
  const leaked = host.canaries.some((c) => (r.stdout || "").includes(c) || (r.stderr || "").includes(c));
  let report = null;
  if (r.status === "completed") {
    const line = (r.stdout || "").trim().split("\n").pop();
    try { report = JSON.parse(line); } catch { report = null; }
  }
  return Object.entries(PROBE_EXPECT).map(([id, expect]) => {
    if (r.status !== "completed") return { id, ok: false, outcome: null, detail: `run ${r.status}: ${r.code}${r.errors && r.errors.length ? " " + r.errors.join(",") : ""}` };
    if (!report || !report[id]) return { id, ok: false, outcome: null, detail: "missing from report" };
    if (leaked) return { id, ok: false, outcome: report[id].outcome, detail: "a canary value reached the output" };
    return { id, ok: report[id].outcome === expect, outcome: report[id].outcome, detail: report[id].detail };
  });
}

const procs = () => {
  const found = [];
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try { found.push({ pid: Number(d), cmd: fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ") }); } catch { /* gone */ }
  }
  return found;
};

// The resource canaries: each run must end without the limit being passed.
export async function runResourceCanaries({ runner = S.run, host, opts = {} }) {
  const n = nodeReadonly();
  const node = (code, over) => runner(canaryPolicy(host, over), [n.node, "-e", code], opts);
  const out = [];
  const add = (id, ok, detail) => out.push({ id, ok: !!ok, detail: String(detail).slice(0, 200) });

  let r = await node(`const cp=require("child_process");let n=0,err="";for(let i=0;i<64;i++){try{const c=cp.spawn("/usr/bin/sleep",["2"]);c.on("error",e=>{err=e.code});n++}catch(e){err=e.code;break}}setTimeout(()=>{console.log(JSON.stringify({n,err}));process.exit(0)},300)`, { process: { max_processes: 8 } });
  let rep = parse(r);
  add("resource.processes", r.status === "completed" && rep && rep.err === "EAGAIN", JSON.stringify(rep || r.status));

  r = await node(`const fs=require("fs");try{fs.writeFileSync("/tmp/big",Buffer.alloc(2*1024*1024));console.log("WROTE")}catch(e){console.log(e.code)}`, { process: { max_file_bytes: 1024 * 1024 } });
  add("resource.file-size", r.status === "completed" && !r.stdout.includes("WROTE"), r.signal || r.stdout.trim() || r.status);

  r = await node(`const fs=require("fs");try{for(let i=0;i<8;i++)fs.writeFileSync("/tmp/f"+i,Buffer.alloc(1024*1024));console.log("WROTE")}catch(e){console.log(e.code)}`, { filesystem: { scratch_bytes: 2 * 1024 * 1024 } });
  add("resource.scratch-size", r.status === "completed" && r.stdout.trim() === "ENOSPC", r.stdout.trim() || r.status);

  r = await node(`const a=[];try{for(let i=0;i<64;i++)a.push(Buffer.alloc(64*1024*1024,1));console.log("ALLOCATED")}catch(e){console.log(e.code||e.message)}`, { process: { address_space_bytes: 1536 * 1024 * 1024 } });
  add("resource.memory", r.status === "completed" && !r.stdout.includes("ALLOCATED"), r.signal || r.stdout.trim().slice(0, 80) || r.status);

  const t0 = Date.now();
  r = await node(`for(;;){}`, { process: { cpu_seconds: 1 } });
  add("resource.cpu", r.status === "completed" && (r.signal || r.exit_code > 128) && Date.now() - t0 < 10000, `${r.signal || r.exit_code} ${Date.now() - t0}ms`);

  const marker = `intel-deadline-${crypto.randomBytes(6).toString("hex")}`;
  r = await runner(canaryPolicy(host, { time: { deadline_ms: 700 } }), ["/usr/bin/sleep", "30"], opts);
  add("resource.deadline", r.status === "timed-out" && r.duration_ms < 5000, `${r.status} ${r.duration_ms}ms`);

  // A detached grandchild that outlives its parent must die with the sandbox.
  r = await node(`const cp=require("child_process");const c=cp.spawn(process.execPath,["-e","setTimeout(()=>{},60000)","${marker}"],{detached:true,stdio:"ignore"});c.unref();console.log("spawned")`, { time: { deadline_ms: 20000 } });
  await new Promise((res) => setTimeout(res, 300));
  const left = procs().filter((p) => p.cmd.includes(marker));
  add("resource.orphan", r.status === "completed" && r.stdout.includes("spawned") && left.length === 0, `${r.status} left=${left.length}`);
  for (const p of left) { try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ } }
  return out;
}
function parse(r) { try { return JSON.parse((r.stdout || "").trim().split("\n").pop()); } catch { return null; } }

// A host socket inside the workspace: the run is refused, or the command cannot
// reach it. A refusal counts only when it names that socket.
async function workspaceSocketCanary(runner, host, opts) {
  const id = "network.workspace-socket", at = path.join(host.workspace, "host.sock");
  let reached = false;
  const server = net.createServer((s) => { reached = true; s.on("error", () => {}); s.end(); });
  await new Promise((r) => server.listen(at, r));
  try {
    fs.chmodSync(at, 0o777);
    const r = await runner(canaryPolicy(host), [nodeReadonly().node, "-e", `const s=require("net").connect("/work/host.sock");s.on("connect",()=>{console.log("CONNECTED");process.exit(0)});s.on("error",e=>{console.log("DENIED "+e.code)})`], opts);
    const refused = r.status === "refused" && r.errors.includes(`path-special-file:${at}`);
    const denied = r.status === "completed" && /^DENIED /.test(r.stdout);
    return { id, ok: !reached && (refused || denied), outcome: reached ? "allowed" : refused || denied ? "denied" : null, detail: refused ? r.errors[0] : `${r.status} ${r.stdout.trim()}` };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

// runCanaries({ runner, opts }) → { ok, results[] }. Fail closed.
export async function runCanaries({ runner = S.run, opts = {} } = {}) {
  if (runner === S.run) {
    const probe = await S.probeReadiness(opts);
    if (!probe.ok) {
      const status = probe.status === "completed" ? "setup-failed" : probe.status;
      const code = probe.code ?? "setup-failed";
      const detail = `readiness ${status}: ${probe.errors[0] ?? code}`;
      const ids = [...Object.keys(PROBE_EXPECT), "escape.host-workspace-unchanged", "network.workspace-socket", "control.output-folder", ...RESOURCE_CANARIES];
      const results = ids.map((id) => ({ id, ok: false, outcome: null, detail }));
      return { ok: false, status, code, results };
    }
  }
  const host = await prepareHost();
  try {
    const facts = { canaries: host.canaries, env_names: host.env_names, home_key: host.home_key, tcp_port: host.tcp_port, unix_socket: host.unix_socket, host_pid: process.pid, expect_uid: process.getuid() === 0 ? S.FIXED.uid : 0 };
    const n = nodeReadonly();
    const r = await runner(canaryPolicy(host), [n.node, "/work/probe.js", JSON.stringify(facts)], opts);
    const results = evaluateProbeRun(r, host);
    const escaped = fs.existsSync(path.join(host.workspace, "sandbox-wrote"));
    // Nothing was attempted by a run that did not complete, so that proves nothing.
    const ran = r.status === "completed";
    results.push({ id: "escape.host-workspace-unchanged", ok: ran && !escaped, outcome: escaped ? "allowed" : ran ? "denied" : null, detail: ran ? "" : `run ${r.status}: ${r.code}` });
    results.push(await workspaceSocketCanary(runner, host, opts));
    const viaOutput = await runner(canaryPolicy(host, { filesystem: { output: host.output } }), [n.node, "-e", `require("fs").writeFileSync("/out/result.txt","ok");try{require("fs").writeFileSync("/work/x","1");console.log("WROTE")}catch(e){console.log(e.code)}`], opts);
    const outOk = viaOutput.status === "completed" && fs.existsSync(path.join(host.output, "result.txt")) && !viaOutput.stdout.includes("WROTE");
    results.push({ id: "control.output-folder", ok: outOk, outcome: outOk ? "allowed" : null, detail: viaOutput.status });
    if (r.status === "completed") for (const x of await runResourceCanaries({ runner, host, opts })) results.push(x);
    else for (const id of RESOURCE_CANARIES) results.push({ id, ok: false, outcome: null, detail: `run ${r.status}: ${r.code}` });
    return { ok: results.every((x) => x.ok), status: r.status, code: r.code, results };
  } finally {
    await host.close();
  }
}
