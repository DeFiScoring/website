// INT-050 (#1118): local hardware and memory discovery.
//
// Positive: synthetic Apple Silicon and Linux profiles (CPU, NVIDIA, arm64,
// container limit) give the budgets the policy formula predicts, computed
// here by hand from the documented constants.
// Negative: unknown platform, architecture or memory fails closed with every
// budget at 0; malformed GPU reports are ignored; budgets never exceed what
// is available.
// Privacy (adversarial): host name, user name, MAC and IP addresses, serials,
// platform and GPU UUIDs injected into probes and model strings never reach
// the profile or budget; the collector source never asks for them; a live
// run on this machine contains neither its host name nor its user name.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { mock } from "node:test";
import * as H from "../tools/intel/runtime/hardware.mjs";
import { cgroupMemory, collectProbe } from "../tools/intel/runtime/hardware-node.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ""}`);
}
const G = 1024 ** 3, M = 1024 ** 2;
const fxDir = path.join(root, "test/fixtures/intel-hardware");
const fx = Object.fromEntries(fs.readdirSync(fxDir).filter((f) => f.endsWith(".json")).map((f) => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(fxDir, f), "utf8"))]));
const run = (name) => H.discover(fx[name].probe);
const P = H.POLICY;
const cpuBudget = (total, avail) => Math.floor(Math.max(0, Math.min(Math.min(avail, total) - P.headroom_bytes, total - Math.max(P.os_reserve_min_bytes, Math.floor(total * P.os_reserve_fraction)))) * P.safety_factor);
const budgetOf = (b, backend, device = null) => (b.budgets.find((x) => x.backend === backend && x.device === device) || {}).max_model_bytes;

