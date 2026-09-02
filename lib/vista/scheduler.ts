import type { ArtifactReference, EligibilityDecision, RuntimePrediction, SchedulerScore } from "./types";

export interface SchedulableVwu {
  id: string;
  role: "PRIMARY" | "AUDIT";
  requiredGpu: boolean;
  minimumVramMb: number;
  minimumSystemRamMb: number;
  minimumCpuCores: number;
  requiredRuntime: string;
  requiredCapabilities: string[];
  modelReferences: ArtifactReference[];
  verificationMode: string;
  maximumPriceMicros: number;
  estimatedRuntimeReferenceSeconds: number;
  estimatedWorkUnits: number;
  deadlineAt: string;
  createdAt: string;
  excludedNodeId: string | null;
  optimizationObjective?: "COST" | "LATENCY";
  minimumReliability?: number;
  allowedRegions?: string[];
}

export interface SchedulableNode {
  id: string;
  baseStatus: "probation" | "active" | "quarantined" | "disabled";
  readinessStatus: "CHECKING" | "READY" | "BUSY" | "OFFLINE" | "NEEDS_ATTENTION";
  availability: "AVAILABLE" | "UNAVAILABLE" | "SCHEDULED";
  lastSeenAt: string | null;
  gpuCount: number;
  vramAvailableMb: number;
  systemRamMb: number;
  cpuCores: number;
  runtimeCapabilities: string[];
  verificationCapabilities: string[];
  healthPassed: boolean;
  maximumVramMb: number;
  minimumRateMicrosPerHour: number;
  maximumDownloadBytes: number;
  cacheHashes: Set<string>;
  networkDownloadMbps: number;
  benchmarkScore: number;
  historicalRuntimeRatio: number | null;
  successfulLeases: number;
  failedLeases: number;
  timedOutLeases: number;
  verificationFailures: number;
  recentUptime: number;
  region?: string;
}

export function eligible(vwu: SchedulableVwu, node: SchedulableNode, now = Date.now()): EligibilityDecision {
  const reasons: string[] = [];
  if (node.baseStatus !== "active") reasons.push("computer is not approved for work");
  if (node.readinessStatus !== "READY") reasons.push("computer is not in its ready state");
  if (node.availability !== "AVAILABLE") reasons.push("computer sharing is paused or outside its schedule");
  if (!node.lastSeenAt || now - new Date(node.lastSeenAt).getTime() > 180_000) reasons.push("computer is offline");
  if (!node.healthPassed) reasons.push("the latest health check did not pass");
  if (vwu.allowedRegions?.length && (!node.region || !vwu.allowedRegions.includes(node.region))) reasons.push("computer region is outside the workload policy");
  if (vwu.excludedNodeId === node.id) reasons.push("independent verification requires a different computer identity");
  if (vwu.requiredGpu && node.gpuCount < 1) reasons.push("a compatible graphics card is required");
  const usableVram = node.maximumVramMb > 0 ? Math.min(node.vramAvailableMb, node.maximumVramMb) : node.vramAvailableMb;
  if (usableVram < vwu.minimumVramMb) reasons.push("not enough available graphics memory");
  if (node.systemRamMb < vwu.minimumSystemRamMb) reasons.push("not enough system memory");
  if (node.cpuCores < vwu.minimumCpuCores) reasons.push("not enough processor cores");
  if (!node.runtimeCapabilities.includes(vwu.requiredRuntime)) reasons.push("the required runner is unavailable");
  for (const capability of vwu.requiredCapabilities) {
    if (!node.runtimeCapabilities.includes(capability)) reasons.push(`missing capability: ${capability}`);
  }
  if (vwu.role === "AUDIT" && !node.verificationCapabilities.includes("DETERMINISTIC_REPLICATION")) {
    reasons.push("independent verification is not enabled on this computer");
  }
  const missingBytes = vwu.modelReferences
    .filter((artifact, index, all) => all.findIndex((candidate) => candidate.content_hash === artifact.content_hash) === index)
    .filter((artifact) => !node.cacheHashes.has(artifact.content_hash))
    .reduce((sum, artifact) => sum + artifact.size_bytes, 0);
  if (missingBytes > node.maximumDownloadBytes) reasons.push("required downloads exceed the host's configured limit");
  const prediction = predictRuntime(vwu, node);
  if (now + (prediction.runtime_seconds + prediction.artifact_staging_seconds) * 1_000 > new Date(vwu.deadlineAt).getTime()) {
    reasons.push("predicted completion would miss the workload deadline");
  }
  if (executionSuccessProbability(node, prediction.runtime_seconds) < (vwu.minimumReliability ?? 0)) reasons.push("computer reliability is below the workload requirement");
  const computeCost = Math.ceil(node.minimumRateMicrosPerHour * prediction.runtime_seconds / 3_600);
  if (computeCost > vwu.maximumPriceMicros) reasons.push("host minimum rate exceeds this work unit's price limit");
  return { eligible: reasons.length === 0, reasons };
}

