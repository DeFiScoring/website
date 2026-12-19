## Unreleased — Internal intelligence: trusted artifact collector with digest verification (#1079)

- `tools/intel/lib/collector.mjs` downloads one CI artifact and checks it. It:
  - reads only listed workflows, refusing others before any request;
  - binds the artifact to its run, commit, name and attempt;
  - refuses stale and expired artifacts;
  - compares the bytes with the listed SHA-256 digest;
  - bounds the download;
  - sends the token only to the API, never across the storage redirect;
  - checks the zip for traversal, symlinks, duplicates, encryption, bombs, and size, CRC and header lies.

  Artifact content is never executed. Trust and provenance come from the API, never from the artifact. A fork or pull-request artifact is accepted only as `untrusted`.
- `tools/intel/contracts/collector-upload.v1.json` is the versioned contract (`intel.collector-upload/1.0.0`, provisional until INT-007 and INT-018). It covers the upload envelope, the HMAC signature, the limits and the refusal codes. A collector workflow context check and a workflow lint are included; `docs/intel/collector.md` documents everything, and `docs/intel/collector.workflow.example.yml` is an example workflow that is not active.
- `test/intel-collector.mjs` runs 116 offline checks. Internal only: no workflow, secret, required check or production file changes.
