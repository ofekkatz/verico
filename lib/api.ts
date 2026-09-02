import { verifyAttestationEvidence } from "./attestation";
import { CAPITAL_MARKET_ENABLED } from "./capital";
import { applyRateLimit, insertAuditEvent, rawDb } from "./db";
import {
  AuthInputError, authenticateBrowserSession, authenticateCustomer, authenticateNode, clearSessionCookie,
  createAccount, createApiKey, requireScope, sessionCookie, signInAccount,
  revokeBrowserSession, switchBrowserSessionAccount, updateAccount, type AccountType, type CustomerPrincipal,
} from "./auth";
import { canonicalJson, constantTimeStringEqual, randomId, randomNonce, randomSecret, sha256Hex, verifyP256Signature } from "./crypto";
import { ledgerSnapshot, releaseJobReservation, reserveAndCreateJob } from "./ledger";
import { resolveWorkloadPolicy } from "./models";
import { REAL_MONEY_ENABLED } from "./payments";
import { handleOnboardingApi } from "./onboarding/api";
import {
  buildManifest,
  challengeCommitment,
  deriveChallengeSeed,
  hashManifest,
  hashReceipt,
  verifyMockRelation,
  verifyOpening,
  weightedChallengeIndices,
  type PomcReceipt,
  type VericoManifest,
} from "./pomc";
import { runtimeEnv } from "./runtime";
import { advanceRefereedVerification, finalizeTraceEconomicJob, rejectProofAndEscalate } from "./verification";
import { handleVistaApi } from "./vista/api";
import {
  InputError,
  idempotencyKey,
  parseJobRequest,
  parseNodeRegistration,
  parseProofCommitment,
  parseProofCompletion,
  readJsonObject,
  validateOutputJsonl,
} from "./validation";

type JobRow = {
  id: string;
  organization_id: string;
  workload_kind: string;
  model_id: string;
  runtime_digest: string;
  manifest_json: string;
  manifest_hash: string;
  requested_assurance: string;
  verification_mode: string;
  execution_assurance: string;
  device_assurance: string;
  quality_assurance: string;
  miss_probability_ppm: number | null;
  certificate_id: string | null;
  required_vram_mb: number;
  input_object_key: string;
  input_sha256: string;
  input_bytes: number;
  prompt_count: number;
  max_output_tokens: number;
  status: string;
  deadline_at: string;
  estimated_cost_micros: number;
  actual_cost_micros: number | null;
  verification_status: string;
  output_object_key: string | null;
  output_sha256: string | null;
  output_root: string | null;
  created_at: string;
  updated_at: string;
};

const API_SCOPES = new Set(["jobs:read", "jobs:write", "ledger:read", "nodes:read", "certificates:read"]);

export async function handleApi(request: Request): Promise<Response> {
  const requestId = request.headers.get("cf-ray") ?? randomId("req", 10);
  try {
    if (request.method !== "GET" && request.method !== "HEAD" && isCrossSiteMutation(request)) {
      return problem(403, "cross_site_request_blocked", "Cross-site state changes are not allowed", requestId);
    }
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v1\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    if (request.method === "GET") return await handleGet(request, path, requestId);
    if (request.method === "POST") return await handlePost(request, path, requestId);
    return problem(405, "method_not_allowed", "Method not allowed", requestId, { Allow: "GET, POST" });
  } catch (error) {
    if (error instanceof AuthInputError) return problem(error.status, error.code, error.message, requestId);
    if (error instanceof InputError) return problem(error.status, error.code, error.message, requestId);
    console.error("api_request_failed", { requestId, error: error instanceof Error ? error.message : "unknown" });
    const detail = runtimeEnv().ENVIRONMENT === "development" && error instanceof Error
      ? `The request could not be completed: ${error.message}`
      : "The request could not be completed";
    return problem(500, "internal_error", detail, requestId);
  }
}

async function handleGet(request: Request, path: string[], requestId: string): Promise<Response> {
  if (path[0] === "onboarding") {
    const response = await handleOnboardingApi(request, path.slice(1), requestId);
    if (response) return response;
  }
  if (path[0] === "vista") {
    const response = await handleVistaApi(request, path.slice(1), requestId);
    if (response) return response;
  }
  if (path.length === 2 && path[0] === "auth" && path[1] === "me") {
    const account = await authenticateCustomer(request);
    return json({ account: account && account.role !== "api_key" ? publicAccount(account) : null }, 200, requestId);
  }
  if (path.length === 1 && path[0] === "health") {
    return json({ status: "ok", service: "verico-control-plane", protocol: "pomc-v0.2", version: "0.3.0", request_id: requestId }, 200, requestId);
  }
  if (path.length === 1 && path[0] === "api-keys") {
    const customer = await requireOwner(request, requestId);
    if (customer instanceof Response) return customer;
    const rows = await rawDb().prepare(`SELECT id, name, prefix, scopes, status, last_used_at, revoked_at, created_at
      FROM api_keys WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100`)
      .bind(customer.organizationId).all<Record<string, unknown>>();
    return json({ api_keys: rows.results.map((row) => ({ ...row, scopes: safeJson(String(row.scopes ?? "[]")) })) }, 200, requestId);
  }
  if (path.length === 1 && path[0] === "models") {
    const env = runtimeEnv();
    return json({
      models: ["verico/mock-v1", "llama-3.1-8b-instruct"].map((id) => {
        const policy = resolveWorkloadPolicy(env, id)!;
        return {
          id: policy.modelId,
          workload_kind: policy.workloadKind,
          model_revision: policy.modelRevision,
          required_vram_mb: policy.requiredVramMb,
          enabled: policy.enabled,
          note: policy.note,
        };
      }),
    }, 200, requestId);
  }
  if (path.length === 2 && path[0] === "capital" && path[1] === "status") {
    return json({ enabled: CAPITAL_MARKET_ENABLED, stage: "research", cash_movement_enabled: REAL_MONEY_ENABLED, launch_gates: ["securities and lending counsel", "regulated custody and payments", "KYC/KYB and sanctions", "market surveillance", "four-eyes reconciliation"] }, 200, requestId);
  }

  if (path.length === 2 && path[0] === "market" && path[1] === "summary") {
    const customer = await requireCustomer(request, requestId, "jobs:read");
    if (customer instanceof Response) return customer;
    return marketSummary(customer, requestId);
  }

  if (path[0] === "jobs") {
    const customer = await requireCustomer(request, requestId, "jobs:read");
    if (customer instanceof Response) return customer;
    if (!await rateLimit(`customer:${customer.actorId}:read`, 120)) return problem(429, "rate_limit_exceeded", "Too many requests", requestId);
    if (path.length === 1) {
      const rows = await rawDb().prepare(`
        SELECT id, model_id, workload_kind, status, verification_status, requested_assurance,
          verification_mode, execution_assurance, device_assurance, quality_assurance,
          manifest_hash, certificate_id, prompt_count, estimated_cost_micros, actual_cost_micros,
          output_sha256, deadline_at, created_at, updated_at
        FROM jobs WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100
      `).bind(customer.organizationId).all();
      return json({ jobs: rows.results }, 200, requestId);
    }
    const jobId = safeId(path[1], "job id");
    const job = await ownedJob(customer.organizationId, jobId);
    if (!job) return problem(404, "not_found", "Job not found", requestId);
    if (path.length === 3 && path[2] === "output") {
      if (job.status !== "verified" || !job.output_object_key) return problem(409, "output_unavailable", "Verified output is not available", requestId);
      const object = await runtimeEnv().BUCKET.get(job.output_object_key);
      if (!object) return problem(404, "output_missing", "Output object is unavailable", requestId);
      return new Response(object.body, { headers: securityHeaders({ "Content-Type": "application/x-ndjson", "Content-Disposition": `attachment; filename="${job.id}.jsonl"`, "X-Request-Id": requestId, "Cache-Control": "private, no-store" }) });
    }
    if (path.length === 3 && path[2] === "certificate") {
      if (!job.certificate_id) return problem(409, "certificate_unavailable", "A final certificate is not available", requestId);
      const certificate = await certificateById(customer.organizationId, job.certificate_id);
      return json({ certificate: publicCertificate(certificate!) }, 200, requestId);
    }
    if (path.length === 3 && path[2] === "manifest") {
      return json({ manifest: safeJson(job.manifest_json), manifest_hash: job.manifest_hash }, 200, requestId);
    }
    return json({ job: publicJob(job) }, 200, requestId);
  }

  if (path[0] === "certificates") {
    const customer = await requireCustomer(request, requestId, "certificates:read");
    if (customer instanceof Response) return customer;
    if (path.length === 1) {
      const rows = await rawDb().prepare(`
        SELECT id, job_id, manifest_hash, demand_status, execution_status, device_status,
          quality_status, certificate_hash, status, created_at, finalized_at
        FROM certificates WHERE organization_id = ? AND status = 'final' ORDER BY created_at DESC LIMIT 100
      `).bind(customer.organizationId).all();
      return json({ certificates: rows.results }, 200, requestId);
    }
    const certificate = await certificateById(customer.organizationId, safeId(path[1], "certificate id"));
    if (!certificate) return problem(404, "not_found", "Certificate not found", requestId);
    return json({ certificate: publicCertificate(certificate) }, 200, requestId);
  }

  if (path.length === 1 && path[0] === "ledger") {
    const customer = await requireCustomer(request, requestId, "ledger:read");
    if (customer instanceof Response) return customer;
    const entries = await rawDb().prepare(`
      SELECT t.created_at, t.reference_type, t.reference_id, t.description, a.kind, e.amount_micros
      FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
      JOIN ledger_accounts a ON a.id = e.account_id
      WHERE a.organization_id = ? ORDER BY t.created_at DESC LIMIT 50
    `).bind(customer.organizationId).all();
    return json({ currency: "USD", unit: "micros", balances: await ledgerSnapshot(customer.organizationId), entries: entries.results, cash_movement_enabled: REAL_MONEY_ENABLED }, 200, requestId);
  }

  if (path.length === 1 && path[0] === "nodes") {
    const customer = await requireCustomer(request, requestId, "nodes:read");
    if (customer instanceof Response) return customer;
    const rows = await rawDb().prepare(`
      SELECT id, name, status, trust_tier, attestation_status, gpu_model, vram_mb, region,
        capabilities_json, reputation_milli, bond_micros, unsettled_exposure_micros,
        max_unsettled_exposure_micros, proof_successes, proof_failures,
        benchmark_tokens_per_second_milli, accepted_tasks, failed_tasks, last_seen_at, created_at,
        desired_state, observed_state, credential_state, work_state,
        revocation_requested_at, revocation_acknowledged_at, revoked_at,
        EXISTS (SELECT 1 FROM vista_node_profiles vp WHERE vp.node_id = nodes.id) AS vista_managed
      FROM nodes WHERE organization_id = ?
        AND NOT (desired_state = 'STOPPED' AND revocation_acknowledged_at IS NOT NULL)
      ORDER BY created_at DESC LIMIT 100
    `).bind(customer.organizationId).all<Record<string, unknown> & { capabilities_json: string }>();
    return json({ nodes: rows.results.map((row) => ({
      ...row,
      capabilities: safeJson(row.capabilities_json),
      capabilities_json: undefined,
      lifecycle: {
        desired_state: row.desired_state,
        observed_state: row.observed_state,
        credential_state: row.credential_state,
        work_state: row.work_state,
        revocation_requested_at: row.revocation_requested_at,
        revocation_acknowledged_at: row.revocation_acknowledged_at,
        revoked_at: row.revoked_at,
      },
    })) }, 200, requestId);
  }

  if (path.length === 2 && path[0] === "risk" && path[1] === "queue") {
    const customer = await requirePlatformOperator(request, requestId, "risk:read");
    if (customer instanceof Response) return customer;
    const cases = await rawDb().prepare(`SELECT rc.id, rc.job_id, rc.node_id, rc.severity, rc.category, rc.status, rc.summary, rc.evidence_json, rc.created_at
      FROM risk_cases rc
      LEFT JOIN jobs j ON j.id = rc.job_id
      LEFT JOIN nodes n ON n.id = rc.node_id
      WHERE rc.status IN ('open','investigating') AND (j.organization_id = ? OR n.organization_id = ?)
      ORDER BY CASE rc.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, rc.created_at ASC LIMIT 100`)
      .bind(customer.organizationId, customer.organizationId).all();
    const disputed = await rawDb().prepare(`SELECT id, organization_id, status, verification_status, verification_mode, manifest_hash, updated_at
      FROM jobs WHERE organization_id = ? AND status IN ('auditing','arbitrating','failed')
      AND verification_status IN ('pending','disputed','failed') ORDER BY updated_at DESC LIMIT 100`)
      .bind(customer.organizationId).all();
    return json({ cases: cases.results, disputed_jobs: disputed.results }, 200, requestId);
  }

  return problem(404, "not_found", "Endpoint not found", requestId);
}

