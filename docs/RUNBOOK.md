# Verico pre-production runbook

For the primary compiler-driven path, start with [Workload IR and Python SDK](WORKLOAD_IR_AND_SDK.md). It covers the network-free built-in linear task, dynamic `@verico.task` declarations, provider enrollment, and result verification. [VISTA local development](VISTA_LOCAL_DEVELOPMENT.md) is retained only for the legacy Hugging Face compatibility adapter.

## Control plane

1. Review and apply every SQL migration through `0008` to a snapshot-tested environment; verify the full forward path from `0000` as well as a clean database.
2. Configure managed SQL/object bindings. Provider computers must use approved browser pairing; keep the development-only manual invitation and legacy enrollment paths unavailable in production.
3. Keep real inference disabled unless both runtime and model identifiers are immutable, reviewed content identities.
4. Keep attestation credentials unset until the independent verifier is approved; configuration alone still cannot enable the current fail-closed adapter.
5. Run `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, and `npm run security:audit` from a clean checkout.
6. Verify `/api/v1/health`, create a scoped key, pair a test node, submit the SDK's built-in linear workload, and inspect its signed receipt, output digest, and verification record.
7. Enroll two independent nodes plus a controlled referee; test exact agreement, disagreement, quarantine, escalation and manual-review branches.
8. Reconcile every ledger transaction to zero and confirm available + reserved changes match each job lifecycle.
9. Confirm `/api/v1/capital/status` remains disabled and that no deposit, withdrawal, payout, offering or order endpoint exists.

## Provider enrollment

1. On a patched Windows x86-64 test machine, open **My computers → Add a computer** and download only the stable installer displayed after threshold-signature verification.
2. Verify that Windows shows the expected Authenticode publisher. Cancel if the publisher, signature, architecture, or minimum OS check is missing or fails.
3. Run onboarding as the provider user. Approve its short-lived code in the signed-in provider-owner browser and acknowledge both account linking and compute-resource consent.
4. Require the network-free diagnostics and deterministic linear self-test to pass before registration. The base package must not download Hugging Face, PyTorch, drivers, or arbitrary dependencies.
5. Confirm the computer appears in the provider dashboard, then start sharing explicitly with `verico-node run`. Automatic background-service installation is intentionally not part of this flow.
6. Exercise owner removal while the node is online: new claims must stop immediately, active work must requeue, the node must acknowledge `STOP_AND_UNLINK`, erase its credential, and disappear from the active dashboard list.
7. Exercise `verico-node uninstall` offline and online. Treat the per-user state directory and P-256 key as credentials; reconnect with a newly generated identity instead of copying them to another host.

## Proof acceptance checklist

- Manifest hash and scheduler precommitment existed before lease claim.
- Receipt signature and every server-side binding match.
- Runtime is an immutable approved digest; node capability and trust tier match the mode.
- Commitment was durable before challenge reveal.
- Exact challenged index set, weights, paths and workload relations passed.
- Output schema, ID coverage and digest passed.
- Certificate assurance labels state only supported claims; commodity device remains unattributed.
- Settlement transaction is balanced, idempotent and within reserve/exposure.

## Incident actions

| Signal | Immediate action |
|---|---|
| Signature/opening failure | Reject, preserve transcript, open risk case, quarantine under policy, keep reserve unsettled |
| Exact mismatch | Mark disputed, create approved-referee task, do not use provider majority as truth |
| Referee disagreement | Stop automatic flow, open critical manual review, preserve all outputs and cohort metadata |
| Lease churn | Stop scheduling node, requeue bounded attempts, inspect power/thermal/network stability, re-benchmark |
| Credential exposure | Revoke, inspect audit trail, rotate invitation/worker identity, invalidate affected sessions |
| Ledger anomaly | Freeze settlement/integrations, snapshot data, locate first bad journal, correct only with explicit reversal |
| Container escape suspicion | Isolate host, disable node/runtime digest, preserve forensic image, trigger notification criteria |
| Attestation service degradation | Fail closed and route only to another explicitly requested assurance path; never relabel |

## Production go/no-go

Do not widen access or enable real value until every P0 item in [Research backlog](RESEARCH_BACKLOG.md), [Security](SECURITY.md), [Financial controls](FINANCIAL_CONTROLS.md), and [Pen-test report](PENTEST_REPORT.md) is closed with dated evidence and an accountable approver.
