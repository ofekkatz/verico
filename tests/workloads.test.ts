import assert from "node:assert/strict";
import test from "node:test";

import { canonicalJson, sha256Hex } from "../lib/crypto";
import { declarationFromVistaSubmission } from "../lib/workloads/compiler";
import { planIndependentMap } from "../lib/workloads/planner";
import { parseWorkloadDeclaration } from "../lib/workloads/validation";
import {
  HuggingFaceInferenceAdapter, LinearRegressionAdapter, parseLinearJsonl,
  parsePythonTaskJsonl, PythonTaskAdapter,
} from "../lib/vista/adapter";
import type { JobManifest } from "../lib/vista/types";
import type { VistaSubmission } from "../lib/vista/validation";

const submission: VistaSubmission = {
  workload_type: "HUGGINGFACE_TEXT_GENERATION", display_name: "SDK test", description: "logical map",
  model: { repo_id: "sshleifer/tiny-gpt2", revision: "main" },
  input_jsonl: '{"id":"a","prompt":"one"}\n{"id":"b","prompt":"two"}\n',
  settings: { max_new_tokens: 8, reproducibility: "DETERMINISTIC", base_seed: 7, dtype: "FLOAT32" },
  resources: { required_gpu: false, minimum_vram_mb: null, minimum_system_ram_mb: 1024 },
  budget: { maximum_cost_micros: 100_000 }, deadline_seconds: null, regulated_data_ack: true,
  class_a: { another_live_worker: false, shared_mutable_remote_state: false, collective_communication: false,
    distributed_synchronization: false, distributed_locks: false, multi_machine_gradient_exchange: false,
    remote_activation_exchange: false, barriers: false, peer_to_peer_gpu_communication: false },
};

test("Workload IR validates, versions, and hashes deterministically", async () => {
  const declaration = declarationFromVistaSubmission(submission, "a".repeat(64));
  assert.deepEqual(parseWorkloadDeclaration(JSON.parse(JSON.stringify(declaration))), declaration);
  const first = await sha256Hex(`verico-workload-declaration-v1\0${canonicalJson(declaration)}`);
  const reordered = JSON.parse(JSON.stringify(declaration)) as Record<string, unknown>;
  const second = await sha256Hex(`verico-workload-declaration-v1\0${canonicalJson(reordered)}`);
  assert.equal(first, second);
});

test("Workload IR rejects synchronization and cyclic graph dependencies", () => {
  const synchronized = declarationFromVistaSubmission(submission, "b".repeat(64));
  synchronized.graph.operations[0].synchronization = "WORKER_TO_WORKER";
  assert.throws(() => parseWorkloadDeclaration(synchronized as unknown as Record<string, unknown>), /Class A independent work only/);

  const cyclic = declarationFromVistaSubmission(submission, "c".repeat(64));
  cyclic.graph.operations[0].upstream_operation_ids = ["inference"];
  assert.throws(() => parseWorkloadDeclaration(cyclic as unknown as Record<string, unknown>), /contains a cycle/);
});

test("server planner creates heterogeneous physical partitions from live supply", () => {
  const prompts = Array.from({ length: 1_000 }, (_, index) => ({ id: `p${index}`, prompt: "hello" }));
  const plan = planIndependentMap({
    workloadId: "workload_test", prompts, maxNewTokens: 20, maximumCostMicros: 1_000_000,
    optimization: "LATENCY", now: "2026-08-27T00:00:00.000Z",
    nodes: [
      { hardware_class: "slow", benchmark_score: 0.5, minimum_rate_micros_per_hour: 10, reliability: 0.95, artifact_cached: false, eligible_nodes: 1 },
      { hardware_class: "fast", benchmark_score: 3, minimum_rate_micros_per_hour: 20, reliability: 0.98, artifact_cached: true, eligible_nodes: 1 },
    ],
  });
  assert.equal(plan.partition_sizes.reduce((sum, size) => sum + size, 0), 1_000);
  assert.equal(new Set(plan.partition_sizes).size > 1, true);
  assert.equal(plan.logical_input_count, 1_000);
  assert.equal(plan.supply_snapshot.every((item) => !("node_id" in item)), true);
});

test("adapter follows VISTA partition guidance without exposing nodes", async () => {
  const prompts = Array.from({ length: 6 }, (_, index) => ({ id: `p${index}`, prompt: "hello" }));
  const parts = await new HuggingFaceInferenceAdapter().partition(manifest(), prompts, "inputs", { partitionSizes: [1, 2, 3] });
  assert.deepEqual(parts.map((part) => part.prompt_ids.length), [1, 2, 3]);
  assert.equal(parts.every((part) => !("node_id" in part.vwu)), true);
});