async function handlePost(request: Request, path: string[], requestId: string): Promise<Response> {
  if (path[0] === "onboarding") {
    const response = await handleOnboardingApi(request, path.slice(1), requestId);
    if (response) return response;
  }
  if (path[0] === "vista") {
    const response = await handleVistaApi(request, path.slice(1), requestId);
    if (response) return response;
  }
  if (path.length === 2 && path[0] === "auth" && path[1] === "signup") return signUpEndpoint(request, requestId);
  if (path.length === 2 && path[0] === "auth" && path[1] === "signin") return signInEndpoint(request, requestId);
  if (path.length === 2 && path[0] === "auth" && path[1] === "signout") return signOutEndpoint(request, requestId);
  if (path.length === 2 && path[0] === "auth" && path[1] === "profile") return updateProfileEndpoint(request, requestId);
  if (path.length === 1 && path[0] === "jobs" && !isExplicitDevelopmentEnvironment()) {
    return problem(410, "legacy_job_api_disabled", "Submit a typed workload through the VISTA SDK API", requestId);
  }
  if (path[0] === "leases" && !isExplicitDevelopmentEnvironment()) {
    return problem(410, "legacy_worker_api_disabled", "Use the VISTA worker protocol", requestId);
  }
  if (path.length === 1 && path[0] === "api-keys") return createKeyEndpoint(request, requestId);
  if (path.length === 3 && path[0] === "api-keys" && path[2] === "revoke") return revokeKeyEndpoint(request, safeId(path[1], "key id"), requestId);
  if (path.length === 1 && path[0] === "jobs") return createJobEndpoint(request, requestId);
  if (path.length === 2 && path[0] === "provider" && path[1] === "invitations") return createProviderInvitation(request, requestId);
  if (path.length === 2 && path[0] === "nodes" && path[1] === "register") return registerNodeEndpoint(request, requestId);
  if (path.length === 2 && path[0] === "leases" && path[1] === "claim") return claimLeaseEndpoint(request, requestId);
  if (path.length === 3 && path[0] === "leases" && path[2] === "heartbeat") return heartbeatEndpoint(request, safeId(path[1], "lease id"), requestId);
  if (path.length === 3 && path[0] === "leases" && path[2] === "commit") return commitLeaseEndpoint(request, safeId(path[1], "lease id"), requestId);
  if (path.length === 3 && path[0] === "leases" && path[2] === "complete") return completeLeaseEndpoint(request, safeId(path[1], "lease id"), requestId);
  if (path.length === 4 && path[0] === "risk" && path[1] === "nodes" && path[3] === "quarantine") return quarantineNodeEndpoint(request, safeId(path[2], "node id"), requestId);
  if (path.length === 4 && path[0] === "risk" && path[1] === "nodes" && path[3] === "trust") return setNodeTrustEndpoint(request, safeId(path[2], "node id"), requestId);
  if (path.length === 4 && path[0] === "risk" && path[1] === "jobs" && path[3] === "escalate") return escalateJobEndpoint(request, safeId(path[2], "job id"), requestId);
  if (path.length === 4 && path[0] === "risk" && path[1] === "cases" && path[3] === "resolve") return resolveRiskCaseEndpoint(request, safeId(path[2], "case id"), requestId);
  if (path.length === 2 && path[0] === "admin" && path[1] === "reap") return reapEndpoint(request, requestId);
  return problem(404, "not_found", "Endpoint not found", requestId);
}

async function signUpEndpoint(request: Request, requestId: string): Promise<Response> {
  if (await authenticateBrowserSession(request)) {
    return problem(409, "active_session", "Sign out before creating another account", requestId);
  }
  const body = await readJsonObject(request, 16_384);
  const email = typeof body.email === "string" ? body.email : "";
  const displayName = typeof body.display_name === "string" ? body.display_name : "";
  const password = typeof body.password === "string" ? body.password : "";
  const accountType = body.account_type;
  if (accountType !== "buyer" && accountType !== "provider") throw new AuthInputError("Choose how you plan to use Verico");
  if (body.accept_terms !== true) throw new AuthInputError("Accept the terms to create an account");
  const rateKey = await authRateKey(request, email);
  if (!await rateLimit(`auth:signup:${rateKey}`, 5, 3_600)) return problem(429, "rate_limit_exceeded", "Too many signup attempts. Try again later.", requestId);
  const result = await createAccount({ email, displayName, password, accountType: accountType as AccountType, userAgent: request.headers.get("user-agent") ?? "", requestId });
  return jsonWithCookie({ account: result.account }, 201, requestId, sessionCookie(request, result.token, result.expiresAt));
}

