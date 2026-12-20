---
title: "Intelligence: local hardware and memory discovery (INT-050)"
issue: 1118
status: provisional
---

# Local hardware and memory discovery (INT-050, #1118)

This is part of the **internal engineering intelligence system**. It works out how much memory a local model may use on an engineer's machine, without collecting anything that identifies the person or the machine. No model is run.

| Piece | Path |
|---|---|
| Profile and budget (pure) | `tools/intel/runtime/hardware.mjs` |
| Collector (operator's machine) | `tools/intel/runtime/hardware-node.mjs` |
| Contract (`intel.hardware.v1`) | `tools/intel/contracts/hardware.v1.json` |
| Synthetic profiles | `test/fixtures/intel-hardware/*.json` |
| Tests | `test/intel-hardware.mjs` |

## Interface

```js
import { discover, placeModel } from "./tools/intel/runtime/hardware.mjs";
import { collectProbe } from "./tools/intel/runtime/hardware-node.mjs";
const { profile, budget } = discover(collectProbe());
placeModel(budget, { bytes: weightsBytes + kvBytesPerToken * contextTokens, backends: ["metal", "cpu"] });
// → { backend, device, max_model_bytes, threads } or null
```

To see this machine's profile and budget:

```bash
node tools/intel/runtime/hardware-node.mjs [--gpu-report <file>]
```

It exits 0 when the budget is ok, 3 when it is refused and 2 on a usage error.

### What is read

`collectProbe()` reads:
- from `node:os`: `platform()`, `arch()`, `release()`, the model names and count from `cpus()`, `totalmem()` and `freemem()`;
- on Linux, also the cgroup v2 limit in `/sys/fs/cgroup/memory.max`.

It runs no command. For an NVIDIA GPU, the operator runs this command and passes its output file:

```bash
nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader,nounits
```

A report of any other shape is rejected, and the machine is treated as CPU only. That includes an extra UUID column, units in the values or free memory above total.

### What is never collected

- host name or user name;
- network interfaces, MAC addresses or IP addresses;
- serial numbers, or platform or GPU UUIDs;
- PCI bus ids;
- file paths;
- environment variables.

The profile is built from an allowlist (`PROBE_FIELDS` in, `PROFILE_FIELDS` out), so an extra probe field is never read. CPU and GPU model names are reduced as follows:
- `(R)`, `(TM)`, `CPU`, `Processor` and the `@ x GHz` clock suffix are removed.
- Only a short character set is kept.
- Serial-like tokens are dropped, meaning long tokens that mix many digits and letters.
- The name is kept only if it starts with a known vendor (Apple, Intel, AMD, NVIDIA, Ampere, Qualcomm, Neoverse, Cortex, ARM, Tesla, Quadro).
- A name containing `@` (other than the clock suffix) or a path separator is withheld entirely, and `cpu-model-withheld` is recorded.
- The OS release is reduced to its major number.

The collector source is checked to contain none of `hostname`, `userInfo`, `networkInterfaces`, `child_process`, `exec`, `spawn`, `homedir`, `process.env` or `fetch(`.

## Budget policy

All constants are in `POLICY` and in the contract.

| Backend | Rule |
|---|---|
| `cpu` | `(min(available − 2 GiB, total − max(4 GiB, 25% of total))) × 0.85`. A cgroup limit below physical memory replaces the total. |
| `metal` (darwin/arm64 only) | `min(cpu, 60% of total × 0.85)`. The 60% is the share of unified memory assumed usable by the GPU. |
| `cuda` (per device) | `min(free VRAM, total − max(1 GiB, 10% of total)) × 0.85` |
| any | A backend below 1 GiB is not offered. Threads are `max(1, cores − 2)`. |

`placeModel` takes the size of the weights plus the KV cache at the wanted context, and picks the largest budget that fits among the backends the model supports.

### Synthetic profiles (actual results)

| Profile | Result |
|---|---|
| Apple M2 Pro, 32 GiB, 20 GiB available | cpu and metal 15.3 GiB, 10 threads |
| Apple M1, 16 GiB, 10 GiB available | cpu and metal 6.8 GiB. When idle, metal is capped at 8.16 GiB, below cpu. |
| Apple M1, 8 GiB, 3 GiB available | **refused** (`memory-below-minimum`) |
| Linux x64, 64 GiB, CPU only | cpu 40.8 GiB |
| Linux x64 with an RTX 4090 (24 564 MiB, 23 000 MiB free) | cuda ≈ 18.4 GiB, cpu 81.6 GiB |
| Linux container, 64 GiB host, 8 GiB cgroup | cpu 3.4 GiB, from the limit and not from the host |
| Linux arm64 | cpu only |

Unknown hardware fails conservatively: status `refused`, every budget 0, threads 0. That covers:
- an unknown platform (Windows, for now) or architecture (riscv64);
- missing, non-integer, negative or over-large memory figures;
- available memory above total;
- no CPUs;
- a getter in the probe;
- a profile without the schema.

## Failure modes

| Failure | Behaviour |
|---|---|
| macOS `freemem()` counts only free pages | The budget is low, never high. Run it again when the machine is idle. |
| A container hides the host's memory | The cgroup v2 limit is used. A cgroup v1 limit is not read, so on cgroup v1 the host figure is used: a known gap. |
| GPU report missing or malformed | CPU only, with the cause in `unknowns`. |
| A busy GPU | Its free VRAM decides the budget; below 1 GiB it is not offered. |
| Memory changes after discovery | The budget is a snapshot. Callers rediscover before loading a model. |

## Tests

```bash
node test/intel-hardware.mjs
```

This gives 86/86 locally, offline. It covers:
- the 12 synthetic profiles;
- adversarial cases: identifiers injected into the probe and into model strings, getters and malformed GPU reports;
- invariants over every fixture;
- a live run on this machine, which must contain neither its host name nor its user name. The live run on the CI container gave linux/x64, 4 cores, status ok and a cpu budget of 10.0 GiB.

The suite is registered as `deferred` in `test/manifest.json`, and the runner line is requested on #200.

## Limitations

- Not yet covered: Windows, AMD/ROCm, Intel GPUs and cgroup v1 limits. Each is refused or CPU only.
- The Metal share (60%) is a conservative assumption. It has not been measured on these machines.
- The budgets do not account for other processes starting later.
- No model has been loaded against these budgets. INT-054 (#1122) is where measured fits belong.