test("built-in linear task is allowlisted and its output contract is strict", () => {
  const declaration = structuredClone(declarationFromVistaSubmission(submission, "9".repeat(64))) as unknown as Record<string, unknown>;
  (declaration.identity as Record<string, unknown>).workload_type = "BUILTIN_LINEAR_REGRESSION";
  const operation = ((declaration.graph as { operations: Array<Record<string, unknown>> }).operations)[0];
  operation.code = {
    kind: "BUILTIN_ENTRYPOINT", entrypoint: "verico.builtin.linear-regression.train",
    runtime: { name: "verico-linear-runner", version: "1.0.0", digest: null, container_image: null, container_digest: null },
    dependencies: [],
  };
  operation.configuration = { algorithm: "ordinary-least-squares", x_field: "x", y_field: "y", id_field: "id" };
  const parsed = parseWorkloadDeclaration(declaration);
  assert.equal(parsed.identity.workload_type, "BUILTIN_LINEAR_REGRESSION");

  const samples = parseLinearJsonl('{"id":"a","x":"0","y":"2"}\n{"id":"b","x":"1","y":"5"}\n');
  const adapter = new LinearRegressionAdapter();
  assert.doesNotThrow(() => adapter.verifyOutputSchema(
    '{"id":"linear-model","intercept":"2","mse":"0","samples":2,"slope":"3"}\n', samples.length,
  ));
  assert.throws(() => adapter.verifyOutputSchema(
    '{"id":"linear-model","intercept":"2","mse":"0","samples":3,"slope":"3"}\n', samples.length,
  ), /signed schema/);
});

test("dynamic Python bundle declaration and map output remain strictly bounded", () => {
  const declaration = structuredClone(declarationFromVistaSubmission(submission, "8".repeat(64))) as unknown as Record<string, unknown>;
  (declaration.identity as Record<string, unknown>).workload_type = "PYTHON_CONTAINER_TASK";
  const operation = ((declaration.graph as { operations: Array<Record<string, unknown>> }).operations)[0];
  operation.code = {
    kind: "PYTHON_FUNCTION_BUNDLE", entrypoint: "verico.python.map",
    runtime: { name: "verico-python-task", version: "3.12.10", digest: null, container_image: null, container_digest: null },
    dependencies: [],
    package: {
      format: "verico-python-function-v1", encoding: "base64", content_hash: "a".repeat(64),
      size_bytes: 4, content_base64: "dGVzdA==", function_name: "transform",
      python_version: "3.12.10", cloudpickle_version: "3.1.2",
    },
  };
  operation.configuration = { protocol: "json-row-v1", id_field: "id" };
  assert.equal(parseWorkloadDeclaration(declaration).identity.workload_type, "PYTHON_CONTAINER_TASK");

  const rows = parsePythonTaskJsonl('{"id":"a","value":"6"}\n');
  assert.doesNotThrow(() => new PythonTaskAdapter().verifyOutputSchema(
    '{"id":"a","result":"42"}\n', rows.map((row) => row.id), { id: "string", result: "string" },
  ));
  assert.throws(() => new PythonTaskAdapter().verifyOutputSchema(
    '{"id":"a","result":42}\n', ["a"], { id: "string", result: "string" },
  ), /declared schema/);
});

function manifest(): JobManifest {
  const artifact = { artifact_id: "artifact_model", artifact_type: "MODEL" as const, source_type: "HUGGINGFACE" as const,
    source_location: "sshleifer/tiny-gpt2", revision: "a".repeat(40), filename: null,
    content_hash: "d".repeat(64), size_bytes: 1, metadata: {} };
  return {
    schema_version: 1, job_id: "job_test", workload_id: "workload_test", workload_ir_hash: "e".repeat(64),
    requester_id: "user_test", workload_type: "HUGGINGFACE_TEXT_GENERATION", adapter_version: "vista.huggingface.text-generation/1.0.0",
    display_name: "test", description: "", runtime: { backend: "VERICO_HF_RUNNER", version: "verico-hf-runner/1.0.0",
      runtime_digest: `sha256:${"f".repeat(64)}`, isolation: "CONTAINER_OR_CONTROLLED_SUBPROCESS", network_during_execution: false },
    model_source: artifact, model_artifacts: [], input_source: { ...artifact, artifact_id: "artifact_input", artifact_type: "DATASET", source_type: "VERICO_STORAGE" },
    input_artifact_hashes: ["d".repeat(64)], output_specification: { format: "JSONL", schema: { id: "string", text: "string" }, preserve_input_order: true },
    entrypoint: "verico.huggingface.text-generation", task_configuration: { task: "text-generation", max_new_tokens: 8, temperature: 0, top_p: 1, do_sample: false, return_full_text: false, prompt_field: "prompt", id_field: "id" },
    random_seed_policy: { mode: "FIXED_PER_VWU", base_seed: 7 }, numerical_policy: { dtype: "FLOAT32", deterministic_algorithms: true, quantization: "NONE" },
    resource_constraints: { required_gpu: false, minimum_vram_mb: 0, minimum_system_ram_mb: 1024, required_runtime: "PYTHON_TRANSFORMERS", required_capabilities: [], maximum_artifact_download_bytes: 1 },
    budget: { maximum_cost_micros: 100_000, currency: "USD", settlement: "SANDBOX_ONLY" }, deadline: null,
    verification_policy: { strategy: "DETERMINISTIC_REPLICATION", audit_probability: 0.05, high_value_job_audit_probability: 0.25, new_node_audit_probability: 0.35, high_value_threshold_micros: 5_000_000, output_predicates: ["JSONL_SCHEMA"], comparison: { mode: "EXACT_UTF8", cross_gpu_tolerance_note: "exact" } },
    security_policy: { class_a_only: true, requester_code_allowed: false, network_during_execution: false, public_data_only: true, immutable_model_revision_required: true },
    created_at: "2026-08-27T00:00:00.000Z", status: "QUEUED",
  };
}