async function signInEndpoint(request: Request, requestId: string): Promise<Response> {
  const body = await readJsonObject(request, 8_192);
  const email = typeof body.email === "string" ? body.email : "";
  const password = typeof body.password === "string" ? body.password : "";
  const existing = await authenticateBrowserSession(request);
  const switchBody = body.switch_account === true;
  const switchHeader = request.headers.get("x-verico-auth-intent") === "switch-account";
  if (switchBody !== switchHeader) {
    return problem(400, "invalid_switch_intent", "An account switch must be explicitly requested by the browser", requestId);
  }
  if (existing && !switchBody) {
    return problem(409, "active_session", "A browser session is already active. Use the explicit account-switch flow.", requestId);
  }
  if (!existing && switchBody) {
    return problem(409, "switch_session_missing", "The session being switched is no longer active. Refresh and sign in again.", requestId);
  }
  const rateKey = await authRateKey(request, email);
  if (!await rateLimit(`auth:signin:${rateKey}`, 8, 900)) return problem(429, "rate_limit_exceeded", "Too many sign-in attempts. Try again later.", requestId);
  const userAgent = request.headers.get("user-agent") ?? "";
  const result = existing
    ? await switchBrowserSessionAccount({
      email, password, userAgent,
      currentSessionId: existing.sessionId,
      currentTokenHash: existing.tokenHash,
      previousUserId: existing.actorId,
      requestId,
    })
    : await signInAccount({ email, password, userAgent, requestId });
  if (!result) return problem(401, "invalid_credentials", "Email or password is incorrect", requestId);
  return jsonWithCookie({ account: result.account }, 200, requestId, sessionCookie(request, result.token, result.expiresAt));
}

async function signOutEndpoint(request: Request, requestId: string): Promise<Response> {
  const session = await authenticateBrowserSession(request);
  if (session) await revokeBrowserSession({ session, requestId });
  return jsonWithCookie({ signed_out: true }, 200, requestId, clearSessionCookie(request));
}

async function updateProfileEndpoint(request: Request, requestId: string): Promise<Response> {
  const customer = await requireOwner(request, requestId);
  if (customer instanceof Response) return customer;
  if (customer.accountType === "api_key") return problem(403, "browser_session_required", "A browser session is required", requestId);
  const body = await readJsonObject(request, 4_096);
  const account = await updateAccount(customer.actorId, typeof body.display_name === "string" ? body.display_name : "");
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "profile.updated", objectType: "user", objectId: customer.actorId, requestId });
  return json({ account }, 200, requestId);
}

async function createKeyEndpoint(request: Request, requestId: string): Promise<Response> {
  const customer = await requireOwner(request, requestId);
  if (customer instanceof Response) return customer;
  if (customer.accountType !== "buyer") return problem(403, "buyer_account_required", "Developer keys are available to compute customer accounts", requestId);
  if (!await rateLimit(`customer:${customer.actorId}:keys`, 10, 3_600)) return problem(429, "rate_limit_exceeded", "Key creation limit reached", requestId);
  const body = await readJsonObject(request, 8_192);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 2 || name.length > 80) throw new InputError("name must be 2–80 characters");
  if (!Array.isArray(body.scopes) || body.scopes.length === 0) throw new InputError("scopes must be a non-empty array");
  const scopes = Array.from(new Set(body.scopes.map((scope) => {
    if (typeof scope !== "string" || !API_SCOPES.has(scope)) throw new InputError(`Unsupported API scope: ${String(scope)}`);
    return scope;
  })));
  const key = await createApiKey(customer.organizationId, name, scopes);
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "api_key.created", objectType: "api_key", objectId: key.id, requestId, metadata: { scopes, prefix: key.prefix } });
  return json({ api_key: { id: key.id, name, prefix: key.prefix, scopes, token: key.token, warning: "This token is shown once." } }, 201, requestId);
}

async function revokeKeyEndpoint(request: Request, keyId: string, requestId: string): Promise<Response> {
  const customer = await requireOwner(request, requestId);
  if (customer instanceof Response) return customer;
  const updated = await rawDb().prepare(`UPDATE api_keys SET status = 'revoked', revoked_at = CURRENT_TIMESTAMP
    WHERE id = ? AND organization_id = ? AND status = 'active' RETURNING id`).bind(keyId, customer.organizationId).first();
  if (!updated) return problem(404, "not_found", "Active API key not found", requestId);
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "api_key.revoked", objectType: "api_key", objectId: keyId, requestId });
  return json({ revoked: true, id: keyId }, 200, requestId);
}

async function createJobEndpoint(request: Request, requestId: string): Promise<Response> {
  const customer = await requireCustomer(request, requestId, "jobs:write");
  if (customer instanceof Response) return customer;
  if (customer.accountType !== "buyer" && customer.accountType !== "api_key") return problem(403, "buyer_account_required", "This account is set up to share computing power", requestId);
  if (!await rateLimit(`customer:${customer.actorId}:jobs`, 30)) return problem(429, "rate_limit_exceeded", "Job submission rate exceeded", requestId);
  const idem = idempotencyKey(request);
  const parsed = parseJobRequest(await readJsonObject(request, 1_048_576));
  const policy = resolveWorkloadPolicy(runtimeEnv(), parsed.modelId);
  if (!policy) return problem(422, "model_not_allowed", "The requested model is not in the platform allowlist", requestId);
  if (!policy.enabled) return problem(503, "model_not_configured", policy.note ?? "The requested model is not configured", requestId);
  if (parsed.prompts.length > policy.maxPrompts) throw new InputError(`The selected model accepts at most ${policy.maxPrompts} prompts per job`);
  if (parsed.requestedAssurance === "attested" && !runtimeEnv().ATTESTATION_VERIFIER_URL) {
    return problem(503, "attested_assurance_unavailable", "Attested assurance is fail-closed until the reviewed verifier is configured", requestId);
  }
  const inputJsonl = `${parsed.prompts.map((prompt) => JSON.stringify(prompt)).join("\n")}\n`;
  const inputBytes = new TextEncoder().encode(inputJsonl).byteLength;
  const inputSha256 = await sha256Hex(inputJsonl);
  const existing = await rawDb().prepare("SELECT * FROM jobs WHERE organization_id = ? AND idempotency_key = ?")
    .bind(customer.organizationId, idem).first<JobRow>();
  if (existing) {
    if (existing.input_sha256 !== inputSha256 || existing.model_id !== policy.modelId || existing.requested_assurance !== parsed.requestedAssurance) {
      return problem(409, "idempotency_conflict", "The Idempotency-Key was already used with different parameters", requestId);
    }
    return json({ job: publicJob(existing), idempotent_replay: true }, 200, requestId);
  }
  const manifest = buildManifest({
    workloadKind: policy.workloadKind,
    modelId: policy.modelId,
    modelRevision: policy.modelRevision,
    runtimeDigest: policy.runtimeDigest,
    inputSha256,
    prompts: parsed.prompts,
    maxOutputTokens: parsed.maxOutputTokens,
    requestedAssurance: parsed.requestedAssurance,
  });
  const manifestHash = await hashManifest(manifest);
  const challengeSecret = randomSecret("challenge");
  const challengeCommit = await challengeCommitment(challengeSecret);
  const estimatedCostMicros = Math.max(1_000, inputBytes + parsed.prompts.length * parsed.maxOutputTokens * 2);
  if (!Number.isSafeInteger(estimatedCostMicros)) throw new InputError("Estimated cost exceeds safe limits");
  const jobId = randomId("job");
  const inputObjectKey = `inputs/${customer.organizationId}/${jobId}.jsonl`;
  await runtimeEnv().BUCKET.put(inputObjectKey, inputJsonl, { httpMetadata: { contentType: "application/x-ndjson" }, customMetadata: { sha256: inputSha256, model_id: policy.modelId, manifest_hash: manifestHash } });
  const created = await reserveAndCreateJob({
    id: jobId,
    organizationId: customer.organizationId,
    createdBy: customer.actorId,
    idempotencyKey: idem,
    workloadKind: policy.workloadKind,
    modelId: policy.modelId,
    runtimeDigest: policy.runtimeDigest,
    manifestJson: canonicalJson(manifest),
    manifestHash,
    challengeCommitment: challengeCommit,
    challengeSecret,
    requestedAssurance: parsed.requestedAssurance,
    verificationMode: manifest.verification.mode,
    requiredVramMb: policy.requiredVramMb,
    inputObjectKey,
    inputSha256,
    inputBytes,
    promptCount: parsed.prompts.length,
    maxOutputTokens: parsed.maxOutputTokens,
    deadlineAt: new Date(Date.now() + parsed.deadlineSeconds * 1_000).toISOString(),
    estimatedCostMicros,
  });
  if (!created) {
    await runtimeEnv().BUCKET.delete(inputObjectKey);
    return problem(402, "insufficient_credits", "Available sandbox credits are insufficient for the maximum job reserve", requestId);
  }
  await insertAuditEvent({ actorType: customer.role === "api_key" ? "api_key" : "user", actorId: customer.actorId, action: "job.created", objectType: "job", objectId: jobId, requestId, metadata: { model_id: policy.modelId, prompt_count: parsed.prompts.length, manifest_hash: manifestHash, verification_mode: manifest.verification.mode } });
  const job = await ownedJob(customer.organizationId, jobId);
  return json({ job: publicJob(job!), reserved_micros: estimatedCostMicros, manifest_hash: manifestHash }, 201, requestId);
}

