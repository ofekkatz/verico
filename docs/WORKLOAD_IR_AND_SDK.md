# Verico Workload IR and Python SDK

## Architecture

```text
Python program -> Verico SDK -> Workload IR v1 -> authenticated API
  -> VISTA live planning -> immutable JobManifest -> physical VWUs
  -> provider leases -> signed POMC receipts -> aggregation -> result
```

The SDK declares logical computation only. It never receives provider identities, node IDs, live provider prices, cache inventories, or physical partition sizes. Those inputs stay in the server-only `vista_execution_plans` record. Public plan responses expose only the objective, logical count, target duration, estimated VWU count, total estimate, and confidence.

The Python SDK and Workload IR are the product architecture. Framework-specific runners are compatibility adapters below that boundary; they do not define the public job model or get a separate scheduling path. The retired browser submission flow and older jobs still compile into the same Workload IR so existing execution remains compatible.

## Workload IR v1

`lib/workloads/types.ts` is authoritative. The Python models serialize the same wire representation. An authoritative workload includes identity and ownership; a DAG of operations and dependencies; explicit code/runtime, artifacts, inputs, schemas and hashes; logical parallelism, state, synchronization, randomness and determinism; resource requirements; budget, deadline, reliability, region, security and optimization constraints; POMC verification metadata; and output ordering/aggregation.

The server normalizes inline JSONL and recomputes its count and hash before hashing the IR under `verico-workload-ir-v1\0`. A database trigger prevents mutation after planning.

The IR can represent synchronized/stateful work, but the executable Class-A path rejects it explicitly. DDP, FSDP, all-reduce and worker-to-worker communication are not claimed or implemented.

## Python SDK

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install verico-sdk
$env:VERICO_API_KEY="vc_live_REDACTED"
$env:VERICO_API_URL="https://your-verico-host.example"
```

Until the wheel is published to a package index, install the standalone sibling checkout with `pip install -e C:\dev\verico-sdk` or install its built wheel from `C:\dev\verico-sdk\dist`.

Public types include `VericoClient`, `@task`, `Task`, `Dataset`, `Artifact`, `Resources`, `Constraints`, `Workload`, `WorkloadJob`, and `Result`. Framework adapters may be provided under `verico.integrations`, but application code should be organized around tasks and workloads.

For a dynamic non-Hugging-Face computation, tag a top-level function. The SDK
bundles this function by value and the provider invokes it inside the pinned
Docker sandbox:

```python
@verico.task(
    resources=Resources(gpu=False, min_system_ram_gb=1, min_cpu_cores=1),
    output_schema={"id": "string", "result": "string"},
)
def calculate(row):
    return {"id": row["id"], "result": str(int(row["value"]) * 7)}

dataset = Dataset(rows=[
    {"id": "p1", "value": "6"},
])

with VericoClient(allow_insecure_local=True) as client:
    job = client.run(calculate.workload(dataset))
    print(client.wait(job.id).result().content.decode())
```

The fixed linear-regression built-in remains available when a requester wants
the narrower allowlisted runner rather than transported function code:

```python
@verico.task(builtin="linear_regression")
def train_linear_model(row):
    ...
