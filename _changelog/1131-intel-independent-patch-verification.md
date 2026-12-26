## Unreleased — Internal intelligence independent patch verification (#1131)

- Reviews synthetic patches against pinned Git sources and verifier-owned expectations in separate sandbox workspaces.
- The deferred suite checks seeded bad patches, protected paths, self-review refusal, and the fail-closed sandbox path.
- Changing the case of a name no longer lets a submitter verify their own patch.
- The host can lend the sandbox a toolchain folder, so patches are now verified with Node wherever it is installed. A program that is missing is reported as such, and a request refused before any launch names no engine.
