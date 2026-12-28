## Unreleased — Internal intelligence: local hardware and memory discovery (#1118)

- `tools/intel/runtime/hardware.mjs` builds a hardware profile from an allowlist of probe fields, and computes conservative memory budgets per backend: CPU, Apple Metal (unified memory) and NVIDIA CUDA.
- Unknown platforms, architectures or memory figures are refused, with every budget at 0.
- Linux budgets use the process memory limit and available memory when reported by Node. An invalid row rejects the entire NVIDIA report so it cannot shift the device indices used for placement.
- The collector runs no command and never asks for the host name, user, network interfaces, serials or UUIDs. Model names containing addresses or paths are withheld.
- Contract `tools/intel/contracts/hardware.v1.json` and doc `docs/intel/hardware.md`. The offline checks are in `test/intel-hardware.mjs`.
- A container memory limit that is present but unreadable now refuses the budget. It used to fall back to the memory of the host.
- A memory limit set on a parent control group is found. Before, such a container was given a budget from the memory of the whole host.
