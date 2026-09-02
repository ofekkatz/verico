# Legacy Hugging Face VISTA compatibility development

This guide exercises the retained text-generation compatibility adapter. It is
not the primary SDK architecture and is not used by provider onboarding or the
frozen Verico Node package. For current product testing, use
[Workload IR and Python SDK](WORKLOAD_IR_AND_SDK.md) and the network-free linear
task instead.

The local stack uses the Cloudflare Vite plugin with a project-local D1 database and R2 emulation. It needs no production Cloudflare account.

## Prerequisites

- Node.js 22.13 or newer
- Python 3.12 or newer
- Internet access to resolve/download a public Hugging Face model
- For a real GPU run: a supported NVIDIA driver and a CUDA-compatible PyTorch build

CPU-only execution works for the included `sshleifer/tiny-gpt2` sample.

## 1. Install and initialize empty D1/R2 storage

From the repository root:

```bash
npm ci
npm run db:local:init
```

`db:local:init` applies every additive migration in `drizzle/` to the local `DB` binding and persists it under `.wrangler/state/v3`. It is safe to run again; only unapplied migrations run.

R2 has no schema or migration. The empty local `BUCKET` binding is materialized automatically when the local app starts, in the same `.wrangler/state/v3` tree. Do not create a production bucket for this test.

Optional D1 check:

```bash
npm run db:local:query -- "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'vista_%' ORDER BY name"
```

## 2. Start the coordinator and web app

For the ordinary acceptance path:

```bash
VISTA_FORCE_AUDIT=0 npm run dev:local
```

Open `http://127.0.0.1:5173`. The environment override is ignored in production.

## 3. Create local accounts and a real compatibility job

In a second terminal:

```bash
npm run sample:vista
```

The script creates or signs into these local-only accounts:

```text
requester-mvp@verico.local / VericoLocal123!
provider-mvp@verico.local  / VericoLocal123!
```

It submits twelve prompts to `sshleifer/tiny-gpt2`. The backend resolves `main` to an immutable commit, writes the source and shards to local R2, hashes/persists the manifest, and creates multiple VWUs. The script prints the job dashboard URL and a one-time provider connection pass.

Use a different reusable namespace with `VERICO_SAMPLE_SUFFIX=mytest npm run sample:vista`. Override the local password with `VERICO_SAMPLE_PASSWORD` if desired.

The web application is now the SDK control plane rather than a submission form. Sign up as **Use AI computing**, open **Developer**, create an API key, and use the Python SDK flow in [Workload IR and SDK](WORKLOAD_IR_AND_SDK.md). The script above remains available for exercising the current hardened text-generation adapter while the general OCI executor is fail-closed.

## 4. Install, inspect, and enroll the provider helper

In a third terminal, from the repository root:

```bash
python3 -m venv worker-agent/.venv
source worker-agent/.venv/bin/activate
pip install -e './worker-agent[hf]'
cp worker-agent/verico-worker.example.toml verico-worker.toml
export VERICO_ALLOW_INSECURE_LOCAL=1
export VERICO_API_URL=http://127.0.0.1:5173
export VERICO_ENROLLMENT_TOKEN='PASTE_THE_ONE_TIME_PASS'
verico-worker --config verico-worker.toml doctor
verico-worker --config verico-worker.toml benchmark
verico-worker --config verico-worker.toml enroll
unset VERICO_ENROLLMENT_TOKEN
verico-worker --config verico-worker.toml run
```

On Windows, use PowerShell and the equivalent `.venv\Scripts\Activate.ps1`; the provider dashboard generates a platform-specific command block.

The first run downloads and verifies the immutable model snapshot. Later VWUs reuse the content-addressed cache. Watch the requester job URL progress through waiting, running, checking, and completed; then download the ordered JSONL output. The provider's **My computers** page shows health, benchmark, current/recent work, cache use, retries, and sandbox earnings.

## 5. Exercise timeout and automatic retry

While a VWU is running, terminate the helper abruptly (for example, `Ctrl+C` or stop the process). Do not call the graceful failure endpoint. The lease lasts at least three minutes. After expiry, either start the worker again or send a development reap while signed in:

```bash
curl -X POST -H 'Cookie: verico_session=YOUR_LOCAL_SESSION' http://127.0.0.1:5173/api/v1/vista/maintenance/reap
```

The attempt becomes `TIMED_OUT`, node reliability is updated, and the VWU becomes `RETRYING`. Restart `verico-worker … run`; a new attempt/lease completes the same logical VWU. A stale result from the expired lease cannot overwrite the accepted result.

Calling the reap endpoint is optional: every worker claim also reaps expired leases automatically.

## 6. Exercise random-audit replication

Stop the app, then restart it with:

```bash
VISTA_FORCE_AUDIT=1 npm run dev:local
```

An audit cannot run on the same node identity. Create a second provider connection pass from the provider dashboard and enroll a second logical node using a separate state directory/config file, for example `~/.verico-auditor`. Run both helpers. Each primary result moves to **Being checked**, the other node independently replays it, and exact agreement accepts the primary canonical result.

## 7. Automated checks

```bash
npm run lint
npm run typecheck
node --import tsx --test tests/vista.test.ts
npm run test:python
npm run security:audit
npm run build
```

The critical tests cover Class-A rejection, strict JSONL, logical partition/order, hard eligibility, cache-aware prediction, exact-replay mismatch, manifest immutability, one canonical result, one active node lease, worker signatures, and migration/ledger invariants.
