# Security model

## Enforced controls

- Protected workspace identity for the UI; explicit scopes for customer API keys; owner-only provider/risk mutations.
- Organization predicates on customer objects, certificate reads, risk queues, quarantine, trust changes and case resolution.
- 256-bit-class random API/node/invite tokens, one-time plaintext reveal, digest-only storage, bounded Authorization parsing and revocation.
- Cross-site mutation blocking using Fetch Metadata and `Origin`; no wildcard CORS.
- Exact request schemas, unknown-field rejection, bounded bodies/arrays/strings/integers, safe identifiers and no mass assignment.
- Rate limits on enrollment, keys, reads, claims, heartbeats, commitments and completion.
- Recursive canonical JSON, nonce-bound P-256 signatures, immutable workload/runtime digests, content-addressed input/output and two-phase commit-before-challenge.
- Strict security headers: CSP, HSTS on HTTPS, frame denial, no-sniff, restrictive permissions, same-origin resource policy, and no-store API data.
- Provider worker accepts no remote command or mount path. The local digest allowlist selects the image and model path.
- Container boundary uses no network, read-only root, non-root UID, no-new-privileges, dropped capabilities, bounded PIDs/CPU/memory/files, and narrow read-only inputs/model mounts.
- Verification and settlement fail closed. Unsupported attestation/native/ZK labels cannot be emitted by a fallback path.
- Quarantine revokes active leases, returns tasks to bounded retry, and prevents new claims.
- SDK refuses non-TLS base URLs, disables redirects, verifies TLS and checks downloaded output against the final digest before rename.
- VISTA rejects non-Class-A declarations, requester-selected images, dependency downloads, model remote code, mutable model execution, and execution-time network. CPU-only standard-library requester functions are accepted only through the content-addressed dynamic-task contract and are deserialized inside its pinned Docker sandbox. The fixed child-process runner and plain Docker path are explicitly not presented as production-strength hostile-code isolation.

## Threat register

| Threat | Current control | Residual risk / required control |
|---|---|---|
| Broken object/function authorization | Tenant predicates and owner/scope checks | Automated multi-tenant integration suite and independent BOLA/BFLA assessment |
| Provider fabricates work | Receipt signature, hidden challenge, PCTR-A openings, Mode R, bond/exposure | Real trace adapter, canaries, malicious-worker trial, Sybil/collusion graph and calibrated economics |
| Provider reads data | Explicit public/non-sensitive acknowledgment | Commodity hosts remain hostile; confidential inputs require composite CPU/GPU TEE and policy-gated key release |
| Device spoofing/relay | Commodity certificate says `unattributed` | Fresh vendor-rooted composite attestation bound to job, roots, measured runner and secure CPU↔GPU channel |
| Buyer attacks provider | Public provider path uses fixed allowlisted runners; dynamic buyer code is opt-in and restricted to the pinned, network-disabled Docker development runtime | Disposable VM/microVM, signed image, host hardening, seccomp/LSM review and escape test before dynamic code is offered as a hostile-code production tier |
| Replay/race | Nonce, lease ownership/generation/expiry, conditional updates, unique constraints | Serialized coordinator and adversarial concurrent integration tests at scale |
| Financial double action | Integer double entry, idempotent keys, balanced batches | External event inbox, reconciliation, two-person exceptions and processor dispute drills |
| Supply chain | Pinned JavaScript packages; frozen node lock; threshold-signed release metadata; artifact/SBOM/provenance digests; Authenticode gate; rollback checkpoint | Complete the external signing/KMS/CDN ceremony, clean-VM installer test, signed Linux APT trust path, staged apply/rollback and emergency revocation drills |
| Resource exhaustion | Body/row/output caps, deadlines, rate limits | WAF/bot controls, funded quotas, durable rate limiter and load/abuse testing |
| Browser injection | React escaping, no dangerous HTML, CSP and frame denial | Remove CSP inline allowances once the production framework supports nonces/hashes end to end |

## Attestation boundary

`lib/attestation.ts` intentionally returns an unverified verdict even when endpoint configuration exists. Shipping PCTR-S requires a separately deployed and reviewed verifier that validates the full vendor chain, certificate status, freshness, TCB level, measured CPU verifier, GPU mode, model/runner roots, job nonce, result/trace roots and replay cache. The worker must release encrypted inputs only after this verdict. Software telemetry alone can never upgrade `device: unattributed`.

NVIDIA’s current confidential-container documentation describes remote attestation as proving the CPU/GPU TEE state before secrets are released; Verico’s placeholder follows that trust boundary but does not claim to implement it: <https://docs.nvidia.com/datacenter/cloud-native/confidential-containers/latest/attestation.html>.

## Secure-development gates

The code’s automated gate checks secrets, wildcard CORS, dangerous React HTML, Python shell execution, dynamic eval/exec, mutable production image references, production dependency advisories, TypeScript, lint, build, migration invariants and proof tests. This is aligned to the risk themes in the OWASP API Security Top 10 and NIST SSDF, not a certification:

- <https://owasp.org/API-Security/editions/2023/en/0x11-t10/>
- <https://csrc.nist.gov/pubs/sp/800/218/final>
- <https://csrc.nist.gov/pubs/sp/800/218/a/final>

See [Pen-test report](PENTEST_REPORT.md) for executed scope, fixed findings and remaining independent-test requirements.
