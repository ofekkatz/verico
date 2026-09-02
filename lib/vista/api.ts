import {
  authenticateCustomer, authenticateNode, authenticateNodeControl, requireScope,
  type CustomerPrincipal, type NodePrincipal,
} from "../auth";
import {
  canonicalJson, constantTimeStringEqual, randomId, randomSecret, sha256Hex,
} from "../crypto";
import { applyRateLimit, insertAuditEvent, rawDb } from "../db";
import { releaseJobReservation, reserveAndCreateJob } from "../ledger";
import {
  nodeLifecycle, publicNodeLifecycle, requestNodeRevocation, terminalNodeControl, type NodeLifecycle,
} from "../nodes/lifecycle";
import { runtimeEnv } from "../runtime";
import { idempotencyKey, InputError, readJsonObject } from "../validation";
import {
  authoritativeWorkload, declarationFromAuthoritative, declarationFromVistaSubmission,
  vistaSubmissionFromWorkload,
} from "../workloads/compiler";
import { planIndependentMap } from "../workloads/planner";
import type { PlanningNodeSnapshot, VistaExecutionPlan, WorkloadIR } from "../workloads/types";
import { parseWorkloadDeclaration } from "../workloads/validation";
import { aggregateVistaJob } from "./aggregation";
import {
  executionConfigurationHashInput, HuggingFaceInferenceAdapter, LinearRegressionAdapter,
  parseLinearJsonl, parsePythonTaskJsonl, PythonTaskAdapter,
  type LinearSample, type PartitionedWorkUnit, type PythonTaskRow,
} from "./adapter";
import { resolveHuggingFaceModel } from "./huggingface";
import { signLeasePayload } from "./lease";
import { nodeReady, parseNodePreferences, parseNodeRegistration } from "./node";
import {
  chooseBestAssignment, eligible, predictRuntime, type SchedulableNode, type SchedulableVwu,
} from "./scheduler";
import type {
  ArtifactReference, JobManifest, SignedVistaLease, VerifiableWorkUnit, VerificationPolicy,
} from "./types";
import {
  LINEAR_ADAPTER_VERSION, LINEAR_RUNTIME_VERSION, PYTHON_TASK_ADAPTER_VERSION,
  PYTHON_TASK_IMAGE_DIGEST, PYTHON_TASK_RUNTIME_VERSION, VISTA_ADAPTER_VERSION, VISTA_RUNTIME_VERSION,
} from "./types";
import { parsePromptJsonl, parseVistaSubmission } from "./validation";
import {
  compareReplicatedOutputs, parseVistaReceipt, shouldAuditResult, verifyReceiptBindings,
} from "./verification";

type JobRow = {
  id: string; organization_id: string; model_id: string; input_sha256: string; idempotency_key: string;
  status: string; settled_at: string | null; output_object_key: string | null; estimated_cost_micros: number;
};

type VwuRow = {
  id: string; job_id: string; sequence_index: number; status: VerifiableWorkUnit["status"];
  runtime_reference_json: string; model_references_json: string; input_references_json: string;
  entrypoint: JobManifest["entrypoint"]; arguments_json: string; seed: number; required_gpu: number;
  minimum_vram_mb: number; minimum_system_ram_mb: number; required_runtime: string;
  required_capabilities_json: string; estimated_work_units: number; estimated_runtime_reference_seconds: number;
  estimated_memory_mb: number; verification_mode: "DETERMINISTIC_REPLICATION"; verification_config_json: string;
  maximum_price_micros: number; attempt_count: number; max_attempts: number; audit_status: string;
  audit_exclude_node_id: string | null; primary_receipt_id: string | null; accepted_output_reference: string | null;
  accepted_receipt_id: string | null; created_at: string; updated_at: string; deadline_at: string;
  manifest_hash: string; manifest_json: string; job_maximum_cost_micros: number;
};

type WorkloadContext = { id: string; irHash: string; workload: WorkloadIR };
type PythonTaskPackage = NonNullable<WorkloadIR["graph"]["operations"][number]["code"]["package"]>;

export async function handleVistaApi(request: Request, path: string[], requestId: string): Promise<Response | null> {
  if (request.method === "GET") return handleGet(request, path, requestId);
  if (request.method === "POST") return handlePost(request, path, requestId);
  return null;
}

async function handleGet(request: Request, path: string[], requestId: string): Promise<Response | null> {
  if (path[0] === "workloads") {
    const customer = await requireBuyer(request, requestId, "jobs:read");
    if (customer instanceof Response) return customer;
    if (path.length === 1) return listWorkloads(customer, requestId);
    if (path.length === 2) return workloadDetail(customer, safeId(path[1], "workload id"), requestId);
  }

  if (path[0] === "artifacts") {
    const customer = await requireBuyer(request, requestId, "jobs:read");
    if (customer instanceof Response) return customer;
    if (path.length === 1) return listArtifacts(customer, requestId);
    if (path.length === 2) return artifactDetail(customer, safeId(path[1], "artifact id"), requestId);
  }

  if (path.length === 2 && path[0] === "models" && path[1] === "resolve") {
    const customer = await requireBuyer(request, requestId, "jobs:write");
    if (customer instanceof Response) return customer;
    const url = new URL(request.url);
    const repo = url.searchParams.get("repo_id") ?? "";
    const revision = url.searchParams.get("revision") ?? "main";
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !/^[A-Za-z0-9._/-]{1,128}$/.test(revision)) {
      throw new InputError("Enter a valid Hugging Face repository and revision");
    }
    const model = await resolveHuggingFaceModel(repo, revision);
    return json({ model: publicResolvedModel(model) }, 200, requestId);
  }

  if (path[0] === "jobs") {
    const customer = await requireBuyer(request, requestId, "jobs:read");
    if (customer instanceof Response) return customer;
    if (path.length === 1) return listVistaJobs(customer, requestId);
    const jobId = safeId(path[1], "job id");
    const job = await ownedVistaJob(customer.organizationId, jobId);
    if (!job) return problem(404, "not_found", "Job not found", requestId);
    if (path.length === 3 && path[2] === "output") return vistaOutput(job, requestId);
    if (path.length === 3 && path[2] === "results") return vistaOutput(job, requestId);
    if (path.length === 3 && path[2] === "logs") return vistaJobLogs(customer.organizationId, jobId, requestId);
    if (path.length === 2) return vistaJobDetail(customer.organizationId, jobId, requestId);
  }

  if (path[0] === "nodes") {
    const customer = await requireProvider(request, requestId);
    if (customer instanceof Response) return customer;
    if (path.length === 1) return listVistaNodes(customer, requestId);
    if (path.length === 2) return vistaNodeDetail(customer, safeId(path[1], "computer id"), requestId);
  }
  return null;
}

async function handlePost(request: Request, path: string[], requestId: string): Promise<Response | null> {
  if (path.length === 1 && path[0] === "workloads") return createWorkload(request, requestId);
  if (path.length === 2 && path[0] === "workloads" && path[1] === "estimate") return estimateWorkload(request, requestId);
  if (path.length === 1 && path[0] === "artifacts") return registerArtifact(request, requestId);
  if (path.length === 2 && path[0] === "submissions" && path[1] === "inspect") return inspectSubmission(request, requestId);
  if (path.length === 1 && path[0] === "jobs") return createVistaJob(request, requestId);
  if (path.length === 3 && path[0] === "jobs" && path[2] === "cancel") return cancelVistaJob(request, safeId(path[1], "job id"), requestId);
  if (path.length === 2 && path[0] === "nodes" && path[1] === "register") return registerVistaNode(request, requestId);
  if (path.length === 3 && path[0] === "nodes" && path[2] === "revoke") return revokeVistaNode(request, safeId(path[1], "computer id"), requestId);
  if (path.length === 3 && path[0] === "nodes" && path[2] === "preferences") return updateNodePreferences(request, safeId(path[1], "computer id"), requestId);
  if (path.length === 3 && path[0] === "nodes" && path[2] === "heartbeat") return nodeHeartbeat(request, safeId(path[1], "computer id"), requestId);
  if (path.length === 2 && path[0] === "leases" && path[1] === "claim") return claimVistaLease(request, requestId);
  if (path.length === 3 && path[0] === "leases" && path[2] === "heartbeat") return heartbeatVistaLease(request, safeId(path[1], "lease id"), requestId);
  if (path.length === 3 && path[0] === "leases" && path[2] === "fail") return failVistaLease(request, safeId(path[1], "lease id"), requestId);
  if (path.length === 3 && path[0] === "leases" && path[2] === "complete") return completeVistaLease(request, safeId(path[1], "lease id"), requestId);
  if (path.length === 2 && path[0] === "maintenance" && path[1] === "reap") return reapVistaEndpoint(request, requestId);
  return null;
}

