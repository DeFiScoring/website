// tools/intel/sandbox/sandbox.mjs — isolated local execution environments
// (INT-061, #1129; intel.sandbox.v1)
// ----------------------------------------------------------------------------
// Internal engineering-intelligence system only; never imported by the
// production Worker. Runs one untrusted local command (a tool, a test, a local
// model runtime) with default-deny restrictions:
//
//   filesystem  a new empty root; host system folders read-only; the workspace
//               read-only with credential files masked; a size-limited scratch
//               tmpfs at /tmp that disappears with the sandbox; an optional
//               output folder, the only host path that can be written.
//   network     none. A new network namespace with no interfaces up; the OCI
//               backend runs with --network none. There is no other setting.
//   process     user 65534 (nobody), no capabilities, no_new_privs, its own
//               PID, IPC, UTS and mount namespaces, process, file, file-size,
//               memory and CPU limits.
//   time        a wall-clock deadline (the whole namespace is killed), a CPU
//               limit, and TZ=UTC.
//   environment built from nothing: PATH, TZ=UTC, HOME=/tmp, LANG and the
//               policy's own variables. The host environment is never passed,
//               so host credentials, sockets and agents are not reachable.
//
// Fail closed: an invalid policy, an unknown, unavailable or untested backend,
// an unpinned image, or any failure while building the sandbox refuses the run
// instead of running with fewer restrictions. run() never throws.
//
// Backends:
//   linux-namespaces  util-linux unshare + chroot + setpriv + prlimit. Needs
//                     root, or unprivileged user namespaces.
//   docker, podman    argument building only: the image must be pinned by
//                     digest and is never pulled (--pull never). Availability
//                     is probed by the caller-supplied exec function.
//
// Pure planning (validatePolicy, planLaunch) is separate from execution (run),
// so the restrictions can be checked without running anything.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyText, isSecretKey } from "../lib/redaction.js";

export const SCHEMA = "intel.sandbox.v1";
export const POLICY_SCHEMA = "intel.sandbox-policy.v1";
export const RESULT_SCHEMA = "intel.sandbox-result.v1";

const K = 1024, M = 1024 * K, G = 1024 * M;

// Restrictions every run gets. Not configurable.
export const FIXED = Object.freeze({
  uid: 65534,
  gid: 65534,
  network: "none",
  no_new_privileges: true,
  capabilities: Object.freeze([]),
  namespaces: Object.freeze(["mount", "network", "pid", "ipc", "uts"]),
  tz: "UTC",
  home: "/tmp",
  workspace_mount: "/work",
  output_mount: "/out",
  devices: Object.freeze(["null", "zero", "random", "urandom"]),
  workspace_mode: "ro",
});

// Host folders the sandbox may mount read-only at the same path. Missing ones
// are skipped (for example /lib64 on arm64).
export const SYSTEM_READONLY = Object.freeze(["/usr", "/bin", "/lib", "/lib64", "/sbin"]);
// The only /etc entries that may be mounted: loader configuration and the
// alternatives symlinks. No account, credential, network or certificate files.
export const ETC_ALLOWED = Object.freeze(["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives"]);
// Workspace entries always hidden: version-control and local secret files.
export const WORKSPACE_MASK = Object.freeze([".git", ".env", ".dev.vars", ".wrangler", ".npmrc", ".netrc", ".git-credentials", ".aws", ".ssh", ".docker", ".kube", ".config/gcloud"]);
// The same names are hidden in every folder of the workspace, and so is every
// file the repository index keeps out as a secret (keys, credentials, variable
// files): one list for both. Committed examples stay readable.
const SECRET_FILES = JSON.parse(fs.readFileSync(new URL("../contracts/repo-index-policy.v1.json", import.meta.url), "utf8"))
  .paths.filter((r) => r.rule === "secret-file").flatMap((r) => r.patterns.map((p) => new RegExp(p, r.ignore_case ? "i" : "")));
