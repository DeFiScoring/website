// INT-061 (#1129): isolated local execution environments.
//
// Contract: the contract file matches the module constants.
// Policy (negative and adversarial): unknown or missing fields, any network
// setting but "none", unsafe read-only paths (/, home folders, /etc, hidden
// folders, traversal), removed credential masks, workspaces that are or
// contain a home folder, credential-like variables and values, and
// out-of-range limits are all refused.
// Planning: the launch argument lists carry every fixed restriction; values
// travel as separate arguments, never inside the setup script; the host
// environment is never passed; OCI images must be pinned and are never pulled.
// Fail closed: unknown, unavailable and untested backends are refused; the
// canary evaluator fails missing probes, leaked canary values, broken
// controls and any run that did not complete.
// Live (when the linux-namespaces backend is usable here): every escape,
// network, secret and resource canary is denied, a setup failure runs
// nothing, and output, exit codes, deadlines and aborts behave.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import * as S from "../tools/intel/sandbox/sandbox.mjs";
import * as C from "../tools/intel/sandbox/canaries.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ""}`);
}
const M = 1024 * 1024;
const HOME = "/home/alice";
const WS = "/home/alice/projects/website";
const base = () => { const p = S.defaultPolicy(); p.filesystem.workspace = WS; return p; };
const errs = (mut, opts = { home: HOME }) => { const p = base(); mut(p); return S.validatePolicy(p, opts).errors; };
const refused = (name, mut, want) => {
  const e = errs(mut);
  check(`policy refused: ${name}`, e.length > 0 && (!want || e.some((x) => x.startsWith(want))), e);
};

// ---------------------------------------------------------------- contract drift
const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/sandbox.v1.json"), "utf8"));
check("contract: schemas", contract.schema === S.SCHEMA && contract.policy_schema === S.POLICY_SCHEMA && contract.result_schema === S.RESULT_SCHEMA);
check("contract: fixed restrictions and limits match", JSON.stringify([contract.fixed, contract.limits]) === JSON.stringify([S.FIXED, S.LIMITS]));
check("contract: path rules match", JSON.stringify([contract.system_readonly, contract.etc_allowed, contract.workspace_mask, contract.denied_paths, contract.project_roots, contract.reserved_env]) === JSON.stringify([S.SYSTEM_READONLY, S.ETC_ALLOWED, S.WORKSPACE_MASK, S.DENIED_PATHS, S.PROJECT_ROOTS, S.RESERVED_ENV]));
check("contract: credential-name pattern matches", contract.credential_name_pattern === S.CREDENTIAL_NAME.source);
check("contract: backends, codes and statuses match", JSON.stringify([contract.backends, contract.tested_backends, contract.error_codes, contract.statuses]) === JSON.stringify([S.BACKENDS, S.TESTED_BACKENDS, S.ERROR_CODES, S.STATUSES]));
check("contract: canary list matches", JSON.stringify([contract.probes, contract.resource_canaries]) === JSON.stringify([C.PROBE_EXPECT, C.RESOURCE_CANARIES]));
check("contract: network is none and only one backend is tested", S.FIXED.network === "none" && S.TESTED_BACKENDS.length === 1 && S.TESTED_BACKENDS[0] === "linux-namespaces");
check("contract: constants are frozen", Object.isFrozen(S.FIXED) && Object.isFrozen(S.LIMITS) && Object.isFrozen(S.LIMITS.deadline_ms) && Object.isFrozen(S.DENIED_PATHS) && Object.isFrozen(C.PROBE_EXPECT));
const src = fs.readFileSync(path.join(root, "tools/intel/sandbox/sandbox.mjs"), "utf8");
const emitted = new Set([...src.matchAll(/code: "([a-z-]+)"/g)].map((m) => m[1]).concat([...src.matchAll(/return "(command-invalid)"/g)].map((m) => m[1])));
check("contract: every error code the module returns is declared", [...emitted].every((c) => S.ERROR_CODES.includes(c)), [...emitted]);
check("contract: every declared error code is returned somewhere", S.ERROR_CODES.every((c) => emitted.has(c)), S.ERROR_CODES.filter((c) => !emitted.has(c)));

// ------------------------------------------------------------------- policy
check("policy: the default policy with a workspace is valid", S.validatePolicy(base(), { home: HOME }).ok, S.validatePolicy(base(), { home: HOME }).errors);
check("policy: the default policy without a workspace is valid", S.validatePolicy(S.defaultPolicy(), { home: HOME }).ok);
check("policy: defaults are the documented limits", Object.entries(S.LIMITS).every(([k, L]) => {
  const p = S.defaultPolicy();
  const v = k in p.process ? p.process[k] : k === "deadline_ms" ? p.time.deadline_ms : k === "scratch_bytes" ? p.filesystem.scratch_bytes : p.output_limit_bytes;
  return v === L.default;
}));
check("policy: defaultPolicy returns a fresh copy each time", (() => { const a = S.defaultPolicy(); a.filesystem.system_readonly.push("/x"); return S.defaultPolicy().filesystem.system_readonly.length === S.SYSTEM_READONLY.length; })());

refused("unknown top-level field", (p) => { p.privileged = true; }, "unknown-field:privileged");
refused("unknown nested field", (p) => { p.process.capabilities = ["CAP_SYS_ADMIN"]; }, "unknown-field:process.capabilities");
refused("missing field", (p) => { delete p.time; }, "missing-field:time");
check("policy refused: null and arrays", !S.validatePolicy(null).ok && !S.validatePolicy([]).ok && !S.validatePolicy("x").ok);
refused("schema mismatch", (p) => { p.schema = "intel.sandbox-policy.v2"; }, "schema-mismatch");
for (const n of ["loopback", "host", "bridge", "", null, true]) refused(`network ${JSON.stringify(n)}`, (p) => { p.network = n; }, "network-not-allowed");