async function createWorkload(request: Request, requestId: string): Promise<Response> {
  const customer = await requireBuyer(request, requestId, "jobs:write");
  if (customer instanceof Response) return customer;
  if (!await applyRateLimit(`workload:create:${customer.actorId}`, 30, 60)) return problem(429, "rate_limit_exceeded", "Workload submission limit reached", requestId);
  const idem = idempotencyKey(request);
  const parsedDeclaration = parseWorkloadDeclaration(await readJsonObject(request, 5_500_000));
  const primaryInputId = parsedDeclaration.graph.operations[0].input_ids[0];
  const primaryInput = parsedDeclaration.inputs.find((input) => input.input_id === primaryInputId);
  if (!primaryInput?.inline_jsonl) throw new InputError("The current executable profile requires inline JSONL input", "unsupported_input_source", 422);
  const linear = parsedDeclaration.identity.workload_type === "BUILTIN_LINEAR_REGRESSION";
  const pythonTask = parsedDeclaration.identity.workload_type === "PYTHON_CONTAINER_TASK";
  const logicalRows = linear ? parseLinearJsonl(primaryInput.inline_jsonl)
    : pythonTask ? parsePythonTaskJsonl(primaryInput.inline_jsonl) : parsePromptJsonl(primaryInput.inline_jsonl);
  const normalizedJsonl = `${logicalRows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  const normalizedHash = await sha256Hex(normalizedJsonl);
  const taskPackage = pythonTask ? parsedDeclaration.graph.operations[0].code.package : null;
  const taskBundle = taskPackage ? decodeBase64(taskPackage.content_base64) : null;
  if (pythonTask) {
    if (!taskPackage || !taskBundle || taskBundle.byteLength !== taskPackage.size_bytes
      || await sha256Hex(taskBundle) !== taskPackage.content_hash) {
      throw new InputError("Dynamic Python task bundle failed its declared size or SHA-256 check", "invalid_code_bundle", 422);
    }
    const output = parsedDeclaration.outputs[0];
    if (!output || output.schema.id !== "string" || Object.values(output.schema).some((value) => value !== "string")) {
      throw new InputError("Dynamic Python output schemas must include id and contain string fields only", "unsupported_output_schema", 422);
    }
  }
  const declaration = {
    ...parsedDeclaration,
    inputs: parsedDeclaration.inputs.map((input) => input.input_id === primaryInputId
      ? { ...input, inline_jsonl: normalizedJsonl, count: logicalRows.length, content_hash: normalizedHash }
      : input),
  };
  const existing = await rawDb().prepare(`SELECT id, ir_json, ir_hash, status, job_id FROM workloads
    WHERE organization_id = ? AND idempotency_key = ?`).bind(customer.organizationId, idem)
    .first<{ id: string; ir_json: string; ir_hash: string; status: string; job_id: string | null }>();
  if (existing) {
    const prior = JSON.parse(existing.ir_json) as WorkloadIR;
    if (canonicalJson(declarationFromAuthoritative(prior)) !== canonicalJson(declaration)) {
      return problem(409, "idempotency_conflict", "This Idempotency-Key was already used for a different workload", requestId);
    }
    return workloadSubmissionResponse(customer.organizationId, existing.id, existing.job_id, requestId, true);
  }

  const workloadId = randomId("workload");
  const createdAt = new Date().toISOString();
  const ownerUserId = await requesterUserId(customer);
  const workload = authoritativeWorkload(declaration, {
    workloadId, organizationId: customer.organizationId, createdBy: ownerUserId, createdAt,
  });
  const irHash = await sha256Hex(`verico-workload-ir-v1\0${canonicalJson(workload)}`);
  await rawDb().prepare(`INSERT INTO workloads
    (id, organization_id, created_by, idempotency_key, workload_type, workload_version, ir_json, ir_hash, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PLANNING')`)
    .bind(workloadId, customer.organizationId, workload.identity.created_by, idem, workload.identity.workload_type,
      workload.identity.workload_version, canonicalJson(workload), irHash).run();
  await insertAuditEvent({ actorType: customer.role === "api_key" ? "api_key" : "user", actorId: customer.actorId, action: "workload.created", objectType: "workload", objectId: workloadId, requestId, metadata: { workload_ir_hash: irHash, workload_type: workload.identity.workload_type } });

  if (linear) {
    return createLinearJob(
      customer, idem, requestId, { id: workloadId, irHash, workload },
      normalizedJsonl, logicalRows as LinearSample[],
    );
  }
  if (pythonTask && taskPackage && taskBundle) {
    return createPythonTaskJob(
      customer, idem, requestId, { id: workloadId, irHash, workload }, normalizedJsonl,
      logicalRows as PythonTaskRow[], taskBundle, taskPackage,
    );
  }

  let submission;
  try {
    submission = vistaSubmissionFromWorkload(workload);
  } catch (error) {
    await rawDb().prepare("UPDATE workloads SET status = 'VALIDATION_FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(workloadId).run();
    throw error;
  }
  const headers = new Headers({ "Content-Type": "application/json", "Idempotency-Key": idem });
  const authorization = request.headers.get("authorization");
  const cookie = request.headers.get("cookie");
  if (authorization) headers.set("Authorization", authorization);
  if (cookie) headers.set("Cookie", cookie);
  const internal = new Request(request.url, { method: "POST", headers, body: JSON.stringify(submission) });
  const response = await createVistaJob(internal, requestId, { id: workloadId, irHash, workload });
  if (!response.ok) {
    await rawDb().prepare("UPDATE workloads SET status = 'PLANNING_FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND job_id IS NULL").bind(workloadId).run();
    return response;
  }
  const body = await response.json() as { job: Record<string, unknown>; plan?: Record<string, unknown> };
  return json({ workload: publicWorkload({ id: workloadId, ir_json: canonicalJson(workload), ir_hash: irHash, status: "QUEUED", job_id: String(body.job.id), created_at: createdAt, updated_at: createdAt }), job: body.job, plan: body.plan, idempotent_replay: false }, 201, requestId);
}

async function estimateWorkload(request: Request, requestId: string): Promise<Response> {
  const customer = await requireBuyer(request, requestId, "jobs:write");
  if (customer instanceof Response) return customer;
  const declaration = parseWorkloadDeclaration(await readJsonObject(request, 5_500_000));
  const workload = authoritativeWorkload(declaration, {
    workloadId: "workload_estimate", organizationId: customer.organizationId, createdBy: customer.actorId, createdAt: new Date().toISOString(),
  });
  if (workload.identity.workload_type === "BUILTIN_LINEAR_REGRESSION") {
    const operation = workload.graph.operations[0];
    const input = workload.inputs.find((candidate) => candidate.input_id === operation.input_ids[0]);
    if (!input?.inline_jsonl) throw new InputError("Linear regression requires inline JSONL input");
    const samples = parseLinearJsonl(input.inline_jsonl);
    return json({
      estimate: {
        predicted_runtime_seconds: 5, predicted_cost_micros: 1_000,
        verification_overhead_micros: 50, confidence: "LOW",
      },
      plan: {
        version: 1, optimization: workload.constraints.optimization,
        logical_input_count: samples.length, target_vwu_seconds: 5, estimated_physical_vwu_count: 1,
      },
    }, 200, requestId);
  }
  if (workload.identity.workload_type === "PYTHON_CONTAINER_TASK") {
    const operation = workload.graph.operations[0];
    const input = workload.inputs.find((candidate) => candidate.input_id === operation.input_ids[0]);
    if (!input?.inline_jsonl) throw new InputError("Dynamic Python requires inline JSONL input");
    const rows = parsePythonTaskJsonl(input.inline_jsonl);
    const taskPackage = operation.code.package;
    if (!taskPackage) throw new InputError("Dynamic Python task bundle is missing");
    const bundle = decodeBase64(taskPackage.content_base64);
    if (bundle.byteLength !== taskPackage.size_bytes || await sha256Hex(bundle) !== taskPackage.content_hash) {
      throw new InputError("Dynamic Python task bundle failed its declared size or SHA-256 check", "invalid_code_bundle", 422);
    }
    return json({
      estimate: { predicted_runtime_seconds: Math.max(5, Math.ceil(rows.length / 100)), predicted_cost_micros: 1_000, verification_overhead_micros: 50, confidence: "LOW" },
      plan: { version: 1, optimization: workload.constraints.optimization, logical_input_count: rows.length, target_vwu_seconds: 30, estimated_physical_vwu_count: 1 },
    }, 200, requestId);
  }
  const submission = vistaSubmissionFromWorkload(workload);
  const prompts = parsePromptJsonl(submission.input_jsonl);
  const model = await resolveHuggingFaceModel(submission.model.repo_id, submission.model.revision);
  const adapter = new HuggingFaceInferenceAdapter();
  const resources = adapter.estimateRequirements(submission, model);
  const supply = await planningSupply(resources, model.model_reference.content_hash, workload);
  const plan = planIndependentMap({
    workloadId: workload.identity.workload_id, prompts, maxNewTokens: submission.settings.max_new_tokens,
    maximumCostMicros: submission.budget.maximum_cost_micros,
    optimization: workload.constraints.optimization, nodes: supply,
  });
  return json({
    estimate: plan.estimate,
    plan: {
      version: plan.version, optimization: plan.optimization,
      logical_input_count: plan.logical_input_count, target_vwu_seconds: plan.target_vwu_seconds,
      estimated_physical_vwu_count: plan.physical_vwu_count,
    },
  }, 200, requestId);
}

async function planningSupply(
  resources: JobManifest["resource_constraints"], modelHash: string, workload: WorkloadIR,
): Promise<PlanningNodeSnapshot[]> {
  const rows = await rawDb().prepare(`SELECT n.gpu_model, n.region, n.status AS base_status,
      p.gpu_count, p.vram_available_mb, p.system_ram_mb, p.cpu_cores, p.disk_available_bytes,
      p.runtime_capabilities_json, p.benchmark_profile_json, p.successful_leases, p.failed_leases,
      p.timed_out_leases, p.verification_failures, p.recent_uptime_milli, p.last_seen_at,
      pref.maximum_vram_mb, pref.minimum_rate_micros_per_hour, pref.maximum_download_bytes,
      EXISTS(SELECT 1 FROM vista_node_cache_entries c WHERE c.node_id = n.id AND c.content_hash = ?) AS artifact_cached
    FROM nodes n JOIN vista_node_profiles p ON p.node_id = n.id
      JOIN vista_node_preferences pref ON pref.node_id = n.id
    WHERE n.status = 'active' AND p.readiness_status = 'READY' AND p.availability = 'AVAILABLE'
      AND pref.available = 1 AND p.system_ram_mb >= ? AND p.cpu_cores >= ? AND p.disk_available_bytes >= ?`)
    .bind(modelHash, resources.minimum_system_ram_mb, workload.resources.minimum_cpu_cores, workload.resources.minimum_disk_bytes)
    .all<Record<string, unknown>>();
  const now = Date.now();
  const accepted = rows.results.filter((row) => {
    if (!row.last_seen_at || now - new Date(String(row.last_seen_at)).getTime() > 180_000) return false;
    if (resources.required_gpu && Number(row.gpu_count) < 1) return false;
    const usableVram = Number(row.maximum_vram_mb) > 0
      ? Math.min(Number(row.vram_available_mb), Number(row.maximum_vram_mb)) : Number(row.vram_available_mb);
    if (usableVram < resources.minimum_vram_mb) return false;
    if (workload.constraints.allowed_regions.length && !workload.constraints.allowed_regions.includes(String(row.region))) return false;
    if (workload.resources.preferred_hardware && String(row.gpu_model) !== workload.resources.preferred_hardware) return false;
    const capabilities = safeJsonArray(String(row.runtime_capabilities_json));
    if (!capabilities.includes(resources.required_runtime)) return false;
    if (resources.required_capabilities.some((capability) => !capabilities.includes(capability))) return false;
    return reliabilityForSupply(row) >= workload.constraints.minimum_reliability;
  });
  const grouped = new Map<string, PlanningNodeSnapshot>();
  for (const row of accepted) {
    const hardwareClass = Number(row.gpu_count) > 0 ? String(row.gpu_model || "GPU") : "CPU";
    const cached = Boolean(row.artifact_cached);
    const key = `${hardwareClass}\0${cached}\0${Number(row.minimum_rate_micros_per_hour)}`;
    const benchmark = safeJson(String(row.benchmark_profile_json)) as Record<string, unknown> | null;
    const current = grouped.get(key);
    const snapshot: PlanningNodeSnapshot = current ?? {
      hardware_class: hardwareClass, benchmark_score: 0,
      minimum_rate_micros_per_hour: Number(row.minimum_rate_micros_per_hour),
      reliability: 0, artifact_cached: cached, eligible_nodes: 0,
    };
    const count = snapshot.eligible_nodes;
    snapshot.benchmark_score = (snapshot.benchmark_score * count + Number(benchmark?.benchmark_score ?? 0.05)) / (count + 1);
    snapshot.reliability = (snapshot.reliability * count + reliabilityForSupply(row)) / (count + 1);
    snapshot.eligible_nodes += 1;
    grouped.set(key, snapshot);
  }
  return [...grouped.values()].sort((left, right) => right.benchmark_score - left.benchmark_score);
}

function reliabilityForSupply(row: Record<string, unknown>): number {
  const success = Number(row.successful_leases ?? 0) + 8;
  const failure = Number(row.failed_leases ?? 0) + Number(row.timed_out_leases ?? 0) * 1.5
    + Number(row.verification_failures ?? 0) * 2 + 2;
  return Math.max(0.2, Math.min(0.995, success / (success + failure) * Math.max(0.2, Number(row.recent_uptime_milli ?? 0) / 1_000)));
}

async function listWorkloads(customer: CustomerPrincipal, requestId: string): Promise<Response> {
  const rows = await rawDb().prepare(`SELECT w.*, j.status AS job_status FROM workloads w
    LEFT JOIN jobs j ON j.id = w.job_id WHERE w.organization_id = ? ORDER BY w.created_at DESC LIMIT 100`)
    .bind(customer.organizationId).all<Record<string, unknown>>();
  return json({ workloads: rows.results.map(publicWorkload) }, 200, requestId);
}

async function workloadDetail(customer: CustomerPrincipal, workloadId: string, requestId: string): Promise<Response> {
  const row = await rawDb().prepare(`SELECT w.*, j.status AS job_status FROM workloads w LEFT JOIN jobs j ON j.id = w.job_id
    WHERE w.id = ? AND w.organization_id = ?`).bind(workloadId, customer.organizationId).first<Record<string, unknown>>();
  if (!row) return problem(404, "not_found", "Workload not found", requestId);
  const plan = row.job_id ? await rawDb().prepare("SELECT * FROM vista_execution_plans WHERE workload_id = ?").bind(workloadId).first<Record<string, unknown>>() : null;
  return json({ workload: publicWorkload(row), plan: plan ? publicPlan(plan) : null }, 200, requestId);
}

async function workloadSubmissionResponse(organizationId: string, workloadId: string, jobId: string | null, requestId: string, replay: boolean): Promise<Response> {
  const row = await rawDb().prepare("SELECT * FROM workloads WHERE id = ? AND organization_id = ?").bind(workloadId, organizationId).first<Record<string, unknown>>();
  if (!row) return problem(404, "not_found", "Workload not found", requestId);
  if (!jobId) return json({ workload: publicWorkload(row), job: null, plan: null, idempotent_replay: replay }, 202, requestId);
  const detail = await vistaJobDetail(organizationId, jobId, requestId, replay);
  const body = await detail.json() as Record<string, unknown>;
  return json({ workload: publicWorkload(row), job: body.job, plan: body.plan ?? null, idempotent_replay: replay }, 200, requestId);
}

function publicWorkload(row: Record<string, unknown>): Record<string, unknown> {
  const ir = typeof row.ir_json === "string" ? safeJson(row.ir_json) as WorkloadIR | null : null;
  const jobStatus = typeof row.job_status === "string" ? row.job_status : null;
  return {
    id: row.id, workload_type: row.workload_type ?? ir?.identity.workload_type,
    workload_version: row.workload_version ?? ir?.identity.workload_version,
    display_name: ir?.display_name ?? null, description: ir?.description ?? null,
    status: jobStatus ? workloadLifecycle(String(jobStatus), String(row.status)) : row.status,
    job_id: row.job_id ?? null, workload_ir_hash: row.ir_hash, ir,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

function workloadLifecycle(jobStatus: string, stored: string): string {
  if (jobStatus === "verified") return "COMPLETED";
  if (jobStatus === "failed") return "FAILED";
  if (jobStatus === "cancelled") return "CANCELLED";
  if (["auditing", "arbitrating"].includes(jobStatus)) return "VERIFYING";
  if (jobStatus === "running") return "RUNNING";
  if (jobStatus === "queued") return "QUEUED";
  return stored;
}

function publicPlan(row: Record<string, unknown>): Record<string, unknown> {
  return {
    version: row.version, workload_id: row.workload_id, job_id: row.job_id, optimization: row.objective,
    logical_input_count: row.logical_input_count, target_vwu_seconds: row.target_vwu_seconds,
    physical_vwu_count: row.physical_vwu_count, estimate: safeJson(String(row.estimate_json)),
    status: row.status, planned_at: row.created_at, updated_at: row.updated_at,
  };
}

async function registerArtifact(request: Request, requestId: string): Promise<Response> {
  const customer = await requireBuyer(request, requestId, "jobs:write");
  if (customer instanceof Response) return customer;
  const body = await readJsonObject(request, 32_000);
  rejectUnknown(body, new Set(["artifact_type", "source_type", "source_location", "revision", "filename", "content_hash", "size_bytes", "metadata"]), "artifact");
  const artifactType = safeText(body.artifact_type, "artifact_type", 2, 80);
  if (!["MODEL", "MODEL_WEIGHTS", "TOKENIZER", "DATASET", "INPUT_FILE", "CONTAINER", "ADAPTER", "CONFIG"].includes(artifactType)) throw new InputError("artifact_type is unsupported");
  const sourceType = safeText(body.source_type, "source_type", 2, 80);
  if (!["HUGGINGFACE", "URL"].includes(sourceType)) throw new InputError("The MVP artifact registry accepts immutable Hugging Face or HTTPS references; direct upload is not enabled yet", "unsupported_artifact_source", 422);
  const sourceLocation = safeText(body.source_location, "source_location", 3, 1_000);
  if (sourceType === "URL") {
    let parsed: URL; try { parsed = new URL(sourceLocation); } catch { throw new InputError("source_location must be a valid HTTPS URL"); }
    if (parsed.protocol !== "https:") throw new InputError("Artifact URLs must use HTTPS");
  }
  const revision = body.revision === null ? null : safeText(body.revision, "revision", 1, 256);
  if (sourceType === "HUGGINGFACE" && !revision) throw new InputError("Hugging Face artifacts require an immutable revision");
  const hash = safeText(body.content_hash, "content_hash", 64, 64);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new InputError("content_hash must be a lowercase SHA-256 digest");
  const size = safeInteger(body.size_bytes, "size_bytes", 0, Number.MAX_SAFE_INTEGER);
  const metadata = object(body.metadata ?? {}, "metadata");
  const existing = await rawDb().prepare(`SELECT * FROM vista_artifacts WHERE organization_id = ? AND job_id IS NULL
    AND content_hash = ? AND source_type = ? AND source_location = ? LIMIT 1`)
    .bind(customer.organizationId, hash, sourceType, sourceLocation).first<Record<string, unknown>>();
  if (existing) return json({ artifact: publicArtifact(existing), idempotent_replay: true }, 200, requestId);
  const id = randomId("artifact");
  await rawDb().prepare(`INSERT INTO vista_artifacts
    (id, job_id, organization_id, artifact_type, source_type, source_location, revision, filename,
     content_hash, size_bytes, metadata_json, status) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY')`)
    .bind(id, customer.organizationId, artifactType, sourceType, sourceLocation, revision,
      body.filename === null ? null : safeText(body.filename, "filename", 1, 512), hash, size, canonicalJson(metadata)).run();
  const row = await rawDb().prepare("SELECT * FROM vista_artifacts WHERE id = ?").bind(id).first<Record<string, unknown>>();
  return json({ artifact: publicArtifact(row!), idempotent_replay: false }, 201, requestId);
}

async function listArtifacts(customer: CustomerPrincipal, requestId: string): Promise<Response> {
  const rows = await rawDb().prepare(`SELECT * FROM vista_artifacts WHERE organization_id = ? AND job_id IS NULL
    ORDER BY created_at DESC LIMIT 100`).bind(customer.organizationId).all<Record<string, unknown>>();
  return json({ artifacts: rows.results.map(publicArtifact) }, 200, requestId);
}

async function artifactDetail(customer: CustomerPrincipal, artifactId: string, requestId: string): Promise<Response> {
  const row = await rawDb().prepare("SELECT * FROM vista_artifacts WHERE id = ? AND organization_id = ?")
    .bind(artifactId, customer.organizationId).first<Record<string, unknown>>();
  return row ? json({ artifact: publicArtifact(row) }, 200, requestId) : problem(404, "not_found", "Artifact not found", requestId);
}

function publicArtifact(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id, artifact_type: row.artifact_type, source_type: row.source_type,
    source_location: row.source_location, revision: row.revision, filename: row.filename,
    content_hash: row.content_hash, size_bytes: row.size_bytes, metadata: safeJson(String(row.metadata_json ?? "{}")),
    status: row.status, created_at: row.created_at,
  };
}

async function vistaJobLogs(organizationId: string, jobId: string, requestId: string): Promise<Response> {
  const events = await rawDb().prepare(`SELECT created_at, action, object_type, object_id, metadata_json
    FROM audit_events WHERE object_id = ? OR object_id IN (SELECT id FROM vista_vwus WHERE job_id = ?)
    ORDER BY created_at ASC LIMIT 500`).bind(jobId, jobId).all<Record<string, unknown>>();
  const attempts = await rawDb().prepare(`SELECT a.created_at, a.completed_at, a.role, a.status, a.attempt_number,
      a.predicted_runtime_seconds, a.actual_runtime_ms, a.failure_reason, v.sequence_index
    FROM vista_vwu_attempts a JOIN vista_vwus v ON v.id = a.vwu_id JOIN jobs j ON j.id = v.job_id
    WHERE v.job_id = ? AND j.organization_id = ? ORDER BY a.created_at ASC LIMIT 500`)
    .bind(jobId, organizationId).all<Record<string, unknown>>();
  return json({ logs: [
    ...events.results.map((event) => ({ timestamp: event.created_at, kind: "CONTROL_PLANE", event: event.action, metadata: safeJson(String(event.metadata_json ?? "{}")) })),
    ...attempts.results.map((attempt) => ({ timestamp: attempt.completed_at ?? attempt.created_at, kind: "EXECUTION", event: `VWU_${attempt.status}`, sequence_index: attempt.sequence_index, role: attempt.role, attempt: attempt.attempt_number, predicted_runtime_seconds: attempt.predicted_runtime_seconds, actual_runtime_ms: attempt.actual_runtime_ms, detail: attempt.failure_reason })),
  ].sort((left, right) => String(left.timestamp).localeCompare(String(right.timestamp))) }, 200, requestId);
}

async function inspectSubmission(request: Request, requestId: string): Promise<Response> {
  const customer = await requireBuyer(request, requestId, "jobs:write");
  if (customer instanceof Response) return customer;
  if (!await applyRateLimit(`vista:inspect:${customer.actorId}`, 20, 60)) return problem(429, "rate_limit_exceeded", "Model inspection limit reached", requestId);
  const submission = parseVistaSubmission(await readJsonObject(request, 5_500_000));
  const prompts = parsePromptJsonl(submission.input_jsonl);
  const model = await resolveHuggingFaceModel(submission.model.repo_id, submission.model.revision);
  const adapter = new HuggingFaceInferenceAdapter();
  const inspection = adapter.inspect(submission, prompts, model);
  const minimumVram = submission.resources.required_gpu ? (submission.resources.minimum_vram_mb ?? model.estimated_vram_mb) : 0;
  const capacity = await rawDb().prepare(`SELECT COUNT(*) AS count FROM vista_node_profiles p
    JOIN vista_node_preferences pref ON pref.node_id = p.node_id
    WHERE p.readiness_status = 'READY' AND p.availability = 'AVAILABLE' AND pref.available = 1
      AND p.vram_available_mb >= ? AND p.system_ram_mb >= ?`)
    .bind(minimumVram, submission.resources.minimum_system_ram_mb).first<{ count: number }>();
  return json({ inspection, model: publicResolvedModel(model), eligible_computers: capacity?.count ?? 0 }, 200, requestId);
}

async function createVistaJob(request: Request, requestId: string, suppliedWorkload?: WorkloadContext): Promise<Response> {
  const customer = await requireBuyer(request, requestId, "jobs:write");
  if (customer instanceof Response) return customer;
  if (!await applyRateLimit(`vista:create:${customer.actorId}`, 20, 60)) return problem(429, "rate_limit_exceeded", "Job submission limit reached", requestId);
  const idem = idempotencyKey(request);
  const submission = parseVistaSubmission(await readJsonObject(request, 5_500_000));
  const prompts = parsePromptJsonl(submission.input_jsonl);
  const normalizedInput = `${prompts.map((prompt) => JSON.stringify(prompt)).join("\n")}\n`;
  const inputHash = await sha256Hex(normalizedInput);
  const existing = await rawDb().prepare(`SELECT j.* FROM jobs j JOIN vista_job_manifests m ON m.job_id = j.id
    WHERE j.organization_id = ? AND j.idempotency_key = ?`).bind(customer.organizationId, idem).first<JobRow>();
  if (existing) {
    if (existing.input_sha256 !== inputHash) return problem(409, "idempotency_conflict", "This Idempotency-Key was already used with different input", requestId);
    return vistaJobDetail(customer.organizationId, existing.id, requestId, true);
  }

  const model = await resolveHuggingFaceModel(submission.model.repo_id, submission.model.revision);
  const adapter = new HuggingFaceInferenceAdapter();
  adapter.validateSubmission(submission, prompts);
  const jobId = randomId("job");
  const createdAt = new Date().toISOString();
  let workloadContext = suppliedWorkload;
  if (!workloadContext) {
    const workloadId = randomId("workload");
    const declaration = declarationFromVistaSubmission({ ...submission, input_jsonl: normalizedInput }, inputHash);
    const ownerUserId = await requesterUserId(customer);
    const workload = authoritativeWorkload(declaration, {
      workloadId, organizationId: customer.organizationId, createdBy: ownerUserId, createdAt,
    });
    const irHash = await sha256Hex(`verico-workload-ir-v1\0${canonicalJson(workload)}`);
    await rawDb().prepare(`INSERT INTO workloads
      (id, organization_id, created_by, idempotency_key, workload_type, workload_version, ir_json, ir_hash, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PLANNING')`)
      .bind(workloadId, customer.organizationId, workload.identity.created_by, `vista.${idem}`,
        workload.identity.workload_type, workload.identity.workload_version, canonicalJson(workload), irHash).run();
    workloadContext = { id: workloadId, irHash, workload };
  }
  const deadline = workloadContext.workload.constraints.deadline;
  const runtimeDigest = `sha256:${await sha256Hex(`vista-runtime\0${VISTA_RUNTIME_VERSION}`)}`;
  const inputObjectKey = `vista/inputs/${customer.organizationId}/${jobId}/source.jsonl`;
  const inputReference: ArtifactReference = {
    artifact_id: randomId("artifact"), artifact_type: "DATASET", source_type: "VERICO_STORAGE",
    source_location: inputObjectKey, revision: null, filename: "prompts.jsonl", content_hash: inputHash,
    size_bytes: new TextEncoder().encode(normalizedInput).byteLength,
    metadata: { format: "JSONL", schema: { id: "string", prompt: "string" }, row_count: prompts.length },
  };
  const verificationPolicy: VerificationPolicy = {
    strategy: "DETERMINISTIC_REPLICATION",
    audit_probability: 0.05,
    high_value_job_audit_probability: 0.25,
    new_node_audit_probability: 0.35,
    high_value_threshold_micros: 5_000_000,
    output_predicates: ["JSONL_SCHEMA", "ID_ORDER", "ROW_COUNT", "TOKEN_LIMIT", "FINITE_VALUES"],
    comparison: { mode: "EXACT_UTF8", cross_gpu_tolerance_note: "Greedy deterministic generation; mismatches are re-run, never approximated." },
  };
  const resources = adapter.estimateRequirements(submission, model);
  const supply = await planningSupply(resources, model.model_reference.content_hash, workloadContext.workload);
  const plan = planIndependentMap({
    workloadId: workloadContext.id, prompts, maxNewTokens: submission.settings.max_new_tokens,
    maximumCostMicros: submission.budget.maximum_cost_micros,
    optimization: workloadContext.workload.constraints.optimization, nodes: supply, now: createdAt,
  });
  const manifest: JobManifest = {
    schema_version: 1,
    job_id: jobId,
    workload_id: workloadContext.id,
    workload_ir_hash: workloadContext.irHash,
    requester_id: workloadContext.workload.identity.created_by,
    workload_type: "HUGGINGFACE_TEXT_GENERATION",
    adapter_version: VISTA_ADAPTER_VERSION,
    display_name: submission.display_name,
    description: submission.description,
    runtime: { backend: "VERICO_HF_RUNNER", version: VISTA_RUNTIME_VERSION, runtime_digest: runtimeDigest, isolation: "CONTAINER_OR_CONTROLLED_SUBPROCESS", network_during_execution: false },
    model_source: model.model_reference,
    model_artifacts: [model.tokenizer_reference],
    input_source: inputReference,
    input_artifact_hashes: [inputHash],
    output_specification: { format: "JSONL", schema: { id: "string", text: "string" }, preserve_input_order: true },
    entrypoint: "verico.huggingface.text-generation",
    task_configuration: { task: "text-generation", max_new_tokens: submission.settings.max_new_tokens, temperature: 0, top_p: 1, do_sample: false, return_full_text: false, prompt_field: "prompt", id_field: "id" },
    random_seed_policy: { mode: "FIXED_PER_VWU", base_seed: submission.settings.base_seed },
    numerical_policy: { dtype: submission.settings.dtype, deterministic_algorithms: true, quantization: "NONE" },
    resource_constraints: resources,
    budget: { maximum_cost_micros: submission.budget.maximum_cost_micros, currency: "USD", settlement: "SANDBOX_ONLY" },
    deadline,
    verification_policy: verificationPolicy,
    security_policy: { class_a_only: true, requester_code_allowed: false, network_during_execution: false, public_data_only: true, immutable_model_revision_required: true },
    created_at: createdAt,
    status: "QUEUED",
  };
  const manifestJson = canonicalJson(manifest);
  const manifestHash = await sha256Hex(`vista-manifest-v1\0${manifestJson}`);
  const parts = await adapter.partition(
    manifest, prompts, `vista/inputs/${customer.organizationId}/${jobId}/work-units`,
    { partitionSizes: plan.partition_sizes },
  );

  const storedKeys = [inputObjectKey, ...parts.map((part) => part.input_reference.source_location)];
  try {
    await runtimeEnv().BUCKET.put(inputObjectKey, normalizedInput, {
      httpMetadata: { contentType: "application/x-ndjson" },
      customMetadata: { sha256: inputHash, job_id: jobId, manifest_hash: manifestHash },
    });
    for (const part of parts) {
      await runtimeEnv().BUCKET.put(part.input_reference.source_location, part.input_jsonl, {
        httpMetadata: { contentType: "application/x-ndjson" },
        customMetadata: { sha256: part.input_hash, job_id: jobId, vwu_id: part.vwu.vwu_id, manifest_hash: manifestHash },
      });
    }
    const secret = randomSecret("vista_challenge");
    const reserved = await reserveAndCreateJob({
      id: jobId, organizationId: customer.organizationId, createdBy: customer.actorId, idempotencyKey: idem,
      workloadKind: "vista.hf.text-generation.v1", modelId: `${model.repo_id}@${model.immutable_revision}`,
      runtimeDigest, manifestJson, manifestHash, challengeCommitment: await sha256Hex(secret), challengeSecret: secret,
      requestedAssurance: "standard", verificationMode: "native-exact", requiredVramMb: resources.minimum_vram_mb,
      inputObjectKey, inputSha256: inputHash, inputBytes: inputReference.size_bytes, promptCount: prompts.length,
      maxOutputTokens: submission.settings.max_new_tokens, deadlineAt: deadline ?? new Date(Date.now() + 7 * 86_400_000).toISOString(),
      estimatedCostMicros: submission.budget.maximum_cost_micros, createLegacyTask: false,
    });
    if (!reserved) throw new InputError("Available sandbox credit is below this budget cap", "insufficient_credits", 402);
    await persistVistaJob(customer, manifest, manifestHash, [model.model_reference, model.tokenizer_reference, inputReference], parts, workloadContext, plan);
  } catch (error) {
    await Promise.all(storedKeys.map((key) => runtimeEnv().BUCKET.delete(key).catch(() => undefined)));
    if (error instanceof InputError) throw error;
    await releaseJobReservation(jobId, "cancelled").catch(() => false);
    await rawDb().prepare("UPDATE workloads SET status = 'PLANNING_FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND job_id IS NULL").bind(workloadContext.id).run().catch(() => undefined);
    throw error;
  }
  await insertAuditEvent({ actorType: customer.role === "api_key" ? "api_key" : "user", actorId: customer.actorId, action: "vista.job.created", objectType: "job", objectId: jobId, requestId, metadata: { workload_id: workloadContext.id, workload_ir_hash: workloadContext.irHash, manifest_hash: manifestHash, adapter: VISTA_ADAPTER_VERSION, vwu_count: parts.length, logical_input_count: prompts.length, optimization: plan.optimization } });
  return vistaJobDetail(customer.organizationId, jobId, requestId, false, 201);
}

async function createLinearJob(
  customer: CustomerPrincipal, idem: string, requestId: string, workloadContext: WorkloadContext,
  normalizedInput: string, samples: LinearSample[],
): Promise<Response> {
  const jobId = randomId("job");
  const createdAt = new Date().toISOString();
  const inputHash = await sha256Hex(normalizedInput);
  const runtimeHash = await sha256Hex(`vista-runtime\0${LINEAR_RUNTIME_VERSION}`);
  const runtimeDigest = `sha256:${runtimeHash}`;
  const inputObjectKey = `vista/inputs/${customer.organizationId}/${jobId}/source.jsonl`;
  const inputReference: ArtifactReference = {
    artifact_id: randomId("artifact"), artifact_type: "DATASET", source_type: "VERICO_STORAGE",
    source_location: inputObjectKey, revision: null, filename: "linear-training.jsonl",
    content_hash: inputHash, size_bytes: new TextEncoder().encode(normalizedInput).byteLength,
    metadata: { format: "JSONL", schema: { id: "string", x: "string", y: "string" }, row_count: samples.length },
  };
  const runtimeArtifact: ArtifactReference = {
    artifact_id: randomId("artifact"), artifact_type: "MODEL", source_type: "LOCAL_CACHE",
    source_location: "builtin:linear-regression", revision: "1.0.0", filename: null,
    content_hash: runtimeHash, size_bytes: 0, metadata: { builtin: true, algorithm: "ordinary-least-squares" },
  };
  const verificationPolicy: VerificationPolicy = {
    strategy: "DETERMINISTIC_REPLICATION", audit_probability: 0.05,
    high_value_job_audit_probability: 0.25, new_node_audit_probability: 0.35,
    high_value_threshold_micros: 5_000_000,
    output_predicates: ["JSONL_SCHEMA", "ROW_COUNT", "FINITE_VALUES"],
    comparison: { mode: "EXACT_UTF8", cross_gpu_tolerance_note: "Fixed Decimal OLS output is canonical UTF-8." },
  };
  const resources: JobManifest["resource_constraints"] = {
    required_gpu: false, minimum_vram_mb: 0,
    minimum_system_ram_mb: workloadContext.workload.resources.minimum_system_ram_mb,
    required_runtime: "PYTHON_BUILTIN",
    required_capabilities: ["vista.builtin.linear-regression.v1", "vista.receipt.p256.v1"],
    maximum_artifact_download_bytes: 0,
  };
  const plan: VistaExecutionPlan = {
    version: 1, workload_id: workloadContext.id,
    optimization: workloadContext.workload.constraints.optimization,
    logical_input_count: samples.length, target_vwu_seconds: 5,
    partition_sizes: [samples.length], physical_vwu_count: 1, supply_snapshot: [],
    estimate: {
      predicted_runtime_seconds: 5, predicted_cost_micros: 1_000,
      verification_overhead_micros: 50, confidence: "LOW",
    },
    planned_at: createdAt,
  };
  const manifest: JobManifest = {
    schema_version: 1, job_id: jobId, workload_id: workloadContext.id,
    workload_ir_hash: workloadContext.irHash,
    requester_id: workloadContext.workload.identity.created_by,
    workload_type: "BUILTIN_LINEAR_REGRESSION", adapter_version: LINEAR_ADAPTER_VERSION,
    display_name: workloadContext.workload.display_name,
    description: workloadContext.workload.description,
    runtime: {
      backend: "VERICO_LINEAR_RUNNER", version: LINEAR_RUNTIME_VERSION, runtime_digest: runtimeDigest,
      isolation: "CONTAINER_OR_CONTROLLED_SUBPROCESS", network_during_execution: false,
    },
    model_source: runtimeArtifact, model_artifacts: [], input_source: inputReference,
    input_artifact_hashes: [inputHash],
    output_specification: {
      format: "JSONL",
      schema: { id: "string", slope: "string", intercept: "string", mse: "string", samples: "integer" },
      preserve_input_order: true,
    },
    entrypoint: "verico.builtin.linear-regression.train",
    task_configuration: {
      task: "linear-regression", algorithm: "ordinary-least-squares", x_field: "x", y_field: "y", id_field: "id",
    },
    random_seed_policy: { mode: "FIXED_PER_VWU", base_seed: 7 },
    numerical_policy: { dtype: "FLOAT32", deterministic_algorithms: true, quantization: "NONE" },
    resource_constraints: resources,
    budget: {
      maximum_cost_micros: workloadContext.workload.constraints.maximum_cost_micros,
      currency: "USD", settlement: "SANDBOX_ONLY",
    },
    deadline: workloadContext.workload.constraints.deadline,
    verification_policy: verificationPolicy,
    security_policy: {
      class_a_only: true, requester_code_allowed: false, network_during_execution: false,
      public_data_only: true, immutable_model_revision_required: true,
    },
    created_at: createdAt, status: "QUEUED",
  };
  const manifestHash = await sha256Hex(`vista-manifest-v1\0${canonicalJson(manifest)}`);
  const parts = await new LinearRegressionAdapter().partition(
    manifest, samples, `vista/inputs/${customer.organizationId}/${jobId}/work-units`,
  );
  const storedKeys = [inputObjectKey, ...parts.map((part) => part.input_reference.source_location)];
  try {
    await runtimeEnv().BUCKET.put(inputObjectKey, normalizedInput, {
      httpMetadata: { contentType: "application/x-ndjson" },
      customMetadata: { sha256: inputHash, job_id: jobId, manifest_hash: manifestHash },
    });
    for (const part of parts) {
      await runtimeEnv().BUCKET.put(part.input_reference.source_location, part.input_jsonl, {
        httpMetadata: { contentType: "application/x-ndjson" },
        customMetadata: { sha256: part.input_hash, job_id: jobId, vwu_id: part.vwu.vwu_id, manifest_hash: manifestHash },
      });
    }
    const secret = randomSecret("vista_challenge");
    const reserved = await reserveAndCreateJob({
      id: jobId, organizationId: customer.organizationId, createdBy: customer.actorId,
      idempotencyKey: idem, workloadKind: "vista.builtin.linear-regression.v1",
      modelId: "builtin:linear-regression@1.0.0", runtimeDigest,
      manifestJson: canonicalJson(manifest), manifestHash,
      challengeCommitment: await sha256Hex(secret), challengeSecret: secret,
      requestedAssurance: "standard", verificationMode: "native-exact", requiredVramMb: 0,
      inputObjectKey, inputSha256: inputHash, inputBytes: inputReference.size_bytes,
      promptCount: samples.length, maxOutputTokens: 256,
      deadlineAt: manifest.deadline ?? new Date(Date.now() + 86_400_000).toISOString(),
      estimatedCostMicros: manifest.budget.maximum_cost_micros, createLegacyTask: false,
    });
    if (!reserved) throw new InputError("Available sandbox credit is below this budget cap", "insufficient_credits", 402);
    await persistVistaJob(
      customer, manifest, manifestHash, [runtimeArtifact, inputReference], parts, workloadContext, plan,
    );
  } catch (error) {
    await Promise.all(storedKeys.map((key) => runtimeEnv().BUCKET.delete(key).catch(() => undefined)));
    if (error instanceof InputError) throw error;
    await releaseJobReservation(jobId, "cancelled").catch(() => false);
    await rawDb().prepare("UPDATE workloads SET status = 'PLANNING_FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND job_id IS NULL")
      .bind(workloadContext.id).run().catch(() => undefined);
    throw error;
  }
  await insertAuditEvent({
    actorType: customer.role === "api_key" ? "api_key" : "user", actorId: customer.actorId,
    action: "vista.job.created", objectType: "job", objectId: jobId, requestId,
    metadata: {
      workload_id: workloadContext.id, workload_ir_hash: workloadContext.irHash,
      manifest_hash: manifestHash, adapter: LINEAR_ADAPTER_VERSION, vwu_count: 1,
      logical_input_count: samples.length,
    },
  });
  return vistaJobDetail(customer.organizationId, jobId, requestId, false, 201);
}

async function createPythonTaskJob(
  customer: CustomerPrincipal, idem: string, requestId: string, workloadContext: WorkloadContext,
  normalizedInput: string, rows: PythonTaskRow[], bundle: Uint8Array, taskPackage: PythonTaskPackage,
): Promise<Response> {
  const jobId = randomId("job");
  const createdAt = new Date().toISOString();
  const inputHash = await sha256Hex(normalizedInput);
  const inputObjectKey = `vista/inputs/${customer.organizationId}/${jobId}/source.jsonl`;
  const bundleObjectKey = `vista/code/${customer.organizationId}/${jobId}/${taskPackage.content_hash}.zip`;
  const inputReference: ArtifactReference = {
    artifact_id: randomId("artifact"), artifact_type: "DATASET", source_type: "VERICO_STORAGE",
    source_location: inputObjectKey, revision: null, filename: "task-input.jsonl",
    content_hash: inputHash, size_bytes: new TextEncoder().encode(normalizedInput).byteLength,
    metadata: { format: "JSONL", row_count: rows.length },
  };
  const bundleArtifact: ArtifactReference = {
    artifact_id: randomId("artifact"), artifact_type: "CONTAINER", source_type: "VERICO_STORAGE",
    source_location: bundleObjectKey, revision: taskPackage.content_hash, filename: "python-task.zip",
    content_hash: taskPackage.content_hash, size_bytes: taskPackage.size_bytes,
    metadata: {
      format: taskPackage.format, function_name: taskPackage.function_name,
      python_version: taskPackage.python_version, cloudpickle_version: taskPackage.cloudpickle_version,
    },
  };
  const outputSchema = workloadContext.workload.outputs[0].schema as Record<string, "string">;
  const verificationPolicy: VerificationPolicy = {
    strategy: "DETERMINISTIC_REPLICATION", audit_probability: 0.05,
    high_value_job_audit_probability: 0.25, new_node_audit_probability: 0.35,
    high_value_threshold_micros: 5_000_000,
    output_predicates: ["JSONL_SCHEMA", "ID_ORDER", "ROW_COUNT"],
    comparison: { mode: "EXACT_UTF8", cross_gpu_tolerance_note: "Dynamic Python map output is canonical JSONL and requires exact replay." },
  };
  const resources: JobManifest["resource_constraints"] = {
    required_gpu: false, minimum_vram_mb: 0,
    minimum_system_ram_mb: workloadContext.workload.resources.minimum_system_ram_mb,
    required_runtime: "PYTHON_OCI",
    required_capabilities: ["vista.python.map.v1", "vista.receipt.p256.v1"],
    maximum_artifact_download_bytes: taskPackage.size_bytes,
  };
  const runtimeSeconds = Math.max(5, Math.ceil(rows.length / 100));
  const plan: VistaExecutionPlan = {
    version: 1, workload_id: workloadContext.id,
    optimization: workloadContext.workload.constraints.optimization,
    logical_input_count: rows.length, target_vwu_seconds: 30,
    partition_sizes: [rows.length], physical_vwu_count: 1, supply_snapshot: [],
    estimate: { predicted_runtime_seconds: runtimeSeconds, predicted_cost_micros: 1_000, verification_overhead_micros: 50, confidence: "LOW" },
    planned_at: createdAt,
  };
  const manifest: JobManifest = {
    schema_version: 1, job_id: jobId, workload_id: workloadContext.id, workload_ir_hash: workloadContext.irHash,
    requester_id: workloadContext.workload.identity.created_by,
    workload_type: "PYTHON_CONTAINER_TASK", adapter_version: PYTHON_TASK_ADAPTER_VERSION,
    display_name: workloadContext.workload.display_name, description: workloadContext.workload.description,
    runtime: {
      backend: "VERICO_PYTHON_TASK", version: PYTHON_TASK_RUNTIME_VERSION,
      runtime_digest: PYTHON_TASK_IMAGE_DIGEST, isolation: "OCI_CONTAINER", network_during_execution: false,
    },
    model_source: bundleArtifact, model_artifacts: [], input_source: inputReference,
    input_artifact_hashes: [inputHash],
    output_specification: { format: "JSONL", schema: outputSchema, preserve_input_order: true },
    entrypoint: "verico.python.map",
    task_configuration: {
      task: "python-map", protocol: "json-row-v1", id_field: "id", bundle_hash: taskPackage.content_hash,
      output_schema: outputSchema, python_version: "3.12.10",
      cpu_cores: workloadContext.workload.resources.minimum_cpu_cores,
    },
    random_seed_policy: { mode: "FIXED_PER_VWU", base_seed: 7 },
    numerical_policy: { dtype: "FLOAT32", deterministic_algorithms: true, quantization: "NONE" },
    resource_constraints: resources,
    budget: { maximum_cost_micros: workloadContext.workload.constraints.maximum_cost_micros, currency: "USD", settlement: "SANDBOX_ONLY" },
    deadline: workloadContext.workload.constraints.deadline,
    verification_policy: verificationPolicy,
    security_policy: {
      class_a_only: true, requester_code_allowed: true, network_during_execution: false,
      public_data_only: true, immutable_model_revision_required: true,
    },
    created_at: createdAt, status: "QUEUED",
  };
  const manifestHash = await sha256Hex(`vista-manifest-v1\0${canonicalJson(manifest)}`);
  const parts = await new PythonTaskAdapter().partition(
    manifest, rows, `vista/inputs/${customer.organizationId}/${jobId}/work-units`,
  );
  const storedKeys = [inputObjectKey, bundleObjectKey, ...parts.map((part) => part.input_reference.source_location)];
  try {
    await runtimeEnv().BUCKET.put(bundleObjectKey, bundle, {
      httpMetadata: { contentType: "application/zip" },
      customMetadata: { sha256: taskPackage.content_hash, job_id: jobId, manifest_hash: manifestHash },
    });
    await runtimeEnv().BUCKET.put(inputObjectKey, normalizedInput, {
      httpMetadata: { contentType: "application/x-ndjson" },
      customMetadata: { sha256: inputHash, job_id: jobId, manifest_hash: manifestHash },
    });
    for (const part of parts) {
      await runtimeEnv().BUCKET.put(part.input_reference.source_location, part.input_jsonl, {
        httpMetadata: { contentType: "application/x-ndjson" },
        customMetadata: { sha256: part.input_hash, job_id: jobId, vwu_id: part.vwu.vwu_id, manifest_hash: manifestHash },
      });
    }
    const secret = randomSecret("vista_challenge");
    const reserved = await reserveAndCreateJob({
      id: jobId, organizationId: customer.organizationId, createdBy: customer.actorId,
      idempotencyKey: idem, workloadKind: "vista.python.map.v1", modelId: `python-task:${taskPackage.content_hash}`,
      runtimeDigest: PYTHON_TASK_IMAGE_DIGEST, manifestJson: canonicalJson(manifest), manifestHash,
      challengeCommitment: await sha256Hex(secret), challengeSecret: secret,
      requestedAssurance: "standard", verificationMode: "native-exact", requiredVramMb: 0,
      inputObjectKey, inputSha256: inputHash, inputBytes: inputReference.size_bytes,
      promptCount: rows.length, maxOutputTokens: 2048,
      deadlineAt: manifest.deadline ?? new Date(Date.now() + 86_400_000).toISOString(),
      estimatedCostMicros: manifest.budget.maximum_cost_micros, createLegacyTask: false,
    });
    if (!reserved) throw new InputError("Available sandbox credit is below this budget cap", "insufficient_credits", 402);
    await persistVistaJob(customer, manifest, manifestHash, [bundleArtifact, inputReference], parts, workloadContext, plan);
  } catch (error) {
    await Promise.all(storedKeys.map((key) => runtimeEnv().BUCKET.delete(key).catch(() => undefined)));
    if (error instanceof InputError) throw error;
    await releaseJobReservation(jobId, "cancelled").catch(() => false);
    await rawDb().prepare("UPDATE workloads SET status = 'PLANNING_FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND job_id IS NULL")
      .bind(workloadContext.id).run().catch(() => undefined);
    throw error;
  }
  await insertAuditEvent({
    actorType: customer.role === "api_key" ? "api_key" : "user", actorId: customer.actorId,
    action: "vista.job.created", objectType: "job", objectId: jobId, requestId,
    metadata: { workload_id: workloadContext.id, workload_ir_hash: workloadContext.irHash, manifest_hash: manifestHash, adapter: PYTHON_TASK_ADAPTER_VERSION, vwu_count: 1, logical_input_count: rows.length },
  });
  return vistaJobDetail(customer.organizationId, jobId, requestId, false, 201);
}

async function persistVistaJob(customer: CustomerPrincipal, manifest: JobManifest, manifestHash: string, artifacts: ArtifactReference[], parts: PartitionedWorkUnit[], workload: WorkloadContext, plan: VistaExecutionPlan): Promise<void> {
  const statements: D1PreparedStatement[] = [
    rawDb().prepare(`INSERT INTO vista_job_manifests
      (job_id, requester_id, workload_type, adapter_version, display_name, description, manifest_json, manifest_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(manifest.job_id, manifest.requester_id, manifest.workload_type, manifest.adapter_version, manifest.display_name, manifest.description, canonicalJson(manifest), manifestHash),
    ...artifacts.map((artifact) => artifactInsert(customer.organizationId, manifest.job_id, artifact)),
    rawDb().prepare(`INSERT INTO vista_execution_plans
      (job_id, workload_id, version, objective, logical_input_count, target_vwu_seconds,
       physical_vwu_count, supply_snapshot_json, partition_sizes_json, estimate_json, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`)
      .bind(manifest.job_id, workload.id, plan.version, plan.optimization, plan.logical_input_count,
        plan.target_vwu_seconds, plan.physical_vwu_count, canonicalJson(plan.supply_snapshot),
        canonicalJson(plan.partition_sizes), canonicalJson(plan.estimate)),
    rawDb().prepare(`UPDATE workloads SET job_id = ?, status = 'QUEUED', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND organization_id = ? AND job_id IS NULL`)
      .bind(manifest.job_id, workload.id, customer.organizationId),
  ];
  for (const part of parts) {
    statements.push(artifactInsert(customer.organizationId, manifest.job_id, part.input_reference));
    statements.push(rawDb().prepare(`INSERT INTO vista_vwus
      (id, job_id, sequence_index, runtime_reference_json, model_references_json, input_references_json,
       entrypoint, arguments_json, seed, required_gpu, minimum_vram_mb, minimum_system_ram_mb,
       required_runtime, required_capabilities_json, estimated_work_units, estimated_runtime_reference_seconds,
       estimated_memory_mb, verification_mode, verification_config_json, maximum_price_micros, max_attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DETERMINISTIC_REPLICATION', ?, ?, ?)`)
      .bind(part.vwu.vwu_id, manifest.job_id, part.vwu.sequence_index, canonicalJson(part.vwu.runtime_reference), canonicalJson(part.vwu.model_references), canonicalJson(part.vwu.input_references),
        part.vwu.entrypoint, canonicalJson(part.vwu.arguments), part.vwu.seed, part.vwu.required_gpu ? 1 : 0, part.vwu.minimum_vram_mb,
        part.vwu.minimum_system_ram_mb, part.vwu.required_runtime, canonicalJson(part.vwu.required_capabilities), part.vwu.estimated_work,
        part.vwu.estimated_runtime_reference_seconds, part.vwu.estimated_memory_usage_mb, canonicalJson(part.vwu.verification_config),
        part.vwu.maximum_price_micros, part.vwu.max_attempts));
  }
  for (let index = 0; index < statements.length; index += 40) await rawDb().batch(statements.slice(index, index + 40));
}

function artifactInsert(organizationId: string, jobId: string, artifact: ArtifactReference): D1PreparedStatement {
  return rawDb().prepare(`INSERT INTO vista_artifacts
    (id, job_id, organization_id, artifact_type, source_type, source_location, revision, filename,
     content_hash, size_bytes, metadata_json, object_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(artifact.artifact_id, jobId, organizationId, artifact.artifact_type, artifact.source_type,
      artifact.source_location, artifact.revision, artifact.filename, artifact.content_hash, artifact.size_bytes,
      canonicalJson(artifact.metadata), artifact.source_type === "VERICO_STORAGE" ? artifact.source_location : null);
}

async function registerVistaNode(request: Request, requestId: string): Promise<Response> {
  const supplied = request.headers.get("x-verico-enrollment-token") ?? "";
  if (!supplied || supplied.length > 512) return problem(401, "invalid_enrollment_token", "The connection pass is invalid", requestId);
  const source = request.headers.get("cf-connecting-ip") ?? "local";
  if (!await applyRateLimit(`vista:enroll:${source}`, 5, 3_600)) return problem(429, "rate_limit_exceeded", "Too many connection attempts", requestId);
  const invite = await rawDb().prepare(`SELECT i.id, i.organization_id, i.created_by,
      p.id AS pairing_id, p.public_key_jwk_json AS pairing_public_key
    FROM provider_invites i JOIN users u ON u.id = i.created_by
    LEFT JOIN node_pairing_sessions p ON p.provider_invite_id = i.id
    WHERE i.token_hash = ? AND i.status = 'active' AND datetime(i.expires_at) > CURRENT_TIMESTAMP
      AND u.account_type = 'provider'`).bind(await sha256Hex(supplied)).first<{
        id: string; organization_id: string; created_by: string; pairing_id: string | null; pairing_public_key: string | null;
  }>();
  if (!invite) return problem(401, "invalid_enrollment_token", "The connection pass is invalid, expired, or already used", requestId);
  if (!invite.pairing_id && !isExplicitDevelopmentEnvironment()) {
    return problem(410, "pairing_required", "Production computers must use the signed Verico Node pairing flow", requestId);
  }
  const registration = parseNodeRegistration(await readJsonObject(request, 256_000));
  try {
    await crypto.subtle.importKey("jwk", registration.public_key_jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    throw new InputError("The computer signing key could not be verified");
  }
  const publicKeyJson = canonicalJson(registration.public_key_jwk);
  if (invite.pairing_public_key && invite.pairing_public_key !== publicKeyJson) {
    return problem(401, "pairing_key_mismatch", "The enrollment pass is bound to a different computer identity", requestId);
  }
  if (await rawDb().prepare("SELECT id FROM nodes WHERE public_key_jwk = ?").bind(publicKeyJson).first()) {
    return problem(409, "computer_already_connected", "This computer identity is already connected", requestId);
  }
  const readiness = nodeReady(registration);
  const nodeId = randomId("node");
  const token = randomSecret("vc_node");
  const tokenHash = await sha256Hex(token);
  const baseStatus = readiness.ready ? "active" : "probation";
  const readinessStatus = readiness.ready ? "READY" : "NEEDS_ATTENTION";
  const availability = readiness.ready && registration.preferences.available ? "AVAILABLE" : "UNAVAILABLE";
  const capabilities = Array.from(new Set([...registration.runtime_capabilities, ...registration.verification_capabilities]));
  const benchmarkTokensMilli = Math.round(Math.max(0, registration.benchmark_profile.benchmark_score) * 20_000);
  const results = await rawDb().batch([
    rawDb().prepare(`UPDATE provider_invites SET status = 'used', used_by_node_id = ?, used_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'active' AND datetime(expires_at) > CURRENT_TIMESTAMP RETURNING id`).bind(nodeId, invite.id),
    rawDb().prepare(`INSERT INTO nodes
      (id, organization_id, name, token_prefix, token_hash, public_key_jwk, status, audit_rate_bps,
       gpu_model, vram_mb, region, capabilities_json, benchmark_tokens_per_second_milli,
       bond_micros, max_unsettled_exposure_micros, last_seen_at,
       desired_state, observed_state, credential_state, work_state)
      SELECT ?, ?, ?, ?, ?, ?, ?, 3500, ?, ?, ?, ?, ?, 5000000, 5000000, CURRENT_TIMESTAMP,
        'PAUSED', 'REGISTERING', 'ACTIVE', 'IDLE'
      WHERE EXISTS (SELECT 1 FROM provider_invites WHERE id = ? AND used_by_node_id = ?)`)
      .bind(nodeId, invite.organization_id, registration.name, token.slice(0, 16), tokenHash, publicKeyJson,
        baseStatus, registration.hardware.gpu_model, registration.hardware.vram_total_mb, registration.region,
        canonicalJson(capabilities), benchmarkTokensMilli, invite.id, nodeId),
    rawDb().prepare(`INSERT INTO vista_node_profiles
      (node_id, owner_user_id, readiness_status, availability, operating_system, architecture,
       cpu_model, cpu_cores, system_ram_mb, gpu_vendor, gpu_model, gpu_uuid, gpu_count,
       vram_total_mb, vram_available_mb, driver_version, accelerator_runtime_version,
       compute_capability, disk_available_bytes, runtime_capabilities_json,
       benchmark_profile_json, verification_capabilities_json, health_report_json, last_seen_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP
      WHERE EXISTS (SELECT 1 FROM nodes WHERE id = ?)`)
      .bind(nodeId, invite.created_by, readinessStatus, availability, registration.hardware.operating_system,
        registration.hardware.architecture, registration.hardware.cpu_model, registration.hardware.cpu_cores,
        registration.hardware.system_ram_mb, registration.hardware.gpu_vendor, registration.hardware.gpu_model,
        registration.hardware.gpu_uuid, registration.hardware.gpu_count, registration.hardware.vram_total_mb,
        registration.hardware.vram_available_mb, registration.hardware.driver_version,
        registration.hardware.accelerator_runtime_version, registration.hardware.compute_capability,
        registration.hardware.disk_available_bytes, canonicalJson(registration.runtime_capabilities),
        canonicalJson(registration.benchmark_profile), canonicalJson(registration.verification_capabilities),
        canonicalJson(registration.health_report), nodeId),
    rawDb().prepare(`INSERT INTO vista_node_preferences
      (node_id, available, maximum_vram_mb, schedule_json, minimum_rate_micros_per_hour,
       maximum_download_bytes, cache_limit_bytes)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM nodes WHERE id = ?)`)
      .bind(nodeId, registration.preferences.available ? 1 : 0, registration.preferences.maximum_vram_mb,
        canonicalJson(registration.preferences.schedule), registration.preferences.minimum_rate_micros_per_hour,
        registration.preferences.maximum_download_bytes, registration.preferences.cache_limit_bytes, nodeId),
    rawDb().prepare("INSERT OR IGNORE INTO ledger_accounts (id, node_id, kind, currency) SELECT ?, ?, 'provider_payable', 'USD' WHERE EXISTS (SELECT 1 FROM nodes WHERE id = ?)")
      .bind(`acct_node_${nodeId}`, nodeId, nodeId),
    rawDb().prepare(`UPDATE node_pairing_sessions SET status = 'REGISTERED', onboarding_state = 'NODE_REGISTERED',
      node_id = ?, registered_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE provider_invite_id = ?`).bind(nodeId, invite.id),
  ]);
  if (results[0].results.length === 0) return problem(409, "connection_pass_used", "This connection pass was already used", requestId);
  await insertAuditEvent({ actorType: "enrollment", actorId: invite.id, action: "vista.node.registered", objectType: "node", objectId: nodeId, requestId, metadata: { readiness: readinessStatus, health_reason: readiness.reason, hardware: registration.hardware.gpu_model } });
  return json({
    node: { id: nodeId, name: registration.name, status: readinessStatus, availability, health_message: readiness.reason },
    token,
    warning: "This revocable computer credential is shown once and stored locally with restricted permissions.",
  }, 201, requestId);
}

async function updateNodePreferences(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const customer = await requireProvider(request, requestId);
  if (customer instanceof Response) return customer;
  const owned = await rawDb().prepare(`SELECT p.vram_total_mb, n.desired_state FROM vista_node_profiles p JOIN nodes n ON n.id = p.node_id
    WHERE p.node_id = ? AND n.organization_id = ?`).bind(nodeId, customer.organizationId)
    .first<{ vram_total_mb: number; desired_state: string }>();
  if (!owned) return problem(404, "not_found", "Computer not found", requestId);
  if (owned.desired_state === "STOPPED") {
    return problem(409, "computer_revoked", "A removed computer cannot be resumed; pair it again with a new identity", requestId);
  }
  const preferences = parseNodePreferences(await readJsonObject(request, 32_000), owned.vram_total_mb);
  const availability = preferences.available ? "AVAILABLE" : "UNAVAILABLE";
  await rawDb().batch([
    rawDb().prepare(`UPDATE vista_node_preferences SET available = ?, maximum_vram_mb = ?, schedule_json = ?,
      minimum_rate_micros_per_hour = ?, maximum_download_bytes = ?, cache_limit_bytes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE node_id = ?`).bind(preferences.available ? 1 : 0, preferences.maximum_vram_mb,
        canonicalJson(preferences.schedule), preferences.minimum_rate_micros_per_hour,
        preferences.maximum_download_bytes, preferences.cache_limit_bytes, nodeId),
    rawDb().prepare(`UPDATE vista_node_profiles SET availability = CASE WHEN readiness_status = 'READY' THEN ? ELSE 'UNAVAILABLE' END,
      updated_at = CURRENT_TIMESTAMP WHERE node_id = ?`).bind(availability, nodeId),
    rawDb().prepare(`UPDATE nodes SET desired_state = ?,
      observed_state = CASE WHEN ? = 1 THEN observed_state WHEN work_state = 'LEASED' THEN 'BUSY' ELSE 'PAUSED' END,
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND credential_state = 'ACTIVE'`)
      .bind(preferences.available ? "RUNNING" : "PAUSED", preferences.available ? 1 : 0, nodeId),
  ]);
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "vista.node.preferences.updated", objectType: "node", objectId: nodeId, requestId, metadata: { available: preferences.available } });
  return json({ node_id: nodeId, preferences, availability }, 200, requestId);
}

async function revokeVistaNode(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const customer = await requireProviderOwner(request, requestId);
  if (customer instanceof Response) return customer;
  if (!await applyRateLimit(`vista:node-revoke:${customer.actorId}`, 20, 60)) {
    return problem(429, "rate_limit_exceeded", "Computer removal limit reached", requestId);
  }
  const body = await readJsonObject(request, 4_096);
  rejectUnknown(body, new Set(["schema_version", "confirm_node_id", "reason"]), "computer removal");
  if (body.schema_version !== 1 || body.confirm_node_id !== nodeId) {
    throw new InputError("Confirm the exact computer id before removing it", "computer_removal_confirmation_required", 422);
  }
  const reason = body.reason === undefined
    ? "Removed by provider account owner"
    : safeText(body.reason, "reason", 2, 200);
  const owned = await rawDb().prepare(`SELECT id FROM nodes WHERE id = ? AND organization_id = ?`)
    .bind(nodeId, customer.organizationId).first<{ id: string }>();
  if (!owned) return problem(404, "not_found", "Computer not found", requestId);
  const lifecycle = await requestNodeRevocation(nodeId, reason, {
    actorType: "user", actorId: customer.actorId, action: "vista.node.revocation.requested",
    requestId, metadata: { reason },
  });
  if (!lifecycle) return problem(404, "not_found", "Computer not found", requestId);
  return json({
    schema_version: 1, node_id: nodeId,
    removal_status: lifecycle.revocation_acknowledged_at ? "ACKNOWLEDGED" : "AWAITING_NODE_ACKNOWLEDGEMENT",
    lifecycle: publicNodeLifecycle(lifecycle), control_command: terminalNodeControl(lifecycle),
  }, lifecycle.revocation_acknowledged_at ? 200 : 202, requestId);
}

async function nodeHeartbeat(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const node = await authenticateNodeControl(request);
  if (!node || node.nodeId !== nodeId) return problem(401, "unauthorized", "Computer authentication required", requestId);
  const currentLifecycle = await nodeLifecycle(nodeId);
  if (!currentLifecycle) return problem(401, "unauthorized", "Computer authentication required", requestId);
  if (currentLifecycle.desired_state === "STOPPED") {
    return json({
      schema_version: 1, node_id: nodeId, status: "STOPPED", availability: "UNAVAILABLE",
      server_time: new Date().toISOString(), lifecycle: publicNodeLifecycle(currentLifecycle),
      control_command: terminalNodeControl(currentLifecycle),
    }, 200, requestId);
  }
  if (currentLifecycle.credential_state !== "ACTIVE") {
    return problem(401, "invalid_node_credential", "This computer registration is no longer valid", requestId);
  }
  const body = await readJsonObject(request, 256_000);
  rejectUnknown(body, new Set(["availability", "vram_available_mb", "disk_available_bytes", "runtime_capabilities", "cache_entries"]), "heartbeat");
  const requestedAvailability = body.availability;
  if (requestedAvailability !== "AVAILABLE" && requestedAvailability !== "UNAVAILABLE" && requestedAvailability !== "SCHEDULED") throw new InputError("heartbeat availability is invalid");
  const vramAvailable = safeInteger(body.vram_available_mb, "vram_available_mb", 0, 1_048_576);
  const diskAvailable = safeInteger(body.disk_available_bytes, "disk_available_bytes", 0, Number.MAX_SAFE_INTEGER);
  const runtimeCapabilities = body.runtime_capabilities === undefined
    ? null : parseRuntimeCapabilities(body.runtime_capabilities);
  const cacheEntries = parseCacheEntries(body.cache_entries);
  const preference = await rawDb().prepare(`SELECT pref.available, profile.verification_capabilities_json
    FROM vista_node_preferences pref JOIN vista_node_profiles profile ON profile.node_id = pref.node_id
    WHERE pref.node_id = ?`).bind(nodeId).first<{ available: number; verification_capabilities_json: string }>();
  const availability = preference?.available ? requestedAvailability : "UNAVAILABLE";
  const combinedCapabilities = runtimeCapabilities
    ? Array.from(new Set([...runtimeCapabilities, ...safeJsonArray(preference?.verification_capabilities_json ?? "[]")]))
    : null;
  const statements: D1PreparedStatement[] = [
    rawDb().prepare(`UPDATE vista_node_profiles SET last_seen_at = CURRENT_TIMESTAMP, availability = ?,
      vram_available_mb = ?, disk_available_bytes = ?, runtime_capabilities_json = COALESCE(?, runtime_capabilities_json),
      readiness_status = CASE WHEN readiness_status = 'OFFLINE' THEN 'READY' ELSE readiness_status END,
      artifact_cache_metadata_json = ?, updated_at = CURRENT_TIMESTAMP WHERE node_id = ?`)
      .bind(availability, vramAvailable, diskAvailable,
        runtimeCapabilities ? canonicalJson(runtimeCapabilities) : null,
        canonicalJson({ entry_count: cacheEntries.length, size_bytes: cacheEntries.reduce((sum, entry) => sum + entry.size_bytes, 0) }), nodeId),
    rawDb().prepare(`UPDATE nodes SET capabilities_json = COALESCE(?, capabilities_json),
      last_seen_at = CURRENT_TIMESTAMP,
      observed_state = CASE
        WHEN EXISTS (SELECT 1 FROM vista_leases WHERE node_id = ? AND status = 'ACTIVE') THEN 'BUSY'
        WHEN ? = 'AVAILABLE' AND desired_state = 'RUNNING' THEN 'READY' ELSE 'PAUSED' END,
      work_state = CASE
        WHEN EXISTS (SELECT 1 FROM vista_leases WHERE node_id = ? AND status = 'ACTIVE') THEN 'LEASED' ELSE 'IDLE' END,
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND credential_state = 'ACTIVE'`)
      .bind(combinedCapabilities ? canonicalJson(combinedCapabilities) : null, nodeId, availability, nodeId, nodeId),
  ];
  for (const entry of cacheEntries) {
    statements.push(rawDb().prepare(`INSERT INTO vista_node_cache_entries
      (id, node_id, content_hash, size_bytes, artifact_type, source, last_access_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id, content_hash) DO UPDATE SET size_bytes = excluded.size_bytes,
        artifact_type = excluded.artifact_type, source = excluded.source, last_access_at = excluded.last_access_at`)
      .bind(randomId("cache"), nodeId, entry.content_hash, entry.size_bytes, entry.artifact_type, entry.source, entry.last_access));
  }
  for (let index = 0; index < statements.length; index += 40) await rawDb().batch(statements.slice(index, index + 40));
  const lifecycle = await nodeLifecycle(nodeId);
  return json({
    schema_version: 1, node_id: nodeId, status: "READY", availability,
    server_time: new Date().toISOString(), lifecycle: lifecycle ? publicNodeLifecycle(lifecycle) : null,
    control_command: lifecycle ? terminalNodeControl(lifecycle) : null,
  }, 200, requestId);
}

async function claimVistaLease(request: Request, requestId: string): Promise<Response> {
  const nodePrincipal = await authenticateNodeControl(request);
  if (!nodePrincipal) return problem(401, "unauthorized", "Computer authentication required", requestId);
  const lifecycle = await nodeLifecycle(nodePrincipal.nodeId);
  if (!lifecycle) return problem(401, "unauthorized", "Computer authentication required", requestId);
  if (lifecycle.desired_state === "STOPPED") {
    return terminalProblem(lifecycle, requestId);
  }
  if (lifecycle.credential_state !== "ACTIVE") {
    return problem(401, "invalid_node_credential", "This computer registration is no longer valid", requestId);
  }
  if (nodePrincipal.status === "quarantined" || lifecycle.desired_state === "PAUSED") {
    return new Response(null, { status: 204, headers: responseHeaders(requestId) });
  }
  if (!await applyRateLimit(`vista:claim:${nodePrincipal.nodeId}`, 120, 60)) return problem(429, "rate_limit_exceeded", "Work request rate exceeded", requestId);
  await reapVistaLeases();
  await rawDb().batch([
    rawDb().prepare("UPDATE nodes SET last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(nodePrincipal.nodeId),
    rawDb().prepare("UPDATE vista_node_profiles SET last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE node_id = ?").bind(nodePrincipal.nodeId),
  ]);
  const active = await rawDb().prepare("SELECT id FROM vista_leases WHERE node_id = ? AND status = 'ACTIVE' AND datetime(expires_at) > CURRENT_TIMESTAMP")
    .bind(nodePrincipal.nodeId).first();
  if (active) return problem(409, "active_lease_exists", "This computer already has active work", requestId);
  const node = await schedulableNode(nodePrincipal);
  if (!node) return problem(409, "computer_not_onboarded", "Complete the computer health check before requesting work", requestId);
  const candidates = await candidateVwus();
  const choice = chooseBestAssignment(candidates, node);
  if (!choice) return new Response(null, { status: 204, headers: responseHeaders(requestId) });
  const row = await loadVwu(choice.vwu.id);
  if (!row) return new Response(null, { status: 204, headers: responseHeaders(requestId) });
  const role = choice.vwu.role;
  const attemptNumber = role === "PRIMARY"
    ? row.attempt_count + 1
    : ((await rawDb().prepare("SELECT COALESCE(MAX(attempt_number), 0) AS value FROM vista_vwu_attempts WHERE vwu_id = ? AND role = 'AUDIT'").bind(row.id).first<{ value: number }>())?.value ?? 0) + 1;
  const attemptId = randomId("vwu_attempt");
  const leaseId = randomId("vista_lease");
  const executionToken = randomSecret("vista_exec");
  const issuedAt = new Date().toISOString();
  const prediction = predictRuntime(choice.vwu, node);
  const leaseSeconds = Math.max(180, Math.min(3_600, prediction.runtime_seconds + prediction.artifact_staging_seconds + 180));
  const expiresAt = new Date(Date.now() + leaseSeconds * 1_000).toISOString();
  const manifest = JSON.parse(row.manifest_json) as JobManifest;
  const vwu = publicVwu(row);
  const inputReference = vwu.input_references[0];
  const inputObject = await runtimeEnv().BUCKET.get(inputReference.source_location);
  if (!inputObject) throw new Error("VISTA input shard is unavailable");
  const inputJsonl = await inputObject.text();
  if (await sha256Hex(inputJsonl) !== inputReference.content_hash) throw new Error("VISTA input shard hash mismatch");
  let codeBundleBase64: string | null = null;
  if (manifest.entrypoint === "verico.python.map") {
    const bundleObject = await runtimeEnv().BUCKET.get(manifest.model_source.source_location);
    if (!bundleObject) throw new Error("Python task bundle is unavailable");
    const bundle = new Uint8Array(await bundleObject.arrayBuffer());
    if (bundle.byteLength !== manifest.model_source.size_bytes
      || await sha256Hex(bundle) !== manifest.model_source.content_hash) {
      throw new Error("Python task bundle failed its stored hash check");
    }
    codeBundleBase64 = encodeBase64(bundle);
  }
  const leasePayload: SignedVistaLease["lease"] = {
    version: 1, protocol: "vista-lease-v1", lease_id: leaseId, vwu_id: row.id, job_id: row.job_id,
    node_id: nodePrincipal.nodeId, manifest_hash: row.manifest_hash, attempt: attemptNumber, role,
    issued_at: issuedAt, expires_at: expiresAt, execution_token: executionToken,
    predicted_runtime_seconds: prediction.runtime_seconds, manifest, vwu, input_jsonl: inputJsonl,
    code_bundle_base64: codeBundleBase64,
  };
  const signed = await signLeasePayload(leasePayload as unknown as Record<string, unknown>);
  const update = role === "PRIMARY"
    ? rawDb().prepare(`UPDATE vista_vwus SET status = 'LEASED', active_lease_id = ?, attempt_count = attempt_count + 1,
        updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('QUEUED','RETRYING')
        AND accepted_receipt_id IS NULL AND attempt_count < max_attempts
        AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND status = 'active'
          AND credential_state = 'ACTIVE' AND desired_state = 'RUNNING') RETURNING id`)
      .bind(leaseId, row.id, nodePrincipal.nodeId)
    : rawDb().prepare(`UPDATE vista_vwus SET audit_status = 'LEASED', active_lease_id = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'VERIFYING' AND audit_status = 'QUEUED' AND accepted_receipt_id IS NULL
        AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND status = 'active'
          AND credential_state = 'ACTIVE' AND desired_state = 'RUNNING') RETURNING id`)
      .bind(leaseId, row.id, nodePrincipal.nodeId);
  const results = await rawDb().batch([
    update,
    rawDb().prepare(`INSERT INTO vista_vwu_attempts
      (id, vwu_id, node_id, lease_id, attempt_number, role, predicted_runtime_seconds)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM vista_vwus WHERE id = ? AND active_lease_id = ?)`)
      .bind(attemptId, row.id, nodePrincipal.nodeId, leaseId, attemptNumber, role, prediction.runtime_seconds, row.id, leaseId),
    rawDb().prepare(`INSERT INTO vista_leases
      (id, vwu_id, attempt_id, node_id, manifest_hash, attempt_number, role, issued_at, expires_at,
       last_heartbeat_at, execution_token_hash, canonical_json, coordinator_key_id,
       coordinator_signature_base64, predicted_runtime_seconds, predicted_staging_seconds,
       expected_accepted_cost_micros)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM vista_vwu_attempts WHERE id = ? AND lease_id = ?)`)
      .bind(leaseId, row.id, attemptId, nodePrincipal.nodeId, row.manifest_hash, attemptNumber, role,
        issuedAt, expiresAt, issuedAt, await sha256Hex(executionToken), signed.canonical, signed.keyId,
        signed.signatureBase64, prediction.runtime_seconds, prediction.artifact_staging_seconds,
        choice.score.expected_accepted_cost_micros, attemptId, leaseId),
    rawDb().prepare(`UPDATE jobs SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = 'ACTIVE')`).bind(row.job_id, leaseId),
    rawDb().prepare(`UPDATE vista_job_manifests SET status = 'RUNNING', execution_started_at = COALESCE(execution_started_at, CURRENT_TIMESTAMP)
      WHERE job_id = ? AND status = 'QUEUED' AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = 'ACTIVE')`).bind(row.job_id, leaseId),
    rawDb().prepare(`UPDATE vista_node_profiles SET readiness_status = 'BUSY', updated_at = CURRENT_TIMESTAMP
      WHERE node_id = ? AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = 'ACTIVE')`).bind(nodePrincipal.nodeId, leaseId),
    rawDb().prepare(`UPDATE nodes SET observed_state = 'BUSY', work_state = 'LEASED', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND credential_state = 'ACTIVE' AND desired_state = 'RUNNING'
        AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = 'ACTIVE')`)
      .bind(nodePrincipal.nodeId, leaseId),
  ]);
  if (results[0].results.length === 0) return new Response(null, { status: 204, headers: responseHeaders(requestId) });
  await insertAuditEvent({ actorType: "node", actorId: nodePrincipal.nodeId, action: "vista.lease.issued", objectType: "vista_lease", objectId: leaseId, requestId, metadata: { vwu_id: row.id, role, manifest_hash: row.manifest_hash, predicted_runtime_seconds: prediction.runtime_seconds } });
  const envelope: SignedVistaLease = {
    lease: leasePayload,
    coordinator_key_id: signed.keyId,
    coordinator_public_key_jwk: signed.publicJwk,
    coordinator_signature_base64: signed.signatureBase64,
  };
  return json(envelope, 200, requestId);
}

async function heartbeatVistaLease(request: Request, leaseId: string, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node) return problem(401, "unauthorized", "Computer authentication required", requestId);
  const body = await readJsonObject(request, 4_096);
  rejectUnknown(body, new Set(["execution_token"]), "heartbeat");
  const token = safeToken(body.execution_token);
  const lease = await rawDb().prepare(`SELECT execution_token_hash, predicted_runtime_seconds FROM vista_leases
    WHERE id = ? AND node_id = ? AND status = 'ACTIVE'`).bind(leaseId, node.nodeId).first<{ execution_token_hash: string; predicted_runtime_seconds: number }>();
  if (!lease || !constantTimeStringEqual(await sha256Hex(token), lease.execution_token_hash)) return problem(409, "lease_not_active", "Work lease is expired, invalid, or not owned by this computer", requestId);
  const expiresAt = new Date(Date.now() + Math.max(180, Math.min(3_600, lease.predicted_runtime_seconds + 180)) * 1_000).toISOString();
  const updated = await rawDb().prepare(`UPDATE vista_leases SET last_heartbeat_at = CURRENT_TIMESTAMP, expires_at = ?
    WHERE id = ? AND node_id = ? AND status = 'ACTIVE' AND datetime(expires_at) > datetime(CURRENT_TIMESTAMP, '-60 seconds') RETURNING vwu_id, attempt_id`)
    .bind(expiresAt, leaseId, node.nodeId).first<{ vwu_id: string; attempt_id: string }>();
  if (!updated) return problem(409, "lease_not_active", "Work lease can no longer be renewed", requestId);
  await rawDb().batch([
    rawDb().prepare("UPDATE vista_vwus SET status = CASE WHEN status = 'LEASED' THEN 'RUNNING' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND active_lease_id = ?").bind(updated.vwu_id, leaseId),
    rawDb().prepare("UPDATE vista_vwu_attempts SET status = 'RUNNING', started_at = COALESCE(started_at, CURRENT_TIMESTAMP) WHERE id = ? AND status = 'LEASED'").bind(updated.attempt_id),
    rawDb().prepare("UPDATE vista_node_profiles SET last_seen_at = CURRENT_TIMESTAMP, readiness_status = 'BUSY', updated_at = CURRENT_TIMESTAMP WHERE node_id = ?").bind(node.nodeId),
    rawDb().prepare("UPDATE nodes SET last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(node.nodeId),
  ]);
  return json({ lease_id: leaseId, expires_at: expiresAt }, 200, requestId);
}

async function failVistaLease(request: Request, leaseId: string, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node) return problem(401, "unauthorized", "Computer authentication required", requestId);
  const body = await readJsonObject(request, 16_384);
  rejectUnknown(body, new Set(["execution_token", "reason", "code"]), "failure");
  const token = safeToken(body.execution_token);
  const reason = safeText(body.reason, "reason", 2, 1_000);
  const code = safeText(body.code, "code", 2, 80);
  const lease = await activeLeaseForNode(leaseId, node.nodeId);
  if (!lease || !constantTimeStringEqual(await sha256Hex(token), lease.execution_token_hash)) return problem(409, "lease_not_active", "Work lease is no longer active", requestId);
  await markLeaseFailed(lease, `${code}: ${reason}`, false);
  await insertAuditEvent({ actorType: "node", actorId: node.nodeId, action: "vista.lease.failed", objectType: "vista_lease", objectId: leaseId, requestId, metadata: { code } });
  return json({ lease_id: leaseId, requeued: lease.attempt_count < lease.max_attempts }, 200, requestId);
}

async function completeVistaLease(request: Request, leaseId: string, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node) return problem(401, "unauthorized", "Computer authentication required", requestId);
  if (!await applyRateLimit(`vista:complete:${node.nodeId}`, 60, 60)) return problem(429, "rate_limit_exceeded", "Completion rate exceeded", requestId);
  const existing = await rawDb().prepare(`SELECT id, vwu_id, verification_result FROM vista_execution_receipts
    WHERE lease_id = ? AND node_id = ?`).bind(leaseId, node.nodeId).first<{ id: string; vwu_id: string; verification_result: string }>();
  if (existing) return json({ receipt: existing, idempotent_replay: true }, 200, requestId);
  const body = await readJsonObject(request, 5_500_000);
  rejectUnknown(body, new Set(["execution_token", "output_jsonl", "receipt", "signature_base64"]), "completion");
  const executionToken = safeToken(body.execution_token);
  const outputJsonl = safeText(body.output_jsonl, "output_jsonl", 1, 5_000_000);
  const signature = safeText(body.signature_base64, "signature_base64", 40, 256);
  const lease = await rawDb().prepare(`SELECT l.*, a.status AS attempt_status, v.job_id, v.sequence_index,
      v.status AS vwu_status, v.audit_status, v.primary_receipt_id, v.attempt_count, v.max_attempts,
      v.model_references_json, v.input_references_json, v.arguments_json, v.runtime_reference_json,
      v.entrypoint, v.seed, v.required_gpu, v.minimum_vram_mb, v.minimum_system_ram_mb,
      v.required_runtime, v.required_capabilities_json, v.estimated_work_units,
      v.estimated_runtime_reference_seconds, v.estimated_memory_mb, v.verification_mode,
      v.verification_config_json, v.maximum_price_micros, v.created_at AS vwu_created_at,
      v.updated_at AS vwu_updated_at, j.estimated_cost_micros AS job_maximum_cost_micros,
      j.deadline_at, m.manifest_json, n.public_key_jwk,
      p.successful_leases, p.benchmark_profile_json, p.gpu_model AS profile_gpu_model
    FROM vista_leases l JOIN vista_vwu_attempts a ON a.id = l.attempt_id
    JOIN vista_vwus v ON v.id = l.vwu_id JOIN jobs j ON j.id = v.job_id
    JOIN vista_job_manifests m ON m.job_id = v.job_id JOIN nodes n ON n.id = l.node_id
    JOIN vista_node_profiles p ON p.node_id = l.node_id
    WHERE l.id = ? AND l.node_id = ?`).bind(leaseId, node.nodeId).first<Record<string, unknown> & {
      id: string; vwu_id: string; attempt_id: string; node_id: string; manifest_hash: string; attempt_number: number;
      role: "PRIMARY" | "AUDIT"; issued_at: string; expires_at: string; execution_token_hash: string; status: string;
      job_id: string; sequence_index: number; vwu_status: string; audit_status: string; primary_receipt_id: string | null;
      attempt_count: number; max_attempts: number; model_references_json: string; input_references_json: string;
      arguments_json: string; runtime_reference_json: string; entrypoint: JobManifest["entrypoint"]; seed: number;
      required_gpu: number; minimum_vram_mb: number; minimum_system_ram_mb: number; required_runtime: string;
      required_capabilities_json: string; estimated_work_units: number; estimated_runtime_reference_seconds: number;
      estimated_memory_mb: number; verification_mode: "DETERMINISTIC_REPLICATION"; verification_config_json: string;
      maximum_price_micros: number; vwu_created_at: string; vwu_updated_at: string; job_maximum_cost_micros: number;
      deadline_at: string; manifest_json: string; public_key_jwk: string; successful_leases: number;
      benchmark_profile_json: string; profile_gpu_model: string;
    }>();
  if (!lease || lease.status !== "ACTIVE") return problem(409, "lease_not_active", "Work lease is no longer active", requestId);
  if (!constantTimeStringEqual(await sha256Hex(executionToken), lease.execution_token_hash)) return problem(401, "invalid_execution_token", "The scoped execution credential is invalid", requestId);
  if (new Date(lease.expires_at).getTime() < Date.now()) {
    await markLeaseFailed(lease, "lease expired before completion", true);
    return problem(409, "lease_expired", "This result arrived after its lease expired and was safely requeued", requestId);
  }
  const manifest = JSON.parse(lease.manifest_json) as JobManifest;
  const vwu = publicVwu({
    id: lease.vwu_id, job_id: lease.job_id, sequence_index: lease.sequence_index, status: lease.vwu_status as VerifiableWorkUnit["status"],
    runtime_reference_json: lease.runtime_reference_json, model_references_json: lease.model_references_json,
    input_references_json: lease.input_references_json, entrypoint: lease.entrypoint, arguments_json: lease.arguments_json,
    seed: lease.seed, required_gpu: lease.required_gpu, minimum_vram_mb: lease.minimum_vram_mb,
    minimum_system_ram_mb: lease.minimum_system_ram_mb, required_runtime: lease.required_runtime,
    required_capabilities_json: lease.required_capabilities_json, estimated_work_units: lease.estimated_work_units,
    estimated_runtime_reference_seconds: lease.estimated_runtime_reference_seconds, estimated_memory_mb: lease.estimated_memory_mb,
    verification_mode: lease.verification_mode, verification_config_json: lease.verification_config_json,
    maximum_price_micros: lease.maximum_price_micros, attempt_count: lease.attempt_count, max_attempts: lease.max_attempts,
    audit_status: lease.audit_status, audit_exclude_node_id: null, primary_receipt_id: lease.primary_receipt_id,
    accepted_output_reference: null, accepted_receipt_id: null, created_at: lease.vwu_created_at, updated_at: lease.vwu_updated_at,
    deadline_at: lease.deadline_at, manifest_hash: lease.manifest_hash, manifest_json: lease.manifest_json,
    job_maximum_cost_micros: lease.job_maximum_cost_micros,
  });
  const inputReference = vwu.input_references[0];
  const input = await runtimeEnv().BUCKET.get(inputReference.source_location);
  if (!input) throw new Error("VISTA work-unit input is unavailable");
  const inputJsonl = await input.text();
  if (await sha256Hex(inputJsonl) !== inputReference.content_hash) throw new Error("VISTA work-unit input failed its hash check");
  if (manifest.entrypoint === "verico.builtin.linear-regression.train") {
    const samples = parseLinearJsonl(inputJsonl);
    new LinearRegressionAdapter().verifyOutputSchema(outputJsonl, samples.length);
  } else if (manifest.entrypoint === "verico.python.map") {
    if (manifest.task_configuration.task !== "python-map") {
      throw new InputError("Python manifest has the wrong task configuration", "invalid_manifest", 422);
    }
    const rows = parsePythonTaskJsonl(inputJsonl);
    new PythonTaskAdapter().verifyOutputSchema(
      outputJsonl, rows.map((row) => row.id), manifest.task_configuration.output_schema,
    );
  } else {
    if (manifest.task_configuration.task !== "text-generation") {
      throw new InputError("Inference manifest has the wrong task configuration", "invalid_manifest", 422);
    }
    const expectedIds = parsePromptJsonl(inputJsonl).map((row) => row.id);
    new HuggingFaceInferenceAdapter().verifyOutputSchema(
      outputJsonl, expectedIds, manifest.task_configuration.max_new_tokens,
    );
  }
  const outputHash = await sha256Hex(outputJsonl);
  const receipt = parseVistaReceipt(body.receipt);
  if (receipt.output_hash !== outputHash) throw new InputError("Output bytes do not match the signed receipt", "output_digest_mismatch", 422);
  const executionConfigurationHash = await sha256Hex(executionConfigurationHashInput(manifest, vwu));
  await verifyReceiptBindings({
    receipt,
    binding: {
      manifestHash: lease.manifest_hash, vwuId: lease.vwu_id, leaseId: lease.id, nodeId: lease.node_id,
      attempt: lease.attempt_number, role: lease.role, inputHash: inputReference.content_hash,
      modelArtifactHashes: uniqueHashes(vwu.model_references), executionConfigurationHash,
      leaseIssuedAt: lease.issued_at, leaseExpiresAt: lease.expires_at,
    },
    workerPublicKeyJwk: JSON.parse(lease.public_key_jwk) as JsonWebKey,
    signatureBase64: signature,
  });
  const receiptId = randomId("vista_receipt");
  const outputKey = `vista/outputs/${lease.job_id}/${lease.vwu_id}/${receiptId}.jsonl`;
  await runtimeEnv().BUCKET.put(outputKey, outputJsonl, {
    httpMetadata: { contentType: "application/x-ndjson" },
    customMetadata: { sha256: outputHash, manifest_hash: lease.manifest_hash, vwu_id: lease.vwu_id, node_id: lease.node_id },
  });
  const completion = await rawDb().batch([
    rawDb().prepare(`INSERT INTO vista_execution_receipts
      (id, vwu_id, attempt_id, lease_id, node_id, role, manifest_hash, input_hash,
       artifact_hashes_json, execution_config_hash, output_hash, output_object_key,
       canonical_json, worker_signature_base64, started_at, finished_at, runtime_ms, measurements_json)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND node_id = ? AND status = 'ACTIVE')
      RETURNING id`)
      .bind(receiptId, lease.vwu_id, lease.attempt_id, lease.id, lease.node_id, lease.role,
        lease.manifest_hash, receipt.input_hash, canonicalJson(receipt.model_artifact_hashes),
        receipt.execution_configuration_hash, outputHash, outputKey, canonicalJson(receipt), signature,
        receipt.started_at, receipt.finished_at, receipt.runtime_measurements.duration_ms,
        canonicalJson(receipt.runtime_measurements), lease.id, node.nodeId),
    rawDb().prepare(`UPDATE vista_leases SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM vista_execution_receipts WHERE id = ?)`)
      .bind(lease.id, receiptId),
    rawDb().prepare(`UPDATE vista_vwu_attempts SET status = 'COMMITTED', receipt_id = ?, completed_at = CURRENT_TIMESTAMP,
      actual_runtime_ms = ? WHERE id = ? AND status IN ('LEASED','RUNNING')
        AND EXISTS (SELECT 1 FROM vista_execution_receipts WHERE id = ?)`)
      .bind(receiptId, receipt.runtime_measurements.duration_ms, lease.attempt_id, receiptId),
    rawDb().prepare(`INSERT INTO vista_runtime_observations
      (id, vwu_id, attempt_id, node_id, predicted_runtime_seconds, actual_runtime_ms,
       hardware_profile_json, workload_metadata_json, accepted)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0
      WHERE EXISTS (SELECT 1 FROM vista_execution_receipts WHERE id = ?)`)
      .bind(randomId("runtime_obs"), lease.vwu_id, lease.attempt_id, lease.node_id,
        Number(lease.predicted_runtime_seconds), receipt.runtime_measurements.duration_ms,
        canonicalJson({ gpu_model: lease.profile_gpu_model, benchmark: safeJson(lease.benchmark_profile_json) }),
        canonicalJson({
          workload_type: manifest.workload_type,
          model: manifest.model_source.source_location,
          estimated_work: vwu.estimated_work,
          ...(manifest.task_configuration.task === "text-generation"
            ? { max_new_tokens: manifest.task_configuration.max_new_tokens }
            : manifest.task_configuration.task === "linear-regression"
              ? { sample_count: "sample_count" in vwu.arguments ? vwu.arguments.sample_count : vwu.estimated_work }
              : { row_count: "row_count" in vwu.arguments ? vwu.arguments.row_count : vwu.estimated_work,
                  bundle_hash: manifest.task_configuration.bundle_hash }),
        }), receiptId),
    rawDb().prepare(`UPDATE vista_node_profiles SET readiness_status = 'READY', last_seen_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP WHERE node_id = ?
        AND EXISTS (SELECT 1 FROM vista_execution_receipts WHERE id = ?)`)
      .bind(node.nodeId, receiptId),
    rawDb().prepare(`UPDATE nodes SET last_seen_at = CURRENT_TIMESTAMP,
      observed_state = CASE WHEN desired_state = 'RUNNING' THEN 'READY' ELSE 'PAUSED' END,
      work_state = 'IDLE', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND credential_state = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM vista_execution_receipts WHERE id = ?)`)
      .bind(node.nodeId, receiptId),
  ]);
  if (completion[0].results.length === 0) {
    await runtimeEnv().BUCKET.delete(outputKey);
    return problem(409, "lease_not_active", "Work lease was revoked before the result could be committed", requestId);
  }

  let state: "VERIFYING" | "ACCEPTED" | "RETRYING" | "FAILED";
  if (lease.role === "PRIMARY") {
    const policy = JSON.parse(lease.verification_config_json) as VerificationPolicy;
    const decision = shouldAuditResult({ policy, maximumJobCostMicros: lease.job_maximum_cost_micros, successfulLeases: lease.successful_leases });
    const forced = isExplicitDevelopmentEnvironment() ? runtimeEnv().VISTA_FORCE_AUDIT : undefined;
    const requestedAudit = forced === "1" ? true : forced === "0" ? false : decision.audit;
    const auditorAvailable = requestedAudit && (forced === "1" || await independentAuditorAvailable(
      vwu, node.nodeId, lease.deadline_at, lease.job_maximum_cost_micros, manifest,
    ));
    const audit = requestedAudit && auditorAvailable;
    if (audit) {
      await rawDb().batch([
        rawDb().prepare(`UPDATE vista_vwus SET status = 'VERIFYING', audit_status = 'QUEUED',
          audit_exclude_node_id = ?, primary_receipt_id = ?, active_lease_id = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND accepted_receipt_id IS NULL`).bind(node.nodeId, receiptId, lease.vwu_id),
        rawDb().prepare("UPDATE jobs SET status = 'auditing', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL").bind(lease.job_id),
        rawDb().prepare("UPDATE vista_job_manifests SET status = 'VERIFYING' WHERE job_id = ? AND status <> 'COMPLETED'").bind(lease.job_id),
      ]);
      state = "VERIFYING";
      await insertAuditEvent({ actorType: "system", actorId: "vista-verifier", action: "vista.audit.selected", objectType: "vista_vwu", objectId: lease.vwu_id, requestId, metadata: { probability: decision.probability, reason: decision.reason } });
    } else {
      if (requestedAudit && !auditorAvailable) {
        await insertAuditEvent({ actorType: "system", actorId: "vista-verifier", action: "vista.audit.deferred_no_capacity", objectType: "vista_vwu", objectId: lease.vwu_id, requestId, metadata: { reason: "No distinct eligible verifier was online; schema, signature, hash, and receipt checks still passed." } });
      }
      await acceptCanonicalReceipt(lease.vwu_id, receiptId, lease.attempt_id, node.nodeId, outputKey);
      state = "ACCEPTED";
      await aggregateVistaJob(lease.job_id);
    }
  } else {
    const primary = lease.primary_receipt_id ? await rawDb().prepare(`SELECT id, attempt_id, node_id, output_hash, output_object_key
      FROM vista_execution_receipts WHERE id = ? AND vwu_id = ?`).bind(lease.primary_receipt_id, lease.vwu_id)
      .first<{ id: string; attempt_id: string; node_id: string; output_hash: string; output_object_key: string }>() : null;
    if (!primary) throw new Error("Audit completion is missing its committed primary receipt");
    if (compareReplicatedOutputs(primary.output_hash, outputHash).match) {
      await rawDb().batch([
        rawDb().prepare("UPDATE vista_execution_receipts SET verification_result = 'ACCEPTED' WHERE id IN (?, ?) AND verification_result = 'PENDING_AUDIT'").bind(primary.id, receiptId),
        rawDb().prepare("UPDATE vista_vwu_attempts SET status = 'ACCEPTED' WHERE id IN (?, ?)").bind(primary.attempt_id, lease.attempt_id),
        rawDb().prepare(`UPDATE vista_vwus SET status = 'ACCEPTED', audit_status = 'PASSED', accepted_output_reference = ?,
          accepted_receipt_id = ?, active_lease_id = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND accepted_receipt_id IS NULL`).bind(primary.output_object_key, primary.id, lease.vwu_id),
        rawDb().prepare("UPDATE vista_runtime_observations SET accepted = 1 WHERE attempt_id IN (?, ?)").bind(primary.attempt_id, lease.attempt_id),
        rawDb().prepare(`UPDATE vista_node_profiles SET successful_leases = successful_leases + 1,
          readiness_status = 'READY', updated_at = CURRENT_TIMESTAMP WHERE node_id IN (?, ?)
          AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = vista_node_profiles.node_id
            AND n.status = 'active' AND n.credential_state = 'ACTIVE' AND n.desired_state = 'RUNNING')`)
          .bind(primary.node_id, node.nodeId),
        rawDb().prepare(`UPDATE nodes SET accepted_tasks = accepted_tasks + 1, updated_at = CURRENT_TIMESTAMP
          WHERE id IN (?, ?) AND status = 'active' AND credential_state = 'ACTIVE'
            AND desired_state = 'RUNNING'`).bind(primary.node_id, node.nodeId),
      ]);
      state = "ACCEPTED";
      await aggregateVistaJob(lease.job_id);
    } else {
      await rawDb().batch([
        rawDb().prepare("UPDATE vista_execution_receipts SET verification_result = 'REJECTED', rejection_reason = 'independent output mismatch' WHERE id IN (?, ?)").bind(primary.id, receiptId),
        rawDb().prepare("UPDATE vista_vwu_attempts SET status = 'REJECTED', failure_reason = 'independent output mismatch' WHERE id IN (?, ?)").bind(primary.attempt_id, lease.attempt_id),
        rawDb().prepare(`UPDATE vista_vwus SET status = CASE WHEN attempt_count < max_attempts THEN 'RETRYING' ELSE 'FAILED' END,
          audit_status = 'FAILED', primary_receipt_id = NULL, active_lease_id = NULL,
          failure_reason = 'Independent verification did not match; work was safely requeued', updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND accepted_receipt_id IS NULL`).bind(lease.vwu_id),
        rawDb().prepare(`UPDATE vista_node_profiles SET verification_failures = verification_failures + 1,
          readiness_status = 'READY', updated_at = CURRENT_TIMESTAMP WHERE node_id = ?
          AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = vista_node_profiles.node_id
            AND n.status = 'active' AND n.credential_state = 'ACTIVE' AND n.desired_state = 'RUNNING')`)
          .bind(primary.node_id),
      ]);
      const terminal = lease.attempt_count >= lease.max_attempts;
      state = terminal ? "FAILED" : "RETRYING";
      if (terminal) {
        await rawDb().prepare("UPDATE vista_job_manifests SET status = 'FAILED' WHERE job_id = ? AND status <> 'COMPLETED'").bind(lease.job_id).run();
        await releaseJobReservation(lease.job_id, "verification_failed");
      }
    }
  }
  await insertAuditEvent({ actorType: "node", actorId: node.nodeId, action: "vista.receipt.committed", objectType: "vista_receipt", objectId: receiptId, requestId, metadata: { vwu_id: lease.vwu_id, role: lease.role, state, output_hash: outputHash } });
  return json({ receipt: { id: receiptId, verification_result: state }, vwu: { id: lease.vwu_id, status: state } }, 201, requestId);
}

async function independentAuditorAvailable(
  vwu: VerifiableWorkUnit, excludedNodeId: string, deadlineAt: string,
  maximumPriceMicros: number, manifest: JobManifest,
): Promise<boolean> {
  const candidates = await rawDb().prepare(`SELECT n.id FROM nodes n
    JOIN vista_node_profiles p ON p.node_id = n.id JOIN vista_node_preferences pref ON pref.node_id = n.id
    WHERE n.id <> ? AND n.status = 'active' AND p.readiness_status = 'READY'
      AND p.availability = 'AVAILABLE' AND pref.available = 1`).bind(excludedNodeId).all<{ id: string }>();
  const workload = manifest.workload_id ? await rawDb().prepare("SELECT ir_json FROM workloads WHERE id = ?")
    .bind(manifest.workload_id).first<{ ir_json: string }>() : null;
  const constraints = workloadConstraints(workload?.ir_json);
  const schedulable: SchedulableVwu = {
    id: vwu.vwu_id, role: "AUDIT", requiredGpu: vwu.required_gpu,
    minimumVramMb: vwu.minimum_vram_mb, minimumSystemRamMb: vwu.minimum_system_ram_mb,
    minimumCpuCores: minimumCpuCores(vwu.arguments),
    requiredRuntime: vwu.required_runtime, requiredCapabilities: vwu.required_capabilities,
    modelReferences: vwu.model_references, verificationMode: vwu.verification_mode,
    maximumPriceMicros, estimatedRuntimeReferenceSeconds: vwu.estimated_runtime_reference_seconds,
    estimatedWorkUnits: vwu.estimated_work, deadlineAt, createdAt: vwu.created_at,
    excludedNodeId, optimizationObjective: "COST",
    minimumReliability: constraints.minimumReliability, allowedRegions: constraints.allowedRegions,
  };
  for (const candidate of candidates.results) {
    const node = await schedulableNode({ nodeId: candidate.id } as NodePrincipal);
    if (node && eligible(schedulable, node).eligible) return true;
  }
  return false;
}

async function acceptCanonicalReceipt(vwuId: string, receiptId: string, attemptId: string, nodeId: string, outputKey: string): Promise<void> {
  await rawDb().batch([
    rawDb().prepare("UPDATE vista_execution_receipts SET verification_result = 'ACCEPTED' WHERE id = ? AND verification_result = 'PENDING_AUDIT'").bind(receiptId),
    rawDb().prepare("UPDATE vista_vwu_attempts SET status = 'ACCEPTED' WHERE id = ? AND status = 'COMMITTED'").bind(attemptId),
    rawDb().prepare(`UPDATE vista_vwus SET status = 'ACCEPTED', audit_status = 'NONE', accepted_output_reference = ?,
      accepted_receipt_id = ?, active_lease_id = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND accepted_receipt_id IS NULL`).bind(outputKey, receiptId, vwuId),
    rawDb().prepare("UPDATE vista_runtime_observations SET accepted = 1 WHERE attempt_id = ?").bind(attemptId),
    rawDb().prepare(`UPDATE vista_node_profiles SET successful_leases = successful_leases + 1,
      readiness_status = 'READY', updated_at = CURRENT_TIMESTAMP WHERE node_id = ?
      AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = vista_node_profiles.node_id
        AND n.status = 'active' AND n.credential_state = 'ACTIVE' AND n.desired_state = 'RUNNING')`)
      .bind(nodeId),
    rawDb().prepare(`UPDATE nodes SET accepted_tasks = accepted_tasks + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'active' AND credential_state = 'ACTIVE' AND desired_state = 'RUNNING'`)
      .bind(nodeId),
  ]);
}

async function candidateVwus(): Promise<SchedulableVwu[]> {
  const rows = await rawDb().prepare(`SELECT v.*, j.deadline_at, j.estimated_cost_micros AS job_maximum_cost_micros,
      m.manifest_hash, m.manifest_json, ep.objective AS optimization_objective, w.ir_json AS workload_ir_json,
      CASE WHEN v.status = 'VERIFYING' AND v.audit_status = 'QUEUED' THEN 'AUDIT' ELSE 'PRIMARY' END AS scheduler_role
    FROM vista_vwus v JOIN jobs j ON j.id = v.job_id JOIN vista_job_manifests m ON m.job_id = v.job_id
      LEFT JOIN vista_execution_plans ep ON ep.job_id = v.job_id LEFT JOIN workloads w ON w.id = ep.workload_id
    WHERE j.settled_at IS NULL AND datetime(j.deadline_at) > CURRENT_TIMESTAMP
      AND ((v.status IN ('QUEUED','RETRYING') AND v.attempt_count < v.max_attempts)
        OR (v.status = 'VERIFYING' AND v.audit_status = 'QUEUED'))
      AND v.accepted_receipt_id IS NULL
    ORDER BY CASE WHEN v.status = 'VERIFYING' THEN 0 ELSE 1 END, v.created_at ASC LIMIT 100`)
    .all<VwuRow & { scheduler_role: "PRIMARY" | "AUDIT"; optimization_objective: string | null; workload_ir_json: string | null }>();
  return rows.results.map((row) => ({
    id: row.id,
    role: row.scheduler_role,
    requiredGpu: Boolean(row.required_gpu),
    minimumVramMb: row.minimum_vram_mb,
    minimumSystemRamMb: row.minimum_system_ram_mb,
    minimumCpuCores: minimumCpuCores(safeJson(row.arguments_json)),
    requiredRuntime: row.required_runtime,
    requiredCapabilities: safeJsonArray(row.required_capabilities_json),
    modelReferences: safeJson(row.model_references_json) as ArtifactReference[],
    verificationMode: row.verification_mode,
    maximumPriceMicros: row.maximum_price_micros,
    estimatedRuntimeReferenceSeconds: row.estimated_runtime_reference_seconds,
    estimatedWorkUnits: row.estimated_work_units,
    deadlineAt: row.deadline_at,
    createdAt: row.created_at,
    excludedNodeId: row.scheduler_role === "AUDIT" ? row.audit_exclude_node_id : null,
    optimizationObjective: row.optimization_objective === "LATENCY" ? "LATENCY" : "COST",
    minimumReliability: workloadConstraints(row.workload_ir_json).minimumReliability,
    allowedRegions: workloadConstraints(row.workload_ir_json).allowedRegions,
  }));
}

async function schedulableNode(principal: NodePrincipal): Promise<SchedulableNode | null> {
  const row = await rawDb().prepare(`SELECT p.*, pref.available AS preference_available, pref.maximum_vram_mb,
      pref.minimum_rate_micros_per_hour, pref.maximum_download_bytes, n.status AS base_status, n.region
    FROM vista_node_profiles p JOIN vista_node_preferences pref ON pref.node_id = p.node_id
    JOIN nodes n ON n.id = p.node_id WHERE p.node_id = ?`).bind(principal.nodeId).first<Record<string, unknown> & {
      node_id: string; readiness_status: SchedulableNode["readinessStatus"]; availability: SchedulableNode["availability"];
      last_seen_at: string | null; gpu_count: number; vram_available_mb: number; system_ram_mb: number; cpu_cores: number;
      runtime_capabilities_json: string; verification_capabilities_json: string; health_report_json: string;
      maximum_vram_mb: number; minimum_rate_micros_per_hour: number; maximum_download_bytes: number;
      network_download_mbps_milli: number; benchmark_profile_json: string; successful_leases: number;
      failed_leases: number; timed_out_leases: number; verification_failures: number; recent_uptime_milli: number;
      base_status: SchedulableNode["baseStatus"];
      region: string;
    }>();
  if (!row) return null;
  const cache = await rawDb().prepare("SELECT content_hash FROM vista_node_cache_entries WHERE node_id = ?")
    .bind(principal.nodeId).all<{ content_hash: string }>();
  const history = await rawDb().prepare(`SELECT AVG(CAST(actual_runtime_ms AS REAL) / (predicted_runtime_seconds * 1000.0)) AS ratio
    FROM vista_runtime_observations WHERE node_id = ? AND predicted_runtime_seconds > 0`)
    .bind(principal.nodeId).first<{ ratio: number | null }>();
  const benchmark = safeJson(row.benchmark_profile_json) as { benchmark_score?: unknown } | null;
  const health = safeJson(row.health_report_json) as { overall_status?: unknown } | null;
  return {
    id: principal.nodeId,
    baseStatus: row.base_status,
    readinessStatus: row.readiness_status,
    availability: row.availability,
    lastSeenAt: row.last_seen_at,
    gpuCount: row.gpu_count,
    vramAvailableMb: row.vram_available_mb,
    systemRamMb: row.system_ram_mb,
    cpuCores: row.cpu_cores,
    runtimeCapabilities: safeJsonArray(row.runtime_capabilities_json),
    verificationCapabilities: safeJsonArray(row.verification_capabilities_json),
    healthPassed: health?.overall_status === "PASS",
    maximumVramMb: row.maximum_vram_mb,
    minimumRateMicrosPerHour: row.minimum_rate_micros_per_hour,
    maximumDownloadBytes: row.maximum_download_bytes,
    cacheHashes: new Set(cache.results.map((entry) => entry.content_hash)),
    networkDownloadMbps: Math.max(1, row.network_download_mbps_milli / 1_000),
    benchmarkScore: typeof benchmark?.benchmark_score === "number" ? benchmark.benchmark_score : 0.5,
    historicalRuntimeRatio: typeof history?.ratio === "number" ? history.ratio : null,
    successfulLeases: row.successful_leases,
    failedLeases: row.failed_leases,
    timedOutLeases: row.timed_out_leases,
    verificationFailures: row.verification_failures,
    recentUptime: row.recent_uptime_milli / 1_000,
    region: row.region,
  };
}

function workloadConstraints(value: unknown): { minimumReliability: number; allowedRegions: string[] } {
  if (typeof value !== "string") return { minimumReliability: 0, allowedRegions: [] };
  const workload = safeJson(value) as WorkloadIR | null;
  return {
    minimumReliability: typeof workload?.constraints.minimum_reliability === "number" ? workload.constraints.minimum_reliability : 0,
    allowedRegions: Array.isArray(workload?.constraints.allowed_regions) ? workload.constraints.allowed_regions : [],
  };
}

function minimumCpuCores(argumentsValue: unknown): number {
  if (!argumentsValue || typeof argumentsValue !== "object" || Array.isArray(argumentsValue)) return 1;
  const value = (argumentsValue as Record<string, unknown>).cpu_cores;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 1;
}

async function loadVwu(vwuId: string): Promise<VwuRow | null> {
  return rawDb().prepare(`SELECT v.*, j.deadline_at, j.estimated_cost_micros AS job_maximum_cost_micros,
      m.manifest_hash, m.manifest_json FROM vista_vwus v JOIN jobs j ON j.id = v.job_id
      JOIN vista_job_manifests m ON m.job_id = v.job_id WHERE v.id = ?`).bind(vwuId).first<VwuRow>();
}

function publicVwu(row: VwuRow): VerifiableWorkUnit {
  return {
    vwu_id: row.id,
    job_id: row.job_id,
    sequence_index: row.sequence_index,
    status: row.status,
    runtime_reference: safeJson(row.runtime_reference_json) as VerifiableWorkUnit["runtime_reference"],
    model_references: safeJson(row.model_references_json) as ArtifactReference[],
    input_references: safeJson(row.input_references_json) as ArtifactReference[],
    entrypoint: row.entrypoint,
    arguments: safeJson(row.arguments_json) as VerifiableWorkUnit["arguments"],
    seed: row.seed,
    required_gpu: Boolean(row.required_gpu),
    minimum_vram_mb: row.minimum_vram_mb,
    minimum_system_ram_mb: row.minimum_system_ram_mb,
    required_runtime: row.required_runtime,
    required_capabilities: safeJsonArray(row.required_capabilities_json),
    estimated_work: row.estimated_work_units,
    estimated_runtime_reference_seconds: row.estimated_runtime_reference_seconds,
    estimated_memory_usage_mb: row.estimated_memory_mb,
    verification_mode: row.verification_mode,
    verification_config: safeJson(row.verification_config_json) as VerificationPolicy,
    maximum_price_micros: row.maximum_price_micros,
    attempt_count: row.attempt_count,
    max_attempts: row.max_attempts,
    created_at: row.created_at,
    updated_at: row.updated_at,
    accepted_output_reference: row.accepted_output_reference,
    accepted_receipt_id: row.accepted_receipt_id,
  };
}

async function activeLeaseForNode(leaseId: string, nodeId: string) {
  return rawDb().prepare(`SELECT l.*, v.job_id, v.status AS vwu_status, v.audit_status, v.attempt_count, v.max_attempts
    FROM vista_leases l JOIN vista_vwus v ON v.id = l.vwu_id WHERE l.id = ? AND l.node_id = ? AND l.status = 'ACTIVE'`)
    .bind(leaseId, nodeId).first<{
      id: string; vwu_id: string; attempt_id: string; node_id: string; role: "PRIMARY" | "AUDIT";
      execution_token_hash: string; job_id: string; vwu_status: string; audit_status: string;
      attempt_number: number; attempt_count: number; max_attempts: number;
    }>();
}

async function markLeaseFailed(lease: {
  id: string; vwu_id: string; attempt_id: string; node_id: string; role: "PRIMARY" | "AUDIT";
  job_id: string; attempt_number: number; attempt_count: number; max_attempts: number;
}, reason: string, timeout: boolean): Promise<void> {
  const primaryTerminal = lease.role === "PRIMARY" && lease.attempt_count >= lease.max_attempts;
  const auditTerminal = lease.role === "AUDIT" && lease.attempt_number >= lease.max_attempts;
  const terminalLeaseStatus = timeout ? "EXPIRED" : "FAILED";
  const updates = await rawDb().batch([
    rawDb().prepare(`UPDATE vista_leases SET status = ?, completed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'ACTIVE' RETURNING id`).bind(terminalLeaseStatus, lease.id),
    rawDb().prepare(`UPDATE vista_vwu_attempts SET status = ?, completed_at = CURRENT_TIMESTAMP, failure_reason = ?
      WHERE id = ? AND status IN ('LEASED','RUNNING')
        AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
      .bind(timeout ? "TIMED_OUT" : "FAILED", reason, lease.attempt_id, lease.id, terminalLeaseStatus),
    ...(auditTerminal ? [
      rawDb().prepare(`UPDATE vista_execution_receipts SET verification_result = 'REJECTED',
        rejection_reason = 'independent audit could not complete' WHERE id =
        (SELECT primary_receipt_id FROM vista_vwus WHERE id = ?) AND verification_result = 'PENDING_AUDIT'
        AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
        .bind(lease.vwu_id, lease.id, terminalLeaseStatus),
      rawDb().prepare(`UPDATE vista_vwu_attempts SET status = 'REJECTED', failure_reason = 'independent audit could not complete'
        WHERE receipt_id = (SELECT primary_receipt_id FROM vista_vwus WHERE id = ?)
        AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
        .bind(lease.vwu_id, lease.id, terminalLeaseStatus),
    ] : []),
    lease.role === "PRIMARY"
      ? rawDb().prepare(`UPDATE vista_vwus SET status = CASE WHEN attempt_count < max_attempts THEN 'RETRYING' ELSE 'FAILED' END,
          active_lease_id = NULL, failure_reason = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND active_lease_id = ? AND accepted_receipt_id IS NULL
            AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
        .bind(reason, lease.vwu_id, lease.id, lease.id, terminalLeaseStatus)
      : auditTerminal
        ? rawDb().prepare(`UPDATE vista_vwus SET status = CASE WHEN attempt_count < max_attempts THEN 'RETRYING' ELSE 'FAILED' END,
            audit_status = 'FAILED', primary_receipt_id = NULL, active_lease_id = NULL,
            failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND active_lease_id = ?
            AND accepted_receipt_id IS NULL
            AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
          .bind(reason, lease.vwu_id, lease.id, lease.id, terminalLeaseStatus)
        : rawDb().prepare(`UPDATE vista_vwus SET audit_status = 'QUEUED', active_lease_id = NULL,
          failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND active_lease_id = ?
          AND accepted_receipt_id IS NULL
          AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
          .bind(reason, lease.vwu_id, lease.id, lease.id, terminalLeaseStatus),
    rawDb().prepare(`UPDATE vista_node_profiles SET failed_leases = failed_leases + ?, timed_out_leases = timed_out_leases + ?,
      readiness_status = 'READY', updated_at = CURRENT_TIMESTAMP WHERE node_id = ?
        AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
      .bind(timeout ? 0 : 1, timeout ? 1 : 0, lease.node_id, lease.id, terminalLeaseStatus),
    rawDb().prepare(`UPDATE nodes SET failed_tasks = failed_tasks + 1,
      observed_state = CASE WHEN desired_state = 'RUNNING' THEN 'READY' ELSE 'PAUSED' END,
      work_state = 'IDLE', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND credential_state = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM vista_leases WHERE id = ? AND status = ?)`)
      .bind(lease.node_id, lease.id, terminalLeaseStatus),
  ]);
  if (updates[0].results.length === 0) return;
  if (primaryTerminal || (auditTerminal && lease.attempt_count >= lease.max_attempts)) {
    await rawDb().prepare("UPDATE vista_job_manifests SET status = 'FAILED' WHERE job_id = ? AND status <> 'COMPLETED'").bind(lease.job_id).run();
    await releaseJobReservation(lease.job_id, "verification_failed");
  }
}

