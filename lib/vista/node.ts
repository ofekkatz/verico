import { InputError } from "../validation";
import type { BenchmarkProfile, NodeHealthReport, NodePreferences, NodeRegistration } from "./types";

const RUNTIME_CAPABILITIES = new Set([
  "PYTHON_BUILTIN",
  "vista.builtin.linear-regression.v1",
  "PYTHON_OCI",
  "vista.python.map.v1",
  "PYTHON_TRANSFORMERS",
  "vista.hf.text-generation.v1",
  "vista.receipt.p256.v1",
  "CUDA",
  "CPU_INFERENCE",
  "BF16",
  "FP16",
]);
const VERIFICATION_CAPABILITIES = new Set(["DETERMINISTIC_REPLICATION"]);

export function parseNodeRegistration(value: Record<string, unknown>): NodeRegistration {
  rejectUnknown(value, new Set([
    "name", "public_key_jwk", "region", "hardware", "benchmark_profile", "health_report",
    "runtime_capabilities", "verification_capabilities", "preferences",
  ]), "registration");
  const hardware = object(value.hardware, "hardware");
  rejectUnknown(hardware, new Set([
    "operating_system", "architecture", "cpu_model", "cpu_cores", "system_ram_mb", "gpu_vendor",
    "gpu_model", "gpu_uuid", "gpu_count", "vram_total_mb", "vram_available_mb", "driver_version",
    "accelerator_runtime_version", "compute_capability", "disk_available_bytes",
  ]), "hardware");
  const benchmark = parseBenchmark(object(value.benchmark_profile, "benchmark_profile"));
  const health = parseHealth(object(value.health_report, "health_report"));
  const publicKey = object(value.public_key_jwk, "public_key_jwk") as JsonWebKey;
  if (publicKey.kty !== "EC" || publicKey.crv !== "P-256" || typeof publicKey.x !== "string" || typeof publicKey.y !== "string") {
    throw new InputError("The computer signing key must be an EC P-256 public key");
  }
  const gpuCount = integer(hardware.gpu_count, "hardware.gpu_count", 0, 32);
  const totalVram = integer(hardware.vram_total_mb, "hardware.vram_total_mb", 0, 1_048_576);
  const availableVram = integer(hardware.vram_available_mb, "hardware.vram_available_mb", 0, totalVram || 0);
  const runtimeCapabilities = stringArray(value.runtime_capabilities, "runtime_capabilities", RUNTIME_CAPABILITIES, 1, 16);
  const verificationCapabilities = stringArray(value.verification_capabilities, "verification_capabilities", VERIFICATION_CAPABILITIES, 1, 8);
  const preferences = parseNodePreferences(object(value.preferences, "preferences"), totalVram);
  return {
    name: text(value.name, "name", 3, 80),
    public_key_jwk: publicKey,
    region: text(value.region, "region", 2, 64),
    hardware: {
      operating_system: text(hardware.operating_system, "hardware.operating_system", 2, 120),
      architecture: text(hardware.architecture, "hardware.architecture", 2, 32),
      cpu_model: text(hardware.cpu_model, "hardware.cpu_model", 2, 180),
      cpu_cores: integer(hardware.cpu_cores, "hardware.cpu_cores", 1, 1_024),
      system_ram_mb: integer(hardware.system_ram_mb, "hardware.system_ram_mb", 512, 4_194_304),
      gpu_vendor: text(hardware.gpu_vendor, "hardware.gpu_vendor", 2, 80),
      gpu_model: text(hardware.gpu_model, "hardware.gpu_model", 2, 180),
      gpu_uuid: nullableText(hardware.gpu_uuid, "hardware.gpu_uuid", 3, 180),
      gpu_count: gpuCount,
      vram_total_mb: totalVram,
      vram_available_mb: availableVram,
      driver_version: nullableText(hardware.driver_version, "hardware.driver_version", 1, 80),
      accelerator_runtime_version: nullableText(hardware.accelerator_runtime_version, "hardware.accelerator_runtime_version", 1, 80),
      compute_capability: nullableText(hardware.compute_capability, "hardware.compute_capability", 1, 32),
      disk_available_bytes: integer(hardware.disk_available_bytes, "hardware.disk_available_bytes", 0, Number.MAX_SAFE_INTEGER),
    },
    benchmark_profile: benchmark,
    health_report: health,
    runtime_capabilities: runtimeCapabilities,
    verification_capabilities: verificationCapabilities,
    preferences,
  };
}

