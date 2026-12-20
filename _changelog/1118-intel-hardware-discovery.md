## Unreleased — Internal intelligence: local hardware and memory discovery (#1118)

- `tools/intel/runtime/hardware.mjs` builds a hardware profile from an allowlist of probe fields, and computes conservative memory budgets per backend: CPU, Apple Metal (unified memory) and NVIDIA CUDA.
- Unknown platforms, architectures or memory figures are refused, with every budget at 0.
- `tools/intel/runtime/hardware-node.mjs` reads only `node:os` and the cgroup v2 memory limit. It runs no command and never asks for the host name, user, network interfaces, serials or UUIDs. Model names are normalised and withheld when they look identifying.
- Contract `tools/intel/contracts/hardware.v1.json` and doc `docs/intel/hardware.md`. There are 12 synthetic profiles, and the tests are in `test/intel-hardware.mjs` (86 checks, offline).