export async function reapVistaLeases(): Promise<{ expired_leases: number; expired_jobs: number }> {
  const expired = await rawDb().prepare(`SELECT l.id, l.vwu_id, l.attempt_id, l.node_id, l.role,
      v.job_id, l.attempt_number, v.attempt_count, v.max_attempts
    FROM vista_leases l JOIN vista_vwus v ON v.id = l.vwu_id
    WHERE l.status = 'ACTIVE' AND datetime(l.expires_at) <= CURRENT_TIMESTAMP LIMIT 100`)
    .all<{ id: string; vwu_id: string; attempt_id: string; node_id: string; role: "PRIMARY" | "AUDIT"; job_id: string; attempt_number: number; attempt_count: number; max_attempts: number }>();
  for (const lease of expired.results) await markLeaseFailed(lease, "lease heartbeat expired", true);
  const overdue = await rawDb().prepare(`SELECT j.id FROM jobs j JOIN vista_job_manifests m ON m.job_id = j.id
    WHERE j.settled_at IS NULL AND datetime(j.deadline_at) <= CURRENT_TIMESTAMP
      AND m.status IN ('QUEUED','RUNNING','VERIFYING') LIMIT 100`).all<{ id: string }>();
  for (const job of overdue.results) {
    await rawDb().batch([
      rawDb().prepare("UPDATE vista_vwus SET status = 'FAILED', failure_reason = 'Job deadline elapsed', active_lease_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status <> 'ACCEPTED'").bind(job.id),
      rawDb().prepare("UPDATE vista_job_manifests SET status = 'FAILED' WHERE job_id = ?").bind(job.id),
      rawDb().prepare("UPDATE vista_leases SET status = 'REVOKED' WHERE vwu_id IN (SELECT id FROM vista_vwus WHERE job_id = ?) AND status = 'ACTIVE'").bind(job.id),
    ]);
    await releaseJobReservation(job.id, "deadline");
  }
  await rawDb().batch([
    rawDb().prepare(`UPDATE nodes SET observed_state = 'OFFLINE', work_state = 'IDLE', updated_at = CURRENT_TIMESTAMP
      WHERE credential_state = 'ACTIVE' AND desired_state <> 'STOPPED'
        AND (last_seen_at IS NULL OR datetime(last_seen_at) <= datetime(CURRENT_TIMESTAMP, '-3 minutes'))
        AND NOT EXISTS (SELECT 1 FROM vista_leases WHERE node_id = nodes.id AND status = 'ACTIVE')`),
    rawDb().prepare(`UPDATE vista_node_profiles SET readiness_status = 'OFFLINE', availability = 'UNAVAILABLE',
      updated_at = CURRENT_TIMESTAMP WHERE node_id IN (
        SELECT id FROM nodes WHERE credential_state = 'ACTIVE' AND desired_state <> 'STOPPED'
          AND observed_state = 'OFFLINE'
          AND (last_seen_at IS NULL OR datetime(last_seen_at) <= datetime(CURRENT_TIMESTAMP, '-3 minutes'))
      )`),
  ]);
  return { expired_leases: expired.results.length, expired_jobs: overdue.results.length };
}

