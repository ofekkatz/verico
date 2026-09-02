import { InputError } from "../validation";
import type {
  WorkloadCode, WorkloadConstraints, WorkloadDeclaration, WorkloadInput,
  WorkloadOperation, WorkloadOutput, WorkloadResources, WorkloadVerification,
} from "./types";

const MAX_INLINE_BYTES = 5_000_000;

export function parseWorkloadDeclaration(value: Record<string, unknown>): WorkloadDeclaration {
  rejectUnknown(value, new Set(["schema_version", "identity", "display_name", "description", "graph", "inputs", "resources", "constraints", "verification", "outputs"]));
  if (value.schema_version !== 1) throw new InputError("Unsupported Workload IR schema_version", "unsupported_workload_version", 422);
  const identity = record(value.identity, "identity");
  rejectUnknown(identity, new Set(["workload_type", "workload_version"]), "identity");
  const workloadType = enumValue(identity.workload_type, [
    "HUGGINGFACE_BATCH_INFERENCE", "PYTHON_CONTAINER_TASK", "BUILTIN_LINEAR_REGRESSION",
  ] as const, "identity.workload_type");
  const graph = record(value.graph, "graph");
  rejectUnknown(graph, new Set(["operations"]), "graph");
  if (!Array.isArray(graph.operations) || graph.operations.length < 1 || graph.operations.length > 64) {
    throw new InputError("graph.operations must contain 1-64 operations");
  }
  const operations = graph.operations.map((item, index) => parseOperation(record(item, `graph.operations[${index}]`), index));
  validateDag(operations);
  if (!Array.isArray(value.inputs) || value.inputs.length < 1 || value.inputs.length > 64) throw new InputError("inputs must contain 1-64 declarations");
  const inputs = value.inputs.map((item, index) => parseInput(record(item, `inputs[${index}]`), index));
  const inputIds = new Set(inputs.map((item) => item.input_id));
  for (const operation of operations) {
    for (const inputId of operation.input_ids) if (!inputIds.has(inputId)) throw new InputError(`Operation ${operation.operation_id} references unknown input ${inputId}`);
  }
  const resources = parseResources(record(value.resources, "resources"));
  const constraints = parseConstraints(record(value.constraints, "constraints"));
  const verification = parseVerification(record(value.verification, "verification"));
  if (!Array.isArray(value.outputs) || value.outputs.length < 1 || value.outputs.length > 64) throw new InputError("outputs must contain 1-64 declarations");
  const outputs = value.outputs.map((item, index) => parseOutput(record(item, `outputs[${index}]`), index));

  if (operations.some((operation) => operation.parallelism === "SYNCHRONIZED" || operation.synchronization !== "NONE")) {
    throw new InputError(
      "This workload requires worker-to-worker synchronization. Verico currently executes Class A independent work only.",
      "class_a_incompatible", 422,
    );
  }
  if (operations.some((operation) => operation.state === "STATEFUL" || operation.parallelism === "STATEFUL_SINGLE_NODE")) {
    throw new InputError("Stateful operations are represented by Workload IR but are not executable in the Class A MVP", "unsupported_state_semantics", 422);
  }
  if (constraints.network_during_execution) throw new InputError("Network access during execution is not supported by the Class A MVP", "unsupported_capability", 422);
  if (workloadType === "PYTHON_CONTAINER_TASK") {
    if (operations.length !== 1 || operations[0].operation_type !== "MAP") {
      throw new InputError("Dynamic Python currently supports one independent map operation", "unsupported_workload", 422);
    }
    if (operations[0].code.kind === "OCI_CONTAINER") {
      if (!operations[0].code.runtime.container_digest) {
        throw new InputError("Python containers require an immutable OCI digest", "unsafe_code_package", 422);
      }
      throw new InputError("Requester-selected OCI images are not enabled; use the fixed Verico Python task sandbox", "unsupported_workload", 422);
    }
    const taskPackage = operations[0].code.package;
    if (operations[0].code.kind !== "PYTHON_FUNCTION_BUNDLE"
      || operations[0].code.entrypoint !== "verico.python.map" || !taskPackage) {
      throw new InputError("Dynamic Python requires a signed function bundle for the fixed sandbox", "unsafe_code_package", 422);
    }
    if (operations[0].code.dependencies.length !== 0) {
      throw new InputError("Dynamic task dependencies are not enabled in the first sandbox version", "unsupported_dependency", 422);
    }
    const configuration = operations[0].configuration;
    rejectUnknown(configuration, new Set(["protocol", "id_field"]), "operation.configuration");
    if (configuration.protocol !== "json-row-v1" || configuration.id_field !== "id") {
      throw new InputError("Dynamic Python requires the json-row-v1 protocol and id field", "unsupported_workload", 422);
    }
    if (resources.gpu_required) {
      throw new InputError("The first dynamic Python sandbox is CPU-only", "unsupported_capability", 422);
    }
  }
  if (workloadType === "BUILTIN_LINEAR_REGRESSION") {
    if (operations.length !== 1 || operations[0].operation_type !== "MAP"
      || operations[0].code.kind !== "BUILTIN_ENTRYPOINT"
      || operations[0].code.entrypoint !== "verico.builtin.linear-regression.train") {
      throw new InputError("Linear regression requires the fixed Verico built-in entrypoint", "unsupported_workload", 422);
    }
    const configuration = operations[0].configuration;
    rejectUnknown(configuration, new Set(["algorithm", "x_field", "y_field", "id_field"]), "operation.configuration");
    if (configuration.algorithm !== "ordinary-least-squares" || configuration.x_field !== "x"
      || configuration.y_field !== "y" || configuration.id_field !== "id") {
      throw new InputError("Linear regression configuration is not supported", "unsupported_workload", 422);
    }
    if (resources.gpu_required) throw new InputError("The built-in linear regression test is CPU-only");
  } else if (workloadType === "HUGGINGFACE_BATCH_INFERENCE"
    && (operations.length !== 1 || operations[0].operation_type !== "MAP"
      || operations[0].code.entrypoint !== "verico.huggingface.text-generation")) {
    throw new InputError("The executable MVP supports one Hugging Face text-generation map operation", "unsupported_workload", 422);
  }

  return {
    schema_version: 1,
    identity: { workload_type: workloadType, workload_version: text(identity.workload_version, "identity.workload_version", 1, 32) },
    display_name: text(value.display_name, "display_name", 3, 120),
    description: text(value.description ?? "", "description", 0, 2_000),
    graph: { operations }, inputs, resources, constraints, verification, outputs,
  };
}

