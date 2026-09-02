import { canonicalJson, randomId, sha256Hex } from "../crypto";
import { InputError } from "../validation";
import type { ArtifactReference } from "./types";

type HuggingFaceSibling = {
  rfilename?: unknown;
  size?: unknown;
  lfs?: { oid?: unknown; size?: unknown };
  blobId?: unknown;
};

type HuggingFaceResponse = {
  id?: unknown;
  sha?: unknown;
  pipeline_tag?: unknown;
  tags?: unknown;
  private?: unknown;
  disabled?: unknown;
  gated?: unknown;
  usedStorage?: unknown;
  siblings?: unknown;
  cardData?: { license?: unknown; base_model?: unknown };
  config?: { architectures?: unknown; model_type?: unknown; torch_dtype?: unknown };
  safetensors?: { total?: unknown };
};

export interface ResolvedHuggingFaceModel {
  repo_id: string;
  requested_revision: string;
  immutable_revision: string;
  task: string;
  license: string | null;
  gated: boolean;
  model_type: string | null;
  architecture: string | null;
  estimated_size_bytes: number;
  estimated_vram_mb: number;
  files: Array<{ filename: string; size_bytes: number; sha256: string | null; blob_id: string | null }>;
  model_reference: ArtifactReference;
  tokenizer_reference: ArtifactReference;
}