async function reapVistaEndpoint(request: Request, requestId: string): Promise<Response> {
  if (!isExplicitDevelopmentEnvironment()) return problem(404, "not_found", "Endpoint not found", requestId);
  const customer = await authenticateCustomer(request);
  if (!customer || customer.role !== "owner") return problem(403, "owner_required", "Account owner access is required", requestId);
  return json(await reapVistaLeases(), 200, requestId);
}

async function cancelVistaJob(request: Request, jobId: string, requestId: string): Promise<Response> {
  const customer = await requireBuyer(request, requestId, "jobs:write");
  if (customer instanceof Response) return customer;
  const job = await ownedVistaJob(customer.organizationId, jobId);
  if (!job) return problem(404, "not_found", "Job not found", requestId);
  if (job.settled_at) return problem(409, "job_finished", "Finished work cannot be cancelled", requestId);
  await rawDb().batch([
    rawDb().prepare("UPDATE vista_leases SET status = 'REVOKED' WHERE vwu_id IN (SELECT id FROM vista_vwus WHERE job_id = ?) AND status = 'ACTIVE'").bind(jobId),
    rawDb().prepare("UPDATE vista_vwu_attempts SET status = 'CANCELLED', completed_at = CURRENT_TIMESTAMP WHERE vwu_id IN (SELECT id FROM vista_vwus WHERE job_id = ?) AND status IN ('LEASED','RUNNING')").bind(jobId),
    rawDb().prepare("UPDATE vista_vwus SET status = 'CANCELLED', active_lease_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE job_id = ? AND status <> 'ACCEPTED'").bind(jobId),
    rawDb().prepare("UPDATE vista_job_manifests SET status = 'CANCELLED' WHERE job_id = ? AND status <> 'COMPLETED'").bind(jobId),
    rawDb().prepare("UPDATE workloads SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE job_id = ?").bind(jobId),
    rawDb().prepare("UPDATE vista_execution_plans SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE job_id = ?").bind(jobId),
  ]);
  await releaseJobReservation(jobId, "cancelled");
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "vista.job.cancelled", objectType: "job", objectId: jobId, requestId });
  return json({ job_id: jobId, status: "cancelled" }, 200, requestId);
}