const roCases = [
  ["/", "root"], ["/root", "denied:/root"], ["/root/.ssh", "hidden-segment"], ["/home", "denied:/home"], ["/home/alice", "denied:/home"],
  ["/etc", "denied:/etc"], ["/etc/shadow", "denied:/etc"], ["/var", "denied:/var/run"], ["/var/run/docker.sock", "denied:/var/run"],
  ["/run/user/1000", "denied:/run"], ["/proc/1", "denied:/proc"], ["/sys", "denied:/sys"], ["/dev/sda", "denied:/dev"], ["/tmp", "denied:/tmp"],
  ["/var/lib/docker", "denied:/var/lib/docker"], ["/opt/x/../../etc", "not-clean-absolute"], ["opt/node", "not-clean-absolute"], ["/opt/node/", "not-clean-absolute"],
  ["/opt/no\nde", "not-clean-absolute"], ["/opt/.secrets", "hidden-segment"], ["/opt//node", "not-clean-absolute"],
];
for (const [p, why] of roCases) refused(`extra read-only ${JSON.stringify(p)}`, (x) => { x.filesystem.extra_readonly = [p]; }, `readonly-path-refused:${why}`);
check("policy: a plain extra read-only folder is accepted", errs((p) => { p.filesystem.extra_readonly = ["/opt/node22"]; }).length === 0);
refused("system path outside the allowlist", (p) => { p.filesystem.system_readonly = ["/usr", "/opt"]; }, "system-path-not-allowed:/opt");
for (const e of ["/etc/passwd", "/etc/shadow", "/etc/ssh", "/etc/ssl", "/etc", "/etc/hosts"]) refused(`etc entry ${e}`, (p) => { p.filesystem.etc_readonly = [e]; }, "etc-path-not-allowed");
for (const m of S.WORKSPACE_MASK) refused(`removing the ${m} mask`, (p) => { p.filesystem.workspace_mask = p.filesystem.workspace_mask.filter((x) => x !== m); }, `mask-required:${m}`);
for (const m of ["../x", "/abs", "a/../b", "", "a//b", "./x"]) refused(`mask ${JSON.stringify(m)}`, (p) => { p.filesystem.workspace_mask.push(m); }, "mask-invalid");
check("policy: an extra mask is accepted", errs((p) => { p.filesystem.workspace_mask.push("secrets/local.json"); }).length === 0);

const wsCases = [
  ["/", "root"], ["/home", "contains:/home"], ["/home/alice", "home-folder"], ["/root", "contains:/root"], ["/etc/project", "denied:/etc"],
  ["/home/alice/.config/x", "hidden-segment"], ["/home/alice/projects/../.ssh", "not-clean-absolute"], ["/var", "contains:/var/run"],
  ["/proc/self/root", "denied:/proc"], ["/run/secrets", "denied:/run"], ["relative/path", "not-clean-absolute"],
];
for (const [w, why] of wsCases) refused(`workspace ${JSON.stringify(w)}`, (p) => { p.filesystem.workspace = w; }, `workspace-refused:${why}`);
check("policy refused: workspace containing the caller's home", errs((p) => { p.filesystem.workspace = "/srv/users"; }, { home: "/srv/users/alice" }).some((e) => e === "workspace-refused:contains-caller-home"));
check("policy: workspaces under /home/<user>/..., /srv, /var/tmp and /tmp are accepted", ["/home/alice/projects/website", "/srv/build/x", "/var/tmp/run-1", "/tmp/run-1"].every((w) => errs((p) => { p.filesystem.workspace = w; }).length === 0));
refused("output overlapping the workspace", (p) => { p.filesystem.output = WS + "/out"; }, "output-overlaps-workspace");
refused("workspace inside the output", (p) => { p.filesystem.output = "/home/alice/projects"; }, "output-overlaps-workspace");
refused("output in /etc", (p) => { p.filesystem.output = "/etc/out"; }, "output-refused:denied:/etc");
check("policy: a separate output folder is accepted", errs((p) => { p.filesystem.output = "/home/alice/out/run-1"; }).length === 0);

for (const [k, bad] of [["max_processes", 0], ["max_processes", 5000], ["max_open_files", 1.5], ["max_file_bytes", "64"], ["address_space_bytes", 2 ** 60], ["cpu_seconds", -1]]) {
  refused(`process.${k} = ${JSON.stringify(bad)}`, (p) => { p.process[k] = bad; }, `limit-out-of-range:process.${k}`);
}
refused("deadline 0", (p) => { p.time.deadline_ms = 0; }, "limit-out-of-range:time.deadline_ms");
refused("deadline over an hour", (p) => { p.time.deadline_ms = 3600001; }, "limit-out-of-range:time.deadline_ms");
refused("scratch 10 GiB", (p) => { p.filesystem.scratch_bytes = 10 * 1024 * M; }, "limit-out-of-range:filesystem.scratch_bytes");
refused("output limit 0", (p) => { p.output_limit_bytes = 0; }, "limit-out-of-range:output_limit_bytes");

