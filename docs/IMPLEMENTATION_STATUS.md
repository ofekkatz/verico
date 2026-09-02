# Protocol implementation status

Status values: **working** means exercised code exists; **fail-closed** means the typed seam exists but cannot issue the claim; **research** means no shipping claim is made.

| Vision feature | Status | Code / shipping requirement |
|---|---|---|
| Native customer/host accounts | Working, pre-production | `lib/auth.ts`, `lib/api.ts`, `auth_sessions`; salted PBKDF2, hashed session tokens, secure cookies, fail-closed hydration, expected-account binding, atomic account switching, cross-tab/BFCache invalidation, and transactional sign-out. Add verified email, recovery, MFA, session inventory, re-authentication, and managed identity before public production |
| Funded demand and immutable manifest | Working in sandbox | `lib/api.ts`, `lib/ledger.ts`, `lib/pomc.ts`; replace sandbox label with processor/buyer signatures only after payment controls |
| One useful execution + PCTR-A | Working for deterministic mock | `worker-agent/.../executor.py`, `proof.py`, `lib/api.ts`; real tensor/operator adapter is P0 and currently throws |
| Commit-before-challenge | Working | Scheduler secret precommitted at job creation; challenge derived only after signed receipt commitment |
| FLOP-weighted sampling and miss bound | Working | Server-pinned positive weights, deterministic draws with replacement, certificate error bound; calibrate real detection floor |
| PCTR-S attested microverifier | Fail-closed | `lib/attestation.ts`; deploy reviewed verifier, composite attestation, secret sketches and replay protection |
| Mode R exact replay/referee | Working for deterministic cohort | Primary/audit comparison and trusted-referee resolution; two-person/HSM referee promotion is P0 |
| Device attribution | Fail-closed | Commodity certs always say `unattributed`; enable only after composite hardware-root evidence |
| Output-quality predicate | Working, narrow | Exact row schema and ID coverage; add workload-specific semantic predicates/canaries |
| Hidden canaries / teacher forcing | Fail-closed research seam | `lib/canaries.ts`; isolate secret selection, precommit, calibrate attacks and false verdicts before enabling |
| Bonds, reputation and exposure | Working in sandbox | Per-node cap, success/failure events, quarantine; real collateral/custody/enforcement is P0 |
| Provider identity/Sybil controls | Partial | Owner-approved, short-lived browser pairing, machine signing key, beneficial-owner hash seam, and probation; regulated identity and collusion graph remain a launch gate |
| AI-developer SDK/CLI | Working, pre-production | Typed task declarations compile to Workload IR; VISTA owns physical planning; the built-in linear runner is network-free; dynamic Python uses the exact pinned opt-in Docker development runtime. PyPI publication and a hardened hostile-code isolation tier remain shipping gates |
| Provider onboarding + agent | Working, release-gated | Public Windows x86-64 release metadata is threshold-signed and rollback-checkpointed; the per-user installer supports browser pairing, local key protection, network-free diagnostics/self-test, lease execution, terminal account unlink, and offline-safe uninstall. Linux pairing/runtime validation remains available for controlled development, but no public Linux artifact is exposed until signed APT repository trust exists. Automatic update/apply remains disabled until transactional rollback is implemented |
| Provider node removal | Working | Owner confirmation immediately disables scheduling, transactionally revokes/requeues active leases, delivers fixed `STOP_AND_UNLINK` outbound control, blocks stale output, and retains an acknowledged audit tombstone |
| Risk/control room | Fail-closed for native accounts | Queue/actions exist, but customer and host accounts receive no risk scopes. Add separately provisioned workforce identity, MFA and approvals before re-enabling operator UI |
| Real batch inference | Fail-closed | Policy requires immutable image/model IDs; worker then requires an approved trace artifact |
| Confidential workloads | Research | Public/non-sensitive only until attested confidential tier and key-release policy ship |
| LoRA verification | Research | Implement fixed-field sketch-state prototype and adversarial evaluation before any claim |
| Wide-area training | Research | No synchronous training claim; test independent jobs/periodic averaging only |
| Payments and payouts | Disabled | `lib/payments.ts` compiles off external value and preserves a reviewed webhook seam; build managed processor/inbox/reconciliation after legal gates |
| Compute financing market | Disabled | `lib/capital.ts`; no offers, orders, custody or returns until legal/regulatory and market controls |

The 813-line source protocol is preserved verbatim in [PROOF_OF_MEANINGFUL_COMPUTE_PROTOCOL.md](PROOF_OF_MEANINGFUL_COMPUTE_PROTOCOL.md). Where the code implements only a subset, the certificate label and this table state that boundary explicitly.
