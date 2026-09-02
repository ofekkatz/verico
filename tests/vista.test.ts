import assert from "node:assert/strict";
import test from "node:test";

import { HuggingFaceInferenceAdapter } from "../lib/vista/adapter";
import { chooseBestAssignment, eligible, predictRuntime, type SchedulableNode, type SchedulableVwu } from "../lib/vista/scheduler";
import type { ArtifactReference, JobManifest } from "../lib/vista/types";
import { CLASS_A_REJECTION_MESSAGE, parsePromptJsonl, validateClassACompatibility, type ClassADeclaration } from "../lib/vista/validation";
import { compareReplicatedOutputs } from "../lib/vista/verification";

const safeClassA: ClassADeclaration = {
  another_live_worker: false,
  shared_mutable_remote_state: false,
  collective_communication: false,
  distributed_synchronization: false,
  distributed_locks: false,
  multi_machine_gradient_exchange: false,
  remote_activation_exchange: false,
  barriers: false,
  peer_to_peer_gpu_communication: false,
};

test("Class-A validation explicitly rejects cross-machine coordination", () => {
  assert.doesNotThrow(() => validateClassACompatibility(safeClassA));
  assert.throws(
    () => validateClassACompatibility({ ...safeClassA, collective_communication: true }),
    (error: unknown) => error instanceof Error && error.message.includes(CLASS_A_REJECTION_MESSAGE) && error.message.includes("collective communication"),
  );
});

test("JSONL prompt validation keeps strict IDs, shape, and order", () => {
  assert.deepEqual(parsePromptJsonl('{"id":"a","prompt":"first"}\n{"id":"b","prompt":"second"}\n').map((row) => row.id), ["a", "b"]);
  assert.throws(() => parsePromptJsonl('{"id":"a","prompt":"first"}\n{"id":"a","prompt":"second"}\n'), /Duplicate input id/);
  assert.throws(() => parsePromptJsonl('{"id":"a","prompt":"first","shell":"rm"}\n'), /unsupported fields/);
});

test("the inference adapter creates hardware-neutral VWUs and deterministically aggregates them", async () => {
  const adapter = new HuggingFaceInferenceAdapter();
  const prompts = Array.from({ length: 12 }, (_, index) => ({ id: `p-${index}`, prompt: `Prompt ${index}` }));
  const units = await adapter.partition(manifest(), prompts, "vista/jobs/job_test/inputs");
  assert.equal(units.length > 1, true);
  assert.deepEqual(units.flatMap((unit) => unit.prompt_ids), prompts.map((row) => row.id));
  assert.equal(units.every((unit) => unit.vwu.required_capabilities.includes("vista.hf.text-generation.v1")), true);
  assert.equal(units.every((unit) => !("node_id" in unit.vwu)), true);
  const aggregated = adapter.aggregate([
    { sequence_index: 1, output_jsonl: '{"id":"b","text":"two"}\n' },
    { sequence_index: 0, output_jsonl: '{"id":"a","text":"one"}\n' },
  ]);
  assert.equal(aggregated, '{"id":"a","text":"one"}\n{"id":"b","text":"two"}\n');
  assert.doesNotThrow(() => adapter.verifyOutputSchema(aggregated, ["a", "b"], 16));
  assert.throws(() => adapter.verifyOutputSchema(aggregated, ["b", "a"], 16), /schema and order/);
});

test("eligibility is a hard filter before cache-aware scoring", () => {
  const now = Date.parse("2026-08-18T18:00:00.000Z");
  const work = schedulableVwu();
  const cached = schedulableNode("node_cached", now, new Set([MODEL.content_hash]));
  const cold = schedulableNode("node_cold", now, new Set());
  const tooSmall = { ...cached, id: "node_small", vramAvailableMb: 1_000 };
  const tooFewCores = { ...cached, id: "node_cpu_small", cpuCores: 1 };
  assert.equal(eligible(work, tooSmall, now).eligible, false);
  assert.match(eligible(work, tooSmall, now).reasons.join(" "), /graphics memory/);
  assert.match(eligible(work, tooFewCores, now).reasons.join(" "), /processor cores/);
  assert.equal(predictRuntime(work, cached).artifact_staging_seconds, 0);
  assert.equal(predictRuntime(work, cold).artifact_staging_seconds > 0, true);
  assert.equal(chooseBestAssignment([work], tooSmall, now), null);
  assert.equal(chooseBestAssignment([work], cached, now)?.vwu.id, work.id);
});

test("exact independent replay never silently accepts a mismatch", () => {
  assert.deepEqual(compareReplicatedOutputs("a".repeat(64), "a".repeat(64)), { match: true, mode: "EXACT_UTF8" });
  assert.deepEqual(compareReplicatedOutputs("a".repeat(64), "b".repeat(64)), { match: false, mode: "EXACT_UTF8" });
});