// ---------------------------------------------------------------- contract drift
const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/hardware.v1.json"), "utf8"));
check("contract: schemas", contract.schema === "intel.hardware.v1" && contract.profile_schema === H.PROFILE_SCHEMA && contract.budget_schema === H.BUDGET_SCHEMA);
check("contract: policy constants match the module", JSON.stringify(contract.policy) === JSON.stringify(H.POLICY));
check("contract: allowlists match the module", JSON.stringify([contract.probe_fields, contract.profile_fields]) === JSON.stringify([H.PROBE_FIELDS, H.PROFILE_FIELDS]));
check("contract: platforms, arches, backends, families, vendors", JSON.stringify([contract.platforms, contract.arches, contract.backends, contract.cpu_families, contract.model_name_vendors]) === JSON.stringify([H.PLATFORMS, H.ARCHES, H.BACKENDS, H.CPU_FAMILIES, H.MODEL_VENDORS]));
check("contract: refusal and unknown codes match", JSON.stringify([contract.refusal_reasons, contract.unknown_codes]) === JSON.stringify([H.REFUSAL_REASONS, H.UNKNOWN_CODES]));
check("contract: GPU report command matches", contract.gpu_report.command_run_by_operator === H.NVIDIA_QUERY);
{
  const src = fs.readFileSync(path.join(root, "tools/intel/runtime/hardware.mjs"), "utf8");
  const reasons = new Set([...src.matchAll(/(?:reasons\.push|refused\(\[)\("?([a-z-]+)"/g)].map((m) => m[1]).concat([...src.matchAll(/reasons\.push\("([a-z-]+)"\)/g)].map((m) => m[1])));
  const usedUnknown = new Set([...src.matchAll(/unknowns\.push\("([a-z-]+)"\)/g)].map((m) => m[1]).concat([...src.matchAll(/error: "([a-z-]+)"/g)].map((m) => m[1])));
  check("contract: every unknown code the module emits is declared", [...usedUnknown].every((c) => H.UNKNOWN_CODES.includes(c)), [...usedUnknown]);
  check("contract: every declared unknown code is emitted somewhere", H.UNKNOWN_CODES.every((c) => usedUnknown.has(c)), H.UNKNOWN_CODES.filter((c) => !usedUnknown.has(c)));
  check("contract: every declared refusal reason appears in the module", H.REFUSAL_REASONS.every((r) => src.includes(`"${r}"`)));
  check("module: pure (no imports)", !/^\s*import\s/m.test(src));
}

// ---------------------------------------------------------------- Apple Silicon
{
  const { profile, budget } = run("apple-m2-pro-32g");
  check("apple m2 pro: family apple-silicon, unified, metal and cpu backends", profile.cpu.family === "apple-silicon" && profile.memory.unified && JSON.stringify(profile.backends) === '["cpu","metal"]', profile);
  check("apple m2 pro: model name kept, logical cores counted", profile.cpu.model === "Apple M2 Pro" && profile.cpu.logical_cores === 12 && profile.os_major === 23);
  const cpu = cpuBudget(32 * G, 20 * G);
  check("apple m2 pro: cpu budget = (min(20-2, 32-8) GiB) x 0.85", budgetOf(budget, "cpu") === cpu && cpu === Math.floor(18 * G * 0.85), [budgetOf(budget, "cpu"), cpu]);
  check("apple m2 pro: metal budget capped by available RAM, not by 60% of total", budgetOf(budget, "metal") === Math.min(cpu, Math.floor(32 * G * 0.6 * 0.85)));
  check("apple m2 pro: threads = cores - 2", budget.threads === 10 && budget.status === "ok");
  check("apple m2 pro: the apple GPU entry has no invented VRAM figure", profile.gpus.length === 1 && profile.gpus[0].vendor === "apple" && profile.gpus[0].vram_total_bytes === null);
}
{
  const { budget } = run("apple-m1-16g");
  check("apple m1 16 GiB: cpu 8 GiB x 0.85, metal the same", budgetOf(budget, "cpu") === Math.floor(8 * G * 0.85) && budgetOf(budget, "metal") === Math.floor(8 * G * 0.85), budget);
  const half = H.discover({ ...fx["apple-m1-16g"].probe, available_memory_bytes: 16 * G });
  check("apple m1 16 GiB idle: metal capped at 60% of total x 0.85 (below cpu)", budgetOf(half.budget, "metal") === Math.floor(16 * G * 0.6 * 0.85) && budgetOf(half.budget, "metal") < budgetOf(half.budget, "cpu"), half.budget);
}
{
  const { budget } = run("apple-m1-8g-busy");
  check("apple m1 8 GiB with 3 GiB free: refused, below the minimum, budgets 0", budget.status === "refused" && budget.reasons.includes("memory-below-minimum") && budget.max_model_bytes === 0 && budget.budgets.length === 0, budget);
}

// ---------------------------------------------------------------- Linux
{
  const { profile, budget } = run("linux-x64-cpu-64g");
  check("linux cpu: x86-64, cpu backend only", profile.cpu.family === "x86-64" && JSON.stringify(profile.backends) === '["cpu"]' && profile.gpus.length === 0);
  check("linux cpu: budget = min(60-2, 64-16) GiB x 0.85 = 40.8 GiB", budgetOf(budget, "cpu") === Math.floor(48 * G * 0.85), budget);
  check("linux cpu: model name normalised", profile.cpu.model === "AMD Ryzen 9 7950X3D 16-Core");
}
{
  const { profile, budget } = run("linux-x64-rtx4090");
  check("linux nvidia: cuda backend and one GPU", JSON.stringify(profile.backends) === '["cpu","cuda"]' && profile.gpus.length === 1 && profile.gpus[0].model === "NVIDIA GeForce RTX 4090");
  const total = 24564 * M, free = 23000 * M;
  const want = Math.floor(Math.max(0, Math.min(free, total - Math.max(G, Math.floor(total * 0.1)))) * 0.85);
  check("linux nvidia: cuda budget = min(free, total - 10%) x 0.85", budgetOf(budget, "cuda", 0) === want, [budgetOf(budget, "cuda", 0), want]);
  check("linux nvidia: cuda budget below free VRAM", budgetOf(budget, "cuda", 0) < free);
  const place = H.placeModel(budget, { bytes: 16 * G, backends: ["cuda", "cpu"] });
  check("place: a 16 GiB model goes to the largest fitting budget (cpu here)", place && place.backend === "cpu", place);
  const place2 = H.placeModel(budget, { bytes: 16 * G, backends: ["cuda"] });
  check("place: restricted to cuda it fits the 4090", place2 && place2.backend === "cuda" && place2.device === 0, place2);
  check("place: 20 GiB does not fit cuda", H.placeModel(budget, { bytes: 20 * G, backends: ["cuda"] }) === null);
  check("place: invalid sizes and refused budgets place nothing", H.placeModel(budget, { bytes: 0, backends: ["cpu"] }) === null && H.placeModel(run("unknown-riscv").budget, { bytes: 1, backends: ["cpu"] }) === null);
}
{
  const { profile, budget } = run("linux-container-cgroup");
  check("container: the cgroup limit lowers total memory", profile.memory.total_bytes === 8 * G && profile.memory.limit_source === "cgroup");
  check("container: budget = min(8-2, 8-4) GiB x 0.85, not from host memory", budgetOf(budget, "cpu") === Math.floor(4 * G * 0.85), budget);
  const bigger = H.discover({ ...fx["linux-container-cgroup"].probe, cgroup_memory_limit_bytes: 128 * G });
  check("container: a limit above physical memory is ignored", bigger.profile.memory.total_bytes === 64 * G && bigger.profile.memory.limit_source === "os");
  const junk = H.discover({ ...fx["linux-container-cgroup"].probe, cgroup_memory_limit_bytes: -1 });
  check("container: an invalid limit is noted and refuses the budget, because the real limit may be lower than the host", junk.profile.unknowns.includes("cgroup-limit-invalid") && junk.profile.memory.total_bytes === 64 * G
    && ["8589934592", 0, -1, NaN, Infinity, "max", {}].every((limit) => { const { budget: b } = H.discover({ ...fx["linux-container-cgroup"].probe, cgroup_memory_limit_bytes: limit }); return b.status === "refused" && b.reasons.includes("memory-limit-unknown") && b.max_model_bytes === 0; }));
  const v1 = H.discover({ ...fx["linux-container-cgroup"].probe, cgroup_memory_limit_bytes: 9223372036854771712 });
  check("container: the cgroup v1 number for no limit does not bind", v1.budget.status === "ok" && v1.profile.memory.limit_source === "os" && v1.profile.unknowns.length === 0);
}
{
  mock.method(os, "platform", () => "linux");
  mock.method(os, "arch", () => "x64");
  mock.method(os, "cpus", () => fx["linux-container-cgroup"].probe.cpus);
  mock.method(os, "totalmem", () => 64 * G);
  const hostFree = mock.method(os, "freemem", () => 50 * G);
  mock.method(process, "constrainedMemory", () => 8 * G);
  const processFree = mock.method(process, "availableMemory", () => 4 * G);
  try {
    const noGroups = { read: () => null };
    const busy = H.discover(collectProbe(noGroups));
    check("collector: container budget uses remaining process memory", busy.profile.memory.total_bytes === 8 * G
      && busy.profile.memory.available_bytes === 4 * G
      && budgetOf(busy.budget, "cpu") === Math.floor(2 * G * 0.85), busy.profile.memory);
    processFree.mock.mockImplementation(() => 0);
    const full = H.discover(collectProbe(noGroups));
    check("collector: no process memory means refusal even with free host RAM", full.profile.memory.available_bytes === 0
      && full.budget.status === "refused" && full.budget.max_model_bytes === 0, full.budget);
    processFree.mock.mockImplementation(() => 4 * G);
    hostFree.mock.mockImplementation(() => 3 * G);
    const busyHost = H.discover(collectProbe(noGroups));
    check("collector: lower host memory still constrains the budget", busyHost.profile.memory.available_bytes === 3 * G
      && busyHost.budget.status === "refused", busyHost.profile.memory);
    // Node reads the limit of the process's own control group only. The files below
    // are those of a container whose processes sit in a sub-group with no limit.
    hostFree.mock.mockImplementation(() => 50 * G);
    processFree.mock.mockImplementation(() => 50 * G);
    process.constrainedMemory.mock.mockImplementation(() => 2 ** 64);
    const files = (o) => ({ read: (p) => o[p] ?? null });
    const v2 = files({ "/proc/self/cgroup": "0::/app/worker", "/sys/fs/cgroup/app/worker/memory.max": "max", "/sys/fs/cgroup/app/worker/memory.current": String(G),
      "/sys/fs/cgroup/app/memory.max": String(12 * G), "/sys/fs/cgroup/app/memory.high": String(8 * G), "/sys/fs/cgroup/app/memory.current": String(3 * G) });
    const v1 = files({ "/proc/self/cgroup": "4:memory:/docker/abc/worker\n1:cpu:/", "/sys/fs/cgroup/memory/docker/abc/worker/memory.limit_in_bytes": "9223372036854771712", "/sys/fs/cgroup/memory/docker/abc/worker/memory.usage_in_bytes": String(G),
      "/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes": String(8 * G), "/sys/fs/cgroup/memory/docker/abc/memory.usage_in_bytes": String(3 * G) });
    // The host's path does not exist inside the container; the root of the mount carries the limit.
    const rooted = files({ "/proc/self/cgroup": "0::/system.slice/docker-abc.scope", "/sys/fs/cgroup/memory.max": String(8 * G), "/sys/fs/cgroup/memory.current": String(3 * G) });
    for (const [name, o] of [["cgroup v2", v2], ["cgroup v1", v1], ["a path from outside the container", rooted]]) {
      const { profile } = H.discover(collectProbe(o));
      check(`collector: a limit on a parent group binds (${name})`, profile.memory.total_bytes === 8 * G && profile.memory.available_bytes === 5 * G && profile.memory.limit_source === "cgroup", profile.memory);
    }
    const blind = H.discover(collectProbe(files({ "/proc/self/cgroup": "0::/", "/sys/fs/cgroup/memory.max": String(8 * G) })));
    check("collector: a limit whose use cannot be read gives no budget", blind.budget.status === "refused", blind);
    const garbled = cgroupMemory((p) => ({ "/proc/self/cgroup": "0::/", "/sys/fs/cgroup/memory.max": "1000", "/sys/fs/cgroup/memory.current": "n/a" })[p] ?? null);
    check("collector: a use that is no number leaves no headroom", garbled.limit === 1000 && garbled.available === 0, garbled);
    const otherGroup = cgroupMemory((p) => ({ "/proc/self/cgroup": "1:cpu:/a\n4:memory:/b", "/sys/fs/cgroup/memory/a/memory.limit_in_bytes": "10", "/sys/fs/cgroup/memory/b/memory.limit_in_bytes": "1000", "/sys/fs/cgroup/memory/b/memory.usage_in_bytes": "1" })[p] ?? null);
    check("collector: on cgroup v1 only the memory controller's group counts", otherGroup.limit === 1000 && otherGroup.available === 999, otherGroup);
    check("collector: a GPU report is passed on only when it is text", collectProbe({ gpuReportText: "a, 1" }).gpu_report?.text === "a, 1" && !("gpu_report" in collectProbe()));
    check("collector: no control group file, no limit", JSON.stringify(cgroupMemory(() => null)) === '{"limit":null,"available":null}');
    mock.method(os, "cpus", () => Array.from({ length: 64 }, () => ({ model: "Intel Xeon" })));
    mock.method(os, "availableParallelism", () => 4);
    const quota = H.discover(collectProbe(v2));
    check("collector: threads follow the CPUs this process may use, not the host's", quota.profile.cpu.logical_cores === 4 && quota.budget.threads === 2, quota.budget);
  } finally {
    mock.restoreAll();
  }
}
{
  const { profile, budget } = run("linux-arm64-cpu");
  check("linux arm64: family arm64, cpu only, no metal", profile.cpu.family === "arm64" && JSON.stringify(profile.backends) === '["cpu"]' && budget.status === "ok");
}

// ---------------------------------------------------------------- unknown hardware fails conservatively
for (const [name, reason] of [["unknown-riscv", "arch-unknown"], ["unknown-windows", "platform-unknown"], ["unknown-memory-missing", "memory-missing"], ["unknown-memory-inconsistent", "memory-inconsistent"]]) {
  const { budget } = run(name);
  check(`unknown: ${name} refused (${reason}) with every budget 0`, budget.status === "refused" && budget.reasons.includes(reason) && budget.max_model_bytes === 0 && budget.threads === 0 && budget.budgets.length === 0, budget);
}
{
  const base = fx["linux-x64-cpu-64g"].probe;
  const cases = [
    ["no CPUs", { ...base, cpus: [] }, "cpu-unknown"],
    ["memory as a string", { ...base, total_memory_bytes: "68719476736" }, "memory-missing"],
    ["negative memory", { ...base, available_memory_bytes: -5 }, "memory-missing"],
    ["fractional memory", { ...base, total_memory_bytes: 64 * G + 0.5 }, "memory-missing"],
    ["memory above the sanity cap", { ...base, total_memory_bytes: 2 ** 60, available_memory_bytes: 2 ** 59 }, "memory-missing"],
    ["zero total", { ...base, total_memory_bytes: 0, available_memory_bytes: 0 }, "memory-missing"],
    ["no probe at all", undefined, "platform-unknown"],
  ];
  for (const [label, probe, reason] of cases) {
    const { budget } = H.discover(probe);
    check(`unknown: ${label} refused (${reason})`, budget.status === "refused" && budget.reasons.includes(reason) && budget.max_model_bytes === 0, budget);
  }
  const getter = { ...base };
  Object.defineProperty(getter, "available_memory_bytes", { get: () => 60 * G, enumerable: true });
  check("unknown: a getter memory figure is not trusted (refused)", H.discover(getter).budget.status === "refused");
  check("computeBudget: a forged profile without the schema is refused", H.computeBudget({ platform: "linux" }).status === "refused");
  const tight = H.discover({ ...base, total_memory_bytes: 6 * G, available_memory_bytes: 6 * G });
  check("small host: 6 GiB total leaves 2 GiB x 0.85 (above the 1 GiB minimum)", budgetOf(tight.budget, "cpu") === Math.floor(2 * G * 0.85));
}

// ---------------------------------------------------------------- GPU report parsing
{
  const { profile, budget } = run("gpu-report-with-uuid");
  check("gpu: a report with a UUID column is rejected, CPU only", profile.gpus.length === 0 && JSON.stringify(profile.backends) === '["cpu"]' && profile.unknowns.includes("gpu-report-unparseable") && budget.status === "ok");
  const base = fx["linux-x64-rtx4090"].probe;
  const reports = [
    ["units in the values", "NVIDIA GeForce RTX 4090, 24564 MiB, 23000 MiB", "gpu-report-unparseable"],
    ["empty", "", "gpu-report-unparseable"],
    ["free above total", "NVIDIA GeForce RTX 4090, 1000, 2000", "gpu-inconsistent"],
    ["zero total", "NVIDIA GeForce RTX 4090, 0, 0", "gpu-inconsistent"],
    ["VRAM above the sanity cap", "NVIDIA A100, 999999999, 999999999", "gpu-inconsistent"],
    ["invalid first row in a multi-GPU report", "NVIDIA A100, 0, 0\nNVIDIA A100, 81920, 81000", "gpu-inconsistent"],
    ["too many GPUs", Array(17).fill("NVIDIA A100, 81920, 81000").join("\n"), "gpu-limit-exceeded"],
  ];
  for (const [label, text, code] of reports) {
    const r = H.discover({ ...base, gpu_report: { kind: "nvidia-smi-csv", text } });
    check(`gpu: ${label} → ${code}, no cuda`, r.profile.unknowns.includes(code) && !r.profile.backends.includes("cuda"), r.profile);
  }
  const kind = H.discover({ ...base, gpu_report: { kind: "rocm-smi", text: "x" } });
  check("gpu: an unknown report kind is ignored", kind.profile.unknowns.includes("gpu-report-kind-unknown") && !kind.profile.backends.includes("cuda"));
  const mac = H.discover({ ...fx["apple-m1-16g"].probe, gpu_report: { kind: "nvidia-smi-csv", text: "NVIDIA GeForce RTX 4090, 24564, 23000" } });
  check("gpu: an NVIDIA report on darwin is ignored", !mac.profile.backends.includes("cuda"));
  const two = H.discover({ ...base, gpu_report: { kind: "nvidia-smi-csv", text: "NVIDIA A100, 81920, 81000\r\nNVIDIA A100, 81920, 1000\n" } });
  check("gpu: two devices, the busy one below the minimum is not offered", two.budget.budgets.filter((b) => b.backend === "cuda").length === 1 && budgetOf(two.budget, "cuda", 0) > 0, two.budget);
  const secondFits = H.discover({ ...base, gpu_report: { kind: "nvidia-smi-csv", text: "NVIDIA A100, 81920, 1000\nNVIDIA A100, 81920, 81000" } });
  check("gpu: a valid but busy first row preserves the second device's index",
    H.placeModel(secondFits.budget, { bytes: 16 * G, backends: ["cuda"] })?.device === 1);
}

// ---------------------------------------------------------------- invariants over every fixture
for (const [name, f] of Object.entries(fx)) {
  const { profile, budget } = H.discover(f.probe);
  const avail = f.probe.available_memory_bytes;
  const okCpu = budget.budgets.filter((b) => b.backend !== "cuda").every((b) => b.max_model_bytes <= avail - P.headroom_bytes);
  check(`invariant ${name}: profile has only allowlisted fields; RAM budgets below available minus headroom`, Object.keys(profile).every((k) => H.PROFILE_FIELDS.includes(k)) && okCpu && Object.isFrozen(profile) && Object.isFrozen(budget));
}

// ---------------------------------------------------------------- privacy
{
  const secrets = ["dev-laptop-jdoe-7731", "jdoe", "a4:83:e7:12:34:56", "192.168.1.77", "C02XL0GHJGH5", "564D8A1C-2B7E-4F0A-9C1D-3E5F7A9B1C2D", "GPU-5f8e9c2a"];
  const all = JSON.stringify(Object.values(fx).map((f) => H.discover(f.probe)));
  check("privacy: no injected identifier survives in any profile or budget", secrets.every((s) => !all.includes(s)), secrets.filter((s) => all.includes(s)));
  const sneaky = H.discover({ ...fx["linux-x64-cpu-64g"].probe, cpus: [{ model: "Intel jdoe@example.com" }, { model: "x" }], os_release: "6.8.0 dev-laptop-jdoe-7731" });
  const s2 = JSON.stringify(sneaky);
  check("privacy: an email inside the CPU model withholds the name", sneaky.profile.cpu.model === null && sneaky.profile.unknowns.includes("cpu-model-withheld") && !s2.includes("jdoe"));
  check("privacy: os_release reduced to its major number", sneaky.profile.os_major === 6 && !s2.includes("dev-laptop"));
  const names = {
    "Apple M2 Pro": "Apple M2 Pro", "Apple M2 Pro SN C02XL0GHJGH5": "Apple M2 Pro SN", "Intel(R) Core(TM) i9-13900K": "Intel Core i9-13900K",
    "Intel(R) Xeon(R) Gold 6338 CPU @ 2.00GHz": "Intel Xeon Gold 6338", "QEMU Virtual CPU version 2.5+": null, "Intel /home/jdoe": null,
    "Intel 192.0.2.1": null, "AMD 2001:db8::1": null, "NVIDIA 02-00-5E-10-00-00": null,
    "0123456789abcdef": null, "NVIDIA GeForce RTX 4090 GPU-5f8e9c2a-1b2c-4d5e-8f90-123456789abc": "NVIDIA GeForce RTX 4090", ["x".repeat(300)]: null,
  };
  for (const [raw, want] of Object.entries(names)) check(`sanitize: ${JSON.stringify(raw.slice(0, 40))} → ${JSON.stringify(want)}`, H.sanitizeModelName(raw) === want, H.sanitizeModelName(raw));

  const src = fs.readFileSync(path.join(root, "tools/intel/runtime/hardware-node.mjs"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const banned = ["hostname", "userInfo", "networkInterfaces", "child_process", "exec", "spawn", "homedir", "process.env", "fetch("];
  check("collector: never asks for host, user, interfaces, env, home or runs a command", banned.every((b) => !src.includes(b)), banned.filter((b) => src.includes(b)));
  const live = H.discover(collectProbe());
  const liveText = JSON.stringify(live);
  const host = os.hostname(), user = os.userInfo().username;
  check("live: this machine's profile has neither its host name nor its user name", (host.length < 4 || !liveText.includes(host)) && (user.length < 4 || !liveText.includes(user)), { host: host.length, user: user.length });
  check("live: this machine gives a well-formed result", live.profile.schema === H.PROFILE_SCHEMA && ["ok", "refused"].includes(live.budget.status));
  console.log(`        live: ${live.profile.platform}/${live.profile.arch} ${live.profile.cpu.logical_cores} cores, status ${live.budget.status}, max_model_bytes ${live.budget.max_model_bytes}`);
  const cli = spawnSync(process.execPath, [path.join(root, "tools/intel/runtime/hardware-node.mjs")], { encoding: "utf8" });
  const parsed = (() => { try { return JSON.parse(cli.stdout); } catch { return null; } })();
  check("cli: prints { profile, budget } and exits 0 (ok) or 3 (refused)", parsed && parsed.profile && parsed.budget && cli.status === (parsed.budget.status === "ok" ? 0 : 3), cli.stderr);
  const bad = spawnSync(process.execPath, [path.join(root, "tools/intel/runtime/hardware-node.mjs"), "--nope"], { encoding: "utf8" });
  check("cli: a usage error exits 2", bad.status === 2);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
