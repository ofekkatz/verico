import type { VistaPrompt } from "../vista/validation";
import type { OptimizationObjective, PlanningNodeSnapshot, VistaExecutionPlan } from "./types";

export interface PlannerInput {
  workloadId: string;
  prompts: VistaPrompt[];
  maxNewTokens: number;
  maximumCostMicros: number;
  optimization: OptimizationObjective;
  nodes: PlanningNodeSnapshot[];
  now?: string;
}

/**
 * Initial server-side physical planner. Logical item count is supplied by the
 * developer, while VWU count and sizes are derived from the live, eligible
 * marketplace snapshot. No provider or node identity is emitted in the plan.
 */
export function planIndependentMap(input: PlannerInput): VistaExecutionPlan {
  const targetSeconds = input.optimization === "LATENCY" ? 30 : 50;
  const secondsPerItem = Math.max(0.5, input.maxNewTokens / 20);
  const templates = input.nodes.length
    ? input.nodes.flatMap((node) => Array.from({ length: Math.min(8, Math.max(1, node.eligible_nodes)) }, () => {
      const speed = clamp(node.benchmark_score, 0.05, 8);
      const localityBoost = node.artifact_cached ? 1.15 : 1;
      const reliabilityPenalty = clamp(node.reliability, 0.5, 1);
      return Math.max(1, Math.min(2_048, Math.floor(targetSeconds * speed * localityBoost * reliabilityPenalty / secondsPerItem)));
    }))
    : [Math.max(1, Math.min(32, Math.floor(45 / secondsPerItem)))];
  templates.sort((left, right) => right - left);
  const partitionSizes: number[] = [];
  let remaining = input.prompts.length;
  let cursor = 0;
  while (remaining > 0) {
    const size = Math.min(remaining, templates[cursor % templates.length]);
    partitionSizes.push(size); remaining -= size; cursor += 1;
  }
  const averageReliability = input.nodes.length
    ? input.nodes.reduce((sum, node) => sum + node.reliability * node.eligible_nodes, 0) / Math.max(1, input.nodes.reduce((sum, node) => sum + node.eligible_nodes, 0))
    : 0.5;
  const estimatedRuntime = Math.ceil(partitionSizes.reduce((sum, size) => sum + size * secondsPerItem, 0) / Math.max(1, input.nodes.reduce((sum, node) => sum + node.eligible_nodes, 0)));
  const verification = Math.max(1, Math.ceil(input.maximumCostMicros * 0.05));
  return {
    version: 1, workload_id: input.workloadId, optimization: input.optimization,
    logical_input_count: input.prompts.length, target_vwu_seconds: targetSeconds,
    partition_sizes: partitionSizes, physical_vwu_count: partitionSizes.length,
    supply_snapshot: input.nodes,
    estimate: {
      predicted_runtime_seconds: Math.max(targetSeconds, estimatedRuntime),
      predicted_cost_micros: Math.max(partitionSizes.length, input.maximumCostMicros - verification),
      verification_overhead_micros: verification,
      confidence: input.nodes.length && averageReliability >= 0.8 ? "MEDIUM" : "LOW",
    }, planned_at: input.now ?? new Date().toISOString(),
  };
}

function clamp(value: number, minimum: number, maximum: number): number { return Math.max(minimum, Math.min(maximum, value)); }