async function createProviderInvitation(request: Request, requestId: string): Promise<Response> {
  if (!isExplicitDevelopmentEnvironment()) {
    return problem(404, "not_found", "Endpoint not found", requestId);
  }
  const customer = await requireOwner(request, requestId);
  if (customer instanceof Response) return customer;
  if (customer.accountType !== "provider") return problem(403, "provider_account_required", "This account is set up to request computing power", requestId);
  if (!await rateLimit(`customer:${customer.actorId}:provider-invites`, 10, 3_600)) return problem(429, "rate_limit_exceeded", "Provider invitation limit reached", requestId);
  const body = await readJsonObject(request, 2_048);
  if (Object.keys(body).some((key) => key !== "expires_in_seconds")) throw new InputError("Unsupported provider invitation field");
  const expiresIn = body.expires_in_seconds === undefined ? 1_800 : Number(body.expires_in_seconds);
  if (!Number.isSafeInteger(expiresIn) || expiresIn < 300 || expiresIn > 86_400) throw new InputError("expires_in_seconds must be 300–86400");
  const token = randomSecret("vc_invite");
  const tokenHash = await sha256Hex(token);
  const inviteId = randomId("invite");
  const expiresAt = new Date(Date.now() + expiresIn * 1_000).toISOString();
  await rawDb().prepare(`INSERT INTO provider_invites
    (id, organization_id, created_by, token_prefix, token_hash, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(inviteId, customer.organizationId, customer.actorId, token.slice(0, 18), tokenHash, expiresAt).run();
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "provider_invite.created", objectType: "provider_invite", objectId: inviteId, requestId, metadata: { expires_at: expiresAt } });
  return json({ invitation: { id: inviteId, token, expires_at: expiresAt, one_time: true, warning: "The token is shown once and stored only as a hash." } }, 201, requestId);
}

async function registerNodeEndpoint(request: Request, requestId: string): Promise<Response> {
  const supplied = request.headers.get("x-verico-enrollment-token") ?? request.headers.get("x-prooflane-enrollment-token") ?? "";
  if (!supplied || supplied.length > 512) return problem(401, "invalid_enrollment_token", "Enrollment token is invalid", requestId);
  if (!await rateLimit(`node-enroll:${request.headers.get("cf-connecting-ip") ?? "unknown"}`, 5, 3_600)) return problem(429, "rate_limit_exceeded", "Enrollment limit reached", requestId);
  const legacyConfigured = runtimeEnv().NODE_ENROLLMENT_TOKEN;
  const legacyValid = isExplicitDevelopmentEnvironment()
    && Boolean(legacyConfigured && constantTimeStringEqual(legacyConfigured, supplied));
  if (!legacyValid) {
    return problem(410, "legacy_enrollment_disabled", "Use the signed Verico Node pairing flow", requestId);
  }
  const parsed = parseNodeRegistration(await readJsonObject(request, 32_768));
  try {
    await crypto.subtle.importKey("jwk", parsed.publicKeyJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    throw new InputError("public_key_jwk could not be imported as P-256");
  }
  const canonicalJwk = canonicalJson(parsed.publicKeyJwk);
  if (await rawDb().prepare("SELECT id FROM nodes WHERE public_key_jwk = ?").bind(canonicalJwk).first()) {
    return problem(409, "node_already_registered", "This node signing key is already registered", requestId);
  }
  const nodeId = randomId("node");
  const token = randomSecret("vc_node");
  const nodeTokenHash = await sha256Hex(token);
  const beneficialOwnerHash = parsed.beneficialOwnerReference ? await sha256Hex(`verico-beneficial-owner-v1\0${parsed.beneficialOwnerReference}`) : null;
  await rawDb().prepare(`INSERT INTO nodes
    (id, organization_id, name, token_prefix, token_hash, public_key_jwk, gpu_model, vram_mb,
     region, capabilities_json, beneficial_owner_hash, benchmark_tokens_per_second_milli,
     bond_micros, max_unsettled_exposure_micros)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 5000000, 5000000)`)
    .bind(nodeId, parsed.name, token.slice(0, 16), nodeTokenHash, canonicalJwk, parsed.gpuModel, parsed.vramMb, parsed.region, JSON.stringify(parsed.capabilities), beneficialOwnerHash, parsed.benchmarkTokensPerSecondMilli).run();
  await insertAuditEvent({ actorType: "enrollment", actorId: "legacy_secret", action: "node.registered", objectType: "node", objectId: nodeId, requestId, metadata: { gpu_model: parsed.gpuModel, region: parsed.region, capabilities: parsed.capabilities } });
  return json({ node: { id: nodeId, status: "probation", trust_tier: "commodity", audit_rate_bps: 2_000, sandbox_bond_micros: 5_000_000 }, token, warning: "The node token is shown once." }, 201, requestId);
}

function isExplicitDevelopmentEnvironment(): boolean {
  const environment = runtimeEnv().ENVIRONMENT;
  return environment === "development" || environment === "test";
}

async function claimLeaseEndpoint(request: Request, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node) return problem(401, "unauthorized", "Node authentication required", requestId);
  if (node.status === "quarantined") return problem(403, "node_quarantined", "Node is quarantined", requestId);
  if (!await rateLimit(`node:${node.nodeId}:claim`, 60)) return problem(429, "rate_limit_exceeded", "Claim rate exceeded", requestId);
  await reapExpiredLeases();
  if (await rawDb().prepare("SELECT id FROM leases WHERE node_id = ? AND status = 'active' AND datetime(expires_at) > CURRENT_TIMESTAMP LIMIT 1").bind(node.nodeId).first()) {
    return problem(409, "active_lease_exists", "Node already has an active lease", requestId);
  }
  const nodeRow = await rawDb().prepare(`SELECT capabilities_json, unsettled_exposure_micros, max_unsettled_exposure_micros
    FROM nodes WHERE id = ?`).bind(node.nodeId).first<{ capabilities_json: string; unsettled_exposure_micros: number; max_unsettled_exposure_micros: number }>();
  const capabilities = new Set((safeJson(nodeRow?.capabilities_json ?? "[]") as string[]) ?? []);
  const candidates = await rawDb().prepare(`
    SELECT t.id AS task_id, t.job_id, t.role, t.exclude_node_id, j.workload_kind,
      j.verification_mode, j.required_vram_mb, j.estimated_cost_micros
    FROM tasks t JOIN jobs j ON j.id = t.job_id
    WHERE t.status = 'queued' AND datetime(j.deadline_at) > CURRENT_TIMESTAMP
      AND j.required_vram_mb <= ? AND (t.exclude_node_id IS NULL OR t.exclude_node_id <> ?)
      AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.job_id = j.id AND r.node_id = ?)
    ORDER BY CASE t.role WHEN 'arbiter' THEN 0 WHEN 'audit' THEN 1 ELSE 2 END, t.created_at ASC LIMIT 25
  `).bind(node.vramMb, node.nodeId, node.nodeId).all<{
    task_id: string; job_id: string; role: "primary" | "audit" | "arbiter"; workload_kind: string;
    verification_mode: string; required_vram_mb: number; estimated_cost_micros: number;
  }>();
  const candidate = candidates.results.find((row) => {
    if (!capabilities.has(row.workload_kind)) return false;
    if (row.role === "arbiter" && node.trustTier !== "referee") return false;
    if (row.verification_mode === "trace-economic" && !capabilities.has("pctr-a-v1")) return false;
    if ((row.verification_mode === "attested-sketch-exact" || row.verification_mode === "fp-sketch-bounded") && (!capabilities.has("pctr-s-v1") || node.trustTier !== "attested")) return false;
    const exposure = nodeRow?.unsettled_exposure_micros ?? 0;
    const maximum = nodeRow?.max_unsettled_exposure_micros ?? 0;
    return exposure + row.estimated_cost_micros <= maximum;
  });
  if (!candidate) return new Response(null, { status: 204, headers: securityHeaders({ "X-Request-Id": requestId, "Cache-Control": "no-store" }) });
  const leaseId = randomId("lease");
  const nonce = randomNonce();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 180_000).toISOString();
  const results = await rawDb().batch([
    rawDb().prepare(`UPDATE tasks SET status = 'leased', active_lease_id = ?, attempt = attempt + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'queued' AND NOT EXISTS (
        SELECT 1 FROM leases WHERE node_id = ? AND status = 'active' AND datetime(expires_at) > CURRENT_TIMESTAMP
      ) RETURNING id`).bind(leaseId, candidate.task_id, node.nodeId),
    rawDb().prepare(`INSERT INTO leases (id, task_id, job_id, node_id, nonce, expires_at, commitment_deadline_at, last_heartbeat_at, started_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND active_lease_id = ?)`)
      .bind(leaseId, candidate.task_id, candidate.job_id, node.nodeId, nonce, expiresAt, expiresAt, now.toISOString(), now.toISOString(), candidate.task_id, leaseId),
    rawDb().prepare("UPDATE jobs SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(candidate.job_id),
    rawDb().prepare("UPDATE nodes SET last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(node.nodeId),
  ]);
  if ((results[0].results as Array<{ id: string }>).length === 0) return new Response(null, { status: 204, headers: securityHeaders({ "X-Request-Id": requestId, "Cache-Control": "no-store" }) });
  const detail = await rawDb().prepare(`
    SELECT l.id AS lease_id, l.node_id, l.nonce, l.generation, l.expires_at, t.id AS task_id, t.role,
      j.id AS job_id, j.model_id, j.workload_kind, j.runtime_digest, j.input_object_key,
      j.input_sha256, j.max_output_tokens, j.deadline_at, j.manifest_json, j.manifest_hash,
      j.challenge_commitment, j.verification_mode
    FROM leases l JOIN tasks t ON t.id = l.task_id JOIN jobs j ON j.id = l.job_id
    WHERE l.id = ? AND l.node_id = ?
  `).bind(leaseId, node.nodeId).first<Record<string, unknown> & { input_object_key: string; manifest_json: string }>();
  if (!detail) throw new Error("Lease claim failed to materialize");
  const input = await runtimeEnv().BUCKET.get(detail.input_object_key);
  if (!input) throw new Error("Job input object is missing");
  const safeDetail = Object.fromEntries(Object.entries(detail).filter(([key]) => key !== "input_object_key" && key !== "manifest_json"));
  return json({ lease: { ...safeDetail, manifest: safeJson(detail.manifest_json), input_jsonl: await input.text(), receipt_version: 2, protocol: "pomc-v0.2", network_allowed: false } }, 200, requestId);
}

async function heartbeatEndpoint(request: Request, leaseId: string, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node) return problem(401, "unauthorized", "Node authentication required", requestId);
  if (!await rateLimit(`node:${node.nodeId}:heartbeat`, 120)) return problem(429, "rate_limit_exceeded", "Heartbeat rate exceeded", requestId);
  const body = await readJsonObject(request, 4_096);
  const generation = body.generation;
  if (!Number.isSafeInteger(generation) || Number(generation) < 1) throw new InputError("generation must be a positive integer");
  const nextExpiry = new Date(Date.now() + 180_000).toISOString();
  const updated = await rawDb().prepare(`UPDATE leases SET last_heartbeat_at = CURRENT_TIMESTAMP, expires_at = ?
    WHERE id = ? AND node_id = ? AND generation = ? AND status = 'active'
      AND datetime(expires_at) > datetime(CURRENT_TIMESTAMP, '-120 seconds')
    RETURNING id, expires_at, generation`).bind(nextExpiry, leaseId, node.nodeId, generation).first();
  if (!updated) return problem(409, "lease_not_active", "Lease is expired, revoked, or not owned by this node", requestId);
  await rawDb().prepare("UPDATE nodes SET last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(node.nodeId).run();
  return json({ lease: updated }, 200, requestId);
}

async function commitLeaseEndpoint(request: Request, leaseId: string, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node) return problem(401, "unauthorized", "Node authentication required", requestId);
  if (!await rateLimit(`node:${node.nodeId}:commit`, 30)) return problem(429, "rate_limit_exceeded", "Commitment rate exceeded", requestId);
  const existing = await rawDb().prepare(`SELECT id, challenge_indices_json, challenge_seed, challenge_reveal, audit_samples
    FROM proof_commitments WHERE lease_id = ? AND node_id = ?`).bind(leaseId, node.nodeId).first<{
      id: string; challenge_indices_json: string; challenge_seed: string; challenge_reveal: string; audit_samples: number;
    }>();
  if (existing) return json({ commitment: { id: existing.id }, challenge: challengeResponse(existing), idempotent_replay: true }, 200, requestId);
  const { receipt, signatureBase64 } = parseProofCommitment(await readJsonObject(request, 256_000));
  const lease = await proofLease(leaseId, node.nodeId);
  if (!lease || lease.status !== "active") return problem(409, "lease_not_active", "Lease is not active or is not owned by this node", requestId);
  if (new Date(lease.expires_at).getTime() + 120_000 < Date.now()) return problem(409, "lease_expired", "Lease commitment grace period has elapsed", requestId);
  const expected: Record<string, string> = {
    job_id: lease.job_id,
    task_id: lease.task_id,
    lease_id: lease.id,
    node_id: lease.node_id,
    nonce: lease.nonce,
    manifest_hash: lease.manifest_hash,
    input_sha256: lease.input_sha256,
    runtime_digest: lease.runtime_digest,
    verification_mode: lease.verification_mode,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (String(receipt[key as keyof PomcReceipt]) !== value) return problem(422, "receipt_binding_mismatch", `Receipt field ${key} does not match the active lease`, requestId);
  }
  if (receipt.result_root !== receipt.output_sha256) return problem(422, "result_root_mismatch", "The current output profile requires result_root to equal output_sha256", requestId);
  const manifest = safeJson(lease.manifest_json) as VericoManifest;
  if (!manifest?.trace?.interval_weights || receipt.trace_leaf_count !== manifest.trace.interval_weights.length) {
    return problem(422, "trace_shape_mismatch", "Trace leaf count does not match the pinned manifest", requestId);
  }
  const totalWeight = manifest.trace.interval_weights.reduce((sum, weight) => sum + weight, 0);
  if (receipt.total_compute_weight !== totalWeight) return problem(422, "trace_weight_mismatch", "Trace weight does not match the pinned manifest", requestId);
  const started = new Date(receipt.started_at).getTime();
  const finished = new Date(receipt.finished_at).getTime();
  if (finished < started || finished - started > 86_400_000 || started < new Date(lease.started_at).getTime() - 60_000) throw new InputError("Receipt execution timestamps are inconsistent", "invalid_receipt", 422);
  if (!await verifyP256Signature(JSON.parse(lease.public_key_jwk) as JsonWebKey, canonicalJson(receipt), signatureBase64)) {
    await rejectProofAndEscalate({ jobId: lease.job_id, nodeId: node.nodeId, code: "invalid_signature", detail: "The provider receipt signature failed verification" });
    return problem(422, "invalid_receipt_signature", "Receipt signature is invalid", requestId);
  }
  if (receipt.verification_mode === "attested-sketch-exact" || receipt.verification_mode === "fp-sketch-bounded") {
    const verdict = await verifyAttestationEvidence({ evidenceHash: receipt.attestation_evidence_hash, jobId: lease.job_id, nonce: lease.nonce, manifestHash: lease.manifest_hash });
    if (!verdict.verified) return problem(503, "attestation_unavailable", verdict.reason, requestId);
  }
  const receiptHash = await hashReceipt(receipt);
  if (await challengeCommitment(lease.challenge_secret) !== lease.challenge_commitment) throw new Error("Challenge secret does not match its precommitment");
  const challengeSeed = await deriveChallengeSeed(lease.challenge_secret, receiptHash);
  const auditSamples = receipt.verification_mode === "trace-economic" ? manifest.verification.audit_samples : 0;
  const indices = await weightedChallengeIndices(challengeSeed, manifest.trace.interval_weights, auditSamples);
  const commitmentId = randomId("commit");
  const exposureAmount = lease.role === "primary" ? lease.estimated_cost_micros : Math.ceil(lease.estimated_cost_micros * 0.1);
  const exposureUpdated = await rawDb().prepare(`UPDATE nodes SET unsettled_exposure_micros = unsettled_exposure_micros + ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND unsettled_exposure_micros + ? <= max_unsettled_exposure_micros RETURNING id`)
    .bind(exposureAmount, node.nodeId, exposureAmount).first();
  if (!exposureUpdated) return problem(409, "exposure_limit", "Provider unsettled exposure limit would be exceeded", requestId);
  try {
    await rawDb().batch([
      rawDb().prepare(`INSERT INTO proof_commitments
        (id, lease_id, job_id, node_id, receipt_canonical_json, receipt_signature_base64,
         receipt_hash, trace_root, result_root, leaf_count, total_compute_weight,
         challenge_seed, challenge_reveal, challenge_indices_json, audit_samples)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(commitmentId, lease.id, lease.job_id, node.nodeId, canonicalJson(receipt), signatureBase64, receiptHash,
          receipt.trace_root, receipt.result_root, receipt.trace_leaf_count, receipt.total_compute_weight,
          challengeSeed, lease.challenge_secret, JSON.stringify(indices), auditSamples),
      rawDb().prepare("UPDATE jobs SET status = 'auditing', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL").bind(lease.job_id),
    ]);
  } catch (error) {
    await rawDb().prepare("UPDATE nodes SET unsettled_exposure_micros = MAX(0, unsettled_exposure_micros - ?) WHERE id = ?").bind(exposureAmount, node.nodeId).run();
    throw error;
  }
  await insertAuditEvent({ actorType: "node", actorId: node.nodeId, action: "proof.committed", objectType: "proof_commitment", objectId: commitmentId, requestId, metadata: { job_id: lease.job_id, trace_root: receipt.trace_root, audit_samples: auditSamples } });
  return json({ commitment: { id: commitmentId, receipt_hash: receiptHash }, challenge: challengeResponse({ challenge_indices_json: JSON.stringify(indices), challenge_seed: challengeSeed, challenge_reveal: lease.challenge_secret, audit_samples: auditSamples }) }, 201, requestId);
}