```

## Server-side planner

The initial planner targets 30-second latency units or 50-second cost units. For each anonymous eligible hardware class it combines benchmark score, reliability/uptime, model cache locality, supply count and estimated token work. It repeats hardware-informed shard templates until every logical input is covered exactly once. VWUs stay hardware-neutral and retryable.

At claim time, hard filters enforce readiness, availability, heartbeat freshness, GPU/VRAM/RAM, runtime capabilities, download cap, geography, reliability, deadline feasibility, verifier independence and price ceiling. Cost mode minimizes expected accepted cost; latency mode minimizes predicted execution plus artifact staging.

Runtime observations retain predicted/actual duration, anonymous hardware data, workload metadata and acceptance so a future calibrated planner can learn from real execution.

## Verification, failures and security

Receipts continue binding manifest/workload hash, VWU, lease, node, attempt, input, artifacts, execution configuration, timestamps, output hash, measurements and P-256 signature. Lease expiry and worker failure requeue unfinished VWUs.

Independent audits remain economical. If policy selects replay but no distinct eligible verifier is online, the server records `vista.audit.deferred_no_capacity` and accepts only after schema, ordering, token-limit, hash, signature, binding and receipt checks pass. Forced-audit mode still requires another node.

API keys are scoped, shown once and stored only as hashes. Dynamic `@task`
uses `cloudpickle` as a transport because it can capture function code by value;
the coordinator and host worker never deserialize it. Deserialization occurs
only in a fixed, network-disabled, resource-bounded Docker container. The SDK
does not infer or download implicit dependencies, and requester-selected images
remain fail-closed. Public/non-sensitive input acknowledgment remains mandatory.
The exact controls, research and production hardening gates are documented in
[Dynamic task runtime](DYNAMIC_TASK_RUNTIME.md).

## API additions

All are below `/api/v1/vista`:

| Method | Path | Purpose |
|---|---|---|
| POST | `/workloads/estimate` | Validate and estimate without storing |
| POST | `/workloads` | Idempotently store, plan and queue |
| GET | `/workloads`, `/workloads/{id}` | Workload lifecycle and public plan |
| POST | `/artifacts` | Register an immutable external artifact reference |
| GET | `/artifacts`, `/artifacts/{id}` | Tenant artifact registry |
| GET | `/jobs/{id}/logs` | Sanitized lifecycle logs |
| GET | `/jobs/{id}/results` | Verified ordered output |
| POST | `/jobs/{id}/cancel` | Cancel unfinished execution |

`POST /workloads` requires `Idempotency-Key`; reuse with different normalized input returns `409 idempotency_conflict`.

## Exact local demo

```powershell
npm ci
.\node_modules\.bin\wrangler.cmd d1 migrations apply DB --local --persist-to .wrangler\state\v3 --config wrangler.local.jsonc
npm run dev
```

Create a compute-requester key in `/developer#api-keys`. Run the enrolled provider:

```powershell
C:\dev\verico-onboard\.venv\Scripts\python.exe -m verico_onboard.cli `
  --api-url http://127.0.0.1:5173 --allow-insecure-local run
```

Then run the SDK linear test (it needs no Hugging Face model or download):

```powershell
$env:VERICO_API_URL="http://127.0.0.1:5173"
$env:VERICO_API_KEY="vc_live_REDACTED"
C:\dev\verico-onboard\.venv\Scripts\python.exe C:\dev\verico-sdk\examples\linear_regression_task.py
```

The expected one-model result is:

```jsonl
{"id":"linear-model","intercept":"2","mse":"0","samples":41,"slope":"3"}
```

For the dynamic function path, first pull the image documented in
[Dynamic task runtime](DYNAMIC_TASK_RUNTIME.md), restart the worker, and run
`C:\dev\verico-sdk\examples\dynamic_task_demo.py` with the SDK's Python 3.12.10
environment.

## Limitations and next steps

- Dynamic tasks currently support CPU-only Python 3.12.10 standard-library map functions in the pinned Docker development sandbox.
- Direct artifact byte upload is not enabled; approved external references can be registered.
- Failed work is reassigned, but running jobs do not yet split unfinished ranges into new boundaries.
- Estimates are heuristic (`LOW`/`MEDIUM`) and use sandbox cost caps.
- Tight distributed training, secrets, private data and execution-time network are unsupported.
- Dependencies, requester-selected images, GPUs and production hostile-code execution require the documented supply-chain and hardened-isolation gates.
- The artifact dashboard currently uses an explicit empty state rather than a full browser.

Next: offline content-addressed wheel bundles, gVisor/microVM production isolation, scoped object uploads, plan revisions/repartitioning, calibrated predictors, private artifact authorization, richer usage/artifact UI and multi-provider forced-audit CI.