const MODEL: ArtifactReference = {
  artifact_id: "artifact_model", artifact_type: "MODEL", source_type: "HUGGINGFACE",
  source_location: "sshleifer/tiny-gpt2", revision: "a".repeat(40), filename: null,
  content_hash: "b".repeat(64), size_bytes: 100_000_000, metadata: {},
};

function manifest(): JobManifest {
  const created = "2026-08-18T17:00:00.000Z";
  return {
    schema_version: 1, job_id: "job_test", requester_id: "user_test", workload_type: "HUGGINGFACE_TEXT_GENERATION",
    adapter_version: "vista.huggingface.text-generation/1.0.0", display_name: "test", description: "",
    runtime: { backend: "VERICO_HF_RUNNER", version: "verico-hf-runner/1.0.0", runtime_digest: "c".repeat(64), isolation: "CONTAINER_OR_CONTROLLED_SUBPROCESS", network_during_execution: false },
    model_source: MODEL, model_artifacts: [],
    input_source: { ...MODEL, artifact_id: "artifact_input", artifact_type: "INPUT_FILE", source_type: "VERICO_STORAGE", source_location: "input", content_hash: "d".repeat(64), size_bytes: 1_000 },
    input_artifact_hashes: ["d".repeat(64)], output_specification: { format: "JSONL", schema: { id: "string", text: "string" }, preserve_input_order: true },
    entrypoint: "verico.huggingface.text-generation", task_configuration: { task: "text-generation", max_new_tokens: 128, temperature: 0, top_p: 1, do_sample: false, return_full_text: false, prompt_field: "prompt", id_field: "id" },
    random_seed_policy: { mode: "FIXED_PER_VWU", base_seed: 42 }, numerical_policy: { dtype: "AUTO", deterministic_algorithms: true, quantization: "NONE" },
    resource_constraints: { required_gpu: true, minimum_vram_mb: 4_000, minimum_system_ram_mb: 8_000, required_runtime: "PYTHON_TRANSFORMERS", required_capabilities: ["vista.hf.text-generation.v1"], maximum_artifact_download_bytes: 500_000_000 },
    budget: { maximum_cost_micros: 2_000_000, currency: "USD", settlement: "SANDBOX_ONLY" }, deadline: "2026-08-19T17:00:00.000Z",
    verification_policy: { strategy: "DETERMINISTIC_REPLICATION", audit_probability: .05, high_value_job_audit_probability: .25, new_node_audit_probability: .35, high_value_threshold_micros: 1_000_000, output_predicates: ["JSONL_SCHEMA", "ID_ORDER", "ROW_COUNT", "TOKEN_LIMIT", "FINITE_VALUES"], comparison: { mode: "EXACT_UTF8", cross_gpu_tolerance_note: "exact" } },
    security_policy: { class_a_only: true, requester_code_allowed: false, network_during_execution: false, public_data_only: true, immutable_model_revision_required: true },
    created_at: created, status: "QUEUED",
  };
}

function schedulableVwu(): SchedulableVwu {
  return { id: "vwu_test", role: "PRIMARY", requiredGpu: true, minimumVramMb: 4_000, minimumSystemRamMb: 8_000, minimumCpuCores: 4, requiredRuntime: "PYTHON_TRANSFORMERS", requiredCapabilities: ["vista.hf.text-generation.v1"], modelReferences: [MODEL], verificationMode: "DETERMINISTIC_REPLICATION", maximumPriceMicros: 100_000, estimatedRuntimeReferenceSeconds: 45, estimatedWorkUnits: 1_000, deadlineAt: "2026-08-18T20:00:00.000Z", createdAt: "2026-08-18T17:00:00.000Z", excludedNodeId: null };
}

function schedulableNode(id: string, now: number, cacheHashes: Set<string>): SchedulableNode {
  return { id, baseStatus: "active", readinessStatus: "READY", availability: "AVAILABLE", lastSeenAt: new Date(now).toISOString(), gpuCount: 1, vramAvailableMb: 12_000, systemRamMb: 32_000, cpuCores: 8, runtimeCapabilities: ["PYTHON_TRANSFORMERS", "vista.hf.text-generation.v1"], verificationCapabilities: ["DETERMINISTIC_REPLICATION"], healthPassed: true, maximumVramMb: 10_000, minimumRateMicrosPerHour: 1_000_000, maximumDownloadBytes: 1_000_000_000, cacheHashes, networkDownloadMbps: 100, benchmarkScore: 1, historicalRuntimeRatio: null, successfulLeases: 20, failedLeases: 1, timedOutLeases: 0, verificationFailures: 0, recentUptime: .99 };
}