async function completeLeaseEndpoint(request: Request, leaseId: string, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node) return problem(401, "unauthorized", "Node authentication required", requestId);
  if (!await rateLimit(`node:${node.nodeId}:complete`, 30)) return problem(429, "rate_limit_exceeded", "Completion rate exceeded", requestId);
  const existing = await rawDb().prepare(`SELECT r.id, r.verification_result, r.job_id, r.verification_mode,
      pc.id AS commitment_id, pc.audit_samples, j.manifest_json
    FROM receipts r JOIN proof_commitments pc ON pc.lease_id = r.lease_id
    JOIN jobs j ON j.id = r.job_id
    WHERE r.lease_id = ? AND r.node_id = ?`)
    .bind(leaseId, node.nodeId).first<{
      id: string; verification_result: string; job_id: string; verification_mode: string;
      commitment_id: string; audit_samples: number; manifest_json: string;
    }>();
  if (existing) {
    let certificateId: string | null = null;
    let state = existing.verification_result;
    // A receipt is durable before certificate/settlement side effects. If a
    // request failed between those phases, an authenticated idempotent retry
    // completes the same economic transition instead of stranding value.
    if (existing.verification_mode === "trace-economic" && (state === "pending" || state === "accepted")) {
      const manifest = safeJson(existing.manifest_json) as VericoManifest;
      certificateId = await finalizeTraceEconomicJob({ jobId: existing.job_id, receiptId: existing.id,
        commitmentId: existing.commitment_id, auditSamples: existing.audit_samples,
        detectionFloor: manifest.verification.detection_floor });
      state = "verified";
    } else if (existing.verification_mode === "refereed-exact") {
      state = await advanceRefereedVerification(existing.job_id);
    }
    return json({ receipt: { id: existing.id, verification_result: state }, certificate_id: certificateId, idempotent_replay: true }, 200, requestId);
  }
  const { outputJsonl, openings } = parseProofCompletion(await readJsonObject(request, 2_800_000));
  const commitment = await rawDb().prepare(`
    SELECT pc.*, l.task_id, l.job_id, l.node_id, l.status AS lease_status, t.role,
      j.organization_id, j.workload_kind, j.manifest_json, j.manifest_hash, j.input_object_key,
      j.input_sha256, j.prompt_count, j.verification_mode, j.estimated_cost_micros
    FROM proof_commitments pc JOIN leases l ON l.id = pc.lease_id
    JOIN tasks t ON t.id = l.task_id JOIN jobs j ON j.id = l.job_id
    WHERE pc.lease_id = ? AND pc.node_id = ?
  `).bind(leaseId, node.nodeId).first<Record<string, unknown> & {
    id: string; receipt_canonical_json: string; receipt_signature_base64: string; receipt_hash: string;
    trace_root: string; result_root: string; challenge_seed: string; challenge_indices_json: string;
    audit_samples: number; status: string; task_id: string; job_id: string; node_id: string; lease_status: string;
    role: "primary" | "audit" | "arbiter"; organization_id: string; workload_kind: string;
    manifest_json: string; manifest_hash: string; input_object_key: string; input_sha256: string;
    prompt_count: number; verification_mode: string; estimated_cost_micros: number;
  }>();
  if (!commitment || commitment.status !== "challenged" || commitment.lease_status !== "active") {
    return problem(409, "commitment_not_active", "A challenged proof commitment is required before completion", requestId);
  }
  const receipt = safeJson(commitment.receipt_canonical_json) as PomcReceipt;
  const outputSha256 = await sha256Hex(outputJsonl);
  if (outputSha256 !== receipt.output_sha256 || outputSha256 !== commitment.result_root) {
    await rejectProofAndEscalate({ jobId: commitment.job_id, nodeId: node.nodeId, commitmentId: commitment.id, code: "output_digest_mismatch", detail: "Output bytes do not match the committed result root" });
    return problem(422, "output_digest_mismatch", "Output does not match the committed receipt", requestId);
  }
  const inputObject = await runtimeEnv().BUCKET.get(commitment.input_object_key);
  if (!inputObject) throw new Error("Input object is missing");
  const inputRows = (await inputObject.text()).trimEnd().split("\n").map((line) => JSON.parse(line) as { id: string });
  validateOutputJsonl(outputJsonl, inputRows.map((row) => row.id));
  const manifest = safeJson(commitment.manifest_json) as VericoManifest;
  const required = Array.from(new Set(safeJson(commitment.challenge_indices_json) as number[])).sort((a, b) => a - b);
  const submitted = new Map<number, typeof openings[number]>();
  for (const opening of openings) {
    if (submitted.has(opening.leaf.index)) throw new InputError(`Duplicate opening index: ${opening.leaf.index}`);
    submitted.set(opening.leaf.index, opening);
  }
  if (required.length !== submitted.size || required.some((index) => !submitted.has(index))) {
    return problem(422, "opening_set_mismatch", "Submitted openings do not exactly match the post-commit challenge", requestId);
  }
  const openingStatements: D1PreparedStatement[] = [];
  for (const index of required) {
    const opening = submitted.get(index)!;
    let code: string | null = null;
    if (opening.leaf.job_id !== commitment.job_id || opening.leaf.index !== index) code = "opening_binding_mismatch";
    else if (opening.leaf.weight !== manifest.trace.interval_weights[index]) code = "opening_weight_mismatch";
    else if (!await verifyOpening(opening, commitment.trace_root)) code = "invalid_merkle_path";
    else if (commitment.workload_kind === "verico.mock.v1") {
      const verdict = await verifyMockRelation(opening);
      if (!verdict.ok) code = verdict.code ?? "transition_mismatch";
    } else {
      // TODO(P0 real inference): connect the pinned tensor-tile verifier or the
      // teacher-forced native adapter. Until then, no generic LLM trace is accepted.
      code = "real_trace_verifier_not_shipped";
    }
    const openingHash = await sha256Hex(`pomc-opening-v1\0${canonicalJson(opening)}`);
    openingStatements.push(rawDb().prepare(`INSERT OR IGNORE INTO proof_openings
      (id, commitment_id, leaf_index, opening_json, opening_hash, verdict, failure_code)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(randomId("opening"), commitment.id, index, canonicalJson(opening), openingHash, code ? "failed" : "passed", code));
    if (code) {
      await rawDb().batch(openingStatements);
      await rejectProofAndEscalate({ jobId: commitment.job_id, nodeId: node.nodeId, commitmentId: commitment.id, code, detail: `Proof opening ${index} failed: ${code}` });
      return problem(422, "proof_opening_failed", `Proof opening ${index} failed verification`, requestId);
    }
  }
  const receiptId = randomId("receipt");
  const outputObjectKey = `receipts/${commitment.job_id}/${commitment.task_id}/${receiptId}.jsonl`;
  await runtimeEnv().BUCKET.put(outputObjectKey, outputJsonl, { httpMetadata: { contentType: "application/x-ndjson" }, customMetadata: { sha256: outputSha256, node_id: node.nodeId, manifest_hash: commitment.manifest_hash } });
  await rawDb().batch([
    ...openingStatements,
    rawDb().prepare(`INSERT INTO receipts
      (id, lease_id, job_id, task_id, node_id, canonical_json, signature_base64, output_object_key,
       output_sha256, input_sha256, runtime_digest, manifest_hash, result_root, trace_root,
       trace_leaf_count, total_compute_weight, commitment_hash, challenge_seed, verification_mode,
       attestation_evidence_hash, started_at, finished_at, telemetry_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(receiptId, leaseId, commitment.job_id, commitment.task_id, node.nodeId,
        commitment.receipt_canonical_json, commitment.receipt_signature_base64, outputObjectKey,
        outputSha256, receipt.input_sha256, receipt.runtime_digest, receipt.manifest_hash,
        receipt.result_root, receipt.trace_root, receipt.trace_leaf_count, receipt.total_compute_weight,
        commitment.receipt_hash, commitment.challenge_seed, receipt.verification_mode,
        receipt.attestation_evidence_hash ?? null, receipt.started_at, receipt.finished_at, JSON.stringify(receipt.telemetry)),
    rawDb().prepare("UPDATE proof_commitments SET status = 'opened', opened_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'challenged'").bind(commitment.id),
    rawDb().prepare("UPDATE leases SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'active'").bind(leaseId),
    rawDb().prepare("UPDATE tasks SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND active_lease_id = ?").bind(commitment.task_id, leaseId),
    rawDb().prepare("UPDATE nodes SET accepted_tasks = accepted_tasks + 1, last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(node.nodeId),
  ]);
  let state: string;
  let certificateId: string | null = null;
  if (commitment.verification_mode === "refereed-exact") {
    state = await advanceRefereedVerification(commitment.job_id);
  } else if (commitment.verification_mode === "trace-economic") {
    certificateId = await finalizeTraceEconomicJob({ jobId: commitment.job_id, receiptId, commitmentId: commitment.id, auditSamples: commitment.audit_samples, detectionFloor: manifest.verification.detection_floor });
    state = "verified";
  } else {
    // PCTR-S and native/ZK modes stay fail-closed until their reviewed verifier
    // adapter returns an explicit assurance result.
    await rejectProofAndEscalate({ jobId: commitment.job_id, nodeId: node.nodeId, commitmentId: commitment.id, code: "assurance_adapter_unavailable", detail: `Verification adapter ${commitment.verification_mode} is not enabled` });
    return problem(503, "assurance_adapter_unavailable", "The requested assurance adapter is not enabled", requestId);
  }
  await insertAuditEvent({ actorType: "node", actorId: node.nodeId, action: "proof.opened", objectType: "receipt", objectId: receiptId, requestId, metadata: { job_id: commitment.job_id, state, certificate_id: certificateId } });
  return json({ receipt: { id: receiptId, verification_result: state }, certificate_id: certificateId }, 201, requestId);
}

async function quarantineNodeEndpoint(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const customer = await requirePlatformOperator(request, requestId, "risk:write");
  if (customer instanceof Response) return customer;
  const updated = await rawDb().prepare("UPDATE nodes SET status = 'quarantined', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND organization_id = ? RETURNING id")
    .bind(nodeId, customer.organizationId).first();
  if (!updated) return problem(404, "not_found", "Node not found", requestId);
  const active = await rawDb().prepare("SELECT id FROM leases WHERE node_id = ? AND status = 'active'").bind(nodeId).all<{ id: string }>();
  if (active.results.length > 0) {
    const ids = active.results.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(",");
    await rawDb().batch([
      rawDb().prepare(`UPDATE leases SET status = 'revoked' WHERE id IN (${placeholders}) AND status = 'active'`).bind(...ids),
      rawDb().prepare(`UPDATE tasks SET status = CASE WHEN attempt < 3 THEN 'queued' ELSE 'failed' END,
        active_lease_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE active_lease_id IN (${placeholders}) AND status = 'leased'`).bind(...ids),
    ]);
  }
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "node.quarantined", objectType: "node", objectId: nodeId, requestId });
  return json({ node_id: nodeId, status: "quarantined" }, 200, requestId);
}

