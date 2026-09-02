# Research and implementation backlog

## P0 launch blockers

| Work | Exit evidence |
|---|---|
| Real PCTR-A tensor/operator trace adapter | Signed pinned runner emits canonical weighted trace; independent verifier rejects omissions/substitution; adversarial corpus; measured overhead and false verdicts |
| PCTR-S and device attribution | Composite CPU/GPU attestation, freshness/replay cache, TCB policy, measured verifier, protected channel and independent review |
| Provider isolation | Disposable VM/microVM profile, signed image/SBOM/provenance, host baseline, EDR, patch SLA and external escape assessment |
| Identity and collusion | KYB/KYC partner, beneficial-owner separation, device/network graph, referee ceremony, sanctions/tax workflows and provider recovery/revocation |
| Real payments | Counsel memo, processor-approved flow, signed inbox, three-way reconciliation, reserves, four-eyes exceptions and incident drills |
| Verification economics | ≥1,000 GPU-hour malicious-worker trial, predeclared attacks, measured detection/false rejection/overhead, calibrated bond and exposure policy |
| Paid demand | At least three paying design partners, repeat demand and positive accepted-unit margin including audit, retry, storage, support and fraud reserve |
| Independent assessment | External API/worker/container/ledger penetration test with all critical/high findings closed and retested |

## P1 product work

- Hidden model-fingerprint canaries and teacher-forced fragments with a documented threat model; never count visible fixed tests as independent evidence.
- Reproducibility cohorts across GPU, driver, CUDA, dtype, kernels, runner and batch shapes.
- Stochastic-output verification using semantic/property predicates, logit commitments or selectively replayable deterministic envelopes.
- Calibrated scheduler using throughput EWMA, acceptance probability, cache inventory, transfer time, geography, exposure and deadline risk.
- Central accepted-unit meter and published pricing model.
- Provider self-service token rotation plus transactional installer application, health-gated staged rollout, automatic rollback, and recovery ceremony. Signed metadata verification and manual staging already exist.
- External SaaS identity with MFA, organization invitations, SSO, recovery and separated owner/operator/viewer duties.
- Short-lived object capabilities, retention/deletion policy and encrypted confidential tier.
- Outbox delivery, customer webhooks, delivery signatures and replay-safe SDK helpers.

## Research-only horizons

- **LoRA:** evaluate fixed-field sketch-state verification for static base weights and low-rank trainable state.
- **Arbitrary BF16/full training:** no cheap, exact, one-worker protocol is claimed. Use specialized proof, measured execution, or Mode R until evidence changes.
- **Wide-area training:** prioritize independent LoRA jobs, rollouts, search and periodic-averaging experiments; do not promise synchronous commodity-internet tensor parallelism.
- **Capital structures:** remain disabled pending legal classification, regulated partners, custody, disclosure, suitability, surveillance and wind-down design.

## Temporary implementation debt

- SQL fixed-window rate limits are correct for current abuse control but are not a high-contention distributed limiter.
- Supported subprocess/container work is cancelled on lease loss or terminal unlink and stale output is blocked. In-process synchronous runners cannot be forcibly interrupted safely; keep them bounded and migrate long-running adapters behind the cancellable sandbox boundary.
- Provider benchmark is self-reported; replace it with signed server-issued benchmark tasks.
- Referee promotion is owner-gated and change-ticketed but not yet two-person approved or HSM-bound.
- Node release builds use a frozen lock and pinned source commits. Development/source installations elsewhere in the repository still need reproducible cross-platform lock evidence before they become a supported public distribution path.
- Legacy `pl_*` key prefixes and pre-Verico imports remain one-release compatibility paths; remove after migration telemetry reaches zero.
- CSP currently permits inline framework scripts/styles; move to nonce/hash policy when the hosting runtime supports it reliably.