export function parseNodePreferences(value: Record<string, unknown>, hardwareVramMb = 1_048_576): NodePreferences {
  rejectUnknown(value, new Set([
    "available", "maximum_vram_mb", "schedule", "minimum_rate_micros_per_hour",
    "maximum_download_bytes", "cache_limit_bytes",
  ]), "preferences");
  if (typeof value.available !== "boolean") throw new InputError("preferences.available must be true or false");
  const schedule = object(value.schedule, "preferences.schedule");
  rejectUnknown(schedule, new Set(["timezone", "windows"]), "preferences.schedule");
  if (!Array.isArray(schedule.windows) || schedule.windows.length > 16) throw new InputError("preferences.schedule.windows must be an array with at most 16 windows");
  const windows = schedule.windows.map((item, index) => {
    const window = object(item, `preferences.schedule.windows[${index}]`);
    rejectUnknown(window, new Set(["days", "start", "end"]), `preferences.schedule.windows[${index}]`);
    if (!Array.isArray(window.days) || window.days.length < 1 || window.days.some((day) => !Number.isInteger(day) || Number(day) < 0 || Number(day) > 6)) {
      throw new InputError(`preferences.schedule.windows[${index}].days is invalid`);
    }
    const start = time(window.start, `preferences.schedule.windows[${index}].start`);
    const end = time(window.end, `preferences.schedule.windows[${index}].end`);
    return { days: Array.from(new Set(window.days.map(Number))).sort(), start, end };
  });
  return {
    available: value.available,
    maximum_vram_mb: integer(value.maximum_vram_mb, "preferences.maximum_vram_mb", 0, hardwareVramMb),
    schedule: { timezone: text(schedule.timezone, "preferences.schedule.timezone", 1, 80), windows },
    minimum_rate_micros_per_hour: integer(value.minimum_rate_micros_per_hour, "preferences.minimum_rate_micros_per_hour", 0, 1_000_000_000),
    maximum_download_bytes: integer(value.maximum_download_bytes, "preferences.maximum_download_bytes", 0, Number.MAX_SAFE_INTEGER),
    cache_limit_bytes: integer(value.cache_limit_bytes, "preferences.cache_limit_bytes", 536_870_912, Number.MAX_SAFE_INTEGER),
  };
}

export function nodeReady(registration: NodeRegistration): { ready: boolean; reason: string | null } {
  if (registration.health_report.overall_status !== "PASS") {
    const failure = registration.health_report.checks.find((check) => check.status === "FAIL");
    return { ready: false, reason: failure?.message ?? "The computer health check did not pass" };
  }
  if (!registration.runtime_capabilities.includes("PYTHON_BUILTIN")
    || !registration.runtime_capabilities.includes("vista.builtin.linear-regression.v1")) {
    return { ready: false, reason: "The approved built-in compute runner is not installed" };
  }
  if (!registration.runtime_capabilities.includes("vista.receipt.p256.v1")) {
    return { ready: false, reason: "The signed receipt runtime is not installed" };
  }
  if (registration.hardware.disk_available_bytes < 1_073_741_824) return { ready: false, reason: "At least 1 GB of free disk space is required" };
  return { ready: true, reason: null };
}

