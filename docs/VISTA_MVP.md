# VISTA Class-A MVP

VISTA is Verico's scheduling and verification path for independently executable AI work. It does not sell an unverifiable GPU-hour. The persisted **Verifiable Work Unit (VWU)** is the unit of scheduling, retry, verification, accounting, and eventual payment.

## Shipping scope

The implemented adapter is `vista.huggingface.text-generation/1.0.0`: public Hugging Face causal-language-model inference over independent JSONL prompts. A mutable repository revision such as `main` is resolved through the Hugging Face model API to an immutable commit before a job is created. The adapter pins greedy generation, a per-VWU seed, dtype policy, model/tokenizer inventory, input hashes, output schema, and the first-party runner version.

The backend rejects any Class-A declaration that needs another live worker, shared mutable state, collectives, synchronization, distributed locks, multi-machine gradient or activation exchange, barriers, or peer-to-peer GPU communication. It does not transform distributed work into something superficially similar.

Embeddings, evaluation, image generation, single-GPU fine-tuning, simulations, custom containers, and every multi-machine strategy remain outside this MVP. The UI marks unimplemented adapters as coming soon.

## Lifecycle

```text
Requester submission
  → immutable JobManifest + manifest hash
  → HuggingFaceInferenceAdapter
  → Class-A validation
  → logical prompt shards
  → persisted VWUs
  → worker-pull scheduler
  → hard node eligibility
  → expected-accepted-cost score
  → node/VWU/attempt-bound signed lease
  → content-addressed model cache
  → fixed offline model runner
  → provider-signed execution receipt
  → binding + schema + digest verification
  → unpredictable optional independent replay
  → exactly one canonical accepted VWU result
  → ordered coordinator-side aggregation
  → proof-gated sandbox settlement
```

Workers never communicate with one another. Aggregation happens only after every VWU has one accepted canonical output and always sorts by logical `sequence_index`.

## Stable boundaries

| Boundary | Current implementation | Future insertion point |
|---|---|---|
| `WorkloadAdapter` | Hugging Face deterministic text generation | Embeddings, evaluation, images, single-machine fine-tuning |
| `ArtifactBackend` | Cloudflare R2 in the coordinator; content-addressed local worker cache | Signed registries, private artifacts, stronger provenance |
| `SchedulerScorer` | Hard eligibility then expected accepted useful-work cost | Calibrated deadline, energy, price, and cache models |
| `PerformanceModel` | Reference seconds × benchmark/history ratio | Workload-specific learned runtime model |
| `ReliabilityModel` | Bounded success/timeout/uptime heuristic | Calibrated survival/hazard model |
| `RuntimeBackend` | Fixed first-party offline runner in a constrained subprocess | Container/microVM backends with production sandbox policy |
| `VerificationStrategy` | Predicates, commitments, signed receipts, random exact replay | TEE, trace audit, post-commit challenge, cryptographic verifier |
| `PricingModel` | Host minimum rate, work-unit cap, sandbox micro-USD | Production accepted-compute pricing and external settlement |

## Persisted entities and invariants

Migration `0004_greedy_alex_power.sql` adds manifests, artifacts, VWUs, VWU attempts, leases, receipts, node profiles/preferences/cache entries, runtime observations, and coordinator signing keys.

- The database blocks edits to execution-relevant manifest fields after execution starts.
- One VWU may have many `VWUAttempt` rows, but a trigger prevents replacement of its accepted canonical receipt/output.
- An active lease is unique per node. A lease binds a specific VWU, node, manifest hash, attempt, role, expiry, and scoped execution token.
- Timed-out attempts become `TIMED_OUT`; the VWU becomes `RETRYING` until its bounded attempt limit is exhausted.
- An expired result cannot be committed. Receipt insertion is unique by lease, and completion is idempotent.
- Credit is granted only after verification. Job settlement is idempotent, balanced, capped by the requester reserve, and occurs only after every VWU is accepted.
- Requester and provider ownership is checked in backend queries. Frontend route separation is not an authorization control.

## Worker matching

Each worker asks for one compatible task. `eligible(vwu, node)` rejects an assignment before optimization if the machine is offline, unhealthy, paused, unable to meet GPU/VRAM/RAM/runtime/capability/verification/download constraints, excluded from an independent audit, or priced above the VWU cap.

Eligible work is scored approximately as:

```text
(compute cost + staging cost + verification cost)
────────────────────────────────────────────────── + deadline penalty − urgency bonus
  P(execution completes) × P(result is accepted)
```

Cached model commitments reduce estimated staging time. Actual runtime, predicted runtime, hardware profile, and workload metadata are persisted after execution so the heuristic has a clean upgrade path.

## Verified Execution Receipt

The MVP deliberately does **not** claim a mathematically perfect Proof of Meaningful Compute. Every receipt binds and signs:

- manifest hash, VWU, lease, node, attempt, and primary/audit role;
- input hash, model/artifact hashes, and execution configuration hash;
- start/end timestamps and runtime measurements;
- output hash and worker P-256 signature.

The coordinator checks the active lease, scoped execution token, expiry, receipt signature, every binding, immutable input bytes, output digest, JSONL shape, exact row count and ID order, output bounds, and deterministic settings. The audit decision is made only after the primary result has committed. New and high-value nodes/jobs receive higher configured probabilities. An audit must run on another node identity and compares exact UTF-8 output; a mismatch rejects both outputs and requeues the VWU.

`VISTA_FORCE_AUDIT=0` or `1` is accepted only outside production to make both local test branches deterministic.

## Provider runtime and cache

Onboarding generates a local P-256 identity, inspects actual OS/CPU/RAM/GPU/VRAM/driver/runtime/disk, runs a real tensor allocation and matrix multiplication, checks the approved runner and artifact network, records a lightweight benchmark, and sends the structured report with a one-time expiring connection pass. Only a passing report enters `READY`.

The worker stores models below `~/.verico/cache/<content-hash>`, verifies the immutable revision and available file SHA-256 commitments, reports cache metadata, and evicts least-recently used entries at the configured limit. It honors availability, daily schedule, VRAM cap, minimum rate, maximum artifact download, cache size, and wall-time settings.

The fixed runner disables Hugging Face remote code and execution-time downloads and accepts no requester shell command. Dynamic Python map tasks use a separate pinned, network-disabled, resource-bounded Docker runtime and are advertised only when its exact image is local. Neither the fixed controlled subprocess nor plain Docker is presented as a hardened hostile-code production boundary; see [Dynamic task runtime](DYNAMIC_TASK_RUNTIME.md).

## Intentionally deferred research/security work

- Adaptive VWU sizing from empirical overhead, batch, retry, and verification cost.
- Learned workload-specific runtime prediction and calibrated node survival models.
- Cross-GPU numerical equivalence policies beyond deterministic exact output.
- Post-commit trace challenges, PCTR-A committed trace audits, TEE-backed execution, and cryptographic attestations.
- Economically calibrated audit rates, collateral, Sybil resistance, and coordinated-auditor defenses.
- Production microVM/container isolation, signed-image provenance, SBOMs, and stronger artifact supply-chain guarantees.
- Confidential/private model and data handling; commodity provider machines must be treated as able to read their assigned inputs.
