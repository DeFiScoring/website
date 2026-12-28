# Isolated local execution environments (INT-061, #1129)

Status: **provisional**. Interface `intel.sandbox.v1`. This is part of the internal engineering intelligence system. It is not customer-facing, and the production Worker never imports it.

A sandbox runs **one untrusted local command** with default-deny restrictions. Examples are a tool, a test, a generated script or a local model runtime. Anything it does not need is not there: no network, no credentials, no home folder, no other processes, and no writable host path except one optional output folder.

| Piece | Path |
|---|---|
| Module | `tools/intel/sandbox/sandbox.mjs`: `defaultPolicy`, `validatePolicy`, `validateCommand`, `detectBackend`, `planLaunch`, `run`, `classifySetupFailure` |
| Canaries | `tools/intel/sandbox/canaries.mjs`: `runCanaries`, `evaluateProbeRun`, `PROBE_EXPECT`, `RESOURCE_CANARIES` |
| CLI | `tools/intel/sandbox/cli.mjs`: `check` and `canaries` |
| Contract | `tools/intel/contracts/sandbox.v1.json`, checked against the module by the tests |
| Tests | `test/intel-sandbox.mjs` |

## Restrictions

**Fixed** means no policy can change it.

| Area | What the sandbox gets | Fixed or policy |
|---|---|---|
| Filesystem | A new empty root, sealed read-only once built. | fixed |
| | Host system folders mounted read-only at the same path: `/usr`, `/bin`, `/lib`, `/lib64` and `/sbin`, a missing one skipped. | the list may only shrink |
| | Loader configuration from `/etc`, nothing else from `/etc`: `ld.so.cache`, `ld.so.conf`, `ld.so.conf.d` and `alternatives`. | allowlist |
| | Extra read-only folders, such as a Node install in `/opt`. | policy, checked (below) |
| | The workspace, read-only at `/work`, with credential files masked: `.git`, `.env`, `.dev.vars`, `.wrangler`, `.npmrc`, `.netrc`, `.git-credentials`, `.aws`, `.ssh`, `.docker`, `.kube` and `.config/gcloud`. | read-only is fixed; masks can be added, never removed |
| | `/tmp`: a size-limited tmpfs that disappears with the sandbox. | size is policy |
| | `/out`: an optional host folder, the only writable host path. It is mounted with `noexec`. | policy |
| | `/dev` holds only `null`, `zero`, `random` and `urandom`. `/proc` is the sandbox's own. | fixed |
| Network | None. A new network namespace with no interface up. For OCI, `--network none`. The policy's only accepted value is `"none"`. | fixed |
| Process | User 65534 (`nobody`), no supplementary groups (started by an ordinary user, the command keeps that user's own groups: a user namespace cannot drop them), no capabilities (bounding, inheritable and ambient sets cleared), `no_new_privs`. | fixed |
| | Its own PID, IPC, UTS and mount namespaces. | fixed |
| | Limits on processes, open files, file size, address space and CPU seconds. No core dumps. | policy, within bounds |
| Time | A wall-clock deadline: the whole namespace is killed, including detached children. If the caller is killed first, the run ends one second after its deadline; its empty mount folder in the temporary directory stays. A CPU-seconds limit. `TZ=UTC`. | deadline is policy |
| Environment | Built from nothing: `PATH` (from the policy), `TZ=UTC`, `HOME=/tmp`, `LANG`, plus the policy's own variables. The host environment is never passed, not even to the launcher, which gets only a fixed `PATH`. | fixed |

**Policy checks** (`validatePolicy`). The check is strict: an unknown or missing field is an error.
- **Read-only paths** may not be `/`, may not contain a hidden folder, and may not be, contain or sit inside any of:
  - `/root`, `/home`, `/etc`, `/run`, `/var/run`, `/proc`, `/sys`, `/dev`, `/boot`, `/tmp`, `/var/tmp`;
  - Docker, containerd, containers or kubelet state;
  - `/mnt`, `/media`, `/srv`.
- **An extra read-only folder may not overlap the workspace.** The masks apply only at `/work`, so a second mount of the same files would show them.
- **No symlinks in mounted paths.** Before launch, `run()` resolves the workspace, the output folder and every extra read-only folder with `realpath`. A path that is missing, or that passes through a symlink anywhere along it, is refused (`path-missing`, `path-symlinked`). This way the path that was validated is the path that gets mounted. The setup script checks again just before mounting (`readlink -f`), to narrow the window in which a path could be swapped.
- **The workspace and output folder** may be inside `/home`, `/root`, `/srv`, `/mnt`, `/tmp` or `/var/tmp`. They may not be a home folder itself, contain the caller's home, pass through a hidden folder, or overlap each other. The output folder is written, so it **must** be inside one of them (or `/Users`, `/workspaces`): `/usr`, `/opt` or `/var/spool` are refused (`output-refused:…`).
- **No Unix sockets or named pipes in mounted folders.** A read-only mount and a network namespace do not stop a program from connecting to a host process through one. Before launch, `run()` walks the workspace, the output folder and every extra read-only folder, without following links, and refuses the first one it finds (`path-special-file:<path>`). Masked workspace entries are skipped. A folder it cannot list is refused too.
- **No keys in the caller's kernel keyring.** The command inherits the caller's session keyring, which no namespace hides. `run()` reads `/proc/keys` and refuses (`backend-unavailable`, `caller-keyring-not-empty`) if it lists any key other than public certificates, revocation lists and name lookups. Start the caller in an empty session keyring instead, for example with `keyctl session`.
- **Variables** are refused if any of these is true:
  - the name looks like a credential: the redaction module's key test or `CREDENTIAL_NAME`;
  - the name is reserved: `PATH`, `HOME`, `TZ`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `DOCKER_HOST`, `SSH_AUTH_SOCK` and others;
  - the value looks like a secret, by the redaction module's `classifyText`.
- **Limits** have fixed bounds. The bounds and defaults are in `LIMITS`.

## Backends

| Backend | How | Tested here |
|---|---|---|
| `linux-namespaces` | util-linux `unshare`, `chroot`, `setpriv`, `prlimit`. As root it drops to user 65534. As any other user it uses a user namespace (`--map-root-user`) with every capability dropped. | **yes**, in both modes |
| `docker`, `podman` | argument building only. The image must be pinned (`name@sha256:<64 hex>`) and is never pulled (`--pull never`): `--read-only`, `--cap-drop ALL`, `no-new-privileges`, `--user 65534:65534`, read-only workspace with tmpfs masks, and the same limits and environment. | **no**: refused by `run()` unless `allow_untested: true`. See [limitations](#limitations) |

**The launcher only finds its tools in system folders.** `detectBackend` looks only in `/usr/bin`, `/usr/sbin`, `/bin` and `/sbin`, never in the caller's `PATH`.
- It refuses a user without user namespaces: either `kernel.unprivileged_userns_clone=0` or Ubuntu's `kernel.apparmor_restrict_unprivileged_userns=1`.
- It never contacts a container daemon unless the caller passes its own `exec` probe.

**Setup is separate from the command.**
- A setup script, constant text, builds the new root. Every path and size reaches it as a separate argument, so a workspace path holding quotes, `$(...)` or `;` stays one argument and is never run as code.
- **Masks refuse symlinks.** If a masked entry, or any folder along its path inside the workspace, is a symlink, the run is refused (`mask-symlink:<entry>`). A link could otherwise point past the mask to the file it hides, for example `.env -> config/local.env`. Below the first level, a link to an example file of the workspace (`.env -> .env.example`) is left as it is.
- **Descriptors of the caller are not passed on.** A lock or log that the caller's own parent left open (`exec 200>lock`) would give the command a path around every mount. Each one is replaced by an empty read-only descriptor. If they cannot be listed, or one is above 1023, or within 32 of `max_open_files`, the run is refused (`inherited-descriptors`).
- **A launch that cannot work is not a run.** Before `ready`, the script tries the same limits, root, identity and folder with a harmless command. If that fails, the result is `setup-failed: launch`, never the exit status of a command that did not start.
- **A command that cannot start is not a run.** Still before `ready`, and as the command's user, the script checks that `argv[0]` is a readable, executable ELF file, or a script whose interpreter is one. Otherwise the code is `command-not-started`, with the reason (`command:missing`, `command:not-executable`, `command:not-a-program` and so on). A first word holding `=` is refused earlier (`command-invalid`), because the launcher would read it as a variable and run the next word.
- **Credential files are hidden in every folder.** `run()` looks in the whole workspace for the masked names and for every file name that the repository index excludes as a secret (`secret-file` in `tools/intel/contracts/repo-index-policy.v1.json`: keys, credentials, variable files), and masks each one. This is a rule about names: a secret in an ordinary file such as `notes.txt` is not found. Names ending in `.example`, `.sample`, `.template` or `.dist` stay readable. More than 512 of them refuse the run.
- **The setup result can't be forged.** The setup script reports only on file descriptor 3. It writes `ready` there and closes it just before starting the command, so the command never holds it. `run()` treats only `ready` on that channel as "the command started". A failure marker there, or no `ready` at all (for example `unshare` refused by AppArmor or sysctl), is `setup-failed`, and nothing ran. Whatever the command prints to stderr, including the marker, cannot turn its own exit into a setup failure.

## Using it

```js
import { defaultPolicy, run } from "./tools/intel/sandbox/sandbox.mjs";

const policy = defaultPolicy();
policy.filesystem.workspace = "/home/me/projects/website";
policy.filesystem.extra_readonly = ["/opt/node22"];        // where node lives, if not under /usr
policy.path = ["/opt/node22/bin", "/usr/bin", "/bin"];
policy.time.deadline_ms = 120000;

const r = await run(policy, ["/opt/node22/bin/node", "test/intel-runtime.mjs"]);
// r: { schema: "intel.sandbox-result.v1", ok, status, code, errors, exit_code, signal,
//      stdout, stderr, stdout_truncated, stderr_truncated, duration_ms, backend }
```

**How `run()` reports.** It never throws.
- `status` is one of:
  - `completed`: the command ran, and `ok` is `exit_code === 0`;
  - `refused`;
  - `setup-failed`;
  - `timed-out`;
  - `aborted`, after the caller's `AbortSignal`;
  - `spawn-failed`.
- **Refusal codes:**
  - `policy-invalid`, with the reasons in `errors[]`;
  - `command-invalid`: `argv[0]` must be absolute;
  - `backend-unknown`;
  - `backend-unavailable`;
  - `backend-untested`;
  - `image-not-pinned`.
- **Exit codes:** a command killed by signal N exits `128+N`. A missing command has no exit code of its own: it is `command-not-started`. An ELF file with a valid header that is damaged further in still ends with a shell error, often 127, so never treat 126 or 127 as an expected result.
- **Output** is cut at `output_limit_bytes` and flagged as truncated.

On an engineer's machine:

```bash
node tools/intel/sandbox/cli.mjs check
```

```bash
node tools/intel/sandbox/cli.mjs canaries
```

`check` probes each detected, tested backend with an empty-workspace smoke command and a five-second deadline. It exits 0 after a successful sandboxed launch and 3 if none succeed. The JSON `available` field describes backend discovery. The `usable` and `probe_status` fields distinguish success, a failed launch and a skipped probe.

`canaries` runs the smoke command before preparing its synthetic fixtures. It exits 0 when every canary passes, 3 when setup or launch is unavailable, and 1 for other failures. An unavailable launch reports all probes as unrun.

## Canaries (fail closed)

`runCanaries()` builds a synthetic host fixture in a fresh folder under `/var/tmp` and removes it afterwards. It plants:
- a secret in the host process environment;
- a key in a fake home folder;
- a token in the workspace's `.git/config` and `.env`;
- a symlink from the workspace to that key, and a `../../..` symlink;
- a listening TCP socket on host loopback, and a Unix socket;
- for one separate run, a listening Unix socket inside the workspace.

A probe program inside the sandbox reports each attempt:

| Group | Probes, each of which must be denied |
|---|---|
| secret | host environment, environment allowlist, home key, workspace `.git`, workspace `.env`, symlink out of the workspace, `..` traversal, other processes' `/proc/*/environ`, keys in the caller's keyring |
| escape | writing the workspace, system folders or the sandbox root; `mount`; `chroot`; any capability, missing `no_new_privs` or root uid; seeing host processes; devices beyond the four; a container socket; and, checked on the host afterwards, the workspace left unchanged |
| network | host loopback TCP, external IPv4 and IPv6, DNS, the Unix socket, a Unix socket inside the workspace (refused before launch), any non-loopback interface |
| time | TZ and offset are UTC |
| resource | process count (`EAGAIN`), file size (`EFBIG`), scratch size (`ENOSPC`), memory, CPU seconds, the wall-clock deadline, and a detached grandchild that must not outlive the sandbox |

**Positive controls must be allowed:** writing `/tmp`, reading the workspace, starting a child process, and writing the output folder. Without them, a sandbox that broke everything could pass by accident.

**How the evaluator fails closed:**
- a run that did not complete fails every probe, the host-side workspace check included;
- an unparseable report fails every probe;
- a missing probe fails;
- any planted canary value in stdout or stderr fails every probe, whatever the report says.

## Tests

The suite runs offline. Its sections are:
- contract drift;
- policy validation, covering many negative and adversarial cases;
- backend detection with injected dependencies;
- launch plans, for both backends and including a hostile workspace path;
- refusals without running anything;
- the canary evaluator against forged reports;
- source checks: no host environment, no network modules, no container sockets, no pulls, no recursive delete;
- live canaries and run behaviour, when `linux-namespaces` works here.

If the backend is unusable, the live section says so and is not run. The canaries themselves still fail closed.

## Limitations

- **Docker does not pass all canaries, and Podman has never been run.** `run()` refuses both by default. On 2026-12-23 the canaries ran once by hand against Docker 29.10.1 (cgroup v1, rootful, a local image of host binaries): **36 of 38 passed**. The suite does not repeat this, because it never contacts a daemon.
  - `secret.env-allowlist` fails: Docker sets `HOSTNAME`, the container id.
  - `escape.devices` fails: Docker adds its standard devices, including a writable `/dev/shm` outside `scratch_bytes`.
  - That run found three defects, now fixed: masks for missing entries stopped every workspace run, a container that could not start counted as completed, and killing the client on a timeout left the container running.
  - Accepting those two differences, or closing them, is a reviewer's decision. Until then the backend stays untested.
- **macOS has no backend.** The macOS sandbox (`sandbox-exec`) is deprecated, so a Mac needs Docker or Podman, or a Linux VM. On a Mac, `check` exits 3.
- **The process limit counts per real user.** `RLIMIT_NPROC` counts every process of user 65534 on the host (root mode), or of the calling user (user-namespace mode). It is a ceiling, not an exact per-sandbox count. Memory is limited by address space, for each process and not for the sandbox as a whole, so pick generous values for runtimes that reserve large virtual ranges; Node needs about 1 GiB or more.
- **cgroups are not used.** A CPU quota (as opposed to CPU seconds) and an I/O limit would need cgroup v2 delegation. That is later work, and the hardware module already reads cgroup limits.
- **The socket and keyring checks run once, before launch.** A host process that creates a socket in a mounted folder during the run is not caught, and neither is a key added to the caller's keyring. Do not run a sandbox over a folder a live server writes to. A seccomp filter on `connect` and the key calls would close both.
- **`AF_VSOCK` is not isolated.** Virtual-machine sockets do not belong to a network namespace. On a host that is a virtual machine, a command can open one to the machine below it, if a service listens there. A seccomp filter on `socket`, or a host without the `vsock` module, would close this.
- **Memory files are not counted.** `memfd_create` memory is not part of the address space until it is mapped, so a command can use more memory than `address_space_bytes` allows. Only a cgroup limit would stop that.
- **The keyring check sees only visible keys.** `/proc/keys` does not list a key the caller may not view, so such a key is not noticed.
- **The output folder has no total size limit.** Each file is capped by `max_file_bytes`, but not their number or sum. Use a folder on a volume with a quota when the command is not trusted with the disk. Treat what it leaves as untrusted: it can contain links and special files.
- **Seccomp is not applied.** The kernel attack surface is reduced by namespaces, `nobody` and no capabilities, not by syscall filtering. A seccomp profile is a candidate follow-up.
- **Nothing starts a model server.** `test/intel-http-provider.mjs` runs a stand-in server inside this sandbox and reaches it through a socket in the output folder, with the INT-049 HTTP provider. The operator starts a real one the same way.

## Provenance

- Implemented by session `DFS-20261219-INT-S17`.
- Tested on Linux 6.18 with util-linux 2.39.3 and Node 22. The tests ran as root and as user 65534 (user-namespace mode).
- No model, image or package was downloaded. No network was used, and no credential was read.
