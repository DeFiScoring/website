/* Local hardware and memory discovery (INT-050, DeFiScoring/website#1118).
 *
 * Internal engineering-intelligence system only; never customer-facing.
 *
 * Pure functions over injected probe facts. Collecting the facts is done by
 * hardware-node.mjs (OS and process memory counters, no command execution); tests
 * use synthetic profiles. Nothing here runs a model or reads the network.
 *
 * What it guarantees:
 *   - No personal identifiers. The profile is built from an allowlist of
 *     fields; host name, user name, network interfaces, serial numbers and
 *     device UUIDs are never read from the probe, and model names are
 *     normalised to a short character set with serial-like tokens removed.
 *   - Conservative budgets. Memory budgets subtract an OS reserve and headroom
 *     and apply a safety factor; Apple unified memory is capped at a fraction
 *     the GPU can use; NVIDIA VRAM keeps a reserve. A container memory limit
 *     lowers the total.
 *   - Unknown hardware fails closed. An unknown platform or architecture,
 *     missing or inconsistent memory figures, or no CPU, gives status
 *     "refused" with every budget at 0. A GPU report that cannot be parsed
 *     exactly is ignored (CPU only) and noted in unknowns.
 *
 * The contract is tools/intel/contracts/hardware.v1.json; test/intel-hardware.mjs
 * fails when the two drift.
 */

export const PROFILE_SCHEMA = "intel.hardware-profile.v1";
export const BUDGET_SCHEMA = "intel.hardware-budget.v1";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export const POLICY = Object.freeze({
  version: 1,
  os_reserve_fraction: 0.25,
  os_reserve_min_bytes: 4 * GiB,
  headroom_bytes: 2 * GiB,
  safety_factor: 0.85,
  unified_gpu_fraction: 0.6,
  vram_reserve_fraction: 0.1,
  vram_reserve_min_bytes: 1 * GiB,
  min_viable_bytes: 1 * GiB,
  reserved_threads: 2,
  max_memory_bytes: 64 * 1024 * GiB,
  max_gpus: 16,
});

export const PLATFORMS = Object.freeze(["darwin", "linux"]);
export const ARCHES = Object.freeze(["arm64", "x64"]);
export const BACKENDS = Object.freeze(["cpu", "metal", "cuda"]);
export const CPU_FAMILIES = Object.freeze(["apple-silicon", "x86-64", "arm64", "unknown"]);

/* Fields of a probe that are read. Everything else is ignored. */
export const PROBE_FIELDS = Object.freeze(["platform", "arch", "os_release", "cpus", "total_memory_bytes", "available_memory_bytes", "cgroup_memory_limit_bytes", "gpu_report"]);
/* Fields a profile may contain (top level), and nothing else. */
export const PROFILE_FIELDS = Object.freeze(["schema", "platform", "arch", "os_major", "cpu", "memory", "gpus", "backends", "unknowns"]);

export const REFUSAL_REASONS = Object.freeze([
  "platform-unknown", "arch-unknown", "cpu-unknown", "memory-missing", "memory-inconsistent", "memory-limit-unknown", "memory-below-minimum",
]);
export const UNKNOWN_CODES = Object.freeze([
  "os-release-unparsed", "cpu-model-withheld", "gpu-report-unparseable", "gpu-report-kind-unknown", "gpu-inconsistent",
  "gpu-limit-exceeded", "cgroup-limit-invalid",
]);

/* The one GPU report format accepted: the output of
 *   nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader,nounits
 * run by the operator. This module never runs it. */
export const MODEL_VENDORS = Object.freeze(["Apple", "Intel", "AMD", "NVIDIA", "Ampere", "Qualcomm", "Neoverse", "Cortex", "ARM", "Tesla", "Quadro"]);
const VENDOR_RE = new RegExp(`^(${MODEL_VENDORS.join("|")})( |$)`);
const NETWORK_ADDRESS_RE = /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b|\b(?:[0-9a-f]{2}-){5}[0-9a-f]{2}\b/i;

export const NVIDIA_QUERY = "nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader,nounits";

const own = (o, k) => {
  if (o === null || typeof o !== "object") return undefined;
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d && "value" in d ? d.value : undefined;
};
const isBytes = (n) => Number.isSafeInteger(n) && n >= 0 && n <= POLICY.max_memory_bytes;

/* Normalise a CPU or GPU model name to something that cannot identify a
 * person or a unit: marketing noise removed, a short character set, no
 * serial-like tokens (long or mixed digit runs), at most 48 characters. */
