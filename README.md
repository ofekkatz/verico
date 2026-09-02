# Verico

Verico is a two-sided marketplace for **verified computing work**. Developers declare logical computation through the Verico Python SDK, VISTA plans its physical execution, providers share eligible hardware, and Verico settles sandbox value only after its configured verification policy accepts the result.

This is a pre-production compute platform, not a live financial market. It has no deposit, withdrawal, payout, investment, or securities endpoint. The SDK and Workload IR are the public execution model. Fixed allowlisted runners are executable, and CPU-only standard-library `@verico.task` functions can run in an opt-in pinned Docker sandbox. Private artifacts, arbitrary dependency installation, GPU access for requester code, hardware attribution, and the capital layer remain fail-closed until their documented shipping gates are met.

## Product map

| Surface | Route / package | What works now |
|---|---|---|
| Public marketplace + accounts | `/`, `/signup`, `/signin`, `/account` | Native email/password accounts, fail-closed session hydration, atomic account switching, cross-tab/BFCache revalidation, role-specific dashboards and profile updates |
| Requester + AI developer | `/developer`, sibling `verico-sdk/`, `lib/workloads/` | Standalone Python SDK, versioned Workload IR/DAG, server-side VISTA planning, live progress/retries/audits, ordered output |
| Compute provider | `/provider`, `/provider/onboarding`, sibling `verico-onboard/`, `worker-agent/` | Threshold-verified Windows x86-64 download, browser pairing, real hardware checks, worker-pull matching, signed leases/receipts, and owner-controlled terminal unlink |
| Proof registry | `/proof`, `lib/pomc.ts` | Four-part assurance vector, PCTR-A for the deterministic workload, quantitative miss bound, immutable certificate hash |
| Risk operations | `/risk` | Ordinary accounts are denied; the underlying queue and actions await a separate workforce-identity adapter with explicit risk scopes |
| Capital research | `/capital`, `lib/capital.ts` | Product structure and shipping gates are visible; every transaction path is compiled off |

## VISTA execution lifecycle

```text
Job → immutable manifest → workload adapter → VWUs → scheduler → signed lease
    → provider runner → signed receipt → predicates/audit → settlement → aggregation
```

VISTA supports Class-A work only: each VWU must finish on one machine without another live worker, shared mutable state, or distributed communication. Developers submit SDK workloads; the base node ships the deterministic linear-regression runner, while dynamic Python map tasks execute only on nodes advertising the exact pinned OCI runtime. Text generation remains an explicitly installed compatibility adapter and is not part of provider onboarding. See [dynamic task runtime](docs/DYNAMIC_TASK_RUNTIME.md), [VISTA architecture and verification](docs/VISTA_MVP.md), and the [exact local end-to-end guide](docs/VISTA_LOCAL_DEVELOPMENT.md).

## Legacy POMC validation flow

1. The buyer submits an approved workload and explicitly acknowledges the non-sensitive-data boundary.
2. Verico builds and hashes the canonical manifest, precommits its scheduler challenge, stores the input by digest, and atomically reserves non-cash sandbox credit.
3. A compatible provider claims a short lease. The server pins the runtime, model, trace weights, verification mode, price ceiling, and quality predicate.
4. The provider runs once, signs a nonce-bound receipt, and commits the result and Merkle trace roots **before** seeing the challenge.
5. Verico derives FLOP-weighted audit draws from the hidden scheduler secret plus the committed receipt, then checks the exact requested openings.
6. Passing evidence produces a certificate with separate demand, execution, device, and quality claims. Only then does the balanced sandbox journal settle.
7. Exact assurance or disagreement creates independent replay/referee work. Verico does not use an untrusted-provider majority as a substitute for a trusted referee.

The complete design source supplied for this build is preserved in [Proof of Meaningful Compute protocol v0.2](docs/PROOF_OF_MEANINGFUL_COMPUTE_PROTOCOL.md). [Implementation status](docs/IMPLEMENTATION_STATUS.md) maps each protocol feature to working code, a fail-closed seam, or research.

## Repository structure