async function listVistaJobs(customer: CustomerPrincipal, requestId: string): Promise<Response> {
  const rows = await rawDb().prepare(`SELECT j.id, j.model_id, j.status, j.verification_status,
      j.prompt_count, j.estimated_cost_micros, j.actual_cost_micros, j.created_at, j.updated_at,
      m.display_name, m.workload_type, m.manifest_hash,
      COUNT(v.id) AS total_vwus,
      SUM(CASE WHEN v.status = 'ACCEPTED' THEN 1 ELSE 0 END) AS accepted_vwus,
      SUM(CASE WHEN v.status IN ('LEASED','RUNNING') THEN 1 ELSE 0 END) AS running_vwus,
      SUM(CASE WHEN v.status = 'VERIFYING' THEN 1 ELSE 0 END) AS verifying_vwus,
      SUM(CASE WHEN v.status IN ('QUEUED','RETRYING') THEN 1 ELSE 0 END) AS queued_vwus
    FROM jobs j JOIN vista_job_manifests m ON m.job_id = j.id LEFT JOIN vista_vwus v ON v.job_id = j.id
    WHERE j.organization_id = ? GROUP BY j.id ORDER BY j.created_at DESC LIMIT 100`)
    .bind(customer.organizationId).all<Record<string, unknown>>();
  return json({ jobs: rows.results.map(publicVistaJobSummary) }, 200, requestId);
}

