# Verico architecture

## VISTA Class-A execution path

Developer submissions now enter through a versioned logical Workload IR. The SDK and web playground describe computation and constraints; only the server can inspect supply and create physical VWUs.

```text
SDK / playground -> Workload IR -> VISTA plan -> JobManifest -> VWUs -> leases -> receipts -> aggregation
```

VISTA adds a permanent single-machine-independent execution path alongside the earlier deterministic trace protocol. The scheduler understands generic VWUs, not Hugging Face semantics.

```mermaid
flowchart LR
    R[Requester] --> M[Immutable JobManifest]
    M --> A[WorkloadAdapter]
    A --> W[Verifiable Work Units]
    W --> S[Eligibility + expected accepted cost]
    S --> L[Signed short lease]
    L --> P[Provider fixed runner]
    P --> E[Signed execution receipt]
    E --> V[Predicates + optional independent replay]
    V --> C[Canonical accepted output]
    C --> G[Ordered aggregation + settlement]
```

See [VISTA Class-A MVP](VISTA_MVP.md) for entity fields, invariants, verification claims, extension points, and deferred research.

## Product and trust structure

```mermaid
flowchart TD
    B["Buyer / AI developer"] -->|funded manifest| C["Verico control plane"]
    C -->|pinned lease| P["Untrusted provider"]
    P -->|commitment + openings| V["Verifier / referee"]
    V -->|certificate verdict| C
    C -->|proof-gated journal| L["Sandbox ledger"]
```

- **Buyer:** untrusted input source. It cannot select a shell command, image tag, host path, provider, trace weighting, verifier, or price implementation.
- **Scheduler/control plane:** trusted protocol coordinator. It creates the challenge precommitment before assignment, owns manifests and state transitions, and never treats provider telemetry as proof.
- **Provider:** untrusted execution host with a locally generated P-256 identity. Commodity hosts can read workload data, so they receive only public/non-sensitive inputs.
- **Verifier:** workload-specific checker. The deterministic MVP adapter verifies sampled transition relations; real tensor-trace and attested-sketch adapters are explicit fail-closed seams.
- **Referee:** Verico-operated, separately approved node used only for exact assurance, disputes, and calibration.
- **Ledger:** append-only sandbox subledger. It gates settlement on final verifier state but cannot move external money.

## POMC evidence model

A certificate never emits one opaque “verified” boolean. It publishes:

```text
demand: funded | sandbox-funded | invalid
execution: trace-economic | refereed-exact | attested-sketch-exact | ...
device: attested | unattributed
quality: predicate-passed | not-claimed
```

The MVP’s standard path is one useful execution plus cheap verification:

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant P as Provider
    participant V as Verifier
    S->>S: Hash manifest + precommit secret
    S->>P: Lease + manifest + precommitment
    P->>S: Signed result/trace commitment
    S->>P: Reveal weighted challenge
    P->>V: Exact Merkle openings
    V->>S: Relation verdict + miss bound
    S->>S: Certificate, then settlement
```

The challenge is `H(secret, receipt_hash)`, so the provider cannot grind a trace after learning sampled indices. Draws use server-pinned positive integer weights with replacement; duplicate draws need one opening but still count in the stated probability. At `k` draws and decisive detection floor `δ`, the published bound is `(1−δ)^k`. It bounds skipped compute mass under the protocol assumptions; it is not a one-step-backdoor, semantic-quality, confidentiality, or device-attribution claim.

## Durable model

| Tables | Role |
|---|---|
| `organizations`, `users`, `api_keys` | Tenant identity and least-privilege API access |
| `workloads`, `vista_execution_plans` | Immutable logical declarations and private live-supply physical plans |
| `jobs`, `tasks`, `leases` | Canonical demand, primary/audit/referee work, short ownership |
| `provider_invites`, `nodes` | One-time enrollment, public keys, capability/trust tier, reputation, bond and exposure |
| `proof_commitments`, `proof_openings`, `receipts` | Commit-before-challenge transcript and verified evidence |
| `certificates`, `risk_cases`, `node_reputation_events` | Public claim, exception workflow, longitudinal behavior |
| `ledger_accounts`, `ledger_transactions`, `ledger_entries` | Integer-micro double-entry sandbox accounting |
| `audit_events`, `outbox_events` | Security trail and future reliable integration boundary |

## Critical invariants

1. A job materializes only if its balanced reserve materializes.
2. Manifest, input, runtime, nonce, task, lease, node, result root and trace root are bound into the signed receipt.
3. One proof commitment exists per lease, and the challenge is disclosed only after that commitment is durable.
4. Openings must match the exact unique challenged index set; every Merkle path and workload relation is checked.
5. A node cannot verify a job it already executed, and only a `referee` node can arbitrate.
6. A certificate exists only after the corresponding verifier path succeeds.
7. Settlement is idempotent, journal-balanced, and capped by the reservation.
8. Quarantine revokes live leases and requeues or fails their tasks without leaving them permanently leased.
9. Customer object reads and operator mutations include the owning organization in the data predicate.
10. Unsupported assurance never silently downgrades; it returns an explicit failure.

## Scaling path

- Move lease claims and fixed-window rate limits into a strongly serialized coordinator when contention becomes measurable.
- Replace inline inputs with short-lived, job- and digest-scoped object capabilities.
- Split buyer, provider, verifier and referee organizations; add network/device graph controls for collusion.
- Add cache inventory, calibrated throughput EWMA, deadline prediction, regional policy and accepted-unit pricing.
- Deliver outbox events through an idempotent inbox/consumer and reconcile external processor events independently.
- Preserve protocol transcripts in tamper-evident archival storage with signed release provenance.
