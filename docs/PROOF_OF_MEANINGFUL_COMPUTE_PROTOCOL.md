# Proof of Meaningful Compute for a Heterogeneous GPU Marketplace

**Protocol proposal v0.2 — August 18, 2026**

## Executive result

A rigorous protocol is possible, but only after separating three claims that are often conflated:

1. **Demand:** a real buyer authorized and funded a specific job.
2. **Execution correctness:** the returned artifact is the result of the declared computation.
3. **Device attribution:** a particular GPU or compute unit performed that computation.

No software-only transcript can prove claim 3: a provider can relay the same messages from another machine. Device attribution requires a trusted hardware root, such as a measured CPU/GPU trusted execution environment (TEE), or trusted physical metering. Likewise, no mathematical proof can establish that a computation is socially valuable. The defensible marketplace definition of “meaningful” is that a buyer committed non-refundable funds for a precisely specified result. If the certificate also claims the demand was independent, buyer/provider beneficial-owner separation must be verified.

The recommended system is therefore a **Proof of Meaningful Compute certificate**, not one opaque proof:

\[
\Pi_J=(\text{demand evidence},\ \text{execution evidence},\ \text{optional device evidence}).
\]

It exposes an assurance vector rather than a single misleading boolean:

~~~text
demand: funded | invalid
execution: native-exact | attested-sketch-exact | fp-sketch-bounded | refereed-exact | trace-economic | zk-exact | unverified
device: attested | unattributed
quality: predicate-passed | not-claimed
~~~

For this startup, the recommended deployment is:

- **MVP, pinned 7–14B batch inference:** one GPU execution plus an attested CPU microverifier where supported. The microverifier checks static linear layers with secret Freivalds sketches and evaluates or verifies non-linear operations. Commodity nodes without a usable TEE use FLOP-weighted committed-trace audits and output-quality checks. Full duplication becomes a calibration and escalation path, not the default paid path.
- **LoRA fine-tuning:** a one-worker sketch-state construction is viable in exact fixed-field semantics because the base weights are static and the trainable state is low rank. The enclave can keep two-sided secret projections of the base weights and check the small adapter and optimizer state directly.
- **Arbitrary BF16/full training:** no comparably cheap exact one-worker protocol is presently production-ready. Use a specialized proof system, trusted measured execution, or the two-provider Verde path for the strongest tier; use committed checkpoint/trace audits for the economic tier.
- **Device-specific claims:** only for hardware supporting composite CPU/GPU attestation; do not claim device proof for ordinary consumer GPUs.

