import assert from "node:assert/strict";
import test from "node:test";

import { nodeReady, parseNodeRegistration } from "../lib/vista/node";

const now = "2026-08-29T00:00:00.000Z";

function registration(runtimeCapabilities: string[]): Record<string, unknown> {
  return {
    name: "Production node",
    public_key_jwk: { kty: "EC", crv: "P-256", x: "x", y: "y", alg: "ES256", use: "sig" },
    region: "us-west",
    hardware: {
      operating_system: "Windows 11", architecture: "AMD64", cpu_model: "Test CPU", cpu_cores: 8,
      system_ram_mb: 16_384, gpu_vendor: "NVIDIA", gpu_model: "Detected but unavailable",
      gpu_uuid: null, gpu_count: 1, vram_total_mb: 0, vram_available_mb: 0, driver_version: null,
      accelerator_runtime_version: null, compute_capability: null, disk_available_bytes: 2_147_483_648,
    },
    benchmark_profile: {
      version: 1, measured_at: now, fp16_matmul_tflops: null, bf16_supported: false,
      int8_supported: false, memory_allocation_passed: false, memory_bandwidth_gbps: null,
      tensor_sanity_passed: false, benchmark_score: 0.05,
    },
    health_report: {
      version: 1, checked_at: now, overall_status: "PASS",
      checks: [
        { code: "approved_runner", status: "PASS", message: "Built-in runner ready", remediation: null },
        { code: "free_disk", status: "PASS", message: "Disk ready", remediation: null },
        { code: "tensor_operation", status: "WARN", message: "Optional runtime absent", remediation: null },
      ],
    },
    runtime_capabilities: runtimeCapabilities,
    verification_capabilities: ["DETERMINISTIC_REPLICATION"],
    preferences: {
      available: false, maximum_vram_mb: 0, schedule: { timezone: "UTC", windows: [] },
      minimum_rate_micros_per_hour: 0, maximum_download_bytes: 0, cache_limit_bytes: 536_870_912,
    },
  };
}

test("base linear node is ready without tensor, CUDA, or Hugging Face capability", () => {
  const parsed = parseNodeRegistration(registration([
    "vista.receipt.p256.v1", "PYTHON_BUILTIN", "vista.builtin.linear-regression.v1", "CPU_INFERENCE",
  ]));
  assert.deepEqual(nodeReady(parsed), { ready: true, reason: null });
  assert.equal(parsed.benchmark_profile.tensor_sanity_passed, false);
  assert.equal(parsed.runtime_capabilities.includes("CUDA"), false);
  assert.equal(parsed.runtime_capabilities.includes("PYTHON_TRANSFORMERS"), false);
});

test("optional OCI and Hugging Face capabilities remain accepted but do not replace the built-in runner", () => {
  const parsed = parseNodeRegistration(registration([
    "vista.receipt.p256.v1", "PYTHON_BUILTIN", "vista.builtin.linear-regression.v1", "CPU_INFERENCE",
    "PYTHON_OCI", "vista.python.map.v1", "PYTHON_TRANSFORMERS", "vista.hf.text-generation.v1",
  ]));
  assert.equal(nodeReady(parsed).ready, true);

  const hfOnly = parseNodeRegistration(registration([
    "vista.receipt.p256.v1", "PYTHON_TRANSFORMERS", "vista.hf.text-generation.v1", "CPU_INFERENCE",
  ]));
  assert.deepEqual(nodeReady(hfOnly), {
    ready: false, reason: "The approved built-in compute runner is not installed",
  });
});
