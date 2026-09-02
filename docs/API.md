# Verico API v1

Base path: `/api/v1`. JSON errors use problem details and include `request_id`. Customer keys use `Authorization: Bearer vc_live_…`; nodes use `vc_node_…`. Tokens never belong in URLs. Mutations with a foreign `Origin` or `Sec-Fetch-Site: cross-site` are rejected.

Browser clients resolve `/auth/me` before enabling any authenticated action and send `X-Verico-Expected-Account` on account-scoped reads and writes. If a stale tab is bound to a different active session, the server returns `409 account_context_changed` instead of applying the request to the newly active account. Sign-in while a session exists requires the explicit account-switch body and header contract; it is never treated as an implicit overwrite.

## Routes

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health`, `/models`, `/capital/status` | Public | Runtime and explicitly disabled feature metadata |
| GET | `/market/summary` | `jobs:read` | Live, tenant-scoped operating summary |
| POST | `/api-keys` | Workspace owner | Create a scoped key; plaintext shown once |
| GET | `/api-keys` | Workspace owner | List key metadata, scopes, status and last use; secrets are never returned |
| POST | `/api-keys/{id}/revoke` | Workspace owner | Revoke a tenant-owned key |
| POST | `/jobs` | Development-only requester | Legacy job producer; production returns `legacy_job_api_disabled` and directs clients to typed VISTA workloads |
| GET | `/jobs`, `/jobs/{id}` | `jobs:read` | Tenant job book and status |
| GET | `/jobs/{id}/manifest` | `jobs:read` | Canonical manifest and hash |
| GET | `/jobs/{id}/output` | `jobs:read` | Final digest-bound JSONL output |
| GET | `/jobs/{id}/certificate` | `certificates:read` | Final POMC certificate |
| GET | `/certificates`, `/certificates/{id}` | `certificates:read` | Certificate registry and evidence |
| GET | `/ledger` | `ledger:read` | Tenant sandbox balances and journal view |
| GET | `/nodes` | `nodes:read` | Tenant-enrolled, non-secret fleet health |
| POST | `/provider/invitations` | Development-only workspace owner | Create a local compatibility pass; production returns 404 |
| POST | `/nodes/register` | Local development secret | Non-production compatibility registration; all production and account-linked nodes use `/vista/nodes/register` |
| POST | `/leases/claim` | Development-only legacy node | Compatibility scheduler; production returns `legacy_worker_api_disabled` |
| POST | `/leases/{id}/heartbeat` | Development-only legacy node | Compatibility heartbeat; production disabled |
| POST | `/leases/{id}/commit` | Development-only legacy node | Compatibility proof commitment; production disabled |
| POST | `/leases/{id}/complete` | Development-only legacy node | Compatibility completion; production disabled |
| GET | `/risk/queue` | Workspace owner | Tenant-scoped cases and disputes |
| POST | `/risk/nodes/{id}/quarantine` | Workspace owner | Quarantine and requeue live work |
| POST | `/risk/nodes/{id}/trust` | Workspace owner | Set commodity/referee tier with change ticket |
| POST | `/risk/jobs/{id}/escalate` | Workspace owner | Create an independent referee task |
| POST | `/risk/cases/{id}/resolve` | Workspace owner | Resolve a tenant-owned case with rationale |
| POST | `/admin/reap` | Workspace owner | Expire leases and release overdue reservations |

## Provider onboarding and lifecycle routes

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/onboarding/compatibility` | Public | Supported protocol, agent, operating-system, and architecture contract |
| GET | `/onboarding/releases` | Public | Current threshold-verified stable release metadata; invalid, expired, equivocated, or incompatible entries are omitted |
| POST | `/onboarding/pairing-sessions` | Installer device key | Create a 15-minute Windows/Linux x86-64 browser pairing request |
| GET | `/onboarding/pairing-sessions/{id}` | Pairing device code | Poll the device-side pairing state |
| GET | `/onboarding/pairing-sessions/code/{code}` | Provider owner | Review a pending machine without disclosing another workspace's request |
| POST | `/onboarding/pairing-sessions/{id}/approve` | Provider owner | Record explicit connection and compute consent |
| POST | `/onboarding/pairing-sessions/{id}/exchange` | Pairing device code | One-time exchange for the short-lived registration credential |
| POST | `/onboarding/pairing-sessions/{id}/state` | Pairing device code | Report typed onboarding progress or failure |
| GET | `/onboarding/nodes/{id}` | Node control credential | Read lifecycle state and any fixed terminal control command |
| POST | `/onboarding/nodes/{id}/state` | Active node | Report typed runtime state |
| POST | `/onboarding/nodes/{id}/revoke` | Node control credential | Self-unlink during uninstall; safe to replay |
| POST | `/onboarding/nodes/{id}/revocation-acknowledgement` | Node control credential | Acknowledge the exact `STOP_AND_UNLINK` command after local cleanup |

## VISTA Class-A routes