async function setNodeTrustEndpoint(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const customer = await requirePlatformOperator(request, requestId, "risk:write");
  if (customer instanceof Response) return customer;
  const body = await readJsonObject(request, 2_048);
  const trustTier = body.trust_tier;
  const changeTicket = typeof body.change_ticket === "string" ? body.change_ticket.trim() : "";
  if (trustTier !== "commodity" && trustTier !== "referee") throw new InputError("trust_tier must be commodity or referee");
  if (changeTicket.length < 6 || changeTicket.length > 128) throw new InputError("change_ticket must be 6–128 characters");
  // P0 before real-value Mode R: replace this single-owner mutation with an
  // identity-bound, two-person approval workflow and an HSM-backed referee
  // enrollment ceremony. The ticket is retained now to make that control seam
  // explicit and auditable.
  const updated = await rawDb().prepare(`UPDATE nodes SET trust_tier = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND organization_id = ? AND status <> 'disabled' RETURNING id, trust_tier`)
    .bind(trustTier, nodeId, customer.organizationId).first();
  if (!updated) return problem(404, "not_found", "Node not found", requestId);
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "node.trust_changed", objectType: "node", objectId: nodeId, requestId, metadata: { trust_tier: trustTier, change_ticket: changeTicket } });
  return json({ node_id: nodeId, trust_tier: trustTier }, 200, requestId);
}