| Path | Responsibility |
|---|---|
| `app/`, `components/` | Public marketplace, native auth, two role-specific workspaces, account settings, and responsive product surfaces |
| `lib/` | API, Workload IR, VISTA planning, auth, POMC, verification, scheduling, storage, risk, and financial invariants |
| `db/`, `drizzle/` | Durable relational schema and forward migrations |
| `worker-agent/` | Hardened Python provider agent and approved-runner boundary |
| `../verico-sdk/` | Separately distributable Python client and CLI for developers |
| `tests/` | POMC, migration, ledger, and rendered-application tests |
| `docs/` | Architecture, API, operations, controls, threat model, pen-test report, and shipping gates |

## Local SDK + VISTA quick start

```bash
npm ci
npm run db:local:init
VISTA_FORCE_AUDIT=0 npm run dev:local
```

Connect a provider through **My computers → Add a computer**, create a requester API key through **My account → Connect developer access**, then run the SDK's network-free fixed linear workload:

```powershell
$env:VERICO_API_URL="http://127.0.0.1:5173"
$env:VERICO_API_KEY="vc_live_REDACTED"
C:\dev\verico-sdk\.venv\Scripts\python.exe C:\dev\verico-sdk\examples\linear_regression_task.py
```

The complete SDK, Workload IR, built-in, and opt-in dynamic-task flow is in [Workload IR and Python SDK](docs/WORKLOAD_IR_AND_SDK.md). The old Hugging Face sample is retained only as a compatibility test and is not part of provider onboarding or the frozen node package.

## Verification suite

The hosted application expects platform-managed D1-compatible SQL and object storage bindings.

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run security:audit
```

Provider onboarding and agent release tests:

```bash
cd ../verico-onboard
python -m venv .venv
. .venv/bin/activate
pip install -e '.[dev]'
pytest
ruff check .
```

Customer SDK (primary developer interface):

```bash
cd ../verico-sdk
python -m venv .venv
. .venv/bin/activate
pip install -e .
export VERICO_API_URL=https://your-verico-site.example
export VERICO_API_KEY=vc_live_REDACTED
python examples/linear_regression_task.py
```

See [Workload IR and Python SDK](docs/WORKLOAD_IR_AND_SDK.md) for the public API, security boundary, partitioning algorithm, and exact end-to-end commands.

Create a compute-customer account to generate an SDK key from **My account → Connect developer access**. A provider workspace owner connects a computer from **My computers → Add a computer**: the installer creates a short-lived browser pairing code and receives the permanent node credential only after explicit approval. Plaintext API, pairing, node, and session tokens are stored server-side only as SHA-256 digests.

Native passwords use PBKDF2-SHA-256 with unique salts and 210,000 iterations. Browser sessions are random, hashed in D1, HTTP-only, same-site, secure on HTTPS, expire after 14 days, and are revoked transactionally at sign-out. Account-scoped browser requests bind the expected account ID and stay disabled while session state is unresolved. Email verification, password recovery, MFA, session inventory, re-authentication, and external identity providers remain public-production gates.

## Deliberate boundaries

- `verico/mock-v1` is fully operational for end-to-end protocol validation. The Llama policy stays disabled without immutable image/model revisions, and its worker trace adapter then still fails closed until reviewed.
- Commodity PCTR-A proves a sampled economic claim about skipped committed compute; it does not prove the physical GPU or guarantee model quality.
- PCTR-S/device attribution has a typed, fail-closed verifier boundary but is not enabled. A JSON “attested” flag is never accepted as evidence.
- Mode R works for deterministic exact output with an operator-designated referee; production requires a two-person, HSM-backed referee ceremony and compatible execution cohorts.
- All balances are sandbox USD micros. Provider payable is a simulated liability, not withdrawable money.
- A stable node release is never shown without current threshold-signed metadata, exact artifact/SBOM/provenance digests, and a compatible agent version. Public Windows distribution still requires the protected Authenticode identity configured in release CI; public Linux installation remains gated on a separately signed APT repository rather than treating a bare `.deb` as OS-trusted.
- The capital page describes a possible future product only. `CAPITAL_MARKET_ENABLED` is a literal false and no offer/order/custody code exists.

Start with [Architecture](docs/ARCHITECTURE.md), [Security](docs/SECURITY.md), [Pen-test report](docs/PENTEST_REPORT.md), [Financial controls](docs/FINANCIAL_CONTROLS.md), [API](docs/API.md), [Runbook](docs/RUNBOOK.md), and [Research backlog](docs/RESEARCH_BACKLOG.md).