function parseOperation(value: Record<string, unknown>, index: number): WorkloadOperation {
  const name = `graph.operations[${index}]`;
  rejectUnknown(value, new Set(["operation_id", "operation_type", "code", "input_ids", "output_ids", "upstream_operation_ids", "artifacts", "parallelism", "state", "synchronization", "randomness", "deterministic", "configuration"]), name);
  if (value.operation_type !== "MAP") throw new InputError(`${name}.operation_type is not implemented`);
  const code = parseCode(record(value.code, `${name}.code`), `${name}.code`);
  const randomness = record(value.randomness, `${name}.randomness`);
  rejectUnknown(randomness, new Set(["mode", "base_seed"]), `${name}.randomness`);
  if (randomness.mode !== "FIXED_PER_PARTITION") throw new InputError(`${name}.randomness.mode is unsupported`);
  if (typeof value.deterministic !== "boolean") throw new InputError(`${name}.deterministic must be boolean`);
  if (!value.deterministic) throw new InputError("The current verification path requires deterministic operations", "unsupported_nondeterminism", 422);
  return {
    operation_id: identifier(value.operation_id, `${name}.operation_id`), operation_type: "MAP", code,
    input_ids: stringArray(value.input_ids, `${name}.input_ids`, 1, 16),
    output_ids: stringArray(value.output_ids, `${name}.output_ids`, 1, 16),
    upstream_operation_ids: stringArray(value.upstream_operation_ids, `${name}.upstream_operation_ids`, 0, 63),
    artifacts: artifactArray(value.artifacts, `${name}.artifacts`),
    parallelism: enumValue(value.parallelism, ["INDEPENDENT", "STATEFUL_SINGLE_NODE", "SYNCHRONIZED"] as const, `${name}.parallelism`),
    state: enumValue(value.state, ["STATELESS", "STATEFUL"] as const, `${name}.state`),
    synchronization: enumValue(value.synchronization, ["NONE", "WORKER_TO_WORKER"] as const, `${name}.synchronization`),
    randomness: { mode: "FIXED_PER_PARTITION", base_seed: integer(randomness.base_seed, `${name}.randomness.base_seed`, 0, 2_147_483_647) },
    deterministic: true,
    configuration: record(value.configuration, `${name}.configuration`),
  };
}