async function escalateJobEndpoint(request: Request, jobId: string, requestId: string): Promise<Response> {
  const customer = await requirePlatformOperator(request, requestId, "risk:write");
  if (customer instanceof Response) return customer;
  const job = await ownedJob(customer.organizationId, jobId);
  if (!job) return problem(404, "not_found", "Job not found", requestId);
  const taskId = randomId("task");
  await rawDb().batch([
    rawDb().prepare("INSERT OR IGNORE INTO tasks (id, job_id, role) VALUES (?, ?, 'arbiter')").bind(taskId, jobId),
    rawDb().prepare("UPDATE jobs SET status = 'arbitrating', verification_status = 'disputed', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND settled_at IS NULL").bind(jobId),
    rawDb().prepare(`INSERT INTO risk_cases (id, job_id, severity, category, summary, evidence_json)
      VALUES (?, ?, 'high', 'manual_escalation', 'Operator escalated job to the Verico referee', '{}')`).bind(randomId("risk"), jobId),
  ]);
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "job.escalated", objectType: "job", objectId: jobId, requestId });
  return json({ job_id: jobId, status: "arbitrating", referee_task_id: taskId }, 200, requestId);
}

async function resolveRiskCaseEndpoint(request: Request, caseId: string, requestId: string): Promise<Response> {
  const customer = await requirePlatformOperator(request, requestId, "risk:write");
  if (customer instanceof Response) return customer;
  const body = await readJsonObject(request, 2_048);
  const resolution = typeof body.resolution === "string" ? body.resolution.trim() : "";
  if (resolution.length < 3 || resolution.length > 1_000) throw new InputError("resolution must be 3–1000 characters");
  const updated = await rawDb().prepare(`UPDATE risk_cases SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP,
    assigned_to = ? WHERE id = ? AND status IN ('open','investigating') AND (
      job_id IN (SELECT id FROM jobs WHERE organization_id = ?) OR
      node_id IN (SELECT id FROM nodes WHERE organization_id = ?)
    ) RETURNING id`).bind(customer.actorId, caseId, customer.organizationId, customer.organizationId).first();
  if (!updated) return problem(404, "not_found", "Open risk case not found", requestId);
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "risk_case.resolved", objectType: "risk_case", objectId: caseId, requestId, metadata: { resolution } });
  return json({ case_id: caseId, status: "resolved" }, 200, requestId);
}

async function reapEndpoint(request: Request, requestId: string): Promise<Response> {
  const customer = await requirePlatformOperator(request, requestId, "risk:write");
  if (customer instanceof Response) return customer;
  const result = await reapExpiredLeases();
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "leases.reaped", objectType: "system", objectId: "leases", requestId, metadata: result });
  return json(result, 200, requestId);
}

