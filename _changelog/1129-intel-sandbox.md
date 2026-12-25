## Unreleased — Internal intelligence: isolated local execution environments (#1129)

- `tools/intel/sandbox/sandbox.mjs` runs one untrusted local command with default-deny restrictions:
  - **Filesystem:** a new read-only root with system folders read-only, the workspace read-only with credential files masked, a size-limited `/tmp`, and one optional output folder.
  - **Network:** none.
  - **Process:** user 65534, no capabilities, `no_new_privs`, its own namespaces, and process, file, memory and CPU limits.
  - **Time:** a wall-clock deadline that kills the whole namespace, and `TZ=UTC`.
  - **Environment:** built from nothing, so the host environment is never passed.
- It fails closed. An invalid policy, a mounted path that is missing or goes through a symlink, a symlinked mask entry, an unknown, unavailable or untested backend, an unpinned image, or a setup failure refuses the run. Setup reports on a private file descriptor that the command never holds, so the command cannot forge a setup failure.
- The `linux-namespaces` backend uses util-linux `unshare`, `chroot`, `setpriv` and `prlimit`, as root or through user namespaces. The Docker and Podman backends build arguments only (pinned image, `--pull never`, `--network none`). They are refused unless explicitly allowed, because they are untested.
- `tools/intel/sandbox/canaries.mjs` checks escape, network, secret and resource canaries against a synthetic host fixture. Missing probes, leaked canary values, broken positive controls and runs that did not complete all fail.
- `tools/intel/sandbox/cli.mjs check|canaries` checks an engineer's machine.
- Contract `tools/intel/contracts/sandbox.v1.json` and doc `docs/intel/sandbox.md`.
- Tests are in `test/intel-sandbox.mjs` (267 checks, offline). They passed as root and as an unprivileged user.
- The canary fixture no longer crashes when a client resets its connection.
- Two leaks found in review are closed. A mounted folder that holds a Unix socket or named pipe is refused, and so is a caller whose kernel keyring holds a key. Both let a sandboxed program reach the host. The output folder must sit inside a project root. Two canaries were added, and the workspace check no longer passes when nothing ran. An extra read-only folder may no longer overlap the workspace, which would have shown its masked files.
- The canaries were run by hand against a real Docker daemon for the first time: 36 of 38 pass, so Docker stays refused by default. Three defects it exposed are fixed: masks for missing files, a failed start counted as completed, and containers left running after a timeout.
- A file the caller's own parent left open can no longer be read or written from inside the sandbox.
- A command that could not be started is reported as `setup-failed`, not as a completed run, and a run ends at its deadline also when its caller was killed.
- The command is checked inside the sandbox before it runs, so a missing or unusable program is `command-not-started`. Credential files in subfolders are hidden too.