function parseCode(value: Record<string, unknown>, name: string): WorkloadCode {
  rejectUnknown(value, new Set(["kind", "entrypoint", "runtime", "dependencies", "package"]), name);
  const runtime = record(value.runtime, `${name}.runtime`);
  rejectUnknown(runtime, new Set(["name", "version", "digest", "container_image", "container_digest"]), `${name}.runtime`);
  const dependencies = Array.isArray(value.dependencies) ? value.dependencies.map((item, index) => {
    const dependency = record(item, `${name}.dependencies[${index}]`);
    rejectUnknown(dependency, new Set(["name", "version", "hash"]), `${name}.dependencies[${index}]`);
    return { name: text(dependency.name, "dependency.name", 1, 100), version: text(dependency.version, "dependency.version", 1, 100), hash: nullableDigest(dependency.hash, "dependency.hash") };
  }) : (() => { throw new InputError(`${name}.dependencies must be an array`); })();
  const kind = enumValue(value.kind, ["BUILTIN_ENTRYPOINT", "OCI_CONTAINER", "PYTHON_FUNCTION_BUNDLE"] as const, `${name}.kind`);
  const taskPackage = value.package === undefined ? null : parsePythonPackage(record(value.package, `${name}.package`), `${name}.package`);
  if (kind === "PYTHON_FUNCTION_BUNDLE" && !taskPackage) throw new InputError(`${name}.package is required`);
  if (kind !== "PYTHON_FUNCTION_BUNDLE" && taskPackage) throw new InputError(`${name}.package is allowed only for Python function bundles`);
  return {
    kind,
    entrypoint: text(value.entrypoint, `${name}.entrypoint`, 3, 200),
    runtime: {
      name: text(runtime.name, `${name}.runtime.name`, 1, 100), version: text(runtime.version, `${name}.runtime.version`, 1, 100),
      digest: nullableDigest(runtime.digest, `${name}.runtime.digest`),
      container_image: nullableText(runtime.container_image, `${name}.runtime.container_image`, 300),
      container_digest: nullableDigest(runtime.container_digest, `${name}.runtime.container_digest`),
    }, dependencies, ...(taskPackage ? { package: taskPackage } : {}),
  };
}

function parsePythonPackage(value: Record<string, unknown>, name: string): NonNullable<WorkloadCode["package"]> {
  rejectUnknown(value, new Set([
    "format", "encoding", "content_hash", "size_bytes", "content_base64",
    "function_name", "python_version", "cloudpickle_version",
  ]), name);
  if (value.format !== "verico-python-function-v1" || value.encoding !== "base64" || value.python_version !== "3.12.10") {
    throw new InputError(`${name} uses an unsupported task bundle format or Python runtime`);
  }
  const contentHash = text(value.content_hash, `${name}.content_hash`, 64, 64);
  if (!/^[a-f0-9]{64}$/.test(contentHash)) throw new InputError(`${name}.content_hash is malformed`);
  const sizeBytes = integer(value.size_bytes, `${name}.size_bytes`, 1, 1_000_000);
  const contentBase64 = text(value.content_base64, `${name}.content_base64`, 4, 1_400_000);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(contentBase64)) throw new InputError(`${name}.content_base64 is malformed`);
  return {
    format: "verico-python-function-v1", encoding: "base64", content_hash: contentHash,
    size_bytes: sizeBytes, content_base64: contentBase64,
    function_name: identifier(value.function_name, `${name}.function_name`),
    python_version: "3.12.10",
    cloudpickle_version: text(value.cloudpickle_version, `${name}.cloudpickle_version`, 1, 32),
  };
}

function parseInput(value: Record<string, unknown>, index: number): WorkloadInput {
  const name = `inputs[${index}]`;
  rejectUnknown(value, new Set(["input_id", "source", "artifact_id", "inline_jsonl", "schema", "count", "content_hash"]), name);
  const source = enumValue(value.source, ["INLINE_JSONL", "VERICO_ARTIFACT"] as const, `${name}.source`);
  const inline = nullableText(value.inline_jsonl, `${name}.inline_jsonl`, MAX_INLINE_BYTES);
  if (source === "INLINE_JSONL" && !inline) throw new InputError(`${name}.inline_jsonl is required`);
  if (source === "VERICO_ARTIFACT" && typeof value.artifact_id !== "string") throw new InputError(`${name}.artifact_id is required`);
  return {
    input_id: identifier(value.input_id, `${name}.input_id`), source,
    artifact_id: nullableText(value.artifact_id, `${name}.artifact_id`, 128), inline_jsonl: inline,
    schema: stringRecord(value.schema, `${name}.schema`), count: value.count === null ? null : integer(value.count, `${name}.count`, 0, 100_000_000),
    content_hash: nullableDigest(value.content_hash, `${name}.content_hash`),
  };
}