export function sanitizeModelName(raw) {
  if (typeof raw !== "string" || raw.length > 256) return null;
  /* Remove the clock suffix before screening for addresses and paths. */
  let s = raw.replace(/@\s*[0-9.]+\s*GHz.*$/i, " ");
  if (/[@:/\\]/.test(s) || NETWORK_ADDRESS_RE.test(s)) return null;
  s = s.replace(/\((R|TM|C)\)/gi, " ").replace(/\b(CPU|Processor)\b/gi, " ");
  s = s.replace(/[^A-Za-z0-9 .+-]/g, " ");
  const tokens = s.split(/\s+/).filter(Boolean).filter((t) => {
    if (t.length > 12) return false;
    const digits = (t.match(/[0-9]/g) || []).length;
    const letters = (t.match(/[A-Za-z]/g) || []).length;
    if (digits >= 7) return false;
    /* Serial-like: long and mixing many digits and letters (C02XL0GHJGH5). */
    if (t.length >= 8 && digits >= 4 && letters >= 3) return false;
    if (/^[0-9a-f]{8,}$/i.test(t)) return false;
    return true;
  });
  const out = tokens.join(" ").slice(0, 48).trim();
  /* Only names that start with a known vendor are kept: free text that an
   * operator or a VM put in the model string is withheld, not repeated. */
  return VENDOR_RE.test(out) ? out : null;
}

/* Every darwin/arm64 machine is Apple Silicon (unified memory); the model
 * name is not needed to decide that. */
function cpuFamily(platform, arch) {
  if (platform === "darwin" && arch === "arm64") return "apple-silicon";
  if (arch === "x64") return "x86-64";
  if (arch === "arm64") return "arm64";
  return "unknown";
}

/* Parse the NVIDIA query output. Exactly three fields per line, sizes in MiB.
 * Anything else (extra fields such as a UUID, units, text) rejects the report. */
export function parseNvidiaReport(text) {
  if (typeof text !== "string" || text.length > 16384) return { error: "gpu-report-unparseable" };
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { error: "gpu-report-unparseable" };
  if (lines.length > POLICY.max_gpus) return { error: "gpu-limit-exceeded" };
  const gpus = [];
  for (const line of lines) {
    const f = line.split(",").map((x) => x.trim());
    if (f.length !== 3 || !/^[0-9]{1,9}$/.test(f[1]) || !/^[0-9]{1,9}$/.test(f[2])) return { error: "gpu-report-unparseable" };
    const total = Number(f[1]) * MiB, free = Number(f[2]) * MiB;
    if (!isBytes(total) || total === 0 || free > total) return { error: "gpu-inconsistent" };
    gpus.push({ vendor: "nvidia", model: sanitizeModelName(f[0]), vram_total_bytes: total, vram_free_bytes: free });
  }
  return { gpus };
}

/* Build a profile from probe facts. Reads only PROBE_FIELDS. */
export function buildProfile(probe) {
  const unknowns = [];
  const p = {};
  for (const k of PROBE_FIELDS) p[k] = own(probe, k);

  const platform = PLATFORMS.includes(p.platform) ? p.platform : "unknown";
  const arch = ARCHES.includes(p.arch) ? p.arch : "unknown";

  let os_major = null;
  if (typeof p.os_release === "string" && /^[0-9]{1,3}(\.|$)/.test(p.os_release)) os_major = Number(p.os_release.split(".")[0]);
  else if (p.os_release !== undefined) unknowns.push("os-release-unparsed");

  const cpus = Array.isArray(p.cpus) ? p.cpus : [];
  const logical = cpus.length;
  const firstModel = logical ? own(cpus[0], "model") : undefined;
  const model = sanitizeModelName(firstModel);
  if (logical && model === null) unknowns.push("cpu-model-withheld");
  const family = platform === "unknown" || arch === "unknown" ? "unknown" : cpuFamily(platform, arch);

  let total = isBytes(p.total_memory_bytes) ? p.total_memory_bytes : null;
  const available = isBytes(p.available_memory_bytes) ? p.available_memory_bytes : null;
  let limit_source = "os";
  if (p.cgroup_memory_limit_bytes !== undefined && p.cgroup_memory_limit_bytes !== null) {
    /* A limit above physical memory does not bind (cgroup v1 writes "no limit"
     * as a huge number). A limit that cannot be read may bind, so the budget is
     * refused rather than taken from the host. */
    if (Number.isFinite(p.cgroup_memory_limit_bytes) && p.cgroup_memory_limit_bytes >= 1) {
      if (total !== null && p.cgroup_memory_limit_bytes < total) { total = Math.floor(p.cgroup_memory_limit_bytes); limit_source = "cgroup"; }
    } else { unknowns.push("cgroup-limit-invalid"); limit_source = "unknown"; }
  }
  const unified = family === "apple-silicon";

  const gpus = [];
  if (unified) gpus.push({ vendor: "apple", model, vram_total_bytes: null, vram_free_bytes: null });
  const report = p.gpu_report;
  if (report !== undefined && report !== null) {
    const kind = own(report, "kind"), text = own(report, "text");
    if (kind !== "nvidia-smi-csv") unknowns.push("gpu-report-kind-unknown");
    else if (platform !== "linux") unknowns.push("gpu-report-kind-unknown");
    else {
      const r = parseNvidiaReport(text);
      if (r.error) unknowns.push(r.error);
      else gpus.push(...r.gpus);
    }
  }

  const backends = [];
  if (platform !== "unknown" && arch !== "unknown") backends.push("cpu");
  if (unified && platform === "darwin") backends.push("metal");
  if (gpus.some((g) => g.vendor === "nvidia")) backends.push("cuda");

  return Object.freeze({
    schema: PROFILE_SCHEMA, platform, arch, os_major,
    cpu: Object.freeze({ family, model, logical_cores: logical }),
    memory: Object.freeze({ total_bytes: total, available_bytes: available, limit_source, unified }),
    gpus: Object.freeze(gpus.map((g) => Object.freeze(g))),
    backends: Object.freeze(backends),
    unknowns: Object.freeze([...new Set(unknowns)]),
  });
}