async function vistaJobDetail(organizationId: string, jobId: string, requestId: string, idempotentReplay = false, status = 200): Promise<Response> {
  const job = await rawDb().prepare(`SELECT j.*, m.display_name, m.description, m.workload_type,
      m.adapter_version, m.manifest_hash AS vista_manifest_hash, m.manifest_json AS vista_manifest_json,
      m.status AS vista_status, m.execution_started_at, m.completed_at
    FROM jobs j JOIN vista_job_manifests m ON m.job_id = j.id
    WHERE j.id = ? AND j.organization_id = ?`).bind(jobId, organizationId).first<Record<string, unknown> & {
      id: string; status: string; prompt_count: number; estimated_cost_micros: number; actual_cost_micros: number | null;
      created_at: string; updated_at: string; deadline_at: string; output_sha256: string | null;
      vista_manifest_json: string; vista_manifest_hash: string;
    }>();
  if (!job) return problem(404, "not_found", "Job not found", requestId);
  const vwus = await rawDb().prepare(`SELECT id, sequence_index, status, audit_status, attempt_count, max_attempts,
      estimated_runtime_reference_seconds, failure_reason, updated_at FROM vista_vwus
    WHERE job_id = ? ORDER BY sequence_index`).bind(jobId).all<Record<string, unknown>>();
  const attempts = await rawDb().prepare(`SELECT a.id, a.vwu_id, a.attempt_number, a.role, a.status,
      a.started_at, a.completed_at, a.failure_reason, a.predicted_runtime_seconds, a.actual_runtime_ms
    FROM vista_vwu_attempts a JOIN vista_vwus v ON v.id = a.vwu_id
    WHERE v.job_id = ? ORDER BY a.created_at DESC LIMIT 50`).bind(jobId).all<Record<string, unknown>>();
  const counts = countVwuStatuses(vwus.results);
  const progress = counts.total === 0 ? 0 : Math.round(counts.accepted / counts.total * 100);
  const audits = await rawDb().prepare(`SELECT COUNT(*) AS selected,
      SUM(CASE WHEN audit_status = 'PASSED' THEN 1 ELSE 0 END) AS passed,
      SUM(CASE WHEN audit_status = 'FAILED' THEN 1 ELSE 0 END) AS failed
    FROM vista_vwus WHERE job_id = ? AND audit_status <> 'NONE'`).bind(jobId).first();
  const plan = await rawDb().prepare("SELECT * FROM vista_execution_plans WHERE job_id = ?").bind(jobId).first<Record<string, unknown>>();
  const elapsedMs = Date.now() - new Date(job.created_at).getTime();
  const remainingSeconds = vwus.results.filter((vwu) => vwu.status !== "ACCEPTED")
    .reduce((sum, vwu) => sum + Number(vwu.estimated_runtime_reference_seconds ?? 0), 0);
  return json({
    job: {
      ...publicVistaJobSummary({ ...job, total_vwus: counts.total, accepted_vwus: counts.accepted,
        running_vwus: counts.running, verifying_vwus: counts.verifying, queued_vwus: counts.queued }),
      description: job.description,
      deadline_at: job.deadline_at,
      progress_percent: progress,
      vwu_counts: counts,
      elapsed_seconds: Math.max(0, Math.floor(elapsedMs / 1_000)),
      estimated_remaining_seconds: remainingSeconds,
      verification: {
        label: "Verified Execution Receipt",
        strategy: "Deterministic checks + signed receipts + randomized independent replay",
        audits: audits ?? { selected: 0, passed: 0, failed: 0 },
        claim: "This is a practical MVP verification policy, not a perfect cryptographic proof of all computation.",
      },
      output_available: job.status === "verified" && Boolean(job.output_sha256),
      output_sha256: job.output_sha256,
      manifest: safeJson(job.vista_manifest_json),
      manifest_hash: job.vista_manifest_hash,
    },
    work_units: vwus.results,
    attempts: attempts.results,
    plan: plan ? publicPlan(plan) : null,
    idempotent_replay: idempotentReplay,
  }, status, requestId);
}