function parseResources(value: Record<string, unknown>): WorkloadResources {
  rejectUnknown(value, new Set(["gpu_required", "minimum_vram_mb", "minimum_system_ram_mb", "minimum_cpu_cores", "minimum_disk_bytes", "required_capabilities", "dtype", "preferred_hardware"]), "resources");
  if (typeof value.gpu_required !== "boolean") throw new InputError("resources.gpu_required must be boolean");
  return {
    gpu_required: value.gpu_required,
    minimum_vram_mb: integer(value.minimum_vram_mb, "resources.minimum_vram_mb", 0, 196_608),
    minimum_system_ram_mb: integer(value.minimum_system_ram_mb, "resources.minimum_system_ram_mb", 1_024, 1_048_576),
    minimum_cpu_cores: integer(value.minimum_cpu_cores, "resources.minimum_cpu_cores", 1, 1_024),
    minimum_disk_bytes: integer(value.minimum_disk_bytes, "resources.minimum_disk_bytes", 0, Number.MAX_SAFE_INTEGER),
    required_capabilities: stringArray(value.required_capabilities, "resources.required_capabilities", 0, 64),
    dtype: enumValue(value.dtype, ["AUTO", "FLOAT32", "FLOAT16", "BFLOAT16"] as const, "resources.dtype"),
    preferred_hardware: nullableText(value.preferred_hardware, "resources.preferred_hardware", 160),
  };
}

function parseConstraints(value: Record<string, unknown>): WorkloadConstraints {
  rejectUnknown(value, new Set(["maximum_cost_micros", "deadline", "minimum_reliability", "allowed_regions", "public_data_only", "network_during_execution", "optimization"]), "constraints");
  if (value.public_data_only !== true) throw new InputError("The MVP accepts only public or non-sensitive data", "data_policy_ack_required", 422);
  if (typeof value.network_during_execution !== "boolean") throw new InputError("constraints.network_during_execution must be boolean");
  const deadline = nullableText(value.deadline, "constraints.deadline", 40);
  if (deadline && !Number.isFinite(new Date(deadline).getTime())) throw new InputError("constraints.deadline must be an ISO timestamp");
  const reliability = number(value.minimum_reliability, "constraints.minimum_reliability", 0.5, 0.999);
  return {
    maximum_cost_micros: integer(value.maximum_cost_micros, "constraints.maximum_cost_micros", 1_000, 25_000_000),
    deadline: deadline ? new Date(deadline).toISOString() : null, minimum_reliability: reliability,
    allowed_regions: stringArray(value.allowed_regions, "constraints.allowed_regions", 0, 64), public_data_only: true,
    network_during_execution: value.network_during_execution,
    optimization: enumValue(value.optimization, ["COST", "LATENCY"] as const, "constraints.optimization"),
  };
}

function parseVerification(value: Record<string, unknown>): WorkloadVerification {
  rejectUnknown(value, new Set(["mode", "reproducibility", "output_predicates", "pomc"]), "verification");
  const pomc = record(value.pomc, "verification.pomc");
  if (value.mode !== "DETERMINISTIC_REPLICATION" || value.reproducibility !== "DETERMINISTIC" || pomc.required !== true || pomc.protocol !== "vista-receipt-v1") {
    throw new InputError("The current executable verification contract is deterministic replication with VISTA POMC receipts");
  }
  return { mode: "DETERMINISTIC_REPLICATION", reproducibility: "DETERMINISTIC", output_predicates: stringArray(value.output_predicates, "verification.output_predicates", 1, 32), pomc: { required: true, protocol: "vista-receipt-v1" } };
}

function parseOutput(value: Record<string, unknown>, index: number): WorkloadOutput {
  const name = `outputs[${index}]`;
  rejectUnknown(value, new Set(["output_id", "schema", "aggregation", "ordering", "destination"]), name);
  if (value.aggregation !== "ORDERED_CONCATENATION" || value.ordering !== "STABLE_INPUT_ORDER" || value.destination !== "VERICO_STORAGE") throw new InputError(`${name} uses unsupported output semantics`);
  return { output_id: identifier(value.output_id, `${name}.output_id`), schema: stringRecord(value.schema, `${name}.schema`), aggregation: "ORDERED_CONCATENATION", ordering: "STABLE_INPUT_ORDER", destination: "VERICO_STORAGE" };
}

