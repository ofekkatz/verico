import { InputError } from "../validation";
import type { NumericalPolicy } from "./types";

export const CLASS_A_REJECTION_MESSAGE =
  "This workload appears to require communication between multiple machines. The current Verico MVP only supports fully independent single-machine tasks.";

export interface VistaPrompt {
  id: string;
  prompt: string;
}

export interface ClassADeclaration {
  another_live_worker: boolean;
  shared_mutable_remote_state: boolean;
  collective_communication: boolean;
  distributed_synchronization: boolean;
  distributed_locks: boolean;
  multi_machine_gradient_exchange: boolean;
  remote_activation_exchange: boolean;
  barriers: boolean;
  peer_to_peer_gpu_communication: boolean;
}

export interface VistaSubmission {
  workload_type: "HUGGINGFACE_TEXT_GENERATION";
  display_name: string;
  description: string;
  model: { repo_id: string; revision: string };
  input_jsonl: string;
  settings: {
    max_new_tokens: number;
    reproducibility: "DETERMINISTIC";
    base_seed: number;
    dtype: NumericalPolicy["dtype"];
  };
  resources: {
    required_gpu: boolean;
    minimum_vram_mb: number | null;
    minimum_system_ram_mb: number;
  };
  budget: { maximum_cost_micros: number };
  deadline_seconds: number | null;
  regulated_data_ack: true;
  class_a: ClassADeclaration;
}

const CLASS_A_KEYS: Array<keyof ClassADeclaration> = [
  "another_live_worker",
  "shared_mutable_remote_state",
  "collective_communication",
  "distributed_synchronization",
  "distributed_locks",
  "multi_machine_gradient_exchange",
  "remote_activation_exchange",
  "barriers",
  "peer_to_peer_gpu_communication",
];

export function validateClassACompatibility(declaration: ClassADeclaration): void {
  const incompatible = CLASS_A_KEYS.filter((key) => declaration[key]);
  if (incompatible.length > 0) {
    throw new InputError(
      `${CLASS_A_REJECTION_MESSAGE} Detected: ${incompatible.map((value) => value.replace(/_/g, " ")).join(", ")}.`,
      "class_a_incompatible",
      422,
    );
  }
}