/* Budgets for model weights plus KV cache, per backend. */
export function computeBudget(profile) {
  const reasons = [];
  if (!profile || profile.schema !== PROFILE_SCHEMA) return refused(["platform-unknown"]);
  if (profile.platform === "unknown") reasons.push("platform-unknown");
  if (profile.arch === "unknown") reasons.push("arch-unknown");
  if (!(profile.cpu.logical_cores >= 1) || profile.cpu.family === "unknown") reasons.push("cpu-unknown");
  const { total_bytes: total, available_bytes: avail } = profile.memory;
  if (total === null || avail === null || total === 0) reasons.push("memory-missing");
  else if (avail > total && profile.memory.limit_source === "os") reasons.push("memory-inconsistent");
  if (profile.memory.limit_source === "unknown") reasons.push("memory-limit-unknown");
  if (reasons.length) return refused(reasons);

  const effectiveAvail = Math.min(avail, total);
  const osReserve = Math.max(POLICY.os_reserve_min_bytes, Math.floor(total * POLICY.os_reserve_fraction));
  const ram = Math.floor(Math.max(0, Math.min(effectiveAvail - POLICY.headroom_bytes, total - osReserve)) * POLICY.safety_factor);
  const out = [];
  if (ram >= POLICY.min_viable_bytes) out.push({ backend: "cpu", device: null, max_model_bytes: ram });
  if (profile.backends.includes("metal")) {
    const metal = Math.min(ram, Math.floor(total * POLICY.unified_gpu_fraction * POLICY.safety_factor));
    if (metal >= POLICY.min_viable_bytes) out.push({ backend: "metal", device: null, max_model_bytes: metal });
  }
  if (profile.backends.includes("cuda")) {
    profile.gpus.filter((g) => g.vendor === "nvidia").forEach((g, i) => {
      const reserve = Math.max(POLICY.vram_reserve_min_bytes, Math.floor(g.vram_total_bytes * POLICY.vram_reserve_fraction));
      const v = Math.floor(Math.max(0, Math.min(g.vram_free_bytes, g.vram_total_bytes - reserve)) * POLICY.safety_factor);
      if (v >= POLICY.min_viable_bytes) out.push({ backend: "cuda", device: i, max_model_bytes: v });
    });
  }
  if (out.length === 0) return refused(["memory-below-minimum"]);
  return Object.freeze({
    schema: BUDGET_SCHEMA, policy_version: POLICY.version, status: "ok", reasons: Object.freeze([]),
    threads: Math.max(1, profile.cpu.logical_cores - POLICY.reserved_threads),
    budgets: Object.freeze(out.map((b) => Object.freeze(b))),
    max_model_bytes: Math.max(...out.map((b) => b.max_model_bytes)),
  });
}

function refused(reasons) {
  return Object.freeze({
    schema: BUDGET_SCHEMA, policy_version: POLICY.version, status: "refused", reasons: Object.freeze([...new Set(reasons)]),
    threads: 0, budgets: Object.freeze([]), max_model_bytes: 0,
  });
}

/* Can a model of `bytes` (weights plus KV cache at the wanted context) run on
 * one of `backends`? Picks the largest budget that fits; null when none does. */
export function placeModel(budget, { bytes, backends }) {
  if (!budget || budget.status !== "ok" || !Number.isSafeInteger(bytes) || bytes <= 0 || !Array.isArray(backends)) return null;
  const fits = budget.budgets.filter((b) => backends.includes(b.backend) && b.max_model_bytes >= bytes);
  if (!fits.length) return null;
  fits.sort((a, b) => b.max_model_bytes - a.max_model_bytes);
  return { backend: fits[0].backend, device: fits[0].device, max_model_bytes: fits[0].max_model_bytes, threads: budget.threads };
}

export function discover(probe) {
  const profile = buildProfile(probe);
  return { profile, budget: computeBudget(profile) };
}