async function vistaOutput(job: JobRow, requestId: string): Promise<Response> {
  if (job.status !== "verified" || !job.output_object_key) return problem(409, "output_unavailable", "Accepted output is not ready yet", requestId);
  const object = await runtimeEnv().BUCKET.get(job.output_object_key);
  if (!object) return problem(404, "output_missing", "Accepted output is unavailable", requestId);
  return new Response(object.body, { headers: responseHeaders(requestId, {
    "Content-Type": "application/x-ndjson",
    "Content-Disposition": `attachment; filename="${job.id}-results.jsonl"`,
  }) });
}

async function listVistaNodes(customer: CustomerPrincipal, requestId: string): Promise<Response> {
  const rows = await rawDb().prepare(`SELECT n.id, n.name, n.status, n.gpu_model, n.vram_mb, n.region,
      n.accepted_tasks, n.failed_tasks, n.last_seen_at, n.desired_state, n.observed_state,
      n.credential_state, n.work_state, n.revocation_requested_at, n.revocation_acknowledged_at,
      n.revoked_at, p.*, pref.available AS preference_available,
      pref.maximum_vram_mb, pref.schedule_json, pref.minimum_rate_micros_per_hour,
      pref.maximum_download_bytes, pref.cache_limit_bytes,
      (SELECT COUNT(*) FROM vista_node_cache_entries c WHERE c.node_id = n.id) AS cache_entries,
      (SELECT COALESCE(SUM(c.size_bytes), 0) FROM vista_node_cache_entries c WHERE c.node_id = n.id) AS cache_bytes,
      (SELECT COALESCE(SUM(e.amount_micros), 0) FROM ledger_accounts la LEFT JOIN ledger_entries e ON e.account_id = la.id
        WHERE la.node_id = n.id AND la.kind = 'provider_payable') AS sandbox_earnings_micros,
      (SELECT a.vwu_id FROM vista_vwu_attempts a WHERE a.node_id = n.id AND a.status IN ('LEASED','RUNNING') ORDER BY a.created_at DESC LIMIT 1) AS current_vwu_id
    FROM nodes n JOIN vista_node_profiles p ON p.node_id = n.id
    JOIN vista_node_preferences pref ON pref.node_id = n.id
    WHERE n.organization_id = ? AND NOT (n.desired_state = 'STOPPED' AND n.revocation_acknowledged_at IS NOT NULL)
    ORDER BY n.created_at DESC`).bind(customer.organizationId).all<Record<string, unknown>>();
  return json({ nodes: rows.results.map(publicVistaNode) }, 200, requestId);
}