The design deliberately does **not** use Proof-of-Learning-style “large checkpoint change” heuristics. Published attacks show those techniques can be forged, and their security would require unresolved assumptions about deep-learning optimization ([Jia et al., 2021](https://arxiv.org/abs/2103.05633); [Fang et al., 2023](https://arxiv.org/abs/2208.03567)).

**Prior-art reality check:** the core “two providers + deterministic execution + operator-level dispute” mechanism is not novel; Verde published it in 2025, and Gensyn later described partial checkpoint re-execution in production. The startup-specific contribution here is the composition of funded-demand evidence, workload-specific native verifiers, quantified sampling, explicit collateral bounds, assurance labels, and optional hardware attribution. Do not make a patent or investor claim that generic refereed ML verification was invented here.

---

## 1. What the protocol proves

### 1.1 Market meaningfulness

Let a job manifest be \(M\), a buyer be \(B\), a price be \(p\), and an escrow record be \(e\). Define

\[
\operatorname{Demanded}(M,B,p,e)=1
\]

iff all of the following hold:

1. \(B\) signed a domain-separated hash of \(M,p,e\), and the deadline;
2. escrow \(e\) was funded before assignment with at least \(p\) in non-revocable funds;
3. the funds cannot be reclaimed unilaterally after a conforming result is delivered; and
4. the manifest includes a machine-checkable delivery predicate.

An optional fifth predicate, required for an “independent demand” label, verifies that buyer and provider do not share a beneficial owner.

This proves **economic demand**, not moral or scientific value. If the marketplace later subsidizes jobs, buyer/provider collusion can manufacture demand. Subsidized rewards therefore require beneficial-owner separation, buyer co-payment, or a rule that the subsidy is never larger than the buyer's irreversible contribution.

### 1.2 Execution correctness

The manifest \(M\) defines either:

- a deterministic function \(F_M(x)=y\); or
- a relation \(R_M(x,y)=1\) describing acceptable outputs.

For strong verification, deterministic semantics are preferable. Randomness is made deterministic by deriving every random value from a pinned pseudorandom generator and a job seed. Approximate equality is not a safe default: a malicious provider can deliberately sit at the edge of a tolerance. Any tolerance must be part of \(R_M\), justified per operator, and tested adversarially.

### 1.3 Freshness and physical attribution

A unique job nonce prevents replay of an old **receipt**, but it does not prove that a provider recomputed a deterministic output. A correct output may have been cached, purchased, stolen, or computed on another device. This is usually acceptable if the marketplace sells verified results rather than GPU-seconds.

If the product promise is instead “this enrolled H100 performed this job,” the receipt must be signed inside a measured environment whose attestation is bound to the job nonce, manifest hash, output root, and trace root. NVIDIA's current attestation stack verifies genuine hardware and authentic firmware and supports Hopper H100 or later confidential-computing GPUs; the workload still needs a measured CPU-side runner and a protected CPU–GPU channel ([NVIDIA Attestation](https://docs.nvidia.com/attestation/index.html); [Hopper attestation example](https://docs.nvidia.com/attestation/quick-start-guide/latest/attestation-examples/hopper_single_gpu.html)).

---

## 2. Actors and assumptions

### Actors

- **Buyer \(B\):** funds and signs the task.
- **Scheduler \(S\):** assigns providers, holds leases, and applies the audit policy.
- **Provider \(P\):** executes the job and posts a receipt.
- **Verifier \(V\):** re-executes selected work or checks a native proof.
- **Referee \(R\):** resolves disagreements by executing the first disputed operator.

The MVP may let the startup operate \(S\) and \(R\). Later versions can distribute those roles.

### Cryptographic assumptions

1. \(H\) is collision resistant.
2. Signatures are existentially unforgeable under chosen-message attack.
3. The randomness beacon or scheduler challenge seed is unpredictable until after the provider commits.
4. Merkle encodings are canonical and domain separated.
5. When a hardware claim is made, the attestation vendor root and measured runner are trusted.

### Execution assumptions

1. The manifest fixes the full numerical semantics of the program.
2. An honest provider and honest referee produce bitwise-identical operator results.
3. In refereed-exact mode, at least one independently selected provider is honest.
4. The reference implementation and manifest compiler are correct. The protocol proves faithful execution of a program; it does not prove that the program itself is bug-free.

---

## 3. Canonical job manifest

Every verification failure that can be blamed on “environment differences” is a missing field in the manifest. At minimum, \(M\) must contain:

- model architecture and content hash;
- model-weight Merkle root;
- input/dataset Merkle root and canonical ordering;
- base checkpoint and optimizer-state roots;
- container image digest and runner version;
- operator graph or deterministic VM program;
- exact dtypes, shapes, byte order, padding, and serialization;
- numerical semantics, including rounding, overflow, NaN, and subnormal behavior;
- PRNG algorithm, seed derivation, dropout, sampler, and data-shuffle rules;
- optimizer, scheduler, hyperparameters, gradient accumulation, and step count;
- hardware cohort or reproducible operator implementation;
- distributed topology and collective-reduction order, if applicable;
- output schema, delivery predicate, and quality tests;
- checkpoint partition and declared compute weight of each interval;
- audit mode, audit parameters, bond, and dispute timeout.

A tensor commitment must include metadata, not merely raw bytes:

\[
h_T=H(\texttt{"tensor-v1"}\parallel\text{dtype}\parallel\text{shape}\parallel
\text{endianness}\parallel\text{length}\parallel\text{bytes}).
\]

This prevents shape confusion, concatenation ambiguity, alternate encodings, and cross-protocol replay.

---

## 4. The certificate protocol

### Step 1 — Funded demand

The buyer creates

\[
D=\operatorname{Sig}_B(\texttt{"pomc-demand-v1"}\parallel H(M)\parallel p\parallel e\parallel t_{\max}).
\]

The scheduler verifies the signature and funded escrow before any provider is assigned.

### Step 2 — Assignment and anti-replay binding

The scheduler issues an assignment containing a unique job identifier \(J\), lease, deadline, provider identity, and nonce \(\nu\). The provider signs acceptance.

Audit randomness must not be known at this point. In a centralized MVP, a server-side CSPRNG is sufficient if the scheduler is trusted. A publicly auditable version can combine:

1. a scheduler secret committed before assignment;
2. a public randomness beacon value produced after the receipt deadline; and
3. the provider receipt hash.

For example,

\[
\rho=H(q\parallel b_{t+1}\parallel H(C_P)),
\]

where \(H(q)\) was published before assignment and \(q\) is revealed after \(C_P\).

The platform accepts only the provider's first canonical receipt for the assignment, and the public beacon is produced after the receipt deadline. This prevents the provider from grinding many receipt encodings to choose a favorable audit sample. If the scheduler withholds \(q\), policy defaults to full audit or provider-favorable settlement rather than silently skipping verification.

### Step 3 — Execution and trace commitment

Write a deterministic job as a sequence of \(m\) macro-transitions:

\[
s_i=F_{M,i}(s_{i-1}),\qquad i=1,\ldots,m.
\]

Intervals should have approximately equal declared verification or compute weight. A state includes all values needed to resume exactly: parameters, optimizer state, PRNG state, data cursor, sampler/environment state, and distributed-state metadata.

At each retained boundary, the provider stores the canonical state and records

\[
\ell_i=H(\texttt{"state-v1"}\parallel J\parallel i\parallel H(s_i)).
\]

The leaves are committed in a Merkle tree with root \(R_{\text{trace}}\). The result is committed as \(R_y\). The provider submits before the deadline:

\[
C_P=\operatorname{Sig}_P(\texttt{"pomc-receipt-v1"}\parallel J\parallel H(M)
\parallel\nu\parallel R_y\parallel R_{\text{trace}}\parallel t).
\]

Providers must commit before receiving another provider's result. Results are revealed only after all commitments or deadlines, preventing copy-after-observe attacks.

### Step 4 — Select a verification mode

The certificate records one of the following modes.

#### Mode N: native exact verifier

A workload adapter checks \(R_M(x,y)\) more cheaply than reproducing the original job. Examples include teacher-forced checking of autoregressive output, exact metric recomputation, Freivalds checks for finite-field matrix multiplication, or a task-specific proof.

#### Mode S: single-worker attested tensor sketches

One provider GPU performs the useful computation once. A small measured CPU enclave on the same host keeps verifier challenges secret from the provider OS and GPU. It checks dominant tensor products with random linear sketches and handles cheap non-linear/state transitions itself. The enclave signs a nonce-bound receipt only after all checks pass. Exact fixed-field semantics receive the label `attested-sketch-exact`; floating-point checks with a declared error floor receive `fp-sketch-bounded`, never `exact`.

This mode inherits Slalom's trusted-verifier/Freivalds structure, extended below to transformer attention, low-rank adapter state, replay binding, and marketplace settlement. It attests the CPU verifier, not the physical GPU. A GPU-specific label still requires GPU attestation.

#### Mode R: refereed exact execution

At least two independently selected providers execute the same deterministic manifest. If their result and terminal-state roots match, accept. If not, run a dispute:

1. locate the first mismatching checkpoint interval;
2. recursively refine it to one training/inference step;
3. compare the committed operator DAGs for that step;
4. locate the first operator with the same committed inputs but different outputs; and
5. have the referee execute that operator and eliminate the invalid claimant.

This adapts refereed delegation and the Verde two-level dispute protocol to the marketplace. Verde supports inference, fine-tuning, and training, with a correctness guarantee when at least one provider is honest; its RepOps library supplies bitwise-reproducible operators ([Verde paper](https://arxiv.org/html/2502.19405v1)). Gensyn reported a production deployment and also described random checkpoint-interval re-execution as a lower-cost extension ([Verde in production](https://blog.gensyn.ai/verde-verification-system-in-production/)).

#### Mode A: sampled economic audit

After \(C_P\) is fixed, derive \(k\) distinct interval indices from \(\rho\). For every selected interval \(i\), the provider opens the Merkle commitments and supplies \(s_{i-1}\) and \(s_i\). The verifier checks the openings and recomputes \(F_{M,i}(s_{i-1})\). Any mismatch, malformed opening, or timeout fails the audit.

This mode is cheap and useful against wholesale skipping. It is not an exact proof against a one-step backdoor or targeted corruption. Its precise guarantee is given in Theorem 2.

#### Mode Z: cryptographic proof

Verify a SNARK/STARK or specialized proof for the declared relation. This can give succinct exact verification without an honest replica but is not yet economical for most production-scale LLM training. For reference, one 2024 zk proof-of-training system reported about 15 minutes of prover time per VGG-11 training iteration with 10 million parameters, a 1.63 MB proof, and 130 ms verification ([Abbaszadeh et al., 2024](https://eprint.iacr.org/2024/162)). zkDL reports much faster specialized proofs for a 10-million-parameter, eight-layer network, illustrating rapid progress but not yet a drop-in proof for arbitrary modern LLM stacks ([zkDL](https://eprint.iacr.org/2023/1174)).

### Step 5 — Optional device attestation

For supported confidential-computing hardware, collect a fresh composite CPU/GPU attestation using \(\nu\). Release the per-job signing key only to a measured runner. That runner signs \(H(M),R_y,R_{\text{trace}},J,\nu\) after completing the job. A boot-time GPU quote alone is insufficient: it authenticates the platform, not the application-level result.

### Step 6 — Settlement

Payout remains provisional through the challenge window. The platform retains a provider bond or rolling reserve, caps unsettled exposure, and records the verification evidence. The final certificate contains:

- buyer demand signature and escrow reference;
- manifest and assignment hashes;
- provider receipt and result root;
- challenge derivation and audit openings;
- replica commitments and dispute transcript, if any;
- attestation evidence, if claimed;
- assurance vector and quantitative error bound; and
- final settlement status.

The public verification algorithm checks every signature and domain separator, escrow finality, canonical manifest encoding, assignment lease, receipt uniqueness, challenge derivation, proof/audit verdict, assurance-mode prerequisites, and optional attestation freshness. It must reject a certificate that labels sampled evidence as exact or device-unattributed evidence as attested.

---

## 5. Formal guarantees

### Proposition 0 — Funded-demand authenticity

Assume buyer signatures are unforgeable and the escrow ledger reports final funding correctly. If the public verifier accepts the demand portion of a certificate, then the identified buyer authorized the identified manifest and the declared funds were escrowed before assignment, except with negligible signature-forgery probability.

#### Proof

The verifier accepts only if the domain-separated buyer signature verifies over the exact manifest hash, price, escrow reference, and deadline, and the referenced ledger record was final before assignment. A false claim therefore requires either forging that signature or violating the assumed ledger semantics. ∎

### Theorem 1 — Refereed exact-result soundness

Let \(F_M\) be deterministic. Assume collision-resistant commitments, canonical serialization, a correct referee, and \(r\ge2\) providers that commit before seeing one another's outputs. If at least one provider is honest, Mode R accepts \(y=F_M(x)\), except with negligible cryptographic probability.

#### Proof

Let the honest provider's output be \(y^*=F_M(x)\).

- If every provider commits to the same result root, that common root equals the honest provider's root and therefore commits to \(y^*\), except if commitment binding is broken.
- Otherwise, choose two disagreeing claims. Because both executions begin at the same committed initial state and \(F_M\) is deterministic, there is a first transition where their states differ. The checkpoint commitments locate an interval containing that transition. Refinement over the operator DAG locates a first operator whose committed inputs agree but whose outputs differ. A deterministic operator has only one valid output, so the correct referee eliminates an invalid claim and never eliminates the honest claim.
- Repeating this process leaves the honest claim as the winner.

The only remaining failure events are a hash collision, signature forgery, serialization ambiguity, or referee error, all excluded by assumption or negligible. ∎

#### Corollary 1.1 — Random provider selection

If each of \(r\) providers is sampled independently from a population in which the adversary controls fraction \(\beta\), the probability that the one-honest assumption fails is at most

\[
\Pr[\text{all malicious}]=\beta^r.
\]

This bound is invalid when identities are Sybils, providers share a failure domain, or selections are correlated. Production selection should therefore be by bonded identity and beneficial owner, with data-center, network, software-build, and ownership diversity constraints.

### Theorem 2 — Sampled-audit soundness

Suppose a committed execution contains \(m\) equal-weight intervals, of which \(b\) do not satisfy the declared transition relation. If \(k\) distinct intervals are sampled uniformly without replacement after the trace commitment, an invalid execution passes every audit with probability

\[
\Pr[\text{miss}]
=\frac{\binom{m-b}{k}}{\binom{m}{k}}
\le \left(1-\frac{b}{m}\right)^k
\le e^{-kb/m},
\]

plus negligible commitment error.

#### Proof

There are \(\binom{m}{k}\) possible samples. Exactly \(\binom{m-b}{k}\) contain only valid intervals. The first inequality bounds sampling without replacement by independent draws; the second uses \(1-x\le e^{-x}\). Binding commitments prevent the provider from changing a sampled boundary after learning the challenge. ∎

For a bad-work fraction \(\delta=b/m\), achieving miss probability at most \(\varepsilon\) requires

\[
k\ge \frac{\ln(1/\varepsilon)}{\delta}.
\]

Examples using the conservative bound:

| Invalid interval fraction \(\delta\) | Samples for \(\varepsilon\le1\%\) | Samples for \(\varepsilon\le0.1\%\) |
|---:|---:|---:|
| 50% | 10 | 14 |
| 10% | 47 | 70 |
| 1% | 461 | 691 |

The table exposes the central limitation: if one malicious update can backdoor a 10,000-step training run, sampling 100 steps misses it about 99% of the time. Mode A therefore proves a bound on the **volume of invalid work**, not exact final-model integrity. Use Mode R, Mode Z, or an adequately trusted TEE for jobs where a single altered step is material.

If intervals cannot be made equal-cost, sample interval \(i\) with probability proportional to a manifest-pinned, verifier-checked weight \(w_i\). With independent draws, the same bound becomes \((1-\delta_w)^k\), where \(\delta_w\) is the fraction of total declared weight belonging to invalid intervals. Provider-selected, unaudited weights are unsafe because the provider could underweight expensive work.

### Theorem 3 — Rational-cheating deterrence

Let:

- \(p\) be the job payout;
- \(c\) be honest execution cost;
- \(c_f\le c\) be cheating cost;
- \(a\) be the probability the cheating attempt receives a decisive audit; and
- \(B\) be the bond slashed on detection, with the payout also forfeited.

Honest expected utility is

\[
U_H=p-c.
\]

Cheating expected utility is

\[
U_C=(1-a)p-aB-c_f.
\]

Honesty weakly dominates cheating iff

\[
a(p+B)\ge c-c_f,
\]

or equivalently

\[
B\ge \frac{c-c_f}{a}-p.
\]

#### Proof

Set \(U_H\ge U_C\) and rearrange. The same inequality results over repeated cheating attempts until the first audit because the stopping time is geometric with mean \(1/a\). ∎

In the worst case \(c_f=0\). If payout is \(p=1.2c\):

| Decisive audit probability \(a\) | Minimum bond as a multiple of \(c\) |
|---:|---:|
| 20% | \(3.8c\) |
| 10% | \(8.8c\) |
| 5% | \(18.8c\) |

This is why a 5–10% duplicate rate is not self-securing. It requires a large rolling reserve, delayed settlement, or valuable non-replaceable identity. Reputation value may be added to the penalty only when Sybil re-entry is genuinely costly. Also cap each provider's simultaneously unsettled exposure; otherwise a provider can cheat across many parallel jobs and exit before the first audit resolves.

Here \(a\) is the **decisive detection probability**, not merely the fraction of jobs marked for audit. If jobs are selected for audit with probability \(q\), the chosen audit catches the contemplated deviation with probability \(d\), and the auditor is independent and available with probability \(h\), then conservatively use \(a=qdh\).

### Lemma 4 — Exact autoregressive output verification

Let an autoregressive model produce logits

\[
z_t=f_M(x\parallel y_{<t})
\]

and let a deterministic decoder produce

\[
y_t=D(z_t,s,t)
\]

for pinned seed \(s\). A causal teacher-forced forward evaluation on \(x\parallel y_{<T}\) computes every \(z_t\) in one parallel pass. Checking \(y_t=D(z_t,s,t)\) for every \(t\) accepts exactly the canonical generated sequence, assuming exact shared numerical semantics.

#### Proof

At \(t=1\), the causal model's logit depends only on \(x\), so the check establishes the canonical first token. Inductively, if \(y_{<t}\) is canonical, the causal logit at position \(t\) is exactly the one used by canonical generation, and the decoder check establishes the canonical \(y_t\). Therefore all tokens are canonical. ∎

This can make a pinned batch-inference verifier much cheaper in wall-clock time than independently autoregressively generating every completion, especially when verification is batched. Gensyn describes the same single-pass causal-checking idea as an extension to Verde. The lemma is about the canonical model semantics, not an automatic identity between two floating-point implementations: a full-sequence kernel and stepwise KV-cache decoding may round differently. The manifest must make their outputs reproducible under one reference semantics, or the verifier must use the same stepwise kernels. It must also be benchmarked for the startup's exact model, sequence lengths, and hardware; it is not automatically cheaper in every FLOP or memory regime.

### Theorem 5 — Software-only device-attribution impossibility

No protocol whose verifier observes only network messages and application outputs can distinguish with certainty between:

- world \(W_0\), where provider \(P\) runs the job on claimed device \(G\); and
- world \(W_1\), where \(P\) forwards the job to another device \(G'\) and relays the identical messages.

#### Proof

Construct \(W_1\) to execute the same deterministic program and relay every message generated in \(W_0\). The verifier's transcript distributions are identical, so any decision rule has identical outputs in both worlds. Therefore physical-device attribution requires an observation unavailable in the software transcript: a hardware-protected secret, trusted measurement, or physical side channel. ∎

This impossibility is not a defect in the marketplace. It is a reason to sell **verified useful results** by default and reserve “verified device time” for an attested premium tier.

---

## 6. Workload-specific verification adapters

| Workload | Canonical relation | Practical verification | Strongest realistic claim now |
|---|---|---|---|
| Pinned LLM batch inference | Model, prompt, sampler, seed → token sequence | Attested secret tensor sketches; teacher-forced checking; committed trace audits | Sketch-exact for fixed-field execution; FP-bounded or trace-economic otherwise |
| Embeddings | Model and input → vector bytes | Exact recomputation in pinned cohort; sampled batches | Exact per checked item |
| Evaluations | Model outputs + dataset → metric | Recompute metric; duplicate selected examples | Exact metric, conditional on committed model outputs |
| Synthetic data | Seeded generator → samples | Independent sample units; deterministic replay; quality filter | Exact execution when seeded; quality remains separate |
| RL rollouts | Policy + environment snapshot + seed → trajectory | Replay deterministic episodes; sample or duplicate episodes | Exact only for fully captured environments |
| Hyperparameter search | Trial manifest → checkpoint + metric | Verify chosen winner and random losing trials | Exact for verified trials; economic coverage of the search |
| LoRA/SFT fine-tuning | Base root + data + deterministic optimizer → adapter/checkpoint | Attested two-sided base-weight sketches + direct adapter checks; checkpoint audits | Sketch-exact in fixed-field profile; refereed exact or trace-economic otherwise |
| Full training | Initial state + data + optimizer → final state | Deterministic collectives, full replica + dispute, or future ZK | Expensive refereed exact; otherwise economic |
| Arbitrary container | Declared program → artifact | Deterministic VM/operator adapter or TEE | No universal strong claim without an adapter |

Stochasticity is not itself a blocker. Uncaptured stochasticity is. Pin the PRNG, data order, environment, sampler, and every external input. A program that reads live APIs, clocks, sensors, or mutable web content cannot be exactly replayed unless those inputs are captured and committed.

---

## 7. Recommended MVP protocol

The startup's current MVP constraint—one pinned 7–14B model, public/non-sensitive inputs, constrained signed runner, and no arbitrary customer code—is ideal for a rigorous first version.

### 7.1 Execution profile

1. Pin one model-weight digest, tokenizer, runtime image, decoding algorithm, and PRNG.
2. Start with greedy decoding or a fully specified seeded sampler.
3. Restrict each verification cohort to numerical semantics that reproduce exactly. Initially this may mean the same GPU architecture and software stack; later evaluate RepOps or Hawkeye-style reproduction.
4. Make prompt batches the independently auditable units.
5. Require token IDs, finish reason, seed, and output Merkle root in every receipt.

### 7.2 Verification profile

For every job:

- verify manifest, signatures, lease, output structure, token counts, and content hashes;
- for TEE-capable hosts, establish an attested channel to the measured sketch verifier and require its nonce-bound receipt;
- for other hosts, require per-tile trace commitments before deriving a FLOP-weighted audit challenge;
- apply teacher-forced verification to all outputs if benchmarks make it economical, otherwise to an unpredictable sample; and
- intermix private, distribution-matched canary prompts as health and Byzantine-sabotage checks.

The earlier proposal's 20%/5–10%/50–100% full-duplicate rates are fallback operating points, not the preferred steady state. After the one-worker verifier is validated, routine duplication can be zero for `attested-sketch-exact` jobs. Retain duplicates for launch calibration, implementation-regression tests, challenge escalation, and nodes that cannot satisfy either the attested or committed-trace profile. Canaries should not be counted in a formal soundness bound unless their indistinguishability from real work is experimentally supported.

### 7.3 Settlement profile

- Keep payout provisional until duplicate/teacher-forced checks finish.
- Maintain a bond or rolling reserve sized to the provider's maximum unsettled exposure.
- Limit concurrent jobs as a function of bond and reputation.
- On mismatch, run the pinned reference result or operator dispute; do not majority-vote.
- Treat reproducible honest faults separately from deliberate fraud in policy, while still withholding payment for an invalid artifact.

### 7.4 What to call the MVP claim

Use language such as:

> “This receipt proves that a funded buyer requested the pinned job and records the verification evidence supporting the returned result. Checked outputs are exact under the pinned execution semantics; unchecked outputs are economically secured at the disclosed audit rate and bond.”

Do not say:

> “Cryptography proves this exact consumer GPU spent N FLOPs.”

That claim is false without attested metering.

---

## 8. Fine-tuning and training extension

### 8.1 Low-cost economic tier

1. Partition training into \(m\) approximately equal-cost intervals.
2. Store exact resumable states at every boundary during the challenge window.
3. Commit all state roots before audit randomness is known.
4. Sample \(k\) intervals after the final commitment.
5. Have an independently selected verifier replay them.
6. Publish the quantitative miss bound from Theorem 2 in the certificate.

Checkpoint storage can be reduced with hierarchical checkpointing: retain coarse checkpoints during the original run, then re-execute only the disputed interval with finer checkpoints. Verde reports that \(N=20\) checkpoints per level requires under 6% re-execution during a dispute, while larger \(N\) trades more storage for less re-execution.

### 8.2 High-value exact tier

For exact fixed-field LoRA, use the single-worker sketch-state construction in Section 12. For arbitrary BF16 training that is not covered by that construction, run two full executions using a reproducible operator stack, use an adequate specialized proof system, or require trusted measured execution. If the two-provider path is used and roots differ, apply the checkpoint/operator dispute. Never substitute a statistical “loss looks plausible” test for execution proof.

### 8.3 Numerical reproducibility options

- **Pinned cohort:** same GPU architecture, libraries, kernels, topology, and reduction order. Easiest initial route.
- **RepOps:** deterministic cross-hardware operators. The Verde evaluation reported material overhead: on A100, about +58% inference and +67% training for Llama-1B; for Llama-8B, about +98% inference and +126% LoRA fine-tuning, before counting the second full provider.
- **Optimistic rounding logs:** higher-precision execution plus recorded rounding decisions can reproduce training across GPU types, demonstrated for ResNet-50 and GPT-2, but introduces extra logging and assumptions ([Srivastava, Arora, and Boneh, 2024](https://proceedings.neurips.cc/paper_files/paper/2024/file/ad885a9caafff30ee9cafdf0ee42fda2-Paper-Conference.pdf)).
- **Hawkeye:** a 2026 MLSys system reports bit-exact CPU reproduction of NVIDIA Tensor Core matrix multiplication on Ampere, Hopper, and Lovelace for FP16, BF16, and FP8, without changing the original kernels. It is promising for auditing, but its published core result is matrix multiplication rather than an already complete arbitrary training runtime ([Hawkeye](https://arxiv.org/html/2603.20421v2)).

Multi-GPU training remains harder because collective communication and reduction order become part of the numerical semantics. Until the stack supports deterministic collectives, constrain exact jobs to a pinned topology or label them sampled/attested rather than exact.

---

## 9. Adversarial edge-case review

| Attack or edge case | Does the protocol stop it? | Required treatment |
|---|---|---|
| Provider returns random/fabricated outputs | Yes in exact Mode S; probabilistically in Modes A/PCTR-A | Secret sketches or committed trace + weighted audit |
| Provider skips most training steps | High detection with a few interval samples | Theorem 2; weight intervals by cost |
| Provider changes one step to insert a backdoor | Yes in exact Mode S; usually not with sparse sampling | Mode S/R/Z or trusted measured execution |
| Two providers collude on one wrong output | No if both are the only replicas | Independent bonded selection; more replicas; trusted/reference audit |
| Sybil nodes manufacture “independent” agreement | No | Beneficial-owner identity, bond, hardware enrollment, failure-domain diversity |
| Auditor copies the primary result | Commit-before-reveal reduces it | Separate encrypted assignments, deadlines, nonces, and slashing for non-opening |
| Provider replays an old receipt | Yes | Job nonce, lease, manifest hash, timestamp, signature |
| Provider reuses a correct cached output | Receipt is fresh, computation origin is not proven | Accept result-based billing, or make the checked relation depend on unpredictable post-assignment data |
| Provider outsources to a different GPU | Impossible to exclude software-only | Optional composite CPU/GPU attestation |
| Provider uses a faster algorithm | It may pass | This is desirable if the declared relation is satisfied; bill per verified result |
| Hardware differences create honest mismatches | Not by ordinary hashes | Same cohort, deterministic operators, rounding logs, or exact simulator |
| Both honest replicas share the same software bug | No | Audited reference implementation, N-version tests, canaries, formal adapter review |
| Provider exploits floating-point tolerance | Potentially | Prefer bitwise semantics or fixed-point; specify and adversarially test tolerances |
| Provider commits hashes without storing states | Audit opening fails | Time-bounded opening and slashing; require availability proofs/checkpoint upload |
| Scheduler chooses audits after seeing identities/results | Can bias enforcement | Precommit randomness and combine with a later public beacon |
| Provider learns audit sample before committing | Breaks sampling theorem | Derive challenges only after receipt commitment |
| Host learns a secret-sketch pass/fail oracle | Can recover information across adaptive attempts | Failure-oblivious traffic, one final verdict, challenge rotation after failure, rate limits |
| Secret vector or precomputed \(Wr\) leaks from enclave | Breaks Mode S soundness | Keep both enclave-only; harden side channels; rotate challenge epoch |
| Host rolls back enclave challenge state | Reuses exhausted secrets and receipt keys | Monotonic counter or scheduler-enforced epoch/nonce uniqueness |
| GPU uses weights different from manifest | Caught only if verifier projection is rooted in canonical weights | Hash weights inside measured setup; bind projection epoch to model root |
| Exact fixed-field profile overflows or aliases modulo \(p\) | Can create deterministic false equality | Manifest compiler proves range bounds or defines intentional modular semantics |
| Commodity trace hashes overwhelm memory/bandwidth | Security may be sound but uneconomic | Tile, stream, and benchmark commitments; reject the mode if overhead approaches replication |
| Compute-weighted audit misses a cheap high-impact corruption | Yes; its theorem covers saved compute, not Byzantine integrity | Pair with output predicates, teacher forcing, canaries, identity cost, and bond |
| Provider aborts after seeing an unfavorable challenge | Enables audit grinding if free | Accept one root only; failed opening/abort forfeits payment and is rate-limited |
| Hidden canaries become recognizable | Yes, they become weak | Rotate, distribution-match, and never use them as the sole formal proof |
| Fake GPU telemetry/timestamps | Not prevented | Scheduling signal only; attested metering for billing claims |
| Mutable external APIs or environments | Not exactly replayable | Snapshot and commit every external input or downgrade the assurance level |
| Data poisoning already present in buyer dataset | Faithfully reproduced | Execution proof does not establish data quality; use separate dataset governance |
| Model hallucinates | Faithfully reproduced | Proof establishes model provenance, not factual truth or output quality |
| Hashes leak equality or artifact size | Yes, potentially | Salt private commitments; encrypt states; use ZK/TEE for stronger privacy |
| Provider withholds openings to cause delay | Correctness preserved, liveness harmed | Lease timeout, reassign, slash only under a clear availability policy |
| Many simultaneous frauds before one audit completes | Economic loss can exceed bond | Cap unsettled exposure and delay settlement |

---

## 10. Why several tempting alternatives are insufficient

### “Just hash the output”

A hash proves only that a provider committed to bytes. It says nothing about how they were produced.

### “Use GPU utilization telemetry”

Software telemetry can be forged by the host and does not bind utilization to the buyer's job. It is useful for scheduling, not proof.

### “Check that loss went down”

A plausible loss curve does not prove the specified data, optimizer, number of steps, or absence of a targeted modification.

### “Store checkpoints and replay the largest updates”

This is the Proof-of-Learning family. Subsequent work constructed cheap spoofing strategies and showed that robust security reduces to unresolved questions about optimization. Checkpoints are safe here only as binding states in an exact transition dispute, not as heuristic evidence that “learning occurred.”

### “Use majority vote”

A majority can be Sybil-controlled. Refereed delegation is strictly better under the one-honest assumption because a correct referee can identify the valid transition without assuming an honest majority.

### “Use a universal ZK proof immediately”

This gives excellent cryptographic semantics, but present proof-generation cost, memory, floating-point arithmetization, and unsupported dynamic behavior make it unsuitable as the only MVP path. Keep a proof-adapter interface so ZK systems can replace economic audits workload by workload.

### “Use proof-of-useful-work matrix multiplication”

Komargodski and Weinstein's 2025 construction is important but solves a different problem: reusing arbitrary matrix multiplication to secure Nakamoto consensus with \(1+o(1)\) overhead. Its optimal hardness rests on a new algorithmic conjecture about transcript unpredictability ([Proofs of Useful Work from Arbitrary Matrix Multiplication](https://arxiv.org/html/2504.09971v4)). A marketplace needs result correctness, demand authenticity, settlement, and possibly device attribution—not a mining lottery. The ideas may later help build nonce-bound matrix-multiplication receipts, but they should not be presented as a complete marketplace proof today.

---

## 11. Research path with potential technical moat

1. **Prototype the attested sketch microverifier** for one quantized 7–14B model. Measure GPU slowdown, enclave CPU time, PCIe traffic, challenge preprocessing, and receipt throughput separately.
2. **Benchmark teacher-forced verification** across prompt/output lengths and batch sizes. Measure verified tokens per dollar, not only raw latency.
3. **Implement FLOP-weighted tile commitments** for nodes without a TEE and validate Theorem 8 empirically with skip, random-output, stale-trace, and selective-corruption adversaries.
4. **Build a canonical manifest compiler** that rejects unspecified randomness, floating-point behavior, external inputs, overflow bounds, or serialization.
5. **Prototype two-sided LoRA sketch state** with a pinned low-rank optimizer; compare its overhead with full duplicate execution and zkLoRA-style proving.
6. **Retain commit-before-reveal duplication as a calibration oracle and escalation mechanism**, not the routine verifier.
7. **Evaluate Hawkeye-style operator reproduction** as an alternative to slowing providers with deterministic kernels.
8. **Offer composite CPU/GPU-attested nodes as a premium device-attributed tier**, while ordinary CPU-TEE sketch nodes remain result-correct but GPU-unattributed.
9. **Maintain a ZK/sumcheck adapter boundary** so specialized proofs can be adopted once their prover cost is competitive for a workload.

A tempting research construction is to add job-specific low-rank masks to integer matrix multiplications and verify the masked product with Freivalds. This gives rigorous correctness and binds the product to fresh randomness. However, if the unmasked product is already known, the masked result can be derived using only low-rank corrections. It therefore does not by itself prove fresh full-cost work. Transcript-unpredictability schemes attempt to close that gap, but current security is conjectural. This is a useful R&D direction, not an MVP security claim.

---

## 12. Single-worker Proof-Carrying Tensor Receipt

The two-provider construction is not the only rigorous option. A better default for the pinned-model marketplace is **one useful execution plus a much cheaper verifier**. There is still no free solution for arbitrary programs: an exact one-worker scheme must obtain soundness from at least one of (a) a secret trusted verifier, (b) a cryptographic proof system, or (c) restrictive algebraic structure. Without one of those, the honest claim is statistical/economic rather than exact.

This section specifies two one-worker modes:

1. **PCTR-S:** an attested, secret-sketch verifier co-located with the GPU. This can be exact for a canonical integer/fixed-field tensor program.
2. **PCTR-A:** a no-TEE, FLOP-weighted committed-trace audit. This bounds profitable compute skipping but is not an exact result proof.

Neither mode requires a second provider to execute the full job.

**Novelty boundary.** Secret Freivalds checks beside an untrusted accelerator are prior art, not an invention claim. The startup-specific design hypotheses are the nonce-bound marketplace receipt, failure-oblivious challenge rotation, two-sided sketch state for a pinned LoRA optimizer, and compute-weighted committed-tile settlement. They should be treated as an integrated protocol to prototype and audit, not presumed patentable before a dedicated prior-art search.

### 12.1 PCTR-S architecture

The provider host runs a small measured verifier \(E\) in a CPU TEE. The ordinary GPU and provider operating system remain untrusted. The scheduler verifies \(E\)'s attestation, establishes an encrypted channel to it, and sends \(J,H(M),\nu\), the audit policy, and a per-job receipt key. The key is available only to the measured verifier.

For each static linear layer

\[
Y=XW,
\]

where \(X\in\mathbb F^{B\times m}\), \(W\in\mathbb F^{m\times n}\), and \(Y\in\mathbb F^{B\times n}\), the enclave samples \(k\) secret vectors \(r_j\leftarrow S^n\) and precomputes

\[
u_j=Wr_j,\qquad j=1,\ldots,k.
\]

After the GPU claims an output \(\widehat Y\), the enclave checks

\[
\widehat Y r_j=Xu_j
\]

for every \(j\). The per-inference verification work is \(O(kB(m+n))\), while the useful layer costs \(O(Bmn)\). For a square \(d\times d\) projection, the arithmetic ratio is approximately \(2k/d\): at \(d=4096,k=2\), about \(0.098\%\) before accounting for CPU/GPU speed, memory movement, enclave transitions, and non-linear operations. Computing the \(u_j\) values costs roughly \(k\) matrix-vector passes over the static weights and is amortized over many jobs.

The enclave evaluates canonical elementwise functions, reductions, requantization, sampling, and state transitions itself, or applies a separately proved verifier adapter. For a product in which both operands change, such as \(C=AB\) inside attention, it can apply ordinary Freivalds:

\[
C r=A(Br),
\]

at \(O(mn+np+mp)\) rather than \(O(mnp)\) work. Softmax and normalization are only lower-order in arithmetic complexity, but their data movement and CPU cost must be benchmarked. A production implementation should pipeline microbatches so enclave checking overlaps the next GPU kernel.

The enclave signs only

\[
\operatorname{Sig}_E(\texttt{"pctr-s-v1"}\parallel J\parallel H(M)\parallel\nu
\parallel R_x\parallel R_y\parallel q\parallel \text{profile}),
\]

where \(q\) identifies the challenge epoch and `profile` fixes the field, numerical semantics, layer adapters, \(k\), and maximum number of receipts permitted under the challenge set.

This is one physical provider node and one GPU execution. The enclave is a verifier, not a second worker. Slalom established this general TEE-plus-Freivalds pattern for DNN inference and proved \(t\)-integrity; recent transformer work applies related checks to attention and floating-point intermediates ([Slalom](https://arxiv.org/pdf/1806.03287); [VeriAttn](https://arxiv.org/html/2606.16352v1)).

### 12.2 Exact soundness theorem

Assume:

1. all checked values have a canonical embedding in a field \(\mathbb F\), and value bounds prevent two distinct valid integers from becoming equal modulo the field characteristic;
2. the TEE, attestation chain, CSPRNG, and receipt signature are secure;
3. challenge vectors are hidden from the GPU and host until the relevant output is irrevocably fixed; and
4. every non-linear or stateful transition is executed or exactly checked by the enclave.

Let \(L\) be the maximum number of outsourced linear relations in one receipt, \(Q\) the maximum receipts accepted before challenge rotation, and \(r_j\leftarrow S^n\) with \(k\) independent repetitions.

**Theorem 6 — PCTR-S soundness.** The probability that the system accepts any of the \(Q\) receipts containing an invalid checked tensor relation is at most

\[
\Pr[\mathrm{false\ accept}]
\le \frac{QL}{|S|^k}+\varepsilon_{\mathrm{prg}}+
\varepsilon_{\mathrm{att}}+\varepsilon_{\mathrm{sig}}.
\]

**Proof.** For a false claim \(\widehat Y=XW+E\) with \(E\ne0\), acceptance of one repetition requires \(Er_j=0\). Choose a nonzero row of \(E\); after fixing all but one challenge coordinate with a nonzero coefficient, at most one value of that coordinate satisfies the equation. Hence the probability is at most \(1/|S|\). Independent repetitions give \(1/|S|^k\). Apply a union bound over at most \(QL\) accepted checks, then add the distinguishing/forgery probabilities of the CSPRNG, attestation, and signature systems. Exact enclave-checked transitions introduce no statistical error. \(\square\)

For example, with \(|S|\ge2^{61}\), \(k=2\), \(L\le512\), and \(Q\le10^6\), the algebraic term is below \(2^{-93}\). This number is valid only if the range and field-embedding assumptions are machine-checked by the manifest compiler.

There is an important adaptive edge case. If the host learns an immediate pass/fail bit for chosen bad tensors, it obtains an oracle about the secret vectors. The enclave must therefore avoid layer-specific failure signals, finish with indistinguishable dummy traffic after the first failure, return one final verdict, rotate all challenges after any failed job, and rate-limit failed attestations. Conservative deployments should also rotate after \(Q\) receipts and publish \(Q\) in the certificate.

### 12.3 Floating-point profile

Standard BF16/FP16 tensor-core arithmetic is not a field: addition is non-associative, kernels use implementation-specific accumulation orders, and ordinary Freivalds equality need not hold even for an honest result. There are two honest options:

- define an exact quantized/fixed-point execution profile and use Theorem 6; or
- define a bounded floating-point relation and label it `fp-sketch-bounded`.

For the second option, let \(E=\widehat C-AB\), draw \(g\sim\mathcal N(0,I)\), and accept when \(\|Eg\|_\infty\le\epsilon\). If the largest row error satisfies \(\max_i\|E_{i,:}\|_2\ge\delta\), then one check has false-accept probability at most

\[
2\Phi(\epsilon/\delta)-1,
\]

and \(k\) independent checks raise this bound to the \(k\)-th power. This proves only that no error larger than the declared floor \(\delta\) escaped with more than the stated probability. It does not prove bitwise GPU execution. The tolerance must be derived from honest cross-device measurements and red-team inputs; it must never be silently marketed as exact. VeriAttn develops this Gaussian check for floating-point attention, while Hawkeye shows why reproducing native tensor-core rounding exactly requires modeling hardware-specific accumulation behavior ([VeriAttn](https://arxiv.org/html/2606.16352v1); [Hawkeye](https://arxiv.org/html/2603.20421v2)).

### 12.4 One-worker LoRA sketch state

LoRA is particularly well matched to PCTR-S. For

\[
W_{\mathrm{eff}}=W_0+AB,
\]

with static \(W_0\in\mathbb F^{m\times n}\), \(A\in\mathbb F^{m\times r}\), \(B\in\mathbb F^{r\times n}\), and \(r\ll m,n\), the enclave precomputes \(u_0=W_0v\) for secret \(v\leftarrow S^n\). It checks a claimed forward result with

\[
Yv=X\bigl(u_0+A(Bv)\bigr).
\]

The large base matrix is never re-executed by the verifier. The trainable \(A,B\) and their optimizer states are small enough to retain or stream through the enclave and check directly. A second, independently sampled left sketch supports products involving \(W_{\mathrm{eff}}^{\mathsf T}\) in backpropagation. Gradient matrix products are checked with the same Freivalds relation; the enclave then applies the canonical adapter optimizer update itself.

**Lemma 7 — LoRA forward soundness.** If \(A,B\) are the enclave's committed adapter state and \(v\) is uniform and hidden, an incorrect \(Y\ne X(W_0+AB)\) passes one check with probability at most \(1/|S|\), and \(k\) independent checks with probability at most \(1/|S|^k\).

The proof is identical to Theorem 6 with error matrix \(E=Y-X(W_0+AB)\). This does not solve arbitrary full-parameter Adam training: dynamic full-size weights and elementwise optimizer state remove the static-preprocessing advantage, and checking every optimizer entry on a CPU can become the bottleneck. The exact one-worker training claim should initially be limited to a pinned LoRA architecture, optimizer, and exact numerical profile. zkLoRA demonstrates that end-to-end LoRA proof relations are possible, but its reported commitment generation remains hundreds of seconds and hundreds of megabytes for tested multi-billion-parameter models, so it is a research comparison rather than the MVP fast path ([zkLoRA](https://arxiv.org/html/2508.21393v2)).

### 12.5 PCTR-A for commodity nodes without a TEE

When no component can keep verifier randomness secret, replace pre-challenge sketches with commit-then-challenge auditing:

1. Compile the tensor program into auditable tile relations \(R_i(a_i,b_i)=1\), each assigned a declared compute weight \(c_i>0\).
2. During the one worker execution, Merkle-commit canonical inputs and outputs of every tile or operator. Submit one trace root and the result root before the deadline.
3. Derive an unpredictable post-commit seed with the anti-grinding procedure in Step 2.
4. Draw \(k\) indices independently with \(\Pr[i]=c_i/C\), where \(C=\sum_i c_i\).
5. Open those trace leaves and exactly recompute or algebraically check the selected relations on the coordinator's small verifier.
6. Separately test result utility with teacher-forced token checks, hidden evaluation items, or the buyer's predicate.

Sampling by compute weight is essential. Uniformly sampling “steps” lets a provider hide skipped work in a few giant operators; FLOP-weighted sampling makes detection track the amount of computation economically avoided.

Let \(\mathcal B\) be the set of invalid committed relations and

\[
\delta=\frac{\sum_{i\in\mathcal B}c_i}{C}.
\]

Suppose an opened invalid relation is decisively detected with probability at least \(d\), including parser, data-availability, and checker failures.

**Theorem 8 — compute-theft detection.** The probability that \(k\) independent weighted audits miss all invalid work is at most

\[
\Pr[\mathrm{miss}]\le(1-d\delta)^k\le e^{-kd\delta}.
\]

**Proof.** One draw lands on invalid compute mass with probability \(\delta\), and then detects it with probability at least \(d\). Thus one draw misses with probability at most \(1-d\delta\). Multiply over independent draws and use \(1-x\le e^{-x}\). \(\square\)

With \(d=1\), \(k=70\) detects at least \(20\%\) invalid compute with miss probability below \(10^{-6}\); \(k=139\) gives the same bound for \(10\%\). Tile size controls verifier overhead and should be benchmarked rather than guessed.

This theorem is deliberately about **avoided compute mass**, not exact model integrity. A malicious provider can change one cheap scalar, corrupt a result, and save almost no compute. Therefore PCTR-A must be paired with output-quality checks and collateral. If an honest job costs \(C\), cheating saves \(\delta C\), and decisive detection probability is

\[
a_k(\delta)=1-(1-d\delta)^k,
\]

then the cheating advantage over honest execution is

\[
U_C-U_H=\delta C-a_k(\delta)(p+B).
\]

Risk-neutral compute skipping is deterred when \(a_k(\delta)(p+B)\ge\delta C\) for every material \(\delta\). Byzantine sabotage is not risk-neutral and is addressed by quality gates, rate limits, identity cost, and bond slashing.

### 12.6 Freshness, caching, relaying, and shortcuts

- **Correct cached output:** If the marketplace sells a correct result, accepting a cache hit is economically desirable. No protocol should force waste merely to prove that an efficient shortcut was not used.
- **Fresh execution claim:** If freshness matters, the tensor relation itself must depend on unpredictable post-assignment data. A nonce in only the receipt prevents replay of the receipt, not replay of the computation.
- **Remote relay:** A CPU-enclave receipt proves that the measured verifier checked a correct trace, not which physical GPU produced it. A host can relay work elsewhere. Add GPU attestation for a device claim, or keep the certificate label `device: unattributed`.
- **Alternative algorithm:** Any faster algorithm that returns the canonical result should pass. The product is useful output, not a promise to waste exactly the reference number of FLOPs.
- **Verifier compromise:** TEE side channels, rollback, firmware compromise, and faulty attestation roots are part of the trusted-computing risk. Challenge epochs need monotonic counters or scheduler-side uniqueness to prevent rollback.
- **Data withholding:** A root without available openings is a failed audit. The worker must retain trace tiles through the challenge window, and timeout is slashable.

### 12.7 Experimental trace-salting direction

For very large exact-field matrix products, a future kernel can derive an unpredictable invertible basis \(R\) from the job seed and compute

\[
(AR)(R^{-1}B)=AB.
\]

The useful output is unchanged, while nonce-dependent partial tile accumulations can serve as freshness evidence. Fast Hadamard-style transforms make the extra basis changes subcubic for square products. This resembles the self-canceling random-rotation and transcript-unpredictability ideas in the 2025 matrix-multiplication proof-of-useful-work paper. Its security rests on an algorithmic conjecture and its overhead may be poor for the skinny GEMMs common in token decoding, so it is an R&D experiment, not an exact production claim ([Komargodski and Weinstein](https://arxiv.org/html/2504.09971)). Trapdoored-matrix delegation is another promising no-TEE research route with sublinear client and server overhead under LPN-style assumptions, but it has not yet been demonstrated as an end-to-end 7–14B transformer verifier ([Braverman and Newman](https://arxiv.org/html/2502.13060v3)).

### 12.8 Revised startup decision

| Tier | Useful GPU executions | Trust/assumption | Honest claim |
|---|---:|---|---|
| PCTR-S fixed-field inference | 1 | CPU TEE + field semantics + hidden sketches | Exact tensor-program result except published negligible bound |
| PCTR-S floating-point | 1 | CPU TEE + calibrated Gaussian error model | No error above declared floor except published probability |
| PCTR-S fixed-field LoRA | 1 | CPU TEE + pinned low-rank optimizer | Exact adapter trajectory/result except published negligible bound |
| PCTR-A commodity | 1 | Hash commitments + unpredictable audits + bond | Detects a declared fraction of skipped compute with published probability |
| ZK/sumcheck | 1 | Cryptographic assumptions + proof-friendly semantics | Exact relation; currently high prover overhead |
| Verde dispute | 2 normally | At least one honest provider + referee | Exact result; highest routine compute cost |

The recommended MVP is PCTR-S for nodes with a usable CPU TEE and PCTR-A for the broad commodity pool. Full replicas should be used to validate the new verifier, resolve implementation disagreements, and cover high-value jobs outside the one-worker profile—not as the default for every inference batch.

---

## 13. Decision

The strongest honest statement is:

> A Proof of Meaningful Compute certificate proves that a funded buyer requested a canonical job and reports exactly how its result was verified. Refereed-exact certificates are sound if at least one independently selected provider and the referee are honest. Sampled-economic certificates publish their miss probability, audit rate, and collateral bound. Device attribution is claimed only when a measured, attested execution environment binds the job receipt to supported hardware.

For the one-worker path, add:

> An attested-sketch certificate records one useful GPU execution checked by a measured secret verifier; its exactness or floating-point error floor and cumulative soundness bound are explicit. A trace-economic certificate instead bounds detectable skipped-compute mass and does not claim exact output correctness.

This is rigorous enough to build, audit, price, and explain to buyers. It also fits the startup's centralized invite-only MVP: the company can operate the scheduler, attestation verifier, and audit service; pin one inference runtime; and obtain a one-worker fast path without pretending that a universal zero-overhead cryptographic proof already exists.

## Primary references

- Arasu Arun et al., [*Verde: Verification via Refereed Delegation for Machine Learning Programs*](https://arxiv.org/html/2502.19405v1), 2025.
- Oguzhan Ersoy, [*Verde Verification System in Production*](https://blog.gensyn.ai/verde-verification-system-in-production/), 2025.
- Hengrui Jia et al., [*Proof-of-Learning: Definitions and Practice*](https://arxiv.org/abs/2103.05633), 2021.
- Congyu Fang et al., [*Proof-of-Learning is Currently More Broken Than You Think*](https://arxiv.org/abs/2208.03567), 2023.
- Florian Tramèr and Dan Boneh, [*Slalom: Fast, Verifiable and Private Execution of Neural Networks in Trusted Hardware*](https://arxiv.org/abs/1806.03287), 2019.
- Ziyu Chen et al., [*Communication-Efficient Verifiable Attention for LLM Inference*](https://arxiv.org/html/2606.16352v1), 2026.
- Zahra Ghodsi, Tianyu Gu, and Siddharth Garg, [*SafetyNets: Verifiable Execution of Deep Neural Networks on an Untrusted Cloud*](https://arxiv.org/abs/1706.10268), 2017.
- Megha Srivastava, Simran Arora, and Dan Boneh, [*Optimistic Verifiable Training by Controlling Hardware Nondeterminism*](https://proceedings.neurips.cc/paper_files/paper/2024/file/ad885a9caafff30ee9cafdf0ee42fda2-Paper-Conference.pdf), 2024.
- Erez Badash et al., [*Hawkeye: Reproducing GPU-Level Non-Determinism*](https://arxiv.org/html/2603.20421v2), 2026.
- Kasra Abbaszadeh et al., [*Zero-Knowledge Proofs of Training for Deep Neural Networks*](https://eprint.iacr.org/2024/162), 2024.
- Haochen Sun et al., [*zkDL: Efficient Zero-Knowledge Proofs of Deep Learning Training*](https://eprint.iacr.org/2023/1174), 2023.
- Ilan Komargodski and Omri Weinstein, [*Proofs of Useful Work from Arbitrary Matrix Multiplication*](https://arxiv.org/html/2504.09971v4), 2025.
- Guofu Liao et al., [*zkLoRA: Fine-Tuning Large Language Models with Verifiable Security via Zero-Knowledge Proofs*](https://arxiv.org/html/2508.21393v2), 2025.
- Mark Braverman and Stephen Newman, [*Practical Secure Delegated Linear Algebra with Trapdoored Matrices*](https://arxiv.org/html/2502.13060v3), 2025.
- NVIDIA, [*NVIDIA Attestation Documentation*](https://docs.nvidia.com/attestation/index.html), current documentation accessed August 18, 2026.