VISTA routes use the same first-party browser session, scoped customer key,
pairing-bound one-time pass, and node bearer-token system. Backend role/tenant
checks apply to every route.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/vista/workloads/estimate` | Requester `jobs:write` | Validate Workload IR and estimate without exposing marketplace composition |
| POST | `/vista/workloads` | Requester `jobs:write` | Idempotently store Workload IR, plan from live supply and create physical VWUs |
| GET | `/vista/workloads`, `/vista/workloads/{id}` | Requester `jobs:read` | Tenant logical workloads and public plans |
| POST | `/vista/artifacts` | Requester `jobs:write` | Register an immutable external artifact reference; Hugging Face is a compatibility source type, not the primary SDK architecture |
| GET | `/vista/artifacts`, `/vista/artifacts/{id}` | Requester `jobs:read` | Tenant standalone artifact registry |
| GET | `/vista/models/resolve` | Requester `jobs:write` | Compatibility-only resolution of a public Hugging Face repo/revision to immutable artifacts |
| POST | `/vista/submissions/inspect` | Requester `jobs:write` | Compatibility-only text-generation declaration inspection |
| POST | `/vista/jobs` | Requester `jobs:write` | Compatibility-only text-generation submission; new SDK work uses `/vista/workloads` |
| GET | `/vista/jobs` | Requester `jobs:read` | List only the requester's organization jobs and VWU progress |
| GET | `/vista/jobs/{id}` | Owning requester | Manifest, work units, attempts, costs, status, and audit summary |
| GET | `/vista/jobs/{id}/output` | Owning requester | Download digest-bound ordered JSONL after completion |
| GET | `/vista/jobs/{id}/results` | Owning requester | SDK alias for verified ordered output |
| GET | `/vista/jobs/{id}/logs` | Owning requester | Sanitized control-plane and execution lifecycle log |
| POST | `/vista/jobs/{id}/cancel` | Owning requester | Revoke unfinished leases and release the remaining reserve |
| POST | `/vista/nodes/register` | Pairing-bound one-time pass | Upload the signed-onboarding profile and receive a revocable node token; unpaired manual passes are rejected outside explicit development/test environments |
| GET | `/vista/nodes`, `/vista/nodes/{id}` | Owning provider | Fleet/node health, work, performance, cache, and preference data |
| POST | `/vista/nodes/{id}/preferences` | Owning provider | Update enforceable availability/schedule/VRAM/rate/download/cache limits |
| POST | `/vista/nodes/{id}/revoke` | Provider workspace owner | Confirmation-bound terminal unlink; immediately requeues active work and returns `202` until node acknowledgement, then idempotent `200` |
| POST | `/vista/nodes/{id}/heartbeat` | Owning node token | Report availability, free resources, and content-addressed cache inventory |
| POST | `/vista/leases/claim` | Ready node | Pull the best hard-eligible VWU and receive a signed, scoped lease |
| POST | `/vista/leases/{id}/heartbeat` | Owning node | Keep the bounded execution lease active |
| POST | `/vista/leases/{id}/fail` | Owning node | Record failure and requeue within retry policy |
| POST | `/vista/leases/{id}/complete` | Owning node | Submit output plus signed Verified Execution Receipt |
| POST | `/vista/maintenance/reap` | Local-development owner | Deterministically expire overdue leases; unavailable in production |

The compatibility-only `POST /vista/jobs` route requires an `Idempotency-Key`
and is exercised by `scripts/vista-local-sample.mjs`. New applications compile
`@verico.task` declarations to Workload IR and submit `/vista/workloads`.
Unknown fields are rejected in both contracts; the Class-A declaration lists
every prohibited coordination feature rather than relying on a generic boolean.

## Legacy compatibility job (development/test only)

Production SDK clients use `POST /vista/workloads` through
`VericoClient.run(...)`. The older prompt-specific `POST /jobs` producer and
its `/leases/*` worker scheduler are enabled only when `ENVIRONMENT` is exactly
`development` or `test`; read routes remain available for historical records.

Required header: `Idempotency-Key: <8–128 safe characters>`.

```json
{
  "model_id": "verico/mock-v1",
  "prompts": [{"id": "p1", "prompt": "Explain commit-before-challenge."}],
  "max_output_tokens": 256,
  "deadline_seconds": 14400,
  "requested_assurance": "standard",
  "regulated_data_ack": true
}
```

`requested_assurance` is `standard`, `exact`, or `attested`. Attested requests fail before reservation unless the required verifier is configured; the current verifier boundary still returns fail-closed pending review. Unknown fields, duplicate prompt IDs, oversized bodies, unapproved models, and mutable workload policies are rejected.

## Two-phase node proof

`POST /leases/{id}/commit` accepts receipt version 2 plus a raw P-256 signature. The canonical receipt includes all lease bindings, result/trace roots, trace shape/weight, execution mode, bounded timestamps, and telemetry. On success it returns the post-commit challenge seed, scheduler-secret reveal and unique opening indices.

`POST /leases/{id}/complete` accepts the exact output JSONL and openings:

```json
{
  "output_jsonl": "{\"id\":\"p1\",\"text\":\"…\"}\n",
  "openings": [{
    "leaf": {
      "job_id": "job_…",
      "index": 0,
      "weight": 1280,
      "relation": "verico.mock.prompt.v1",
      "input_sha256": "…",
      "output_sha256": "…",
      "input": {"id": "p1", "prompt": "…"},
      "output": {"id": "p1", "text": "…"}
    },
    "path": [{"position": "right", "hash": "…"}]
  }]
}
```

The server refuses missing, extra, duplicate, out-of-range, incorrectly weighted, invalid-path, or invalid-relation openings. Mode R uses independent full result commitments and therefore expects no sampled openings.

## Certificate response

```json
{
  "certificate": {
    "id": "cert_…",
    "job_id": "job_…",
    "manifest_hash": "…",
    "assurance": {
      "demand": "sandbox-funded",
      "execution": "trace-economic",
      "device": "unattributed",
      "quality": "predicate-passed"
    },
    "evidence": {},
    "error_bound": {"miss_probability": 1.6455e-7, "detection_floor": 0.2, "samples": 70},
    "certificate_hash": "…",
    "status": "final"
  }
}
```

The demand label is deliberately `sandbox-funded`; production processor finality and independent beneficial-owner claims are not implied.