export function predictRuntime(vwu: SchedulableVwu, node: SchedulableNode): RuntimePrediction {
  const benchmarkRatio = clamp(node.benchmarkScore > 0 ? 1 / node.benchmarkScore : 2, 0.2, 5);
  const learnedRatio = node.historicalRuntimeRatio === null ? benchmarkRatio : clamp(node.historicalRuntimeRatio, 0.2, 6);
  const runtimeSeconds = Math.max(2, Math.ceil(vwu.estimatedRuntimeReferenceSeconds * learnedRatio * 1.2));
  const missingBytes = vwu.modelReferences
    .filter((artifact, index, all) => all.findIndex((candidate) => candidate.content_hash === artifact.content_hash) === index)
    .filter((artifact) => !node.cacheHashes.has(artifact.content_hash))
    .reduce((sum, artifact) => sum + artifact.size_bytes, 0);
  const bitsPerSecond = Math.max(1_000_000, node.networkDownloadMbps * 1_000_000);
  const artifactStagingSeconds = Math.ceil(missingBytes * 8 / bitsPerSecond);
  // RESEARCH: VISTA should eventually learn calibrated workload-specific
  // runtime models from execution telemetry instead of static benchmark ratios.
  return {
    runtime_seconds: runtimeSeconds,
    artifact_staging_seconds: artifactStagingSeconds,
    confidence: node.historicalRuntimeRatio === null ? "LOW" : "MEDIUM",
  };
}

export function executionSuccessProbability(node: SchedulableNode, runtimeSeconds: number): number {
  const success = node.successfulLeases + 8;
  const failure = node.failedLeases + node.timedOutLeases * 1.5 + 2;
  const base = success / (success + failure);
  const durationPenalty = Math.exp(-runtimeSeconds / (8 * 60 * 60));
  // RESEARCH: Replace this simple reliability heuristic with a calibrated
  // survival / hazard model after enough real runtime observations exist.
  return clamp(base * clamp(node.recentUptime, 0.2, 1) * durationPenalty, 0.2, 0.995);
}

export function resultAcceptanceProbability(node: SchedulableNode): number {
  return clamp((node.successfulLeases + 12) / (node.successfulLeases + node.verificationFailures * 3 + 14), 0.25, 0.995);
}

export function scoreAssignment(vwu: SchedulableVwu, node: SchedulableNode, now = Date.now()): SchedulerScore {
  const prediction = predictRuntime(vwu, node);
  const computeCost = Math.max(1, Math.ceil(node.minimumRateMicrosPerHour * prediction.runtime_seconds / 3_600));
  const stagingCost = Math.ceil(computeCost * Math.min(1, prediction.artifact_staging_seconds / Math.max(1, prediction.runtime_seconds)) * 0.25);
  const verificationCost = vwu.role === "AUDIT" ? Math.ceil(computeCost * 0.05) : Math.ceil(computeCost * 0.01);
  const pExecute = executionSuccessProbability(node, prediction.runtime_seconds + prediction.artifact_staging_seconds);
  const pAccept = resultAcceptanceProbability(node);
  const finishAt = now + (prediction.runtime_seconds + prediction.artifact_staging_seconds) * 1_000;
  const deadline = new Date(vwu.deadlineAt).getTime();
  const deadlineRisk = finishAt >= deadline ? Math.max(vwu.maximumPriceMicros, 1_000_000) : Math.ceil(computeCost * Math.max(0, 1 - (deadline - finishAt) / 3_600_000));
  const waitingMinutes = Math.max(0, (now - new Date(vwu.createdAt).getTime()) / 60_000);
  const urgencyBonus = Math.min(Math.ceil(computeCost * 0.2), Math.floor(waitingMinutes * 5));
  const expectedAccepted = Math.ceil((computeCost + stagingCost + verificationCost) / (pExecute * pAccept) + deadlineRisk - urgencyBonus);
  return {
    expected_accepted_cost_micros: Math.max(0, expectedAccepted),
    compute_cost_micros: computeCost,
    artifact_staging_cost_micros: stagingCost,
    verification_cost_micros: verificationCost,
    probability_execution_completes: pExecute,
    probability_result_is_accepted: pAccept,
    deadline_risk_penalty_micros: deadlineRisk,
    urgency_bonus_micros: urgencyBonus,
  };
}

export function chooseBestAssignment(vwus: SchedulableVwu[], node: SchedulableNode, now = Date.now()): { vwu: SchedulableVwu; score: SchedulerScore } | null {
  return vwus
    .filter((vwu) => eligible(vwu, node, now).eligible)
    .map((vwu) => ({ vwu, score: scoreAssignment(vwu, node, now) }))
    .sort((left, right) => assignmentObjective(left, node) - assignmentObjective(right, node)
      || new Date(left.vwu.createdAt).getTime() - new Date(right.vwu.createdAt).getTime())[0] ?? null;
}

function assignmentObjective(candidate: { vwu: SchedulableVwu; score: SchedulerScore }, node: SchedulableNode): number {
  if (candidate.vwu.optimizationObjective === "LATENCY") {
    const prediction = predictRuntime(candidate.vwu, node);
    return prediction.runtime_seconds + prediction.artifact_staging_seconds;
  }
  return candidate.score.expected_accepted_cost_micros;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}