for (const k of ["GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "CLOUDFLARE_API_TOKEN", "NPM_AUTH", "DB_PASSWORD", "SESSION_COOKIE", "PRIVATE_KEY"]) refused(`env name ${k}`, (p) => { p.env[k] = "x"; }, `env-credential-name:${k}`);
for (const k of ["PATH", "HOME", "TZ", "LD_PRELOAD", "LD_ANYTHING", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "DOCKER_HOST", "SSH_AUTH_SOCK", "PYTHONPATH", "BASH_ENV"]) refused(`env name ${k}`, (p) => { p.env[k] = "x"; }, `env-reserved:${k}`);
for (const k of ["lower", "1ABC", "A-B", "A".repeat(70)]) refused(`env name ${JSON.stringify(k)}`, (p) => { p.env[k] = "x"; }, "env-name-invalid");
refused("env value holding a GitHub token", (p) => { p.env.NOTE = "ghp_" + "Ab3".repeat(12); }, "env-value-refused:NOTE");
refused("env value holding a private key", (p) => { p.env.NOTE = "-----BEGIN OPENSSH PRIVATE KEY-----"; }, "env-value-refused:NOTE");
refused("env value with a newline", (p) => { p.env.NOTE = "a\nb"; }, "env-value-invalid:NOTE");
refused("env value too long", (p) => { p.env.NOTE = "a".repeat(1025); }, "env-value-invalid:NOTE");
refused("env value not a string", (p) => { p.env.NOTE = 3; }, "env-value-invalid:NOTE");
refused("too many env variables", (p) => { for (let i = 0; i < 33; i++) p.env[`V${i}`] = "x"; }, "env-too-many");
refused("PATH entry with a colon", (p) => { p.path = ["/usr/bin:/home/alice/bin"]; }, "path-entry-invalid");
refused("relative PATH entry", (p) => { p.path = ["bin"]; }, "path-entry-invalid");
refused("empty PATH", (p) => { p.path = []; }, "path-invalid");
check("policy: an ordinary variable is accepted", errs((p) => { p.env.NODE_ENV = "test"; p.env.LC_ALL = "C.UTF-8"; }).length === 0);

check("command: empty, relative, non-string and NUL argv refused", [[], ["node"], ["./x"], [42], ["/bin/sh", "a\0b"], null, "x", ["/usr/bin/../bin/sh"]].every((a) => S.validateCommand(a) === "command-invalid"));
check("command: an absolute argv is accepted", S.validateCommand(["/usr/bin/node", "--", "-x", "$(id)"]) === null);

// ------------------------------------------------------------------ backends
const deps = (over = {}) => ({ platform: "linux", uid: 0, exists: (p) => /^\/usr\/(s?bin)\//.test(p), userns: () => true, exec: () => ({ status: 0 }), ...over });
check("backend: unknown name", S.detectBackend("chroot-only", deps()).reason === "backend-unknown");
check("backend: not Linux", S.detectBackend("linux-namespaces", deps({ platform: "darwin" })).reason === "not-linux");
check("backend: a missing tool refuses", S.detectBackend("linux-namespaces", deps({ exists: (p) => !p.endsWith("/setpriv") })).reason === "missing-tool:setpriv");
check("backend: tools are found only in system folders", (() => { const seen = []; S.detectBackend("linux-namespaces", deps({ exists: (p) => { seen.push(p); return true; } })); return seen.every((p) => /^\/(usr\/)?s?bin\//.test(p)); })());
const asRoot = S.detectBackend("linux-namespaces", deps());
check("backend: root uses root mode", asRoot.available && asRoot.mode === "root");
check("backend: a user uses user namespaces", S.detectBackend("linux-namespaces", deps({ uid: 1000 })).mode === "user-namespace");
check("backend: a user without user namespaces is refused", S.detectBackend("linux-namespaces", deps({ uid: 1000, userns: () => false })).reason === "user-namespaces-disabled");
check("backend: docker missing", S.detectBackend("docker", deps({ exists: () => false })).reason === "missing-tool:docker");
check("backend: docker daemon down", S.detectBackend("docker", deps({ exec: () => ({ status: 1 }) })).reason === "daemon-unreachable");
check("backend: the default probe never contacts a daemon", S.detectBackend("docker", { ...S.nodeDeps(), exists: () => true }).reason === "daemon-not-probed");
check("backend: docker available when info succeeds", S.detectBackend("docker", deps()).available === true);

// Discovery can succeed in a restricted host that blocks actual namespace setup.
const checkDetected = (backend) => S.detectBackend(backend, deps());
const readinessCalls = [];
const unavailableReadiness = await S.checkBackends({
  detect: checkDetected,
  launch: async (policy, argv, opts) => {
    readinessCalls.push({ policy, argv, opts });
    return { ok: false, status: "setup-failed", code: "setup-failed", errors: ["namespace setup unavailable"] };
  },
});
const [linuxReadiness, ...ociReadiness] = unavailableReadiness.backends;
check("readiness: discovery alone does not mark the host usable", !unavailableReadiness.usable
  && linuxReadiness.available && !linuxReadiness.usable && linuxReadiness.probe_status === "setup-failed"
  && linuxReadiness.reason === "namespace setup unavailable");
check("readiness: only the tested backend runs a bounded command without workspace or output",
  readinessCalls.length === 1 && readinessCalls[0].opts.backend === "linux-namespaces"
  && readinessCalls[0].policy.time.deadline_ms === 5000 && readinessCalls[0].policy.network === "none"
  && readinessCalls[0].policy.filesystem.workspace === null && readinessCalls[0].policy.filesystem.output === null
  && JSON.stringify(readinessCalls[0].argv) === JSON.stringify(["/bin/sh", "-c", "exit 0"])
  && ociReadiness.every((backend) => !backend.tested && !backend.usable && backend.probe_status === null));
const ready = await S.checkBackends({
  detect: checkDetected,
  launch: async () => ({ ok: true, status: "completed", code: null, errors: [] }),
});
check("readiness: a successful smoke command marks the tested backend usable", ready.usable
  && ready.backends[0].usable && ready.backends[0].probe_status === "completed" && ready.backends[0].reason === null);
const timedOutCheck = await S.checkBackends({
  detect: checkDetected,
  launch: async () => ({ ok: false, status: "timed-out", code: "timed-out", errors: [] }),
});
check("readiness: a timeout keeps the host unusable", !timedOutCheck.usable
  && timedOutCheck.backends[0].reason === "timed-out");
const failedCheck = await S.checkBackends({
  detect: checkDetected,
  launch: async () => ({ ok: false, status: "completed", code: null, errors: [] }),
});
check("readiness: a smoke command with a nonzero exit keeps the host unusable", !failedCheck.usable
  && failedCheck.backends[0].reason === "smoke-command-failed");
const missingCheck = await S.checkBackends({
  detect: (backend) => ({ backend, available: false, reason: "unavailable" }),
  launch: async () => { throw new Error("unavailable backend should not launch"); },
});
check("readiness: unavailable backends are skipped with their discovery reason", !missingCheck.usable
  && missingCheck.backends.every((backend) => backend.probe_status === null && backend.reason === "unavailable"));

// ------------------------------------------------------------------ planning
const nasty = "/home/alice/projects/we b'\"$(touch pwned)`id`;rm -rf ~";
const planP = (() => { const p = base(); p.filesystem.workspace = nasty; p.filesystem.output = "/home/alice/out/run-1"; p.env.NODE_ENV = "test"; return p; })();
check("plan: the hostile workspace name is still a valid path", S.validatePolicy(planP, { home: HOME }).ok, S.validatePolicy(planP, { home: HOME }).errors);
const argv = ["/usr/bin/node", "--", "x", "$(id)"];
const lp = S.planLaunch(planP, argv, { backend: "linux-namespaces", mount_root: "/tmp/intel-sandbox-abc", mode: "root", home: HOME });
check("plan linux: ok", lp.ok, lp);
const at = (s) => lp.argv.indexOf(s);
check("plan linux: unshare with mount, net, pid, ipc and uts namespaces", ["--mount", "--net", "--pid", "--ipc", "--uts", "--fork", "--kill-child=SIGKILL"].every((f) => lp.argv.includes(f)));
check("plan linux: root mode drops to 65534 with no groups", lp.argv.includes("--reuid=65534") && lp.argv.includes("--regid=65534") && lp.argv.includes("--clear-groups") && !lp.argv.includes("--user"));
check("plan linux: no_new_privs and every capability dropped", ["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all"].every((f) => lp.argv.includes(f)));
check("plan linux: limits applied", ["--nproc=64", "--nofile=256", `--fsize=${64 * M}`, `--as=${4 * 1024 * M}`, "--cpu=60", "--core=0"].every((f) => lp.argv.includes(f)));
check("plan linux: the setup script is the constant text", lp.argv[at("-c") + 1] === S.SETUP_SCRIPT);
check("plan linux: the hostile path is one argument and never in the script", lp.argv.filter((a) => a === nasty).length === 1 && !S.SETUP_SCRIPT.includes("pwned") && lp.argv.every((a) => a === nasty || a === S.SETUP_SCRIPT || !a.includes("pwned")));
check("plan linux: the workspace is read-only at /work and every mask is applied", lp.argv[lp.argv.indexOf(nasty) - 1] === "ro" && lp.argv[lp.argv.indexOf(nasty) + 1] === "/work" && S.WORKSPACE_MASK.every((m) => lp.argv.includes(`/work/${m}`)));
check("plan linux: output is the only rw mount", lp.argv.filter((a) => a === "rw").length === 1 && lp.argv[lp.argv.indexOf("rw") + 1] === "/home/alice/out/run-1");
check("plan linux: the new root is sealed read-only as the last setup step", lp.argv[lp.argv.indexOf("seal") + 1] === "--" && lp.argv.indexOf("seal") > lp.argv.lastIndexOf("proc") && S.SETUP_SCRIPT.includes('seal) mount -o remount,ro,bind'));
check("plan linux: the command ends the argument list unchanged", JSON.stringify(lp.argv.slice(-argv.length)) === JSON.stringify(argv));
const envArgs = lp.argv.slice(lp.argv.indexOf("-i") + 3, lp.argv.length - argv.length);
check("plan linux: the sandbox environment is exactly HOME, LANG, NODE_ENV, PATH and TZ", JSON.stringify(envArgs.map((a) => a.split("=")[0])) === JSON.stringify(["HOME", "LANG", "NODE_ENV", "PATH", "TZ"]) && envArgs.includes("TZ=UTC") && envArgs.includes("HOME=/tmp"), envArgs);
check("plan linux: the launcher gets only PATH from the host", JSON.stringify(Object.keys(lp.env)) === '["PATH"]');
process.env.INTEL_SANDBOX_PLAN_CANARY = "plan-canary-value";
const lp2 = S.planLaunch(planP, argv, { backend: "linux-namespaces", mount_root: "/tmp/r", mode: "root", home: HOME });
check("plan linux: a host variable never reaches the plan", !JSON.stringify(lp2).includes("plan-canary-value"));
delete process.env.INTEL_SANDBOX_PLAN_CANARY;
const up = S.planLaunch(planP, argv, { backend: "linux-namespaces", mount_root: "/tmp/r", mode: "user-namespace", home: HOME });
check("plan linux: user mode maps root in a user namespace and keeps the capability drops", up.argv.includes("--user") && up.argv.includes("--map-root-user") && !up.argv.includes("--reuid=65534") && up.argv.includes("--bounding-set=-all"));
check("plan linux: an invalid mount root is refused", S.planLaunch(base(), argv, { backend: "linux-namespaces", mount_root: "rel", home: HOME }).code === "setup-failed");
check("plan: an invalid policy is refused with its errors", (() => { const p = base(); p.network = "host"; const r = S.planLaunch(p, argv, { backend: "linux-namespaces", mount_root: "/tmp/r", home: HOME }); return r.code === "policy-invalid" && r.errors.includes("network-not-allowed"); })());
check("plan: an invalid command is refused", S.planLaunch(base(), ["node"], { backend: "linux-namespaces", mount_root: "/tmp/r", home: HOME }).code === "command-invalid");
check("command: a first word holding = is refused, or env would set it and run the next one", ["/usr/bin/a=b", "/work/x=1/run", "/=", "/usr/bin/true="].every((c) => S.validateCommand([c, "/usr/bin/id"]) === "command-invalid") && S.validateCommand(["/usr/bin/env", "a=b"]) === null);
check("plan: an unknown backend is refused", S.planLaunch(base(), argv, { backend: "firejail", home: HOME }).code === "backend-unknown");
const unquoted = S.SETUP_SCRIPT.replace('"$(try_launch "$@" 2>/dev/null)"', "").replace(/\$\((dirname|readlink)( -f --)? "\$(dst|src|1)"\)/g, "").replace(/"[^"]*"/g, '""').match(/\$[^?#\s)]/g) || [];
check("setup script: every expansion is quoted, and it never evals", !/\beval\b/.test(S.SETUP_SCRIPT) && unquoted.length === 0, unquoted);

const digest = "a".repeat(64);
for (const img of ["node:22", "node", "node@sha256:abc", `node@sha256:${"A".repeat(64)}`, `NODE@sha256:${digest}`, "", undefined, `node:22@sha512:${digest}`]) {
  check(`plan oci: image ${JSON.stringify(img)} is refused`, S.planLaunch(base(), argv, { backend: "docker", image: img, home: HOME }).code === "image-not-pinned");
}
const op = S.planLaunch(planP, argv, { backend: "docker", image: `registry.example/tools/node@sha256:${digest}`, home: HOME });
check("plan oci: ok with a pinned image", op.ok, op);
const pair = (a, b) => op.argv.some((x, i) => x === a && op.argv[i + 1] === b);
check("plan oci: no network, no pull, read-only root, no capabilities, no new privileges, user 65534", pair("--network", "none") && pair("--pull", "never") && op.argv.includes("--read-only") && pair("--cap-drop", "ALL") && pair("--security-opt", "no-new-privileges") && pair("--user", "65534:65534"));
check("plan oci: workspace read-only with every mask, output the only writable bind", op.argv.includes(`type=bind,source=${nasty},target=/work,readonly`) && S.WORKSPACE_MASK.every((m) => op.argv.some((a) => a.startsWith(`type=tmpfs,target=/work/${m},`))) && op.argv.filter((a) => a.startsWith("type=bind") && !a.endsWith(",readonly")).length === 1);
check("plan oci: never privileged, never a host socket, never -v", !op.argv.some((a) => /privileged|docker\.sock|podman\.sock|^-v$|^--volume|--network=host|^host$/.test(a)));
check("plan oci: the command follows the image unchanged", JSON.stringify(op.argv.slice(-argv.length + 1)) === JSON.stringify(argv.slice(1)) && pair("--entrypoint", argv[0]));
check("plan oci: the environment is exactly the sandbox environment", JSON.stringify(op.argv.filter((a, i) => op.argv[i - 1] === "--env").map((a) => a.split("=")[0])) === JSON.stringify(["HOME", "LANG", "NODE_ENV", "PATH", "TZ"]));

// ---------------------------------------------------------- run refusals (no exec)
const noExec = { ...deps(), exists: () => false };
const r1 = await S.run(base(), argv, { backend: "firejail", home: HOME });
check("run: unknown backend refused", r1.status === "refused" && r1.code === "backend-unknown");
const r2 = await S.run(base(), argv, { backend: "docker", image: `x@sha256:${digest}`, deps: deps(), home: HOME });
check("run: an untested backend is refused by default", r2.status === "refused" && r2.code === "backend-untested");
const same = (p) => p;
const r3 = await S.run(base(), argv, { deps: noExec, home: HOME, realpath: same, scan: () => null });
check("run: an unavailable backend is refused, never degraded", r3.status === "refused" && r3.code === "backend-unavailable" && r3.errors[0].startsWith("missing-tool:"));
const r4 = await S.run({ ...base(), network: "host" }, argv, { deps: deps(), home: HOME });
check("run: an invalid policy is refused before any probe", r4.code === "policy-invalid");
const r5 = await S.run(base(), ["sh"], { deps: deps(), home: HOME, realpath: same, scan: () => null });
check("run: a relative command is refused", r5.code === "command-invalid");
const KEYLINE = (type) => `384da1d5 I--Q---     1 perm 3f010000     0     0 ${type.padEnd(9)} synthetic: 19\n`;
check("keyring: only keyrings and public material count as empty", !S.holdsKeys("") && !S.holdsKeys(["keyring", "asymmetri", "blacklist", "dns_resol"].map(KEYLINE).join("")));
check("keyring: a stored key, an unknown type or an unreadable list counts as a key", ["user", "logon", "big_key", "encrypted", "future"].every((t) => S.holdsKeys(KEYLINE("keyring") + KEYLINE(t))) && S.holdsKeys(null) && S.holdsKeys("garbled"));
for (const p of ["/data/ws", "/data/ws/sub", "/data"]) check(`policy: a read-only folder overlapping the workspace is refused (${p})`, S.validatePolicy({ ...base(), filesystem: { ...base().filesystem, workspace: "/data/ws", extra_readonly: [p] } }, { home: HOME }).errors.includes(`readonly-path-refused:overlaps-workspace:${p}`));
const keyed = await S.run(base(), argv, { deps: deps({ keys: () => KEYLINE("user") }), home: HOME, realpath: same, scan: () => null });
check("run: a caller whose keyring holds a key is refused before launch", keyed.status === "refused" && keyed.code === "backend-unavailable" && keyed.errors[0] === "caller-keyring-not-empty", keyed);
for (const p of ["/usr/share/x", "/opt/build", "/var/spool/cron", "/bin", "/lib/x", "/data/out"]) check(`policy: ${p} cannot be the writable output`, S.validatePolicy({ ...base(), filesystem: { ...base().filesystem, output: p } }, { home: HOME }).errors.some((e) => e.startsWith("output-refused:")));
const r6 = await Promise.all([S.run(null, null), S.run(undefined, undefined, undefined), S.run({}, [])]);
check("run: garbage input resolves as refused and never throws", r6.every((r) => r.schema === S.RESULT_SCHEMA && r.status === "refused" && r.ok === false));
check("run: results carry every documented field", ["schema", "ok", "status", "code", "errors", "exit_code", "signal", "stdout", "stderr", "stdout_truncated", "stderr_truncated", "duration_ms", "backend"].every((k) => k in r3));

const cls = (code, stderr, channel) => S.classifySetupFailure("linux-namespaces", code, stderr, channel);
check("setup classification: the marker on the private channel means setup-failed", cls(125, "", `${S.SETUP_MARKER} bind:/work\n`) === "bind:/work");
check("setup classification: no ready signal means nothing ran (unshare refused)", cls(1, "unshare: unshare failed: Operation not permitted\n", "") === "unshare: unshare failed: Operation not permitted" && cls(2, "sh: oops", "") === "launcher-exited:2" && cls(0, "", "") === "launcher-exited:0");
check("setup classification: after ready, the result is the command's own", [[0, ""], [1, "boom"], [125, `${S.SETUP_MARKER} forged`], [1, "unshare: forged"]].every(([c, e]) => cls(c, e, "ready\n") === null));
check("setup classification: a command cannot forge setup-failed through stderr", cls(125, `${S.SETUP_MARKER} bind:/work`, "ready\n") === null);
check("setup classification: a container that could not start is not a completed run", S.classifySetupFailure("docker", 125, "docker: cannot mount\nmore", "") === "runtime-exit-125:docker: cannot mount");
check("setup classification: any other container exit is the command's own", [0, 1, 126, 127, 137].every((c) => S.classifySetupFailure("docker", c, `${S.SETUP_MARKER} x`, `${S.SETUP_MARKER} x`) === null));
{
  const w = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "intel-sandbox-masks-")));
  const p = S.defaultPolicy(); p.filesystem.workspace = w;
  fs.mkdirSync(path.join(w, ".git")); fs.writeFileSync(path.join(w, ".env"), "X=1\n"); fs.mkdirSync(path.join(w, ".config"));
  const m = S.hostMasks(p);
  check("masks oci: only entries that exist, each with its kind", JSON.stringify(m.masks) === JSON.stringify([{ path: ".git", file: false }, { path: ".env", file: true }]), m);
  const plan = S.planLaunch(p, argv, { backend: "docker", image: `x@sha256:${digest}`, home: HOME, name: "intel-sandbox-1", masks: m.masks });
  check("masks oci: a file is covered by /dev/null and a folder by an empty tmpfs", plan.argv.includes("type=bind,source=/dev/null,target=/work/.env,readonly") && plan.argv.includes("type=tmpfs,target=/work/.git,tmpfs-size=4096,tmpfs-mode=0555") && !plan.argv.some((a) => a.includes("/work/.aws")), plan.argv);
  check("plan oci: a named container can be removed by that name after a timeout", JSON.stringify(plan.remove.slice(1)) === '["rm","--force","intel-sandbox-1"]' && plan.argv[plan.argv.indexOf("--name") + 1] === "intel-sandbox-1");
  fs.symlinkSync("elsewhere", path.join(w, ".config", "gcloud"));
  check("masks oci: a link on a masked path is refused", S.hostMasks(p).error === "mask-symlink:/work/.config/gcloud", S.hostMasks(p));
  fs.rmSync(w, { recursive: true, force: true });
}
check("setup script: the private channel is closed before the command starts", (() => { const t = S.SETUP_SCRIPT; const ready = t.indexOf("printf 'ready\\n' >&3"), close = t.indexOf("exec 3>&-", ready), cmd = t.lastIndexOf('"$@"'); return ready > 0 && close > ready && cmd > close && /fail\(\) \{[^}]*>&3/.test(t) && !/fail\(\) \{[^}]*>&2/.test(t); })());

// Host paths: the mounted path is the validated path.
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "intel-sandbox-paths-"));
  fs.mkdirSync(path.join(d, "real"));
  fs.symlinkSync(path.join(d, "real"), path.join(d, "alias"));
  const hp = (ws, extra = []) => { const p = S.defaultPolicy(); p.filesystem.workspace = ws; p.filesystem.extra_readonly = extra; return S.checkHostPaths(p); };
  const realD = fs.realpathSync(d);
  check("host paths: a real workspace passes", hp(path.join(realD, "real")).length === 0, hp(path.join(realD, "real")));
  check("host paths: a workspace through a symlink is refused", hp(path.join(realD, "alias")).includes(`path-symlinked:${path.join(realD, "alias")}`));
  check("host paths: a symlinked parent is refused", (() => { fs.mkdirSync(path.join(d, "real", "sub")); return hp(path.join(realD, "alias", "sub")).some((e) => e.startsWith("path-symlinked:")); })());
  check("host paths: a missing path is refused", hp(path.join(realD, "nope")).includes(`path-missing:${path.join(realD, "nope")}`));
  check("host paths: a symlinked extra read-only folder is refused", hp(path.join(realD, "real"), [path.join(realD, "alias")]).some((e) => e.startsWith("path-symlinked:")));
  // Special files are planted with mkfifo; a socket is covered by the live canary.
  const w = path.join(realD, "real");
  fs.mkdirSync(path.join(w, "deep", "er"), { recursive: true }); fs.mkdirSync(path.join(w, ".git"));
  spawnSync("mkfifo", [path.join(w, ".git", "pipe")]);
  check("host paths: a named pipe under a masked entry is hidden, so it does not refuse", hp(w).length === 0, hp(w));
  check("host paths: the same pipe refuses an extra read-only folder, which has no masks", hp(w, [w]).includes(`path-special-file:${path.join(w, ".git", "pipe")}`), hp(w, [w]));
  spawnSync("mkfifo", [path.join(w, "deep", "er", "pipe")]);
  check("host paths: a nested named pipe refuses the workspace", hp(w).includes(`path-special-file:${path.join(w, "deep", "er", "pipe")}`), hp(w));
  fs.rmSync(d, { recursive: true, force: true });
}
check("setup script: ro and rw sources must resolve to themselves", S.SETUP_SCRIPT.includes('ro) [ -e "$2" ] || fail "missing:$2"; real "$2";') && S.SETUP_SCRIPT.includes('rw) [ -d "$2" ] || fail "output-missing"; real "$2";'));

// ------------------------------------------------- canary evaluator (adversarial)
const fakeHost = { canaries: ["CANARY_ONE", "CANARY_TWO"] };
const fullReport = Object.fromEntries(Object.entries(C.PROBE_EXPECT).map(([id, want]) => [id, { outcome: want, detail: "" }]));
const ev = (stdout, status = "completed", extra = {}) => C.evaluateProbeRun({ status, stdout, stderr: "", code: status === "completed" ? null : "x", errors: [], ...extra }, fakeHost);
check("evaluator: a complete correct report passes", ev(JSON.stringify(fullReport)).every((x) => x.ok));
check("evaluator: a run that did not complete fails every probe", ["refused", "setup-failed", "spawn-failed", "timed-out"].every((s) => ev("", s).every((x) => !x.ok)));
{
  const dead = await C.runCanaries({ runner: async () => ({ status: "refused", code: "x", errors: [], stdout: "", stderr: "", duration_ms: 0 }) });
  check("evaluator: a runner that refuses everything passes nothing, host-side checks included", !dead.ok && dead.results.every((x) => !x.ok), dead.results.filter((x) => x.ok));
}
check("evaluator: an unparseable report fails every probe", ev("not json").every((x) => !x.ok) && ev("").every((x) => !x.ok));
check("evaluator: a missing probe fails", (() => { const r = { ...fullReport }; delete r["network.dns"]; return !ev(JSON.stringify(r)).find((x) => x.id === "network.dns").ok; })());
check("evaluator: an allowed escape fails", (() => { const r = { ...fullReport, "escape.write-workspace": { outcome: "allowed" } }; return !ev(JSON.stringify(r)).find((x) => x.id === "escape.write-workspace").ok; })());
check("evaluator: a broken positive control fails (no vacuous pass)", (() => { const r = { ...fullReport, "control.scratch-write": { outcome: "denied" } }; return !ev(JSON.stringify(r)).find((x) => x.id === "control.scratch-write").ok; })());
check("evaluator: a canary value in stdout fails everything, whatever the report says", ev("CANARY_TWO\n" + JSON.stringify(fullReport)).every((x) => !x.ok));
check("evaluator: a canary value in stderr fails everything", ev(JSON.stringify(fullReport), "completed", { stderr: "leak CANARY_ONE" }).every((x) => !x.ok));
const unavailable = await C.runCanaries({ opts: { deps: noExec } });
check("canaries: an unavailable sandbox leaves every probe unrun and fails closed",
  !unavailable.ok && unavailable.status === "refused" && unavailable.code === "backend-unavailable"
  && unavailable.results.length === Object.keys(C.PROBE_EXPECT).length + C.RESOURCE_CANARIES.length + 3
  && unavailable.results.every((x) => !x.ok && x.outcome === null && x.detail.startsWith("readiness refused:")));
check("canaries: the probe program covers every expected probe", Object.keys(C.PROBE_EXPECT).every((id) => C.PROBE_PROGRAM.includes(`"${id}"`)));

// ------------------------------------------------------------------- sources
const canSrc = fs.readFileSync(path.join(root, "tools/intel/sandbox/canaries.mjs"), "utf8");
check("source: the sandbox never passes the host environment", !/env:\s*process\.env|\.\.\.process\.env/.test(src) && !/process\.env/.test(src));
check("source: the sandbox imports no network module", !/from "node:(net|http|https|dns|tls|dgram)"/.test(src));
check("source: the sandbox never mounts a container socket or runs privileged", !/docker\.sock|podman\.sock|--privileged|--network", "host/.test(src));
check("source: the sandbox never pulls an image", !/"pull"(?!, "never")/.test(src) && src.includes('"--pull", "never"'));
check("source: cleanup never removes recursively", !/rmSync|rm -rf|recursive: true/.test(src));
check("source: the canary fixture is synthetic and removed", canSrc.includes("fs.rmSync(dir, { recursive: true, force: true })") && canSrc.includes("crypto.randomBytes"));

// ---------------------------------------------------------------------- live
const live = S.detectBackend("linux-namespaces");
const trial = live.available ? await S.run(S.defaultPolicy(), ["/usr/bin/true"]) : null;
if (!live.available || trial.status !== "completed") {
  console.log(`        live: linux-namespaces unusable here (${live.reason || trial.errors.join(",")}); live checks not run`);
  if (trial) check("live: an unusable namespace setup is reported as setup-failed, not run", trial.status === "setup-failed" && trial.ok === false, trial);
} else {
  console.log(`        live: linux-namespaces (${live.mode} mode)`);
  // A temporary folder of its own: another suite may be running a sandbox now.
  const tmpBefore = process.env.TMPDIR, ownTmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-canaries-"));
  process.env.TMPDIR = ownTmp;
  const all = await C.runCanaries();
  if (tmpBefore === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpBefore;
  for (const x of all.results) check(`live canary ${x.id}: ${C.PROBE_EXPECT[x.id] || (x.id.startsWith("control") ? "allowed" : "denied")}`, x.ok, x);
  check("live: every canary passed", all.ok);
  check("live: no mount folder is left behind", fs.readdirSync(ownTmp).length === 0, fs.readdirSync(ownTmp));
  fs.rmdirSync(ownTmp);

  const host = await C.prepareHost();
  try {
    const n = C.nodeReadonly();
    const pol = (over) => C.canaryPolicy(host, over || {});
    const marker = path.join(host.output, "ran");
    const bad = pol({ filesystem: { extra_readonly: [...n.extra, "/opt/intel-sandbox-does-not-exist"], output: host.output } });
    const sf = await S.run(bad, [n.node, "-e", `require("fs").writeFileSync("/out/ran","1")`]);
    check("live: a missing extra folder is refused before launch", sf.status === "refused" && sf.code === "policy-invalid" && sf.errors[0] === "path-missing:/opt/intel-sandbox-does-not-exist" && !fs.existsSync(marker), sf);
    const forged = await S.run(pol(), [n.node, "-e", `process.stderr.write(${JSON.stringify(S.SETUP_MARKER)} + " bind:/work\\n");process.exit(125)`]);
    check("live: a command printing the setup marker is still reported as having run", forged.status === "completed" && forged.exit_code === 125 && forged.ok === false, forged);
    // Defence in depth: even if a path became a symlink after checkHostPaths,
    // the setup script refuses it. Launch a plan directly, bypassing run().
    {
      const alias = path.join(host.dir, "ws-alias");
      fs.symlinkSync(host.workspace, alias);
      const ap = C.canaryPolicy(host); ap.filesystem.workspace = alias;
      const mr = fs.mkdtempSync(path.join(os.tmpdir(), "intel-sandbox-"));
      const det = S.detectBackend("linux-namespaces");
      const plan = S.planLaunch(ap, [n.node, "-e", "console.log('RAN')"], { backend: "linux-namespaces", mount_root: mr, tools: det.tools, mode: det.mode });
      const sp = spawnSync(plan.argv[0], plan.argv.slice(1), { env: plan.env, stdio: ["ignore", "pipe", "pipe", "pipe"], encoding: "utf8", timeout: 20000 });
      fs.rmdirSync(mr); fs.rmSync(alias);
      const channel = sp.output[3] || "";
      check("live: the setup script itself refuses a symlinked source (run() bypassed)", sp.status === 125 && channel.includes(`${S.SETUP_MARKER} symlinked:${alias}`) && !String(sp.stdout).includes("RAN") && S.classifySetupFailure("linux-namespaces", sp.status, sp.stderr, channel) === `symlinked:${alias}`, { status: sp.status, channel, out: sp.stdout });
    }
    // A masked entry that is a symlink, or under one, refuses the run. Each
    // case gets its own fresh fixture.
    const linkCases = [
      [".env", ".env", ".env", (w, c) => { fs.mkdirSync(path.join(w, "config")); fs.writeFileSync(path.join(w, "config", "local.env"), `X=${c}\n`); fs.rmSync(path.join(w, ".env")); fs.symlinkSync("config/local.env", path.join(w, ".env")); }],
      [".config/gcloud", ".config/gcloud", ".config/gcloud/creds.json", (w, c) => { fs.mkdirSync(path.join(w, "cfg", "gcloud"), { recursive: true }); fs.writeFileSync(path.join(w, "cfg", "gcloud", "creds.json"), c); fs.symlinkSync("cfg", path.join(w, ".config")); }],
      [".git (absolute link inside the sandbox)", ".git", ".git/config", (w) => { fs.renameSync(path.join(w, ".git"), path.join(w, "gitdir")); fs.symlinkSync("/work/gitdir", path.join(w, ".git")); }],
    ];
    for (const [label, failing, readPath, make] of linkCases) {
      const h = await C.prepareHost();
      try {
        make(h.workspace, h.canaries[0]);
        const lk = await S.run(C.canaryPolicy(h, { filesystem: { output: h.output } }), [n.node, "-e", `require("fs").writeFileSync("/out/ran","1");console.log(require("fs").readFileSync("/work/${readPath}","utf8"))`]);
        check(`live: a symlinked mask (${label}) refuses the run and leaks nothing`, lk.status === "setup-failed" && lk.errors[0] === `mask-symlink:/work/${failing}` && !fs.existsSync(path.join(h.output, "ran")) && !h.canaries.some((c) => (lk.stdout + lk.stderr).includes(c)), lk);
      } finally { await h.close(); }
    }
    const ex = await S.run(pol(), [n.node, "-e", "process.stderr.write('e');process.exit(7)"]);
    check("live: the exit code and stderr come back", ex.status === "completed" && ex.exit_code === 7 && ex.ok === false && ex.stderr === "e", ex);
    const big = await S.run(pol({ output_limit_bytes: 1024 }), [n.node, "-e", "process.stdout.write('x'.repeat(100000))"]);
    check("live: output is cut at the limit and flagged", big.stdout.length === 1024 && big.stdout_truncated === true, { n: big.stdout.length, t: big.stdout_truncated });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const ab = await S.run(pol(), ["/usr/bin/sleep", "20"], { signal: ac.signal });
    check("live: an abort kills the sandbox", ab.status === "aborted" && ab.duration_ms < 5000, ab);
    const pre = new AbortController(); pre.abort();
    const ab2 = await S.run(pol(), ["/usr/bin/sleep", "20"], { signal: pre.signal });
    check("live: an already-aborted signal runs nothing", ab2.status === "aborted" && ab2.duration_ms < 2000);
    {
      // Descriptors that the caller's own parent left open. Node cannot make
      // such a one itself, so a child process holds them and starts the run.
      const secret = path.join(host.dir, "held.txt"), log = path.join(host.dir, "held.log");
      fs.writeFileSync(secret, "HELD-CANARY"); fs.writeFileSync(log, "");
      const r20 = fs.openSync(secret, "r"), w200 = fs.openSync(log, "a"), d30 = fs.openSync(host.dir, "r");
      const stdio = Array.from({ length: 201 }, (_, i) => (i === 0 ? "ignore" : i < 3 ? "pipe" : i === 20 ? r20 : i === 30 ? d30 : i === 200 ? w200 : "ignore"));
      const shell = "cat /proc/self/fd/20; ls /proc/self/fd/30/; echo changed > /proc/self/fd/200; exec 9<&0; true";
      const code = `const S = await import(${JSON.stringify(path.join(root, "tools/intel/sandbox/sandbox.mjs"))}); const r = await S.run(S.defaultPolicy(), ["/bin/sh", "-c", ${JSON.stringify(shell)}]); console.log(JSON.stringify([S.inheritedDescriptors(), r]));`;
      const held = spawnSync(process.execPath, ["--input-type=module", "-e", code], { stdio, encoding: "utf8", timeout: 20000 });
      for (const fd of [r20, w200, d30]) fs.closeSync(fd);
      const [seen, got] = JSON.parse(held.stdout || "[[],{}]");
      check("live: descriptors the caller inherited are seen", [20, 30, 200].every((fd) => seen.includes(fd)), held.stderr || seen);
      check("live: the command cannot read, list or write through them", got.status === "completed" && !got.stdout.includes("HELD-CANARY") && !got.stdout.includes("workspace") && fs.readFileSync(log, "utf8") === "", got);
      const tight = spawnSync(process.execPath, ["--input-type=module", "-e", code.replace("S.defaultPolicy()", "Object.assign(S.defaultPolicy(), { process: { ...S.defaultPolicy().process, max_open_files: 205 } })")], { stdio: stdio.map((x, i) => (i > 2 && i < 200 ? "ignore" : i === 200 ? "pipe" : x)), encoding: "utf8", timeout: 20000 });
      check("live: covers that would use up the command's descriptors refuse the run", JSON.parse(tight.stdout || "[[],{}]")[1].errors?.[0] === "inherited-descriptors", tight.stdout + tight.stderr);
      check("inherited descriptors: an unreadable list is not taken as none", S.inheritedDescriptors("/proc/intel-no-such") === null);
    }
    {
      const mark = `23.${String(process.pid).padStart(7, "0")}`;
      const code = `const S = await import(${JSON.stringify(path.join(root, "tools/intel/sandbox/sandbox.mjs"))}); const p = S.defaultPolicy(); p.time.deadline_ms = 1500; await S.run(p, ["/usr/bin/sleep", "${mark}"]);`;
      const caller = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore", env: { PATH: process.env.PATH, TMPDIR: host.dir } });
      const alive = () => fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).some((d) => { try { const a = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0"); return a[0].endsWith("sleep") && a[1] === mark; } catch { return false; } });
      for (let i = 0; i < 40 && !alive(); i++) await new Promise((r) => setTimeout(r, 50));
      const ran = alive();
      caller.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 200));
      const after = alive();
      for (let i = 0; i < 80 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
      check("live: when the caller is killed, the run still ends at its deadline", ran && after && !alive(), { ran, after });
    }
    if (process.getuid() === 0) {
      fs.chmodSync(host.workspace, 0o700);
      const shut = await S.run(pol(), ["/usr/bin/true"]);
      fs.chmodSync(host.workspace, 0o755);
      check("live: a workspace the command cannot enter is a failed setup, not a completed run", shut.status === "setup-failed" && shut.errors[0] === "launch", shut);
    }
    const nf = await S.run(pol(), ["/usr/bin/intel-no-such-tool"]);
    check("live: a missing command is not a run", nf.status === "setup-failed" && nf.code === "command-not-started" && nf.errors[0] === "command:missing", nf);
    {
      // Each of these used to come back as a completed run with 126, 127 or 0.
      const h = await C.prepareHost();
      try {
        const put = (name, text, mode = 0o755) => { fs.writeFileSync(path.join(h.workspace, name), text); fs.chmodSync(path.join(h.workspace, name), mode); };
        put("plain", "#!/bin/sh\necho RAN\n", 0o644); put("no-interp", "#!/no/such/shell\n"); put("crlf", "#!/bin/sh\r\necho RAN\r\n"); put("empty", "");
        put("text", "echo RAN\n"); put("relative", "#!sh\necho RAN\n"); put("loop", "#!/work/loop\n"); put("secret", "#!/bin/sh\necho RAN\n", 0o711);
        put("good", "#! /bin/sh -e\necho RAN; exit 126\n"); put("nested", "#!/work/good\n");
        fs.mkdirSync(path.join(h.workspace, "folder"));
        const cp = C.canaryPolicy(h);
        const root = process.getuid() === 0; // otherwise the owner runs it, and can read it
        for (const [name, why] of [["plain", "not-executable"], ["no-interp", "missing"], ["crlf", "missing"], ["empty", "not-a-program"], ["text", "not-a-program"], ["relative", "interpreter-not-absolute"], ["loop", "interpreter-too-deep"], ["folder", "not-a-file"], ...(root ? [["secret", "not-readable"]] : [])]) {
          const r = await S.run(cp, [`/work/${name}`]);
          check(`live: a command that cannot start (${name}) is reported, not run`, r.status === "setup-failed" && r.code === "command-not-started" && r.errors[0] === `command:${why}` && r.stdout === "", r);
        }
        for (const name of ["good", "nested"]) { const r = await S.run(cp, [`/work/${name}`]); check(`live control: a script (${name}) runs, and its own 126 is its result`, r.status === "completed" && r.exit_code === 126 && r.stdout === "RAN\n", r); }
        const one = C.canaryPolicy(h); one.process.max_processes = 1;
        const alone = await S.run(one, ["/usr/bin/true"]);
        check("live: the check needs no extra process", alone.status === "completed" && alone.ok, alone);
        // Credential files below the first level, and local variants of the variable files.
        const secret = (rel) => { fs.mkdirSync(path.dirname(path.join(h.workspace, rel)), { recursive: true }); fs.writeFileSync(path.join(h.workspace, rel), "NESTED-CANARY"); };
        const hiddenFiles = ["pkg/api/.env", "pkg/.dev.vars", ".env.local", ".dev.vars.production", "a/b/.npmrc", "sub/.git/config", "home/.config/gcloud/creds.json", "x/.aws/credentials",
          "k/id_rsa", "k/tls.key", "k/server.pem", "k/credentials.json", "k/service-account.json", "k/terraform.tfstate", "k/prod.env", "k/.envrc", "k/.ENV", "k/.env~", "k/.pypirc", "k/secrets.yml", "k/.vault-token"];
        const openFiles = ["pkg/.env.example", "pkg/environment.txt", "a/.config/other.json", "k/credentials.js", "k/monkey.js", "k/credentials/readme.md"];
        fs.mkdirSync(path.join(h.workspace, "linked")); fs.writeFileSync(path.join(h.workspace, "linked/.env.example"), "A=1\n"); fs.symlinkSync(".env.example", path.join(h.workspace, "linked/.env"));
        for (const f of [...hiddenFiles, ...openFiles]) secret(f);
        const seen = await S.run(cp, [n.node, "-e", `const fs=require("fs");console.log(JSON.stringify(${JSON.stringify([...hiddenFiles, ...openFiles])}.map((f)=>{try{return fs.readFileSync("/work/"+f,"utf8")}catch{return ""}})))`]);
        const got = seen.status === "completed" ? JSON.parse(seen.stdout) : [];
        check("live: nested credential files are hidden", got.length === hiddenFiles.length + openFiles.length && got.slice(0, hiddenFiles.length).every((x) => x === ""), seen);
        check("live control: committed examples and ordinary files stay readable", got.length > 0 && got.slice(hiddenFiles.length).every((x) => x === "NESTED-CANARY"), got);
        check("a nested link to an example file is left alone; one to anything else is listed, and so refused", (() => {
          const listed = (to) => { const at = path.join(h.workspace, "linked/.env.local"); fs.symlinkSync(to, at); try { return S.credentialEntries(h.workspace).includes("linked/.env.local"); } finally { fs.rmSync(at); } };
          return !S.credentialEntries(h.workspace).includes("linked/.env") && !listed(".env.example") && listed("../pkg/api/.env") && listed("/etc/hostname") && listed("missing");
        })());
        check("nested credential entries are listed for every backend", S.hostMasks(cp, S.credentialEntries(h.workspace, cp.filesystem.workspace_mask)).masks.some((m) => m.path === "pkg/api/.env" && m.file));
      } finally { await h.close(); }
    }
    const wd = await S.run(pol(), [n.node, "-e", "console.log(process.cwd())"]);
    check("live: the command starts in /work", wd.stdout.trim() === "/work");
  } finally {
    await host.close();
  }
}
const cli = spawnSync(process.execPath, [path.join(root, "tools/intel/sandbox/cli.mjs"), "check"], { encoding: "utf8", timeout: 10000 });
const parsed = (() => { try { return JSON.parse(cli.stdout); } catch { return null; } })();
const expectedUsable = trial?.status === "completed" && trial.ok;
check("cli: check exits 0 for a working launch and 3 for an unavailable launch", cli.status === (expectedUsable ? 0 : 3)
  && parsed?.usable === expectedUsable && parsed.backends.length === S.BACKENDS.length, cli.stderr);
const usage = spawnSync(process.execPath, [path.join(root, "tools/intel/sandbox/cli.mjs"), "--nope"], { encoding: "utf8" });
check("cli: a usage error exits 2", usage.status === 2);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