function validateDag(operations: WorkloadOperation[]): void {
  const byId = new Map(operations.map((operation) => [operation.operation_id, operation]));
  if (byId.size !== operations.length) throw new InputError("Operation IDs must be unique");
  const visiting = new Set<string>(); const visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new InputError("The workload graph contains a cycle", "invalid_workload_graph", 422);
    if (visited.has(id)) return;
    const operation = byId.get(id); if (!operation) throw new InputError(`Unknown upstream operation ${id}`);
    visiting.add(id);
    for (const upstream of operation.upstream_operation_ids) visit(upstream);
    visiting.delete(id); visited.add(id);
  };
  for (const operation of operations) visit(operation.operation_id);
}

function artifactArray(value: unknown, name: string): WorkloadOperation["artifacts"] {
  if (!Array.isArray(value) || value.length > 64) throw new InputError(`${name} must be an array with at most 64 entries`);
  return value.map((item, index) => {
    const artifact = record(item, `${name}[${index}]`);
    const required = ["artifact_id", "artifact_type", "source_type", "source_location", "revision", "filename", "content_hash", "size_bytes", "metadata"];
    rejectUnknown(artifact, new Set(required), `${name}[${index}]`);
    const digest = text(artifact.content_hash, `${name}[${index}].content_hash`, 64, 64);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new InputError(`${name}[${index}].content_hash is malformed`);
    return {
      artifact_id: identifier(artifact.artifact_id, `${name}[${index}].artifact_id`),
      artifact_type: enumValue(artifact.artifact_type, ["MODEL", "MODEL_WEIGHTS", "TOKENIZER", "DATASET", "INPUT_FILE", "CONTAINER", "ADAPTER", "CONFIG", "OUTPUT"] as const, `${name}[${index}].artifact_type`),
      source_type: enumValue(artifact.source_type, ["HUGGINGFACE", "DIRECT_UPLOAD", "VERICO_STORAGE", "URL", "LOCAL_CACHE"] as const, `${name}[${index}].source_type`),
      source_location: text(artifact.source_location, `${name}[${index}].source_location`, 1, 1_000),
      revision: nullableText(artifact.revision, `${name}[${index}].revision`, 256), filename: nullableText(artifact.filename, `${name}[${index}].filename`, 512),
      content_hash: digest, size_bytes: integer(artifact.size_bytes, `${name}[${index}].size_bytes`, 0, Number.MAX_SAFE_INTEGER), metadata: record(artifact.metadata, `${name}[${index}].metadata`),
    };
  });
}

function record(value: unknown, name: string): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`${name} must be an object`); return value as Record<string, unknown>; }
function text(value: unknown, name: string, minimum: number, maximum: number): string { if (typeof value !== "string" || value.length < minimum || value.length > maximum) throw new InputError(`${name} must be ${minimum}-${maximum} characters`); return value; }
function nullableText(value: unknown, name: string, maximum: number): string | null { return value === null ? null : text(value, name, 1, maximum); }
function nullableDigest(value: unknown, name: string): string | null { if (value === null) return null; const result = text(value, name, 64, 71); if (!/^(?:sha256:)?[a-f0-9]{64}$/.test(result)) throw new InputError(`${name} must be a SHA-256 digest`); return result; }
function identifier(value: unknown, name: string): string { const result = text(value, name, 1, 128); if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(result)) throw new InputError(`${name} is malformed`); return result; }
function integer(value: unknown, name: string, minimum: number, maximum: number): number { if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) throw new InputError(`${name} is outside its allowed range`); return Number(value); }
function number(value: unknown, name: string, minimum: number, maximum: number): number { if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) throw new InputError(`${name} is outside its allowed range`); return value; }
function enumValue<const T extends readonly string[]>(value: unknown, options: T, name: string): T[number] { if (typeof value !== "string" || !options.includes(value)) throw new InputError(`${name} is unsupported`); return value as T[number]; }
function stringArray(value: unknown, name: string, minimum: number, maximum: number): string[] { if (!Array.isArray(value) || value.length < minimum || value.length > maximum || value.some((item) => typeof item !== "string" || item.length < 1 || item.length > 200)) throw new InputError(`${name} must contain ${minimum}-${maximum} strings`); return value as string[]; }
function stringRecord(value: unknown, name: string): Record<string, string> { const result = record(value, name); if (Object.keys(result).length > 64 || Object.values(result).some((item) => typeof item !== "string")) throw new InputError(`${name} must map strings to strings`); return result as Record<string, string>; }
function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, name = "workload"): void { const unknown = Object.keys(value).filter((key) => !allowed.has(key)); if (unknown.length) throw new InputError(`${name} contains unsupported fields: ${unknown.join(", ")}`); }