export async function resolveHuggingFaceModel(
  repoId: string,
  revision: string,
  fetcher: typeof fetch = fetch,
): Promise<ResolvedHuggingFaceModel> {
const encodedRepoId = repoId.split("/").map(encodeURIComponent).join("/");
const encodedRevision = revision.split("/").map(encodeURIComponent).join("/");
const url = `https://huggingface.co/api/models/${encodedRepoId}/revision/${encodedRevision}?blobs=true`;
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { Accept: "application/json", "User-Agent": "Verico-VISTA/1.0" },
      redirect: "manual",
    });
  } catch (error) {
      console.error("Hugging Face fetch failed", { url, error });
      throw new InputError(
        "Verico could not reach Hugging Face to inspect this model. Try again shortly.",
        "model_registry_unavailable",
        503,
      );
  }
  if (response.status === 401 || response.status === 403) {
    throw new InputError("This model is private or gated. Private-repository credentials are not enabled in the safe MVP yet.", "private_model_not_supported", 422);
  }
  if (response.status === 404) throw new InputError("The Hugging Face repository or revision could not be found", "model_not_found", 422);
  if (!response.ok) throw new InputError("Hugging Face model inspection failed", "model_registry_unavailable", 503);
  const raw = await response.json() as HuggingFaceResponse;
  const immutableRevision = typeof raw.sha === "string" ? raw.sha.toLowerCase() : "";
  if (!/^[a-f0-9]{40,64}$/.test(immutableRevision)) {
    throw new InputError("Hugging Face did not return an immutable commit for this revision", "immutable_revision_unavailable", 422);
  }
  if (raw.private === true || raw.gated === true || raw.gated === "auto" || raw.gated === "manual") {
    throw new InputError("This model is private or gated. The MVP currently accepts public repositories only.", "private_model_not_supported", 422);
  }
  if (raw.disabled === true) throw new InputError("This model repository is disabled", "model_disabled", 422);

  const task = typeof raw.pipeline_tag === "string" ? raw.pipeline_tag : "text-generation";
  const architectures = Array.isArray(raw.config?.architectures)
    ? raw.config!.architectures.filter((value): value is string => typeof value === "string")
    : [];
  const looksGenerative = task === "text-generation" || task === "text2text-generation"
    || architectures.some((value) => /CausalLM|ConditionalGeneration/.test(value));
  if (!looksGenerative) {
    throw new InputError(`This repository advertises “${task}”. VISTA currently supports text-generation models only.`, "unsupported_model_task", 422);
  }

  const siblings = Array.isArray(raw.siblings) ? raw.siblings as HuggingFaceSibling[] : [];
  const files = siblings.flatMap((item) => {
    if (typeof item.rfilename !== "string" || !isSafeRepositoryFilename(item.rfilename)) return [];
    const lfsSize = typeof item.lfs?.size === "number" && Number.isSafeInteger(item.lfs.size) ? item.lfs.size : null;
    const regularSize = typeof item.size === "number" && Number.isSafeInteger(item.size) ? item.size : 0;
    const size = Math.max(0, lfsSize ?? regularSize);
    const oid = typeof item.lfs?.oid === "string" && /^[a-f0-9]{64}$/.test(item.lfs.oid) ? item.lfs.oid : null;
    const blobId = typeof item.blobId === "string" && /^[a-f0-9]{40,64}$/.test(item.blobId) ? item.blobId : null;
    return [{ filename: item.rfilename, size_bytes: size, sha256: oid, blob_id: blobId }];
  }).sort((left, right) => left.filename.localeCompare(right.filename));
  if (!files.some((file) => /(^|\/)(config\.json)$/.test(file.filename))) {
    throw new InputError("The repository does not expose the configuration needed to load this model", "model_files_incomplete", 422);
  }

  const knownFileBytes = files.reduce((sum, file) => sum + file.size_bytes, 0);
  const usedStorage = typeof raw.usedStorage === "number" && Number.isSafeInteger(raw.usedStorage) ? raw.usedStorage : 0;
  const parameterCount = typeof raw.safetensors?.total === "number" && Number.isFinite(raw.safetensors.total) ? raw.safetensors.total : 0;
  const estimatedSize = Math.max(knownFileBytes, usedStorage, Math.round(parameterCount * 2), 1);
  const estimatedVramMb = Math.max(512, Math.ceil(estimatedSize * 1.25 / 1_048_576) + 768);
  const inventory = { repo_id: repoId, revision: immutableRevision, files };
  const inventoryHash = await sha256Hex(`vista-hf-inventory-v1\0${canonicalJson(inventory)}`);
  const sharedMetadata = {
    repo_id: repoId,
    requested_revision: revision,
    resolved_revision: immutableRevision,
    task,
    files,
    license: typeof raw.cardData?.license === "string" ? raw.cardData.license : null,
    architecture: architectures[0] ?? null,
    model_type: typeof raw.config?.model_type === "string" ? raw.config.model_type : null,
    torch_dtype: typeof raw.config?.torch_dtype === "string" ? raw.config.torch_dtype : null,
  };

  // SECURITY: Production artifact provenance should move from repository
  // commitments toward signed, content-addressed model snapshots and signed
  // runtime images. The MVP pins the repository commit and verifies every LFS
  // SHA-256 that Hugging Face exposes before execution.
  const modelReference: ArtifactReference = {
    artifact_id: randomId("artifact"),
    artifact_type: "MODEL",
    source_type: "HUGGINGFACE",
    source_location: repoId,
    revision: immutableRevision,
    filename: null,
    content_hash: inventoryHash,
    size_bytes: estimatedSize,
    metadata: sharedMetadata,
  };
  const tokenizerReference: ArtifactReference = {
    ...modelReference,
    artifact_id: randomId("artifact"),
    artifact_type: "TOKENIZER",
    size_bytes: files.filter((file) => /token|vocab|merges|special_tokens/i.test(file.filename)).reduce((sum, file) => sum + file.size_bytes, 0),
    metadata: { ...sharedMetadata, role: "tokenizer" },
  };
  return {
    repo_id: repoId,
    requested_revision: revision,
    immutable_revision: immutableRevision,
    task,
    license: typeof raw.cardData?.license === "string" ? raw.cardData.license : null,
    gated: false,
    model_type: typeof raw.config?.model_type === "string" ? raw.config.model_type : null,
    architecture: architectures[0] ?? null,
    estimated_size_bytes: estimatedSize,
    estimated_vram_mb: estimatedVramMb,
    files,
    model_reference: modelReference,
    tokenizer_reference: tokenizerReference,
  };
}

function isSafeRepositoryFilename(value: string): boolean {
  return value.length <= 512 && !value.startsWith("/") && !value.includes("\\")
    && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}