async function vistaNodeDetail(customer: CustomerPrincipal, nodeId: string, requestId: string): Promise<Response> {
  const row = await rawDb().prepare(`SELECT n.id, n.name, n.status, n.gpu_model, n.vram_mb, n.region,
      n.accepted_tasks, n.failed_tasks, n.last_seen_at, n.desired_state, n.observed_state,
      n.credential_state, n.work_state, n.revocation_requested_at, n.revocation_acknowledged_at,
      n.revoked_at, p.*, pref.available AS preference_available,
      pref.maximum_vram_mb, pref.schedule_json, pref.minimum_rate_micros_per_hour,
      pref.maximum_download_bytes, pref.cache_limit_bytes,
      (SELECT COUNT(*) FROM vista_node_cache_entries c WHERE c.node_id = n.id) AS cache_entries,
      (SELECT COALESCE(SUM(c.size_bytes), 0) FROM vista_node_cache_entries c WHERE c.node_id = n.id) AS cache_bytes,
      (SELECT COALESCE(SUM(e.amount_micros), 0) FROM ledger_accounts la LEFT JOIN ledger_entries e ON e.account_id = la.id
        WHERE la.node_id = n.id AND la.kind = 'provider_payable') AS sandbox_earnings_micros
    FROM nodes n JOIN vista_node_profiles p ON p.node_id = n.id JOIN vista_node_preferences pref ON pref.node_id = n.id
    WHERE n.id = ? AND n.organization_id = ?
      AND NOT (n.desired_state = 'STOPPED' AND n.revocation_acknowledged_at IS NOT NULL)`)
    .bind(nodeId, customer.organizationId).first<Record<string, unknown>>();
  if (!row) return problem(404, "not_found", "Computer not found", requestId);
  const recent = await rawDb().prepare(`SELECT a.id, a.role, a.status, a.started_at, a.completed_at,
      a.predicted_runtime_seconds, a.actual_runtime_ms, a.failure_reason
    FROM vista_vwu_attempts a WHERE a.node_id = ? ORDER BY a.created_at DESC LIMIT 25`).bind(nodeId).all();
  const cache = await rawDb().prepare(`SELECT content_hash, size_bytes, artifact_type, source, last_access_at
    FROM vista_node_cache_entries WHERE node_id = ? ORDER BY last_access_at DESC LIMIT 50`).bind(nodeId).all();
  return json({ node: publicVistaNode(row), recent_work: recent.results, cache: cache.results }, 200, requestId);
}

function publicVistaNode(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.node_id ?? row.id,
    name: row.name,
    status: row.readiness_status,
    availability: row.availability,
    hardware: {
      operating_system: row.operating_system, architecture: row.architecture, cpu_model: row.cpu_model,
      cpu_cores: row.cpu_cores, system_ram_mb: row.system_ram_mb, gpu_vendor: row.gpu_vendor,
      gpu_model: row.gpu_model, gpu_count: row.gpu_count, vram_total_mb: row.vram_total_mb,
      vram_available_mb: row.vram_available_mb, driver_version: row.driver_version,
      accelerator_runtime_version: row.accelerator_runtime_version, disk_available_bytes: row.disk_available_bytes,
    },
    health: safeJson(String(row.health_report_json ?? "{}")),
    benchmark: safeJson(String(row.benchmark_profile_json ?? "{}")),
    performance: {
      successful_leases: row.successful_leases, failed_leases: row.failed_leases,
      timed_out_leases: row.timed_out_leases, verification_failures: row.verification_failures,
      recent_uptime: Number(row.recent_uptime_milli ?? 0) / 1_000,
    },
    completed_work: row.accepted_tasks,
    failed_work: row.failed_tasks,
    sandbox_earnings_micros: row.sandbox_earnings_micros ?? 0,
    last_seen_at: row.last_seen_at,
    lifecycle: {
      desired_state: row.desired_state,
      observed_state: row.observed_state,
      credential_state: row.credential_state,
      work_state: row.work_state,
      revocation_requested_at: row.revocation_requested_at,
      revocation_acknowledged_at: row.revocation_acknowledged_at,
      revoked_at: row.revoked_at,
    },
    current_work_unit: row.current_vwu_id ?? null,
    cache: { entries: row.cache_entries ?? 0, size_bytes: row.cache_bytes ?? 0 },
    preferences: {
      available: Boolean(row.preference_available), maximum_vram_mb: row.maximum_vram_mb,
      schedule: safeJson(String(row.schedule_json ?? "{}")), minimum_rate_micros_per_hour: row.minimum_rate_micros_per_hour,
      maximum_download_bytes: row.maximum_download_bytes, cache_limit_bytes: row.cache_limit_bytes,
    },
  };
}

function publicVistaJobSummary(row: Record<string, unknown>): Record<string, unknown> {
  const total = Number(row.total_vwus ?? 0);
  const accepted = Number(row.accepted_vwus ?? 0);
  return {
    id: row.id,
    display_name: row.display_name,
    model_id: row.model_id,
    workload_type: row.workload_type,
    status: row.status,
    verification_status: row.verification_status,
    prompt_count: row.prompt_count,
    estimated_cost_micros: row.estimated_cost_micros,
    actual_cost_micros: row.actual_cost_micros,
    manifest_hash: row.manifest_hash ?? row.vista_manifest_hash,
    vwu_counts: {
      total,
      accepted,
      running: Number(row.running_vwus ?? 0),
      verifying: Number(row.verifying_vwus ?? 0),
      queued: Number(row.queued_vwus ?? 0),
    },
    progress_percent: total === 0 ? 0 : Math.round(accepted / total * 100),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function ownedVistaJob(organizationId: string, jobId: string): Promise<JobRow | null> {
  return rawDb().prepare(`SELECT j.* FROM jobs j JOIN vista_job_manifests m ON m.job_id = j.id
    WHERE j.id = ? AND j.organization_id = ?`).bind(jobId, organizationId).first<JobRow>();
}

async function requireBuyer(request: Request, requestId: string, scope: string): Promise<CustomerPrincipal | Response> {
  const customer = await authenticateCustomer(request);
  if (!customer) return problem(401, "unauthorized", "Sign in to continue", requestId);
  if (!requireScope(customer, scope)) return problem(403, "insufficient_scope", `Required scope: ${scope}`, requestId);
  if (customer.accountType !== "buyer" && customer.accountType !== "api_key") return problem(403, "requester_account_required", "This area is for accounts that run AI work", requestId);
  return customer;
}

async function requesterUserId(customer: CustomerPrincipal): Promise<string> {
  if (customer.role !== "api_key") return customer.actorId;
  const owner = await rawDb().prepare(`SELECT id FROM users WHERE organization_id = ?
    ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'operator' THEN 1 ELSE 2 END, created_at ASC LIMIT 1`)
    .bind(customer.organizationId).first<{ id: string }>();
  if (!owner) throw new InputError("The API key organization has no requester identity", "invalid_api_key_owner", 403);
  return owner.id;
}

async function requireProvider(request: Request, requestId: string): Promise<CustomerPrincipal | Response> {
  const customer = await authenticateCustomer(request);
  if (!customer) return problem(401, "unauthorized", "Sign in to continue", requestId);
  if (customer.accountType !== "provider" || !requireScope(customer, "nodes:read")) return problem(403, "host_account_required", "This area is for accounts that share computers", requestId);
  return customer;
}

async function requireProviderOwner(request: Request, requestId: string): Promise<CustomerPrincipal | Response> {
  const customer = await requireProvider(request, requestId);
  if (customer instanceof Response) return customer;
  if (customer.role !== "owner") {
    return problem(403, "provider_owner_required", "Only the provider account owner can permanently remove a computer", requestId);
  }
  return customer;
}

function countVwuStatuses(rows: Array<Record<string, unknown>>) {
  return {
    total: rows.length,
    queued: rows.filter((row) => row.status === "QUEUED").length,
    leased: rows.filter((row) => row.status === "LEASED").length,
    running: rows.filter((row) => row.status === "RUNNING").length,
    verifying: rows.filter((row) => row.status === "VERIFYING").length,
    accepted: rows.filter((row) => row.status === "ACCEPTED").length,
    retrying: rows.filter((row) => row.status === "RETRYING").length,
    failed: rows.filter((row) => row.status === "FAILED").length,
    cancelled: rows.filter((row) => row.status === "CANCELLED").length,
  };
}

function publicResolvedModel(model: Awaited<ReturnType<typeof resolveHuggingFaceModel>>) {
  return {
    repo_id: model.repo_id, requested_revision: model.requested_revision, revision: model.immutable_revision,
    task: model.task, license: model.license, gated: model.gated, model_type: model.model_type,
    architecture: model.architecture, estimated_size_bytes: model.estimated_size_bytes,
    estimated_vram_mb: model.estimated_vram_mb,
    artifact_hash: model.model_reference.content_hash,
    file_count: model.files.length,
  };
}

function parseCacheEntries(value: unknown): Array<{ content_hash: string; size_bytes: number; artifact_type: string; source: string; last_access: string }> {
  if (!Array.isArray(value) || value.length > 500) throw new InputError("cache_entries must be an array with at most 500 items");
  return value.map((item, index) => {
    const row = object(item, `cache_entries[${index}]`);
    rejectUnknown(row, new Set(["content_hash", "size_bytes", "artifact_type", "source", "last_access"]), `cache_entries[${index}]`);
    const hash = safeText(row.content_hash, `cache_entries[${index}].content_hash`, 64, 64);
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new InputError(`cache_entries[${index}].content_hash is invalid`);
    return {
      content_hash: hash,
      size_bytes: safeInteger(row.size_bytes, `cache_entries[${index}].size_bytes`, 0, Number.MAX_SAFE_INTEGER),
      artifact_type: safeText(row.artifact_type, `cache_entries[${index}].artifact_type`, 2, 80),
      source: safeText(row.source, `cache_entries[${index}].source`, 2, 512),
      last_access: iso(row.last_access, `cache_entries[${index}].last_access`),
    };
  });
}

function parseRuntimeCapabilities(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64) throw new InputError("runtime_capabilities must be an array with at most 64 items");
  const capabilities = value.map((item, index) => safeText(item, `runtime_capabilities[${index}]`, 2, 100));
  return Array.from(new Set(capabilities));
}

function decodeBase64(value: string): Uint8Array {
  try {
    const binary = atob(value);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new InputError("Dynamic Python task bundle is not valid base64", "invalid_code_bundle", 422);
  }
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function uniqueHashes(artifacts: ArtifactReference[]): string[] {
  return Array.from(new Set(artifacts.map((artifact) => artifact.content_hash)));
}
function safeId(value: string | undefined, name: string): string {
  if (!value || !/^[A-Za-z0-9_-]{8,128}$/.test(value)) throw new InputError(`${name} is malformed`);
  return value;
}
function safeText(value: unknown, name: string, minimum: number, maximum: number): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum) throw new InputError(`${name} is malformed`);
  return value;
}
function safeToken(value: unknown): string {
  const token = safeText(value, "execution_token", 24, 256);
  if (!/^vista_exec_[A-Za-z0-9_-]+$/.test(token)) throw new InputError("execution_token is malformed");
  return token;
}
function safeInteger(value: unknown, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) throw new InputError(`${name} is outside its allowed range`);
  return Number(value);
}
function iso(value: unknown, name: string): string {
  const input = safeText(value, name, 20, 40);
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) throw new InputError(`${name} must be an ISO timestamp`);
  return date.toISOString();
}
function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`${name} must be an object`);
  return value as Record<string, unknown>;
}
function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, name: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new InputError(`${name} contains unsupported fields: ${unknown.join(", ")}`);
}
function safeJson(value: string): unknown { try { return JSON.parse(value); } catch { return null; } }
function safeJsonArray(value: string): string[] { const parsed = safeJson(value); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []; }
function isExplicitDevelopmentEnvironment(): boolean {
  const environment = runtimeEnv().ENVIRONMENT;
  return environment === "development" || environment === "test";
}

function json(body: unknown, status: number, requestId: string): Response {
  return Response.json(body, { status, headers: responseHeaders(requestId) });
}
function problem(status: number, code: string, detail: string, requestId: string): Response {
  return Response.json({ type: `https://verico.example/problems/${code}`, title: code, status, detail, code, request_id: requestId }, {
    status,
    headers: responseHeaders(requestId, { "Content-Type": "application/problem+json" }),
  });
}
function terminalProblem(lifecycle: NodeLifecycle, requestId: string): Response {
  return Response.json({
    type: "https://verico.example/problems/node_revoked", title: "node_revoked", status: 410,
    detail: "This computer was removed by its provider account owner and must stop and unlink",
    code: "node_revoked", request_id: requestId,
    lifecycle: publicNodeLifecycle(lifecycle), control_command: terminalNodeControl(lifecycle),
  }, { status: 410, headers: responseHeaders(requestId, { "Content-Type": "application/problem+json" }) });
}
function responseHeaders(requestId: string, extra: Record<string, string> = {}): Headers {
  return new Headers({
    "X-Request-Id": requestId, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin", ...extra,
  });
}
