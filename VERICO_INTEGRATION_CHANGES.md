# Verico integration changes for one-click provider onboarding

This file inventories the narrow modifications to the original Verico repository. The companion installer/agent is in the sibling `verico-onboard` project. Removing that sibling leaves the website, authentication, existing provider invite flow, source-installed worker, VISTA, Class A execution, and POMC functional.

## Compatibility map

| Existing component | Needed by onboarding | Decision |
|---|---|---|
| Native customer sessions and provider organizations | Browser device approval | Reused; approval requires an authenticated provider owner |
| Hashed, expiring, one-time `provider_invites` | Enrollment handoff | Reused; device exchange mints this existing credential |
| `/api/v1/vista/nodes/register` | Node persistence and node credential | Reused; only an optional pairing-key binding was added |
| Existing node heartbeat/preferences/status routes | Availability and dashboard state | Reused unchanged |
| VISTA manifests, leases, controlled HF runner, receipts | Real work and self-test | Reused through `verico-worker`; no parallel VISTA implementation |
| Existing provider dashboard/node detail | Node visibility and controls | Reused; a download/pairing entry page was added |

## Files and behavior

### `drizzle/0005_verico_node_onboarding.sql` and `db/schema.ts`

Adds the isolated `node_pairing_sessions` table. It stores only hashed device credentials, short review codes, the P-256 public key, compatibility metadata, typed progress/error state, expiry, consent timestamps, and optional links to the existing organization/invite/node. Existing tables and migrations are not replaced or rewritten.

### `lib/onboarding/api.ts`

Adds the versioned device-pairing controller under `/api/v1/onboarding`. It provides compatibility and strict signed-release metadata, rate-limited device-session creation, provider-owner approval, one-time exchange into the existing invite abstraction, typed state reporting, and node self-revocation. It does not expose database access to the agent, enable compute, schedule work, or accept arbitrary commands. Release entries fail closed unless they use HTTPS and strict version/hash/signature fields; automatic update application is disabled.

The exchange creates the existing provider invite before linking the pairing row to it. This ordering is required by D1 foreign-key enforcement and is covered by a replay regression test.

### `lib/api.ts`

Adds one early route dispatch to the isolated onboarding controller for `GET` and `POST`. All prior API dispatch and behavior remains in place.

### `lib/vista/api.ts`

Extends existing VISTA registration with an optional pairing lookup. Registrations created by browser pairing must present the same P-256 public key and link the pairing to the new node after the existing transactional registration succeeds. Legacy/manual provider invites have no pairing row and retain their previous behavior.

### `lib/runtime.ts`, `vite.config.ts`, and `.env.example`

Adds optional `VERICO_NODE_RELEASES_JSON`, including the local Vite binding when explicitly configured. The default is empty, so no unsigned or placeholder installer is shown. Artifact hosting and signing remain deployment concerns.

### `app/provider/onboarding/page.tsx`, `components/provider-node-onboarding.tsx`, and `app/globals.css`

Adds a provider-facing route that recommends an OS/architecture, reads release metadata, and lets a signed-in provider owner review/approve a short code with explicit connection and compute-use acknowledgement. It clearly states that compute remains disabled. It does not query the local machine from the browser and does not create a second provider dashboard.

### `components/vista-provider-onboarding.tsx`

Adds a link from the existing provider helper modal to the one-click route while preserving the existing source/developer commands behind a disclosure.

### `worker-agent/src/verico_worker/agent.py`

Adds optional injected node credentials, signing key, and local availability callback to `run_forever`. This is the only runtime adapter seam needed by the protected companion service. When omitted, the existing CLI reads the same files/schedule as before. External pause reports `UNAVAILABLE`; legacy schedule-based pause still reports `SCHEDULED`.

### `worker-agent/pyproject.toml` and `worker-agent/tests/test_worker.py`

Declares `tzdata` only on Windows so the existing IANA schedule validation works on an OS without a system zoneinfo database. The existing environment-override test now emits a portable escaped TOML path. Neither change alters runtime semantics on Linux/macOS.

### Tests

`tests/onboarding.test.ts` covers strict release metadata and command-field rejection. `worker-agent/tests/test_worker.py` covers the new availability seam while retaining all prior security/POMC tests. The sibling project contains its own protocol, pairing, credentials, hardware, release-signature, service-command, resumability, and VISTA-contract tests.

`eslint.config.mjs` ignores nested `.venv` directories so bundled Python/torch JavaScript is not treated as Verico source during the existing repository lint gate.

## Local integration and regression commands

Use Bash for the repository workflow:

```bash
cd verico
npm install
npm run db:local:init
npm run typecheck
node --import tsx --test tests/onboarding.test.ts tests/vista.test.ts tests/pomc.test.ts
PYTHONPATH=worker-agent/src python3 -m unittest discover -s worker-agent/tests -v
npm test
```

`npm test` is the complete regression gate and includes the verified production build, rendered HTML checks, VISTA/POMC/onboarding TypeScript tests, worker tests, financial invariants, and Python compile checks.

## Removability

To remove the integration later, delete the onboarding route/component/controller, remove its two small dispatch hooks, remove the optional key-binding registration join/update, and stop applying migration `0005` in new deployments. The original tables, public APIs, auth, VISTA runtime, and manual enrollment flow do not depend on `verico-onboard`.