if (!SECRET_FILES.length) throw new Error("no_secret_file_rule");
const EXAMPLE_FILE = /\.(?:example|sample|template|dist)$/;
const MAX_MASKS = 512;
// A read-only or output mount may not be, contain or sit inside these.
export const DENIED_PATHS = Object.freeze(["/root", "/home", "/etc", "/run", "/var/run", "/proc", "/sys", "/dev", "/boot", "/tmp", "/var/tmp", "/var/lib/docker", "/var/lib/containerd", "/var/lib/containers", "/var/lib/kubelet", "/mnt", "/media", "/srv"]);
// The workspace and output folder may sit inside these (projects live in home
// folders), but may not be a home folder itself, contain the caller's home, or
// pass through a hidden folder. The output folder, which is written, must sit
// inside one of them; the read-only workspace may also be elsewhere.
export const PROJECT_ROOTS = Object.freeze(["/home", "/root", "/srv", "/mnt", "/tmp", "/var/tmp", "/Users", "/workspaces"]);
export const RESERVED_ENV = Object.freeze(["PATH", "TZ", "HOME", "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "NODE_OPTIONS", "BASH_ENV", "ENV", "PYTHONSTARTUP", "PYTHONPATH", "DOCKER_HOST", "SSH_AUTH_SOCK", "GIT_ASKPASS", "SSH_ASKPASS"]);
// Variable names refused on sight, on top of the redaction module's key test.
export const CREDENTIAL_NAME = /(TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|APIKEY|API_KEY|_KEY$|^KEY_|CERT|SIGNATURE|BEARER|DSN|CONNECTION_STRING)/;
export const BACKENDS = Object.freeze(["linux-namespaces", "docker", "podman"]);
export const TESTED_BACKENDS = Object.freeze(["linux-namespaces"]);

export const LIMITS = Object.freeze({
  max_processes: Object.freeze({ min: 1, max: 1024, default: 64 }),
  max_open_files: Object.freeze({ min: 16, max: 4096, default: 256 }),
  max_file_bytes: Object.freeze({ min: 1 * K, max: 1 * G, default: 64 * M }),
  address_space_bytes: Object.freeze({ min: 256 * M, max: 64 * G, default: 4 * G }),
  cpu_seconds: Object.freeze({ min: 1, max: 3600, default: 60 }),
  deadline_ms: Object.freeze({ min: 100, max: 3600000, default: 60000 }),
  scratch_bytes: Object.freeze({ min: 1 * M, max: 4 * G, default: 64 * M }),
  output_limit_bytes: Object.freeze({ min: 1 * K, max: 64 * M, default: 1 * M }),
});

export const ERROR_CODES = Object.freeze([
  "policy-invalid",        // the policy failed validation (details in errors[])
  "command-invalid",       // argv empty, not absolute, or malformed
  "backend-unknown",       // not one of BACKENDS
  "backend-unavailable",   // its tools are missing or not permitted here
  "backend-untested",      // known, but not exercised by the tests: refused unless allow_untested
  "image-not-pinned",      // OCI image without an @sha256: digest
  "setup-failed",          // the sandbox could not be built; nothing ran
  "command-not-started",   // the sandbox was built, but argv[0] is not a program it can start
  "timed-out",             // the deadline passed; the whole sandbox was killed
  "aborted",               // the caller's AbortSignal fired
  "spawn-failed",          // the launcher could not be started
]);
export const STATUSES = Object.freeze(["completed", "refused", "setup-failed", "timed-out", "aborted", "spawn-failed"]);

export const SETUP_MARKER = "intel-sandbox: setup-failed:";
const SETUP_EXIT = 125;

export function defaultPolicy() {
  const lim = (k) => LIMITS[k].default;
  return {
    schema: POLICY_SCHEMA,
    network: "none",
    filesystem: {
      system_readonly: [...SYSTEM_READONLY],
      etc_readonly: ["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives"],
      extra_readonly: [],
      workspace: null,
      workspace_mask: [...WORKSPACE_MASK],
      output: null,
      scratch_bytes: lim("scratch_bytes"),
    },
    process: {
      max_processes: lim("max_processes"),
      max_open_files: lim("max_open_files"),
      max_file_bytes: lim("max_file_bytes"),
      address_space_bytes: lim("address_space_bytes"),
      cpu_seconds: lim("cpu_seconds"),
    },
    time: { deadline_ms: lim("deadline_ms") },
    env: { LANG: "C.UTF-8" },
    path: ["/usr/local/bin", "/usr/bin", "/bin"],
    output_limit_bytes: lim("output_limit_bytes"),
  };
}

// ----------------------------------------------------------------- validation
const SHAPE = {
  schema: 1, network: 1, filesystem: { system_readonly: 1, etc_readonly: 1, extra_readonly: 1, workspace: 1, workspace_mask: 1, output: 1, scratch_bytes: 1 },
  process: { max_processes: 1, max_open_files: 1, max_file_bytes: 1, address_space_bytes: 1, cpu_seconds: 1 },
  time: { deadline_ms: 1 }, env: 0, path: 1, output_limit_bytes: 1,
};
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const BAD_CHARS = /[\0\n\r]/;

function checkShape(obj, shape, at, errors) {
  if (!isObj(obj)) { errors.push(`not-an-object:${at || "policy"}`); return; }
  for (const k of Object.keys(obj)) if (!(k in shape)) errors.push(`unknown-field:${at ? at + "." : ""}${k}`);
  for (const [k, sub] of Object.entries(shape)) {
    if (!(k in obj)) { errors.push(`missing-field:${at ? at + "." : ""}${k}`); continue; }
    if (isObj(sub)) checkShape(obj[k], sub, `${at ? at + "." : ""}${k}`, errors);
  }
}

export function isCleanAbsolute(p) {
  return typeof p === "string" && p.startsWith("/") && !BAD_CHARS.test(p) && p.length <= 4096 && path.posix.normalize(p) === p && (p === "/" || !p.endsWith("/"));
}
const within = (child, parent) => parent === "/" || child === parent || child.startsWith(parent + "/");
const hiddenSegment = (p) => p.split("/").some((s) => s.startsWith(".") && s !== "");

// A read-only mount: not denied, not containing a denied path, no hidden folder.
function readonlyProblem(p) {
  if (!isCleanAbsolute(p)) return "not-clean-absolute";
  if (p === "/") return "root";
  if (hiddenSegment(p)) return "hidden-segment";
  for (const d of DENIED_PATHS) if (within(p, d) || within(d, p)) return `denied:${d}`;
  return null;
}
// The workspace or output folder.
function projectProblem(p, home) {
  if (!isCleanAbsolute(p)) return "not-clean-absolute";
  if (p === "/") return "root";
  if (hiddenSegment(p)) return "hidden-segment";
  const depth = p.split("/").length - 1;
  for (const d of DENIED_PATHS) {
    if (within(d, p)) return `contains:${d}`;
    if (within(p, d) && !PROJECT_ROOTS.includes(d)) return `denied:${d}`;
  }
  if (((within(p, "/home") || within(p, "/Users")) && depth < 3) || p === "/root") return "home-folder";
  if (home && isCleanAbsolute(home) && home !== "/" && within(home, p)) return "contains-caller-home";
  return null;
}

function checkLimit(v, key, errors, at) {
  const L = LIMITS[key];
  if (!Number.isSafeInteger(v) || v < L.min || v > L.max) errors.push(`limit-out-of-range:${at}${key}`);
}

// validatePolicy(policy, { home }) → { ok, errors[] }. Strict: unknown fields,
// missing fields, unsafe paths, credential-like variables and out-of-range
// limits are all errors. `home` defaults to os.homedir().
export function validatePolicy(policy, { home = safeHomedir() } = {}) {
  const errors = [];
  checkShape(policy, SHAPE, "", errors);
  if (errors.length) return { ok: false, errors };
  if (policy.schema !== POLICY_SCHEMA) errors.push("schema-mismatch");
  if (policy.network !== "none") errors.push("network-not-allowed");
  const fsP = policy.filesystem;
  for (const key of ["system_readonly", "etc_readonly", "extra_readonly", "workspace_mask"]) {
    if (!Array.isArray(fsP[key]) || fsP[key].length > 64) errors.push(`not-a-list:filesystem.${key}`);
  }
  if (errors.length) return { ok: false, errors };
  for (const p of fsP.system_readonly) if (!SYSTEM_READONLY.includes(p)) errors.push(`system-path-not-allowed:${p}`);
  for (const p of fsP.etc_readonly) if (!ETC_ALLOWED.includes(p)) errors.push(`etc-path-not-allowed:${p}`);
  for (const p of fsP.extra_readonly) { const why = readonlyProblem(p); if (why) errors.push(`readonly-path-refused:${why}:${p}`); }
  for (const m of WORKSPACE_MASK) if (!fsP.workspace_mask.includes(m)) errors.push(`mask-required:${m}`);
  for (const m of fsP.workspace_mask) {
    if (typeof m !== "string" || !m || m.startsWith("/") || BAD_CHARS.test(m) || m.split("/").some((s) => s === ".." || s === "." || s === "") || m.length > 256) errors.push(`mask-invalid:${m}`);
  }
  if (fsP.workspace !== null) { const why = projectProblem(fsP.workspace, home); if (why) errors.push(`workspace-refused:${why}`); }
  if (fsP.output !== null) {
    const why = projectProblem(fsP.output, home);
    if (why) errors.push(`output-refused:${why}`);
    else if (!PROJECT_ROOTS.some((d) => d !== fsP.output && within(fsP.output, d))) errors.push("output-refused:outside-project-roots");
    else if (fsP.workspace !== null && (within(fsP.output, fsP.workspace) || within(fsP.workspace, fsP.output))) errors.push("output-overlaps-workspace");
  }
  // The masks apply only at /work: a second mount of the same files would show them.
  if (fsP.workspace !== null) for (const p of fsP.extra_readonly) if (isCleanAbsolute(p) && (within(p, fsP.workspace) || within(fsP.workspace, p))) errors.push(`readonly-path-refused:overlaps-workspace:${p}`);
  checkLimit(fsP.scratch_bytes, "scratch_bytes", errors, "filesystem.");
  for (const k of Object.keys(SHAPE.process)) checkLimit(policy.process[k], k, errors, "process.");
  checkLimit(policy.time.deadline_ms, "deadline_ms", errors, "time.");
  checkLimit(policy.output_limit_bytes, "output_limit_bytes", errors, "");
  if (!Array.isArray(policy.path) || !policy.path.length || policy.path.length > 16) errors.push("path-invalid");
  else for (const p of policy.path) if (!isCleanAbsolute(p) || p.includes(":")) errors.push(`path-entry-invalid:${p}`);
  if (!isObj(policy.env)) errors.push("env-invalid");
  else {
    const names = Object.keys(policy.env);
    if (names.length > 32) errors.push("env-too-many");
    for (const [k, v] of Object.entries(policy.env)) {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k)) errors.push(`env-name-invalid:${k}`);
      else if (RESERVED_ENV.includes(k) || k.startsWith("LD_") || k.startsWith("DYLD_")) errors.push(`env-reserved:${k}`);
      else if (isSecretKey(k) || CREDENTIAL_NAME.test(k)) errors.push(`env-credential-name:${k}`);
      if (typeof v !== "string" || v.length > 1024 || BAD_CHARS.test(v)) errors.push(`env-value-invalid:${k}`);
      else if (classifyText(v).disposition !== "accept") errors.push(`env-value-refused:${k}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function safeHomedir() { try { return os.homedir(); } catch { return null; } }

export function validateCommand(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 256) return "command-invalid";
  if (!argv.every((a) => typeof a === "string" && !a.includes("\0") && a.length <= 32768)) return "command-invalid";
  // The launcher reads a first word with "=" as a variable and would run argv[1].
  if (!isCleanAbsolute(argv[0]) || argv[0].includes("=")) return "command-invalid";
  return null;
}

// ------------------------------------------------------------------- backends
// Absolute tool paths for the linux-namespaces backend, looked up in fixed
// system folders only (never the caller's PATH).
const LINUX_TOOLS = ["unshare", "chroot", "setpriv", "prlimit", "env", "sh", "mount", "timeout"];
const TOOL_DIRS = ["/usr/bin", "/usr/sbin", "/bin", "/sbin"];

// detectBackend(name, deps) → { backend, available, reason?, tools?, mode? }
// deps: { platform, uid, exists(path) → bool, userns() → bool, exec(argv) → { status } }
export function detectBackend(name, deps = nodeDeps()) {
  if (!BACKENDS.includes(name)) return { backend: name, available: false, reason: "backend-unknown" };
  if (name === "linux-namespaces") {
    if (deps.platform !== "linux") return { backend: name, available: false, reason: "not-linux" };
    const tools = {};
    for (const t of LINUX_TOOLS) {
      const hit = TOOL_DIRS.map((d) => `${d}/${t}`).find((p) => deps.exists(p));
      if (!hit) return { backend: name, available: false, reason: `missing-tool:${t}` };
      tools[t] = hit;
    }
    const mode = deps.uid === 0 ? "root" : "user-namespace";
    if (mode === "user-namespace" && !deps.userns()) return { backend: name, available: false, reason: "user-namespaces-disabled" };
    return { backend: name, available: true, mode, tools };
  }
  const bin = TOOL_DIRS.map((d) => `${d}/${name}`).find((p) => deps.exists(p));
  if (!bin) return { backend: name, available: false, reason: `missing-tool:${name}` };
  const info = deps.exec([bin, "info"]);
  if (info && info.not_probed) return { backend: name, available: false, reason: "daemon-not-probed" };
  if (!info || info.status !== 0) return { backend: name, available: false, reason: "daemon-unreachable" };
  return { backend: name, available: true, tools: { [name]: bin } };
}

export function nodeDeps() {
  return {
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    exists: (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } },
    userns: () => {
      try { if (fs.readFileSync("/proc/sys/kernel/unprivileged_userns_clone", "utf8").trim() === "0") return false; } catch { /* absent: allowed by default */ }
      try { if (fs.readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1") return false; } catch { /* no AppArmor restriction */ }
      try { return Number(fs.readFileSync("/proc/sys/user/max_user_namespaces", "utf8").trim()) > 0; } catch { return false; }
    },
    keys: () => { try { return fs.readFileSync("/proc/keys", "utf8"); } catch (e) { return e.code === "ENOENT" ? "" : null; } },
    exec: () => ({ status: null, not_probed: true }), // OCI daemons are never contacted implicitly
  };
}

/** Exercise the default isolation with a bounded command and no workspace or output. */
export function probeReadiness(opts, launch = run) {
  const policy = defaultPolicy();
  policy.time.deadline_ms = 5000;
  return launch(policy, ["/bin/sh", "-c", "exit 0"], opts);
}

/** Report whether a tested backend can complete a bounded launch on this host. */
export async function checkBackends({ detect = detectBackend, launch = run } = {}) {
  const backends = [];
  for (const backend of BACKENDS) {
    const detected = detect(backend);
    const tested = TESTED_BACKENDS.includes(backend);
    const probe = tested && detected.available ? await probeReadiness({ backend }, launch) : null;
    const usable = probe?.status === "completed" && probe.ok === true;
    const reason = probe && !usable ? probe.errors[0] ?? probe.code ?? "smoke-command-failed" : detected.reason ?? null;
    backends.push({
      backend, available: detected.available, tested, mode: detected.mode ?? null,
      usable, probe_status: probe?.status ?? null, reason,
    });
  }
  return { schema: "intel.sandbox-check.v1", usable: backends.some((backend) => backend.usable), backends };
}

// --------------------------------------------------------- linux-namespaces
// Runs inside the finished sandbox, as the command's user and under its limits,
// and prints "ok" when the kernel can start $1: a readable, executable ELF file,
// or a script whose interpreter is one. Without this, a missing or damaged
// command ends with 126 or 127, or runs as a shell script, and reads as a result
// of the command. Shell builtins only: the process limit may allow no fork.
export const COMMAND_CHECK = `c="$1"; n=0; tab="\t"
while [ "$n" -lt 5 ]; do
  [ -e "$c" ] || { echo missing; exit; }
  [ -f "$c" ] || { echo not-a-file; exit; }
  [ -x "$c" ] || { echo not-executable; exit; }
  [ -r "$c" ] || { echo not-readable; exit; }
  l=""; IFS= read -r l < "$c" || :
  case "$l" in
    "\x7fELF"*) echo ok; exit ;;
    "#!"*) l="\${l#??}" ;;
    *) echo not-a-program; exit ;;
  esac
  while :; do case "$l" in " "*|"$tab"*) l="\${l#?}" ;; *) break ;; esac; done
  c="\${l%%[ $tab]*}"; n="$((n + 1))"
  case "$c" in /*) ;; *) echo interpreter-not-absolute; exit ;; esac
done
echo interpreter-too-deep`;

// The setup script runs as root inside the new mount namespace, builds the new
// root, then hands over to the exec chain. Every value reaches it as a
// positional argument; nothing is interpolated into the script text.
export const SETUP_SCRIPT = `set -eu
# Setup reports only on file descriptor 3, which is closed before the
# command starts, so the command cannot forge a setup result.
fail() { echo "${SETUP_MARKER} $1" >&3 2>/dev/null || true; exit ${SETUP_EXIT}; }
real() { [ "$(readlink -f -- "$1")" = "$1" ] || fail "symlinked:$1"; }
R="$1"; shift
LAUNCH=0
[ -d "$R" ] || fail root-missing
mount -t tmpfs -o size=4m,mode=0755,nosuid,nodev tmpfs "$R" || fail root-tmpfs
ro() {
  src="$1"; dst="$R$2"
  if [ -L "$src" ]; then mkdir -p "$(dirname "$dst")" && ln -s "$(readlink "$src")" "$dst" || fail "link:$2"; return 0; fi
  if [ -d "$src" ]; then mkdir -p "$dst" || fail "mkdir:$2"; else mkdir -p "$(dirname "$dst")" && : > "$dst" || fail "file:$2"; fi
  mount --bind "$src" "$dst" || fail "bind:$2"
  mount -o remount,bind,ro,nosuid,nodev "$dst" || fail "remount:$2"
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    ro) [ -e "$2" ] || fail "missing:$2"; real "$2"; ro "$2" "$3"; shift 3 ;;
    ro-opt) if [ -e "$2" ] || [ -L "$2" ]; then ro "$2" "$3"; fi; shift 3 ;;
    rw) [ -d "$2" ] || fail "output-missing"; real "$2"; mkdir -p "$R$3" && mount --bind "$2" "$R$3" && mount -o remount,bind,nosuid,nodev,noexec "$R$3" || fail "output"; shift 3 ;;
    mask) t="$R"; rest="\${2#/}"
      # Refuse a symlink anywhere along a masked path: a link could point
      # past the mask to the very file it hides.
      while [ -n "$rest" ]; do
        part="\${rest%%/*}"; t="$t/$part"
        if [ "$part" = "$rest" ]; then rest=""; else rest="\${rest#*/}"; fi
        if [ -L "$t" ]; then fail "mask-symlink:$2"; fi
      done
      if [ -d "$t" ]; then mount -t tmpfs -o ro,size=4k,mode=0555,nosuid,nodev,noexec tmpfs "$t" || fail "mask:$2"
      elif [ -e "$t" ]; then mount --bind /dev/null "$t" || fail "mask:$2"; fi
      shift 2 ;;
    tmp) mkdir -p "$R/tmp" && mount -t tmpfs -o "size=$2,mode=1777,nosuid,nodev" tmpfs "$R/tmp" || fail tmp; shift 2 ;;
    dev) mkdir -p "$R/dev" && : > "$R/dev/$2" && mount --bind "/dev/$2" "$R/dev/$2" || fail "dev:$2"; shift 2 ;;
    proc) mkdir -p "$R/proc" && mount -t proc -o nosuid,nodev,noexec proc "$R/proc" || fail proc; shift 1 ;;
    seal) mount -o remount,ro,bind,nosuid,nodev "$R" || fail seal; shift 1 ;;
    launch) LAUNCH="$2"; ENV="$3"; SH="$4"; CHECK="$5"; CMD="$6"; shift 6 ;;
    --) shift; break ;;
    *) fail "bad-op" ;;
  esac