function parseBenchmark(value: Record<string, unknown>): BenchmarkProfile {
  rejectUnknown(value, new Set([
    "version", "measured_at", "fp16_matmul_tflops", "bf16_supported", "int8_supported",
    "memory_allocation_passed", "memory_bandwidth_gbps", "tensor_sanity_passed", "benchmark_score",
  ]), "benchmark_profile");
  if (value.version !== 1) throw new InputError("benchmark_profile.version must be 1");
  return {
    version: 1,
    measured_at: iso(value.measured_at, "benchmark_profile.measured_at"),
    fp16_matmul_tflops: nullableNumber(value.fp16_matmul_tflops, "benchmark_profile.fp16_matmul_tflops", 0, 10_000),
    bf16_supported: boolean(value.bf16_supported, "benchmark_profile.bf16_supported"),
    int8_supported: boolean(value.int8_supported, "benchmark_profile.int8_supported"),
    memory_allocation_passed: boolean(value.memory_allocation_passed, "benchmark_profile.memory_allocation_passed"),
    memory_bandwidth_gbps: nullableNumber(value.memory_bandwidth_gbps, "benchmark_profile.memory_bandwidth_gbps", 0, 100_000),
    tensor_sanity_passed: boolean(value.tensor_sanity_passed, "benchmark_profile.tensor_sanity_passed"),
    benchmark_score: number(value.benchmark_score, "benchmark_profile.benchmark_score", 0.01, 1_000),
  };
}

function parseHealth(value: Record<string, unknown>): NodeHealthReport {
  rejectUnknown(value, new Set(["version", "checked_at", "overall_status", "checks"]), "health_report");
  if (value.version !== 1 || (value.overall_status !== "PASS" && value.overall_status !== "FAIL")) throw new InputError("health_report is malformed");
  if (!Array.isArray(value.checks) || value.checks.length < 3 || value.checks.length > 32) throw new InputError("health_report.checks must contain 3–32 checks");
  return {
    version: 1,
    checked_at: iso(value.checked_at, "health_report.checked_at"),
    overall_status: value.overall_status,
    checks: value.checks.map((item, index) => {
      const check = object(item, `health_report.checks[${index}]`);
      rejectUnknown(check, new Set(["code", "status", "message", "remediation"]), `health_report.checks[${index}]`);
      if (check.status !== "PASS" && check.status !== "FAIL" && check.status !== "WARN") throw new InputError(`health_report.checks[${index}].status is invalid`);
      return {
        code: text(check.code, `health_report.checks[${index}].code`, 2, 80),
        status: check.status,
        message: text(check.message, `health_report.checks[${index}].message`, 2, 300),
        remediation: nullableText(check.remediation, `health_report.checks[${index}].remediation`, 2, 500),
      };
    }),
  };
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`${name} must be an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string, minimum: number, maximum: number): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum) throw new InputError(`${name} must be ${minimum}–${maximum} characters`);
  return value;
}
function nullableText(value: unknown, name: string, minimum: number, maximum: number): string | null {
  return value === null ? null : text(value, name, minimum, maximum);
}
function integer(value: unknown, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) throw new InputError(`${name} is outside its allowed range`);
  return Number(value);
}
function number(value: unknown, name: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) throw new InputError(`${name} is outside its allowed range`);
  return value;
}
function nullableNumber(value: unknown, name: string, minimum: number, maximum: number): number | null {
  return value === null ? null : number(value, name, minimum, maximum);
}
function boolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new InputError(`${name} must be true or false`);
  return value;
}
function iso(value: unknown, name: string): string {
  const input = text(value, name, 20, 40);
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) throw new InputError(`${name} must be an ISO timestamp`);
  return date.toISOString();
}
function time(value: unknown, name: string): string {
  const input = text(value, name, 5, 5);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input)) throw new InputError(`${name} must use HH:MM`);
  return input;
}
function stringArray(value: unknown, name: string, allowed: Set<string>, minimum: number, maximum: number): string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) throw new InputError(`${name} has an invalid number of values`);
  return Array.from(new Set(value.map((item, index) => {
    const result = text(item, `${name}[${index}]`, 2, 100);
    if (!allowed.has(result)) throw new InputError(`${name} contains an unsupported capability: ${result}`);
    return result;
  })));
}
function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, name: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new InputError(`${name} contains unsupported fields: ${unknown.join(", ")}`);
}