export function parseVistaSubmission(value: Record<string, unknown>): VistaSubmission {
  rejectUnknown(value, new Set([
    "workload_type", "display_name", "description", "model", "input_jsonl", "settings",
    "resources", "budget", "deadline_seconds", "regulated_data_ack", "class_a",
  ]));
  if (value.workload_type !== "HUGGINGFACE_TEXT_GENERATION") {
    throw new InputError(
      "This workload is not available yet. VISTA MVP currently supports independent Hugging Face text-generation batches only.",
      "unsupported_workload",
      422,
    );
  }
  if (value.regulated_data_ack !== true) {
    throw new InputError("Confirm that the MVP input contains only public or non-sensitive data", "data_policy_ack_required");
  }
  const model = record(value.model, "model");
  rejectUnknown(model, new Set(["repo_id", "revision"]), "model");
  const settings = record(value.settings, "settings");
  rejectUnknown(settings, new Set(["max_new_tokens", "reproducibility", "base_seed", "dtype"]), "settings");
  const resources = record(value.resources, "resources");
  rejectUnknown(resources, new Set(["required_gpu", "minimum_vram_mb", "minimum_system_ram_mb"]), "resources");
  const budget = record(value.budget, "budget");
  rejectUnknown(budget, new Set(["maximum_cost_micros"]), "budget");
  const classA = record(value.class_a, "class_a");
  rejectUnknown(classA, new Set(CLASS_A_KEYS), "class_a");

  const declaration = Object.fromEntries(CLASS_A_KEYS.map((key) => {
    if (typeof classA[key] !== "boolean") throw new InputError(`class_a.${key} must be true or false`);
    return [key, classA[key]];
  })) as unknown as ClassADeclaration;
  validateClassACompatibility(declaration);

  const repoId = string(valueOr(model.repo_id, ""), "model.repo_id", 3, 160).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoId)) throw new InputError("model.repo_id must be a Hugging Face owner/repository name");
  const revision = string(valueOr(model.revision, ""), "model.revision", 1, 128).trim();
  if (!/^[A-Za-z0-9._/-]+$/.test(revision)) throw new InputError("model.revision contains unsupported characters");
  if (settings.reproducibility !== "DETERMINISTIC") throw new InputError("The MVP requires deterministic execution settings");
  const dtype = settings.dtype;
  if (!(["AUTO", "FLOAT32", "FLOAT16", "BFLOAT16"] as unknown[]).includes(dtype)) throw new InputError("settings.dtype is unsupported");
  if (typeof resources.required_gpu !== "boolean") throw new InputError("resources.required_gpu must be true or false");
  const minimumVram = resources.minimum_vram_mb === null ? null : integer(resources.minimum_vram_mb, "resources.minimum_vram_mb", 0, 196_608);
  const deadline = value.deadline_seconds === null ? null : integer(value.deadline_seconds, "deadline_seconds", 900, 604_800);

  const parsed: VistaSubmission = {
    workload_type: "HUGGINGFACE_TEXT_GENERATION",
    display_name: string(value.display_name, "display_name", 3, 120).trim(),
    description: typeof value.description === "string" ? string(value.description, "description", 0, 2_000).trim() : "",
    model: { repo_id: repoId, revision },
    input_jsonl: string(value.input_jsonl, "input_jsonl", 1, 5_000_000),
    settings: {
      max_new_tokens: integer(settings.max_new_tokens, "settings.max_new_tokens", 1, 2_048),
      reproducibility: "DETERMINISTIC",
      base_seed: integer(settings.base_seed, "settings.base_seed", 0, 2_147_483_647),
      dtype: dtype as NumericalPolicy["dtype"],
    },
    resources: {
      required_gpu: resources.required_gpu,
      minimum_vram_mb: minimumVram,
      minimum_system_ram_mb: integer(resources.minimum_system_ram_mb, "resources.minimum_system_ram_mb", 1_024, 1_048_576),
    },
    budget: { maximum_cost_micros: integer(budget.maximum_cost_micros, "budget.maximum_cost_micros", 1_000, 25_000_000) },
    deadline_seconds: deadline,
    regulated_data_ack: true,
    class_a: declaration,
  };
  parsePromptJsonl(parsed.input_jsonl);
  return parsed;
}

export function parsePromptJsonl(input: string): VistaPrompt[] {
  const normalized = input.replace(/\r\n/g, "\n").trimEnd();
  if (!normalized) throw new InputError("The prompt file is empty");
  const lines = normalized.split("\n");
  if (lines.length > 100_000) throw new InputError("The MVP accepts at most 100,000 prompts per job");
  const ids = new Set<string>();
  return lines.map((line, index) => {
    if (line.length > 20_000) throw new InputError(`Input line ${index + 1} is too large`);
    let row: unknown;
    try { row = JSON.parse(line); } catch { throw new InputError(`Input line ${index + 1} is not valid JSON`); }
    const item = record(row, `input line ${index + 1}`);
    rejectUnknown(item, new Set(["id", "prompt"]), `input line ${index + 1}`);
    const id = string(item.id, `input line ${index + 1}.id`, 1, 128);
    const prompt = string(item.prompt, `input line ${index + 1}.prompt`, 1, 16_000);
    if (ids.has(id)) throw new InputError(`Duplicate input id: ${id}`);
    ids.add(id);
    return { id, prompt };
  });
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string, min: number, max: number): string {
  if (typeof value !== "string" || value.length < min || value.length > max) throw new InputError(`${name} must be ${min}–${max} characters`);
  return value;
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new InputError(`${name} must be an integer from ${min} to ${max}`);
  return Number(value);
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, name = "request"): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new InputError(`${name} contains unsupported fields: ${unknown.join(", ")}`);
}

function valueOr<T>(value: T | undefined, fallback: T): T { return value === undefined ? fallback : value; }