done
[ "$#" -gt 0 ] || fail no-command
cd "$R" || fail cd
# The same limits, root, identity and folder as the command gets, ending in
# env, which prints nothing. If this cannot run, neither can the command, and
# its exit status must not be read as the command's.
try_launch() (
  exec 3>&-
  # Keep the first LAUNCH words: move them to the end, then drop the rest.
  all="$#"; n=0
  while [ "$n" -lt "$LAUNCH" ]; do set -- "$@" "$1"; shift; n="$((n + 1))"; done
  shift "$((all - LAUNCH))"
  if [ "$STEP" = launch ]; then "$@" "$ENV"; else "$@" PATH=/usr/bin:/bin "$SH" -c "$CHECK" sh "$CMD"; fi
)
if [ "$LAUNCH" -gt 0 ]; then
  STEP=launch; try_launch "$@" >/dev/null 2>&1 || fail launch
  STEP=command; WHY="$(try_launch "$@" 2>/dev/null)" || WHY=""
  [ "$WHY" = ok ] || fail "command:\${WHY:-unchecked}"
fi
# The shell stays as PID 1 of the namespace, so the command gets ordinary
# signal handling; when it ends, the namespace and every process left in it
# are killed. A command killed by signal N exits 128+N.
printf 'ready\\n' >&3
exec 3>&-
set +e
"$@"
exit $?
`;

const POSIX_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";

// planLaunch(policy, argv, { backend, mount_root, tools, mode, image }) → plan
// Pure: returns { ok, backend, argv, env } or { ok:false, code, errors? }.
export function planLaunch(policy, argv, opts = {}) {
  const v = validatePolicy(policy, opts.home !== undefined ? { home: opts.home } : undefined);
  if (!v.ok) return { ok: false, code: "policy-invalid", errors: v.errors };
  const cmdErr = validateCommand(argv);
  if (cmdErr) return { ok: false, code: cmdErr };
  const backend = opts.backend;
  if (!BACKENDS.includes(backend)) return { ok: false, code: "backend-unknown" };
  const env = sandboxEnv(policy);
  if (backend === "linux-namespaces") return planLinux(policy, argv, env, opts);
  return planOci(policy, argv, env, opts);
}

export function sandboxEnv(policy) {
  return { ...policy.env, PATH: policy.path.join(":"), TZ: FIXED.tz, HOME: FIXED.home };
}

function planLinux(policy, argv, env, { mount_root, tools, mode = "root", hidden = [] }) {
  if (!isCleanAbsolute(mount_root || "")) return { ok: false, code: "setup-failed", errors: ["mount-root-invalid"] };
  const t = tools || Object.fromEntries(LINUX_TOOLS.map((n) => [n, `/usr/bin/${n}`]));
  const f = policy.filesystem, p = policy.process;
  const ops = [];
  for (const s of f.system_readonly) ops.push("ro-opt", s, s);
  for (const s of f.etc_readonly) ops.push("ro-opt", s, s);
  for (const s of f.extra_readonly) ops.push("ro", s, s);
  if (f.workspace) {
    ops.push("ro", f.workspace, FIXED.workspace_mount);
    for (const m of new Set([...f.workspace_mask, ...hidden])) ops.push("mask", `${FIXED.workspace_mount}/${m}`);
  }
  if (f.output) ops.push("rw", f.output, FIXED.output_mount);
  ops.push("tmp", String(f.scratch_bytes));
  for (const d of FIXED.devices) ops.push("dev", d);
  ops.push("proc", "seal");
  const unshare = [t.unshare, "--mount", "--net", "--pid", "--ipc", "--uts", "--fork", "--kill-child=SIGKILL", "--propagation", "private"];
  if (mode === "user-namespace") unshare.push("--user", "--map-root-user");
  // The caller stops the run at its deadline. This stops it a second later when
  // the caller was killed before that.
  const stop = [t.timeout, "--foreground", "--signal=KILL", String((policy.time.deadline_ms + 1000) / 1000), ...unshare];
  const ids = mode === "root" ? [`--reuid=${FIXED.uid}`, `--regid=${FIXED.gid}`, "--clear-groups"] : [];
  const launch = [
    t.prlimit, `--nproc=${p.max_processes}`, `--nofile=${p.max_open_files}`, `--fsize=${p.max_file_bytes}`,
    `--as=${p.address_space_bytes}`, `--cpu=${p.cpu_seconds}`, "--core=0", "--",
    t.chroot, mount_root,
    t.setpriv, ...ids, "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--",
    t.env, "-i", "-C", f.workspace ? FIXED.workspace_mount : FIXED.home,
  ];
  // Before "seal": the plan ends with the sealing step.
  ops.splice(-2, 0, "launch", String(launch.length), t.env, t.sh, COMMAND_CHECK, argv[0]);
  const chain = [
    ...launch,
    ...Object.entries(env).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => `${k}=${val}`),
    // env(1) takes the command right after the assignments; argv[0] is
    // absolute and holds no "=", so it is not read as an option or an assignment.
    ...argv,
  ];
  return {
    ok: true, backend: "linux-namespaces", mode,
    argv: [...stop, "--", t.sh, "-c", SETUP_SCRIPT, "intel-sandbox", mount_root, ...ops, "--", ...chain],
    env: { PATH: POSIX_PATH },
  };
}

const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\/-]{0,200}@sha256:[0-9a-f]{64}$/;

function planOci(policy, argv, env, { backend, image, tools, name, masks }) {
  if (typeof image !== "string" || !PINNED_IMAGE.test(image)) return { ok: false, code: "image-not-pinned" };
  const f = policy.filesystem, p = policy.process;
  const bin = (tools && tools[backend]) || `/usr/bin/${backend}`;
  const a = [bin, "run", "--rm", ...(name ? ["--name", name] : []), "--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--user", `${FIXED.uid}:${FIXED.gid}`, "--ipc", "private",
    "--pids-limit", String(p.max_processes), "--memory", String(p.address_space_bytes), "--memory-swap", String(p.address_space_bytes),
    "--ulimit", `nofile=${p.max_open_files}:${p.max_open_files}`, "--ulimit", `fsize=${p.max_file_bytes}:${p.max_file_bytes}`,
    "--ulimit", `cpu=${p.cpu_seconds}:${p.cpu_seconds}`, "--ulimit", "core=0:0",
    "--tmpfs", `/tmp:rw,nosuid,nodev,size=${f.scratch_bytes},mode=1777`, "--log-driver", "none", "--init"];
  if (f.workspace) {
    a.push("--mount", `type=bind,source=${f.workspace},target=${FIXED.workspace_mount},readonly`);
    // A runtime cannot create a missing mount point on a read-only workspace, and
    // cannot mount a folder over a file, so run() passes only the entries that
    // exist, with their kind.
    for (const m of masks || f.workspace_mask.map((p) => ({ path: p, file: false }))) {
      const target = `${FIXED.workspace_mount}/${m.path}`;
      a.push("--mount", m.file ? `type=bind,source=/dev/null,target=${target},readonly` : `type=tmpfs,target=${target},tmpfs-size=4096,tmpfs-mode=0555`);
    }
  }
  if (f.output) a.push("--mount", `type=bind,source=${f.output},target=${FIXED.output_mount}`);
  a.push("--workdir", f.workspace ? FIXED.workspace_mount : FIXED.home);
  for (const [k, val] of Object.entries(env).sort(([x], [y]) => x.localeCompare(y))) a.push("--env", `${k}=${val}`);
  a.push("--entrypoint", argv[0], image, ...argv.slice(1));
  return { ok: true, backend, argv: a, env: { PATH: POSIX_PATH }, ...(name ? { remove: [bin, "rm", "--force", name] } : {}) };
}

// The masked entries that exist, for the OCI backends: { masks } or { error }.
// A link anywhere along one is refused, as the setup script does.
export function hostMasks(policy, hidden = []) {
  const f = policy.filesystem, masks = [];
  for (const m of f.workspace ? new Set([...f.workspace_mask, ...hidden]) : []) {
    let at = f.workspace, st = null;
    for (const part of m.split("/")) {
      at = path.join(at, part);
      try { st = fs.lstatSync(at); } catch (e) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") return { error: `mask-unreadable:${FIXED.workspace_mount}/${m}` }; st = null; break; }
      if (st.isSymbolicLink()) return { error: `mask-symlink:${FIXED.workspace_mount}/${m}` };
    }
    if (st) masks.push({ path: m, file: !st.isDirectory() });
  }
  return { masks };
}

// ------------------------------------------------------------------------ run
function result(fields) {
  return { schema: RESULT_SCHEMA, ok: false, status: "refused", code: null, errors: [], exit_code: null, signal: null,
    stdout: "", stderr: "", stdout_truncated: false, stderr_truncated: false, duration_ms: 0, backend: null, ...fields };
}

// run(policy, argv, opts) → Promise<result>; never throws.
// opts: { backend = "linux-namespaces", image, signal, allow_untested, deps, home, realpath, scan }
export async function run(policy, argv, opts = {}) {
  const started = Date.now();
  opts ??= {};
  const backend = opts.backend || "linux-namespaces";
  try {
    if (!BACKENDS.includes(backend)) return result({ code: "backend-unknown", backend });
    if (!TESTED_BACKENDS.includes(backend) && opts.allow_untested !== true) return result({ code: "backend-untested", backend });
    const pre = validatePolicy(policy, opts.home !== undefined ? { home: opts.home } : undefined);
    if (!pre.ok) return result({ code: "policy-invalid", errors: pre.errors, backend });
    const hostErrors = checkHostPaths(policy, opts.realpath || fs.realpathSync, opts.scan);
    if (hostErrors.length) return result({ code: "policy-invalid", errors: hostErrors, backend });
    if (validateCommand(argv)) return result({ code: "command-invalid", backend });
    const det = detectBackend(backend, opts.deps || nodeDeps());
    if (!det.available) return result({ code: "backend-unavailable", errors: [det.reason], backend });
    if (backend === "linux-namespaces" && holdsKeys((opts.deps?.keys ?? nodeDeps().keys)())) return result({ code: "backend-unavailable", errors: ["caller-keyring-not-empty"], backend });
    const hidden = policy.filesystem.workspace ? credentialEntries(policy.filesystem.workspace, policy.filesystem.workspace_mask) : [];
    if (hidden.length > MAX_MASKS) return result({ code: "policy-invalid", errors: ["too-many-credential-files"], backend });
    let mountRoot = null;
    if (backend === "linux-namespaces") mountRoot = fs.mkdtempSync(path.join(os.tmpdir(), "intel-sandbox-"));
    const oci = backend === "linux-namespaces" ? {} : { ...hostMasks(policy, hidden), name: `intel-sandbox-${crypto.randomBytes(8).toString("hex")}` };
    if (oci.error) return result({ status: "setup-failed", code: "setup-failed", errors: [oci.error], backend });
    try {
      const plan = planLaunch(policy, argv, { backend, mount_root: mountRoot, tools: det.tools, mode: det.mode, image: opts.image, home: opts.home, name: oci.name, masks: oci.masks, hidden });
      if (!plan.ok) return result({ code: plan.code, errors: plan.errors || [], backend });
      return await execute(plan, policy, opts.signal, started);
    } finally {
      if (mountRoot) { try { fs.rmdirSync(mountRoot); } catch { /* left empty; never recursive */ } }
    }
  } catch (e) {
    return result({ status: "spawn-failed", code: "spawn-failed", errors: [String(e && e.code || "error")], backend, duration_ms: Date.now() - started });
  }
}

// classifySetupFailure(backend, exitCode, stderr, channel) → reason or null.
// For linux-namespaces, `channel` is what the setup script wrote on file
// descriptor 3, which the command never holds. Only "ready" there means the
// command started; anything else (a setup failure, or unshare refusing
// before the script ran) means nothing ran. The command's own stderr is used
// only to describe a launcher failure, never to decide that setup failed.
export function classifySetupFailure(backend, code, stderr, channel) {
  // docker and podman exit 125 when they could not start the container. The
  // command could exit 125 too, but calling that "not run" errs on the safe side.
  if (backend !== "linux-namespaces") return code === 125 ? `runtime-exit-125:${String(stderr || "").split("\n")[0]}`.slice(0, 200) : null;
  const ch = String(channel || "");
  const at = ch.indexOf(SETUP_MARKER);
  if (at >= 0) return ch.slice(at + SETUP_MARKER.length).trim().split("\n")[0].slice(0, 200) || "unknown";
  if (/^ready$/m.test(ch)) return null;
  const first = String(stderr || "").split("\n")[0];
  return (first.startsWith("unshare: ") ? first : `launcher-exited:${code}`).slice(0, 200);
}

// The command inherits the caller's kernel session keyring, which no namespace
// hides. holdsKeys(text of /proc/keys) says whether the caller can see a key
// that could be a secret; run() then refuses. Unreadable (null) counts as yes.
// Certificates, revocation lists and name lookups are public.
const PUBLIC_KEY_TYPES = /^(keyring|asymmetri|blacklist|dns_resol|id_resolv|id_legacy)/;
export function holdsKeys(text) {
  if (typeof text !== "string") return true;
  return text.split("\n").some((line) => line.trim() && !PUBLIC_KEY_TYPES.test(line.trim().split(/\s+/)[7] ?? ""));
}

// A Unix socket or a named pipe inside a mounted folder still connects to the
// host process behind it: read-only mounts and network namespaces do not stop
// that. specialFile(root, masks) → the first one, "unreadable:<path>" or null.
// Links are not followed, and masked entries are hidden from the command.
function specialFile(root, masks = []) {
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return `unreadable:${path.join(root, rel)}`; }
    for (const e of entries) {
      const at = rel ? `${rel}/${e.name}` : e.name;
      if (masks.includes(at)) continue;
      if (e.isSocket() || e.isFIFO()) return path.join(root, at);
      if (e.isDirectory()) stack.push(at);
    }
  }
  return null;
}

// Credential files and folders below the workspace's first level, and secret
// files such as .env.local or id_rsa anywhere: [relative path]. Hidden like the masks
// themselves. An unreadable folder was already refused by specialFile().
// `.env -> .env.example` shows only what the example shows. Any other link is refused later.
function linksToExample(root, at, entry) {
  if (!entry.isSymbolicLink()) return false;
  try { const to = fs.realpathSync(path.join(root, at)); return within(to, root) && EXAMPLE_FILE.test(path.basename(to)); } catch { return false; }
}
export function credentialEntries(root, masks = []) {
  const names = WORKSPACE_MASK.map((m) => m.split("/")), found = [], stack = [""];
  while (stack.length && found.length <= MAX_MASKS) {
    const rel = stack.pop();
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const at = rel ? `${rel}/${e.name}` : e.name;
      if (masks.includes(at)) continue;
      const parts = at.split("/");
      if (names.some((n) => n.every((x, i) => parts[parts.length - n.length + i] === x)) || (!e.isDirectory() && SECRET_FILES.some((re) => re.test(at.replace(/~$/, ""))) && !EXAMPLE_FILE.test(e.name))) { if (!linksToExample(root, at, e)) found.push(at); }
      else if (e.isDirectory()) stack.push(at);
    }
  }
  return found.sort();
}

// checkHostPaths(policy, realpath) → errors[]. The workspace, the output
// folder and every extra read-only folder must exist and contain no symlink
// anywhere in their path, so a validated path is the path that is mounted.
// None may hold a Unix socket or a named pipe.
export function checkHostPaths(policy, realpath = fs.realpathSync, scan = specialFile) {
  const f = policy.filesystem, errors = [];
  const paths = [...f.extra_readonly.map((p) => [p, []]), ...(f.workspace ? [[f.workspace, f.workspace_mask]] : []), ...(f.output ? [[f.output, []]] : [])];
  for (const [p, masks] of paths) {
    let r;
    try { r = realpath(p); } catch { errors.push(`path-missing:${p}`); continue; }
    if (r !== p) { errors.push(`path-symlinked:${p}`); continue; }
    const special = scan(p, masks);
    if (special) errors.push(`path-special-file:${special}`);
  }
  return errors;
}

/**
 * Descriptors above 2 that a child of this process would inherit: [numbers],
 * or null when that cannot be told. Node marks its own close-on-exec, but not
 * those its parent left open (`exec 200>lock`, a CI runner's log). They point
 * past every mount, so the command must not get them.
 */
export function inheritedDescriptors(dir = "/proc/self/fdinfo") {
  try {
    return fs.readdirSync(dir).map(Number).filter((fd) => {
      if (!(fd > 2)) return false;
      let text;
      try { text = fs.readFileSync(`${dir}/${fd}`, "utf8"); } catch { return false; } // the one that listed the folder
      const flags = /^flags:\s*([0-7]+)$/m.exec(text);
      return !flags || (Number.parseInt(flags[1], 8) & 0o2000000) === 0;
    }).sort((a, b) => a - b);
  } catch { return null; }
}
const MAX_INHERITED = 1023, FREE_DESCRIPTORS = 32;

// The daemon may still be creating the container when the client dies, so a
// failed removal is tried again for two seconds.
async function removeContainer(plan) {
  for (let i = 0; i < 10; i++) {
    const done = await new Promise((resolve) => {
      const c = spawn(plan.remove[0], plan.remove.slice(1), { env: plan.env, stdio: ["ignore", "pipe", "ignore"] });
      let text = "";
      c.stdout.on("data", (b) => { text += b; });
      c.on("error", () => resolve(false));
      c.on("close", () => resolve(text.trim() === plan.remove.at(-1)));
    });
    if (done) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function execute(plan, policy, signal, started) {
  if (signal && signal.aborted) return Promise.resolve(result({ status: "aborted", code: "aborted", backend: plan.backend, duration_ms: Date.now() - started }));
  return new Promise((resolve) => {
    const cap = policy.output_limit_bytes;
    const out = { stdout: [], stderr: [], n: { stdout: 0, stderr: 0 }, cut: { stdout: false, stderr: false } };
    let done = false, timedOut = false, aborted = false, timer = null;
    const finish = (fields) => {
      if (done) return; done = true;
      clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort);
      const text = (k) => Buffer.concat(out[k]).toString("utf8");
      resolve(result({ backend: plan.backend, stdout: text("stdout"), stderr: text("stderr"), stdout_truncated: out.cut.stdout, stderr_truncated: out.cut.stderr, duration_ms: Date.now() - started, ...fields }));
    };
    let child;
    // An inherited descriptor is replaced by /dev/null in the launcher.
    const held = plan.backend === "linux-namespaces" ? inheritedDescriptors() : [];
    // Every number up to the highest is taken by a cover, so the command needs room above it.
    if (!held || held.at(-1) > MAX_INHERITED || held.at(-1) + FREE_DESCRIPTORS > policy.process.max_open_files) return finish({ status: "setup-failed", code: "setup-failed", errors: ["inherited-descriptors"] });
    let empty = null; // a real descriptor: "ignore" leaves everything above 2 as it was
    try {
      if (held.length) empty = fs.openSync("/dev/null", "r");
      const cover = Array.from({ length: Math.max(0, (held.at(-1) ?? 3) - 3) }, () => empty);
      child = spawn(plan.argv[0], plan.argv.slice(1), { env: plan.env, stdio: ["ignore", "pipe", "pipe", "pipe", ...cover], detached: true });
    } catch (e) { return finish({ status: "spawn-failed", code: "spawn-failed", errors: [String(e && e.code || "error")] }); } finally { if (empty !== null) fs.closeSync(empty); }
    const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } try { child.kill("SIGKILL"); } catch { /* gone */ } };
    timer = setTimeout(() => { timedOut = true; kill(); }, policy.time.deadline_ms);
    const onAbort = () => { aborted = true; kill(); };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    for (const k of ["stdout", "stderr"]) {
      child[k].on("data", (b) => {
        const room = cap - out.n[k];
        if (room <= 0) { out.cut[k] = true; return; }
        const piece = b.length > room ? b.subarray(0, room) : b;
        if (b.length > room) out.cut[k] = true;
        out[k].push(piece); out.n[k] += piece.length;
      });
    }
    const channel = [];
    let channelBytes = 0;
    if (child.stdio[3]) child.stdio[3].on("data", (b) => { if (channelBytes < 4096) { channel.push(b); channelBytes += b.length; } });
    child.on("error", (e) => { kill(); finish({ status: "spawn-failed", code: "spawn-failed", errors: [String(e && e.code || "error")] }); });
    child.on("close", async (code, sig) => {
      // Killing the docker or podman client leaves its container running.
      if ((timedOut || aborted) && plan.remove) { if (!(await removeContainer(plan))) return finish({ status: timedOut ? "timed-out" : "aborted", code: timedOut ? "timed-out" : "aborted", errors: ["container-not-removed"], exit_code: code, signal: sig }); }
      if (timedOut) return finish({ status: "timed-out", code: "timed-out", exit_code: code, signal: sig });
      if (aborted) return finish({ status: "aborted", code: "aborted", exit_code: code, signal: sig });
      const setup = classifySetupFailure(plan.backend, code, Buffer.concat(out.stderr).toString("utf8"), Buffer.concat(channel).toString("utf8"));
      if (setup) return finish({ status: "setup-failed", errors: [setup], exit_code: code, ...(setup.startsWith("command:") ? { code: "command-not-started" } : { code: "setup-failed" }) });
      finish({ status: "completed", ok: code === 0, exit_code: code, signal: sig });
    });
  });
}