async function reapExpiredLeases(): Promise<{ expired_leases: number; expired_jobs: number }> {
  const db = rawDb();
  const expired = await db.prepare("SELECT id, node_id FROM leases WHERE status = 'active' AND datetime(expires_at) <= CURRENT_TIMESTAMP LIMIT 100").all<{ id: string; node_id: string }>();
  if (expired.results.length > 0) {
    const ids = expired.results.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(",");
    await db.batch([
      db.prepare(`UPDATE leases SET status = 'expired' WHERE id IN (${placeholders}) AND status = 'active'`).bind(...ids),
      db.prepare(`UPDATE tasks SET status = CASE WHEN attempt < 3 THEN 'queued' ELSE 'failed' END,
        active_lease_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE active_lease_id IN (${placeholders}) AND status = 'leased'`).bind(...ids),
      ...expired.results.map((row) => db.prepare("UPDATE nodes SET failed_tasks = failed_tasks + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(row.node_id)),
    ]);
  }
  const overdue = await db.prepare(`SELECT id FROM jobs WHERE settled_at IS NULL AND datetime(deadline_at) <= CURRENT_TIMESTAMP
    AND status IN ('queued','running','auditing') LIMIT 100`).all<{ id: string }>();
  for (const job of overdue.results) await releaseJobReservation(job.id, "deadline");
  return { expired_leases: expired.results.length, expired_jobs: overdue.results.length };
}

async function marketSummary(customer: CustomerPrincipal, requestId: string): Promise<Response> {
  const [jobs, nodes, certificates, risks] = await Promise.all([
    rawDb().prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status IN ('queued','running','auditing','arbitrating') THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) AS verified,
      COALESCE(SUM(actual_cost_micros), 0) AS spend_micros
      FROM jobs WHERE organization_id = ?`).bind(customer.organizationId).first(),
    rawDb().prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status IN ('probation','active') THEN 1 ELSE 0 END) AS eligible,
      COALESCE(SUM(CASE WHEN status IN ('probation','active') THEN vram_mb ELSE 0 END), 0) AS vram_mb
      FROM nodes WHERE organization_id = ?`).bind(customer.organizationId).first(),
    rawDb().prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN execution_status = 'trace-economic' THEN 1 ELSE 0 END) AS economic,
      SUM(CASE WHEN execution_status IN ('native-exact','attested-sketch-exact','refereed-exact','zk-exact') THEN 1 ELSE 0 END) AS exact_count
      FROM certificates WHERE organization_id = ?`).bind(customer.organizationId).first(),
    rawDb().prepare("SELECT COUNT(*) AS open FROM risk_cases WHERE status IN ('open','investigating')").first(),
  ]);
  return json({ jobs, nodes, certificates, risks, cash_movement_enabled: REAL_MONEY_ENABLED, data_mode: "live" }, 200, requestId);
}

async function proofLease(leaseId: string, nodeId: string) {
  return rawDb().prepare(`
    SELECT l.id, l.task_id, l.job_id, l.node_id, l.nonce, l.status, l.expires_at, l.started_at,
      t.role, j.input_sha256, j.runtime_digest, j.manifest_json, j.manifest_hash,
      j.challenge_commitment, j.challenge_secret, j.verification_mode, j.estimated_cost_micros,
      n.public_key_jwk
    FROM leases l JOIN jobs j ON j.id = l.job_id JOIN tasks t ON t.id = l.task_id JOIN nodes n ON n.id = l.node_id
    WHERE l.id = ? AND l.node_id = ?
  `).bind(leaseId, nodeId).first<{
    id: string; task_id: string; job_id: string; node_id: string; nonce: string; status: string;
    expires_at: string; started_at: string; role: "primary" | "audit" | "arbiter";
    input_sha256: string; runtime_digest: string; manifest_json: string; manifest_hash: string;
    challenge_commitment: string; challenge_secret: string; verification_mode: string;
    estimated_cost_micros: number; public_key_jwk: string;
  }>();
}

function challengeResponse(input: { challenge_indices_json: string; challenge_seed: string; challenge_reveal: string; audit_samples: number }) {
  const draws = safeJson(input.challenge_indices_json) as number[];
  return {
    algorithm: "flop-weighted-with-replacement",
    draw_count: input.audit_samples,
    indices: Array.from(new Set(draws)).sort((a, b) => a - b),
    seed: input.challenge_seed,
    scheduler_secret_reveal: input.challenge_reveal,
    note: "Duplicate draws require one opening but remain counted in the published miss bound.",
  };
}

async function requireCustomer(request: Request, requestId: string, scope: string) {
  const customer = await authenticateCustomer(request);
  if (!customer) return problem(401, "unauthorized", "Authentication required", requestId);
  if (!requireScope(customer, scope)) return problem(403, "insufficient_scope", `Required scope: ${scope}`, requestId);
  return customer;
}

async function requireOwner(request: Request, requestId: string) {
  const customer = await authenticateCustomer(request);
  if (!customer) return problem(401, "unauthorized", "Authentication required", requestId);
  if (customer.role !== "owner") return problem(403, "forbidden", "Owner role required", requestId);
  return customer;
}

async function requirePlatformOperator(request: Request, requestId: string, scope: "risk:read" | "risk:write") {
  const customer = await authenticateCustomer(request);
  if (!customer) return problem(401, "unauthorized", "Authentication required", requestId);
  // Native customer and host accounts intentionally receive no risk scopes.
  // A future workforce-identity adapter must provision these scopes explicitly.
  if (!customer.scopes.has(scope)) return problem(403, "operator_access_required", "Internal Verico operator access is required", requestId);
  return customer;
}

async function rateLimit(key: string, limit: number, windowSeconds = 60): Promise<boolean> {
  return applyRateLimit(key, limit, windowSeconds);
}

async function ownedJob(organizationId: string, jobId: string): Promise<JobRow | null> {
  return rawDb().prepare("SELECT * FROM jobs WHERE id = ? AND organization_id = ?").bind(jobId, organizationId).first<JobRow>();
}

async function certificateById(organizationId: string, certificateId: string) {
  return rawDb().prepare("SELECT * FROM certificates WHERE id = ? AND organization_id = ?").bind(certificateId, organizationId).first<Record<string, unknown>>();
}

function publicJob(job: JobRow) {
  return {
    id: job.id,
    model_id: job.model_id,
    workload_kind: job.workload_kind,
    status: job.status,
    verification_status: job.verification_status,
    requested_assurance: job.requested_assurance,
    verification_mode: job.verification_mode,
    assurance: { execution: job.execution_assurance, device: job.device_assurance, quality: job.quality_assurance },
    manifest_hash: job.manifest_hash,
    certificate_id: job.certificate_id,
    prompt_count: job.prompt_count,
    deadline_at: job.deadline_at,
    estimated_cost_micros: job.estimated_cost_micros,
    actual_cost_micros: job.actual_cost_micros,
    output_sha256: job.output_sha256,
    output_root: job.output_root,
    miss_probability: job.miss_probability_ppm === null ? null : job.miss_probability_ppm / 1_000_000,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

function publicCertificate(certificate: Record<string, unknown>) {
  return {
    id: certificate.id,
    job_id: certificate.job_id,
    version: certificate.version,
    manifest_hash: certificate.manifest_hash,
    assurance: {
      demand: certificate.demand_status,
      execution: certificate.execution_status,
      device: certificate.device_status,
      quality: certificate.quality_status,
    },
    evidence: safeJson(String(certificate.evidence_json ?? "{}")),
    error_bound: safeJson(String(certificate.error_bound_json ?? "{}")),
    certificate_hash: certificate.certificate_hash,
    status: certificate.status,
    created_at: certificate.created_at,
    finalized_at: certificate.finalized_at,
  };
}

function publicAccount(customer: CustomerPrincipal) {
  return {
    id: customer.actorId,
    organization_id: customer.organizationId,
    email: customer.email,
    display_name: customer.displayName,
    account_type: customer.accountType,
    role: customer.role,
  };
}

function safeJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

function safeId(value: string | undefined, name: string): string {
  if (!value || !/^[A-Za-z0-9_-]{8,128}$/.test(value)) throw new InputError(`${name} is malformed`);
  return value;
}

function isCrossSiteMutation(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return true;
  const origin = request.headers.get("origin");
  return Boolean(origin && origin !== new URL(request.url).origin);
}

function json(body: unknown, status: number, requestId: string): Response {
  return Response.json(body, { status, headers: securityHeaders({ "X-Request-Id": requestId, "Cache-Control": "private, no-store", "Pragma": "no-cache", "Expires": "0" }) });
}

function jsonWithCookie(body: unknown, status: number, requestId: string, cookie: string): Response {
  return Response.json(body, { status, headers: securityHeaders({ "X-Request-Id": requestId, "Cache-Control": "private, no-store", "Pragma": "no-cache", "Expires": "0", "Set-Cookie": cookie }) });
}

async function authRateKey(request: Request, email: string): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
  return (await sha256Hex(`${ip}|${email.trim().toLowerCase()}`)).slice(0, 32);
}

function problem(status: number, code: string, detail: string, requestId: string, extraHeaders: Record<string, string> = {}): Response {
  return Response.json({ type: `https://verico.example/problems/${code}`, title: code, status, detail, request_id: requestId }, {
    status,
    headers: securityHeaders({ "Content-Type": "application/problem+json", "X-Request-Id": requestId, "Cache-Control": "no-store", ...extraHeaders }),
  });
}

function securityHeaders(extra: Record<string, string>): Headers {
  return new Headers({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Vary": "Cookie, Authorization",
    ...extra,
  });
}
