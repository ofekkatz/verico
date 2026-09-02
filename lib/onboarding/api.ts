import { authenticateCustomer, authenticateNode, authenticateNodeControl, type CustomerPrincipal } from "../auth";
import { canonicalJson, randomId, randomNonce, randomSecret, sha256Hex, verifyP256Signature } from "../crypto";
import { applyRateLimit, insertAuditEvent, rawDb } from "../db";
import {
  acknowledgeNodeRevocation, nodeLifecycle, publicNodeLifecycle, requestNodeRevocation, terminalNodeControl,
} from "../nodes/lifecycle";
import { runtimeEnv } from "../runtime";
import { InputError, readJsonObject } from "../validation";

const PROTOCOL_VERSION = 1;
const MINIMUM_AGENT_VERSION = "0.2.0";
const RECOMMENDED_AGENT_VERSION = "0.2.0";
const STATES = new Set([
  "STARTED", "MACHINE_ANALYZED", "DEPENDENCIES_READY", "PAIRING", "PAIRING_COMPLETED",
  "NODE_REGISTERED", "BENCHMARK_COMPLETED", "VISTA_SELF_TEST", "READY", "ACTION_REQUIRED", "OFFLINE",
]);
const ERROR_CODES = new Set([
  "GPU_NOT_FOUND", "GPU_UNSUPPORTED", "GPU_DRIVER_MISSING", "GPU_DRIVER_TOO_OLD", "GPU_RUNTIME_FAILURE",
  "INSUFFICIENT_VRAM", "INSUFFICIENT_MEMORY", "INSUFFICIENT_DISK", "NETWORK_UNREACHABLE", "PAIRING_FAILED",
  "PAIRING_EXPIRED", "NODE_REGISTRATION_FAILED", "DEPENDENCY_INSTALL_FAILED", "BENCHMARK_FAILED",
  "VISTA_SELF_TEST_FAILED", "REBOOT_REQUIRED", "PROTOCOL_INCOMPATIBLE", "RELEASE_VERIFICATION_FAILED",
  "CREDENTIAL_STORAGE_FAILED", "UNSUPPORTED_PLATFORM",
]);

export async function handleOnboardingApi(request: Request, path: string[], requestId: string): Promise<Response | null> {
  if (request.method === "GET") return handleGet(request, path, requestId);
  if (request.method === "POST") return handlePost(request, path, requestId);
  return null;
}

async function handleGet(request: Request, path: string[], requestId: string): Promise<Response | null> {
  if (path.length === 1 && path[0] === "compatibility") {
    return json({
      schema_version: 1,
      supported_protocol_versions: [PROTOCOL_VERSION],
      minimum_agent_version: MINIMUM_AGENT_VERSION,
      recommended_agent_version: RECOMMENDED_AGENT_VERSION,
      vista_adapter_version: "vista.builtin.linear-regression/1.0.0",
      vista_runtime_version: "verico-linear-runner/1.0.0",
      supported_platforms: [
        { operating_system: "windows", architecture: "x86_64" },
        { operating_system: "linux", architecture: "x86_64" },
      ],
      supported_workload_classes: ["CLASS_A"],
    }, 200, requestId);
  }
  if (path.length === 1 && path[0] === "releases") return releaseManifest(requestId);
  if (path.length === 2 && path[0] === "nodes") {
    return nodeStatus(request, safeId(path[1], "node id"), requestId);
  }
  if (path.length === 2 && path[0] === "pairing-sessions") {
    const row = await deviceSession(request, safeId(path[1], "pairing id"));
    if (!row) return problem(401, "invalid_device_code", "The pairing credential is invalid", requestId);
    if (expired(row)) {
      await expireSession(row.id);
      return json(publicDeviceSession({ ...row, status: "EXPIRED", onboarding_state: "ACTION_REQUIRED" }), 200, requestId);
    }
    return json(publicDeviceSession(row), 200, requestId);
  }
  if (path.length === 3 && path[0] === "pairing-sessions" && path[1] === "code") {
    const customer = await requireProviderOwner(request, requestId);
    if (customer instanceof Response) return customer;
    const code = normalizeUserCode(path[2]);
    const row = await rawDb().prepare(`SELECT id, user_code, platform, architecture, agent_version, status,
      onboarding_state, error_code, expires_at, organization_id, node_id
      FROM node_pairing_sessions WHERE user_code = ?`).bind(code).first<Record<string, unknown>>();
    if (!row) return problem(404, "pairing_not_found", "The connection code was not found", requestId);
    if (expired(row as PairingRow)) {
      await expireSession(String(row.id));
      row.status = "EXPIRED";
    }
    if (row.organization_id && row.organization_id !== customer.organizationId) {
      return problem(404, "pairing_not_found", "The connection code was not found", requestId);
    }
    return json({ pairing: row }, 200, requestId);
  }
  return null;
}

async function nodeStatus(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const node = await authenticateNodeControl(request);
  if (!node || node.nodeId !== nodeId) {
    return problem(401, "invalid_node_credential", "This computer registration is no longer valid", requestId);
  }
  const lifecycle = await nodeLifecycle(nodeId);
  if (!lifecycle) return problem(401, "invalid_node_credential", "This computer registration is no longer valid", requestId);
  return json({
    schema_version: 1, node_id: node.nodeId,
    status: lifecycle.desired_state === "STOPPED" ? "REVOKED" : node.status,
    lifecycle: publicNodeLifecycle(lifecycle), control_command: terminalNodeControl(lifecycle),
  }, 200, requestId);
}

async function handlePost(request: Request, path: string[], requestId: string): Promise<Response | null> {
  if (path.length === 1 && path[0] === "pairing-sessions") return createPairingSession(request, requestId);
  if (path.length === 3 && path[0] === "pairing-sessions" && path[2] === "approve") {
    return approvePairingSession(request, safeId(path[1], "pairing id"), requestId);
  }
  if (path.length === 3 && path[0] === "pairing-sessions" && path[2] === "exchange") {
    return exchangePairingSession(request, safeId(path[1], "pairing id"), requestId);
  }
  if (path.length === 3 && path[0] === "pairing-sessions" && path[2] === "state") {
    return updatePairingState(request, safeId(path[1], "pairing id"), requestId);
  }
  if (path.length === 3 && path[0] === "nodes" && path[2] === "state") {
    return updateNodeState(request, safeId(path[1], "node id"), requestId);
  }
  if (path.length === 3 && path[0] === "nodes" && path[2] === "revoke") {
    return revokeNode(request, safeId(path[1], "node id"), requestId);
  }
  if (path.length === 3 && path[0] === "nodes" && path[2] === "revocation-acknowledgement") {
    return acknowledgeRevocation(request, safeId(path[1], "node id"), requestId);
  }
  return null;
}

async function createPairingSession(request: Request, requestId: string): Promise<Response> {
  const source = request.headers.get("cf-connecting-ip") ?? "local";
  if (!await applyRateLimit(`onboarding:pair:${source}`, 10, 3_600)) {
    return problem(429, "rate_limit_exceeded", "Too many pairing requests", requestId);
  }
  const body = await readJsonObject(request, 32_000);
  rejectUnknown(body, new Set(["schema_version", "protocol_version", "agent_version", "platform", "architecture", "public_key_jwk"]));
  if (body.schema_version !== 1 || body.protocol_version !== PROTOCOL_VERSION) {
    return problem(426, "protocol_incompatible", "Update Verico Node before connecting", requestId);
  }
  const agentVersion = boundedText(body.agent_version, "agent_version", 5, 32);
  if (!isSupportedAgentVersion(agentVersion)) {
    return problem(426, "protocol_incompatible", `Verico Node ${MINIMUM_AGENT_VERSION} or newer is required`, requestId);
  }
  const platform = body.platform;
  const architecture = body.architecture;
  if (!(platform === "windows" || platform === "linux") || architecture !== "x86_64") {
    return problem(
      422, "unsupported_platform",
      "Verico Node currently supports Windows x86_64 and Debian-compatible Linux x86_64",
      requestId,
    );
  }
  if (!body.public_key_jwk || typeof body.public_key_jwk !== "object" || Array.isArray(body.public_key_jwk)) {
    throw new InputError("public_key_jwk must be an object");
  }
  const publicKey = body.public_key_jwk as JsonWebKey;
  if (publicKey.kty !== "EC" || publicKey.crv !== "P-256" || typeof publicKey.x !== "string" || typeof publicKey.y !== "string") {
    throw new InputError("public_key_jwk must be P-256");
  }
  try {
    await crypto.subtle.importKey("jwk", publicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    throw new InputError("public_key_jwk could not be imported");
  }
  const pairingId = randomId("pair");
  const deviceCode = randomSecret("vc_device", 36);
  const userCode = createUserCode();
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  await rawDb().prepare(`INSERT INTO node_pairing_sessions
    (id, device_code_hash, user_code, public_key_jwk_json, protocol_version, agent_version,
     platform, architecture, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(pairingId, await sha256Hex(deviceCode), userCode, canonicalJson(publicKey), PROTOCOL_VERSION,
      agentVersion, platform, architecture, expiresAt).run();
  const origin = new URL(request.url).origin;
  const verificationUri = `${origin}/provider/onboarding`;
  return json({
    schema_version: 1, pairing_id: pairingId, device_code: deviceCode, user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(userCode)}`,
    expires_at: expiresAt, interval_seconds: 3,
    supported_protocol_versions: [PROTOCOL_VERSION], minimum_agent_version: MINIMUM_AGENT_VERSION,
    recommended_agent_version: RECOMMENDED_AGENT_VERSION,
  }, 201, requestId);
}

async function approvePairingSession(request: Request, pairingId: string, requestId: string): Promise<Response> {
  const customer = await requireProviderOwner(request, requestId);
  if (customer instanceof Response) return customer;
  const body = await readJsonObject(request, 4_096);
  rejectUnknown(body, new Set(["schema_version", "connect_machine", "compute_consent_acknowledged"]));
  if (body.schema_version !== 1 || body.connect_machine !== true || body.compute_consent_acknowledged !== true) {
    throw new InputError("Connection and compute consent must be explicitly acknowledged", "consent_required");
  }
  const updated = await rawDb().prepare(`UPDATE node_pairing_sessions SET status = 'APPROVED',
    organization_id = ?, approved_by = ?, approved_at = CURRENT_TIMESTAMP, compute_consent_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'PENDING' AND datetime(expires_at) > CURRENT_TIMESTAMP
    RETURNING id, user_code, status, expires_at`)
    .bind(customer.organizationId, customer.actorId, pairingId).first<Record<string, unknown>>();
  if (!updated) return problem(409, "pairing_unavailable", "This pairing request expired or was already handled", requestId);
  await insertAuditEvent({ actorType: "user", actorId: customer.actorId, action: "node_pairing.approved", objectType: "node_pairing", objectId: pairingId, requestId });
  return json({ pairing: updated, compute_enabled: false }, 200, requestId);
}

async function exchangePairingSession(request: Request, pairingId: string, requestId: string): Promise<Response> {
  const body = await readJsonObject(request, 1_024);
  rejectUnknown(body, new Set(["schema_version"]));
  if (body.schema_version !== 1) throw new InputError("schema_version must be 1");
  const row = await deviceSession(request, pairingId);
  if (!row) return problem(401, "invalid_device_code", "The pairing credential is invalid", requestId);
  if (expired(row)) { await expireSession(pairingId); return problem(410, "pairing_expired", "The pairing request expired", requestId); }
  if (row.status !== "APPROVED" || !row.organization_id || !row.approved_by) {
    return problem(409, "pairing_not_approved", "Approve this machine in the browser first", requestId);
  }
  const inviteId = randomId("invite");
  const token = randomSecret("vc_invite");
  const expiresAt = new Date(Math.min(Date.now() + 10 * 60_000, new Date(row.expires_at).getTime())).toISOString();
  // The invite must exist before the pairing row can reference it. D1 enforces
  // the provider_invite_id foreign key after each statement in the batch.
  const results = await rawDb().batch([
    rawDb().prepare(`INSERT INTO provider_invites
      (id, organization_id, created_by, token_prefix, token_hash, expires_at)
      SELECT ?, organization_id, approved_by, ?, ?, ? FROM node_pairing_sessions
      WHERE id = ? AND status = 'APPROVED' AND provider_invite_id IS NULL
        AND datetime(expires_at) > CURRENT_TIMESTAMP
      RETURNING id`)
      .bind(inviteId, token.slice(0, 18), await sha256Hex(token), expiresAt, pairingId),
    rawDb().prepare(`UPDATE node_pairing_sessions SET status = 'EXCHANGED', onboarding_state = 'PAIRING_COMPLETED',
      provider_invite_id = ?, exchanged_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'APPROVED' AND provider_invite_id IS NULL
        AND datetime(expires_at) > CURRENT_TIMESTAMP
        AND EXISTS (SELECT 1 FROM provider_invites WHERE id = ?)
      RETURNING id`).bind(inviteId, pairingId, inviteId),
    // Defensive cleanup for a theoretically interleaved/replayed exchange.
    rawDb().prepare(`DELETE FROM provider_invites WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM node_pairing_sessions WHERE provider_invite_id = ?)`)
      .bind(inviteId, inviteId),
  ]);
  if (results[0].results.length === 0) {
    return problem(409, "pairing_unavailable", "The pairing credential expired or was already exchanged", requestId);
  }
  if (results[1].results.length === 0) {
    return problem(409, "pairing_already_exchanged", "The pairing credential was already exchanged", requestId);
  }
  return json({ schema_version: 1, enrollment_token: token, expires_at: expiresAt, one_time: true }, 200, requestId);
}

async function updatePairingState(request: Request, pairingId: string, requestId: string): Promise<Response> {
  const row = await deviceSession(request, pairingId);
  if (!row) return problem(401, "invalid_device_code", "The pairing credential is invalid", requestId);
  const { state, errorCode } = parseState(await readJsonObject(request, 2_048));
  await rawDb().prepare(`UPDATE node_pairing_sessions SET onboarding_state = ?, error_code = ?,
    last_report_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .bind(state, errorCode, pairingId).run();
  return json({ schema_version: 1, pairing_id: pairingId, onboarding_state: state }, 200, requestId);
}

async function updateNodeState(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const node = await authenticateNode(request);
  if (!node || node.nodeId !== nodeId) return problem(401, "unauthorized", "Computer authentication required", requestId);
  const { state, errorCode } = parseState(await readJsonObject(request, 2_048));
  if (!new Set(["VISTA_SELF_TEST", "READY", "ACTION_REQUIRED", "OFFLINE"]).has(state)) {
    throw new InputError("This state is not valid after registration");
  }
  await rawDb().batch([
    rawDb().prepare(`UPDATE node_pairing_sessions SET onboarding_state = ?, error_code = ?,
      last_report_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE node_id = ?`)
      .bind(state, errorCode, nodeId),
    rawDb().prepare(`UPDATE nodes SET observed_state = CASE
        WHEN ? = 'READY' THEN CASE WHEN desired_state = 'RUNNING' THEN 'READY' ELSE 'PAUSED' END
        WHEN ? = 'OFFLINE' THEN 'OFFLINE' ELSE 'REGISTERING' END,
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND credential_state = 'ACTIVE'`)
      .bind(state, state, nodeId),
  ]);
  return json({ schema_version: 1, node_id: nodeId, onboarding_state: state }, 200, requestId);
}

async function revokeNode(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const node = await authenticateNodeControl(request);
  if (!node || node.nodeId !== nodeId) return problem(401, "unauthorized", "Computer authentication required", requestId);
  if (!await applyRateLimit(`onboarding:node-self-revoke:${nodeId}`, 30, 60)) {
    return problem(429, "rate_limit_exceeded", "Computer removal request limit reached", requestId);
  }
  const body = await readJsonObject(request, 2_048);
  rejectUnknown(body, new Set(["schema_version"]));
  if (body.schema_version !== 1) throw new InputError("schema_version must be 1");
  const requested = await requestNodeRevocation(nodeId, "Node uninstalled locally");
  if (!requested?.revocation_command_id) throw new Error("Node revocation command could not be created");
  const acknowledgement = await acknowledgeNodeRevocation(nodeId, requested.revocation_command_id, {
    actorType: "node", actorId: nodeId, action: "node.self_revoked", requestId,
  });
  if (!acknowledgement) throw new Error("Node self-revocation could not be acknowledged");
  return json({
    revoked: true, node_id: nodeId, lifecycle: publicNodeLifecycle(acknowledgement.lifecycle),
  }, 200, requestId);
}

async function acknowledgeRevocation(request: Request, nodeId: string, requestId: string): Promise<Response> {
  const node = await authenticateNodeControl(request);
  if (!node || node.nodeId !== nodeId) return problem(401, "invalid_node_credential", "This computer registration is no longer valid", requestId);
  if (!await applyRateLimit(`onboarding:node-revocation-ack:${nodeId}`, 60, 60)) {
    return problem(429, "rate_limit_exceeded", "Terminal acknowledgement limit reached", requestId);
  }
  const body = await readJsonObject(request, 2_048);
  rejectUnknown(body, new Set(["schema_version", "command_id", "observed_state"]));
  if (body.schema_version !== 1 || body.observed_state !== "STOPPED") throw new InputError("A stopped-state acknowledgement is required");
  const commandId = safeId(String(body.command_id ?? ""), "command id");
  const acknowledgement = await acknowledgeNodeRevocation(nodeId, commandId, {
    actorType: "node", actorId: nodeId, action: "node.revocation.acknowledged", requestId,
  });
  if (!acknowledgement) return problem(409, "control_command_mismatch", "The terminal command is no longer current", requestId);
  return json({
    schema_version: 1, acknowledged: true, node_id: nodeId,
    lifecycle: publicNodeLifecycle(acknowledgement.lifecycle),
  }, 200, requestId);
}

async function deviceSession(request: Request, pairingId: string): Promise<PairingRow | null> {
  const deviceCode = request.headers.get("x-verico-device-code") ?? "";
  if (!deviceCode.startsWith("vc_device_") || deviceCode.length > 512) return null;
  return rawDb().prepare(`SELECT id, status, onboarding_state, error_code, expires_at,
    organization_id, approved_by, provider_invite_id, node_id FROM node_pairing_sessions
    WHERE id = ? AND device_code_hash = ?`).bind(pairingId, await sha256Hex(deviceCode)).first<PairingRow>();
}

async function requireProviderOwner(request: Request, requestId: string): Promise<CustomerPrincipal | Response> {
  const customer = await authenticateCustomer(request);
  if (!customer || customer.role === "api_key") return problem(401, "authentication_required", "Sign in to approve this computer", requestId);
  if (customer.accountType !== "provider" || customer.role !== "owner") return problem(403, "provider_owner_required", "A provider account owner must approve this computer", requestId);
  return customer;
}

function parseState(body: Record<string, unknown>): { state: string; errorCode: string | null } {
  rejectUnknown(body, new Set(["schema_version", "state", "error_code"]));
  if (body.schema_version !== 1 || typeof body.state !== "string" || !STATES.has(body.state)) throw new InputError("onboarding state is invalid");
  const errorCode = body.error_code === null || body.error_code === undefined ? null : String(body.error_code);
  if (errorCode && !ERROR_CODES.has(errorCode)) throw new InputError("onboarding error code is invalid");
  return { state: body.state, errorCode };
}

async function releaseManifest(requestId: string): Promise<Response> {
  const env = runtimeEnv();
  const developmentEnvironment = env.ENVIRONMENT === "development" || env.ENVIRONMENT === "test";
  let configured: unknown = null;
  try {
    if (env.VERICO_NODE_RELEASE_INDEX_KEY) {
      if (!/^releases\/[A-Za-z0-9/_.-]{1,240}\.json$/.test(env.VERICO_NODE_RELEASE_INDEX_KEY)) {
        throw new Error("release index key is invalid");
      }
      const object = await env.BUCKET.get(env.VERICO_NODE_RELEASE_INDEX_KEY);
      if (!object || object.size > 1_000_000) throw new Error("release index is missing or oversized");
      configured = JSON.parse(await object.text()) as unknown;
    } else if (developmentEnvironment && env.VERICO_NODE_RELEASES_JSON) {
      configured = JSON.parse(env.VERICO_NODE_RELEASES_JSON) as unknown;
    }
  } catch {
    configured = null;
  }
  try {
    if (!env.VERICO_NODE_RELEASE_ROOT_JSON) throw new Error("release root is not configured");
    const index = await verifyNodeReleaseIndex(
      configured, JSON.parse(env.VERICO_NODE_RELEASE_ROOT_JSON) as unknown,
    );
    if (!index) throw new Error("release index verification failed");
    const minimum = releaseIndexFloor(env.VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE, env.ENVIRONMENT);
    if (index.index_sequence < minimum) throw new Error("release index is below the deployment floor");
    if (!await acceptNodeReleaseCheckpoint(index)) throw new Error("release index rollback or equivocation");
    return json(index, 200, requestId);
  } catch {
    return problem(
      503, "release_metadata_unavailable",
      "No current threshold-signed Verico Node release is available.", requestId,
    );
  }
}

export function sanitizeNodeReleases(value: unknown, now = Date.now()): NodeRelease[] {
  if (!Array.isArray(value)) return [];
  const shaped = value.flatMap((entry): NodeRelease[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    const keys = new Set([
      "metadata_version", "release_sequence", "channel", "version", "agent_version", "protocol_version",
      "platform", "architecture", "artifact_type", "url", "artifact_size_bytes", "sha256", "sbom_url",
      "sbom_sha256", "provenance_url", "provenance_sha256", "signatures", "minimum_os_version",
      "published_at", "metadata_expires_at", "source_commit", "worker_source_commit", "automatic_update",
    ]);
    if (Object.keys(item).some((key) => !keys.has(key)) || Object.keys(item).length !== keys.size) return [];
    if (item.metadata_version !== 2 || !Number.isSafeInteger(item.release_sequence) || Number(item.release_sequence) < 1) return [];
    if (item.channel !== "stable" || item.automatic_update !== false) return [];
    if (typeof item.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(item.version)) return [];
    if (typeof item.agent_version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(item.agent_version)) return [];
    if (!isSupportedAgentVersion(item.agent_version)) return [];
    if (item.protocol_version !== PROTOCOL_VERSION) return [];
    // Public v2 distribution intentionally exposes only Authenticode-backed
    // Windows installers. Linux stays a CI package artifact until a later
    // signed-APT contract cryptographically binds repository/key instructions.
    if (item.platform !== "windows") return [];
    if (item.architecture !== "x86_64") return [];
    const expectedType = "windows_installer";
    if (item.artifact_type !== expectedType) return [];
    if (typeof item.url !== "string" || !isHttpsUrl(item.url)) return [];
    if (typeof item.sbom_url !== "string" || !isHttpsUrl(item.sbom_url)) return [];
    if (typeof item.provenance_url !== "string" || !isHttpsUrl(item.provenance_url)) return [];
    if (!Number.isSafeInteger(item.artifact_size_bytes) || Number(item.artifact_size_bytes) < 1 || Number(item.artifact_size_bytes) > 16 * 1024 ** 3) return [];
    for (const name of ["sha256", "sbom_sha256", "provenance_sha256"] as const) {
      if (typeof item[name] !== "string" || !/^[a-f0-9]{64}$/.test(item[name])) return [];
    }
    if (!Array.isArray(item.signatures) || item.signatures.length < 2 || item.signatures.length > 8) return [];
    const signatures = item.signatures as unknown[];
    if (signatures.some((signature) => !validReleaseSignature(signature))) return [];
    const keyIds = signatures.map((signature) => (signature as ReleaseSignature).key_id);
    if (new Set(keyIds).size !== keyIds.length) return [];
    if (typeof item.minimum_os_version !== "string" || item.minimum_os_version.length < 1 || item.minimum_os_version.length > 120) return [];
    if (typeof item.published_at !== "string" || typeof item.metadata_expires_at !== "string") return [];
    if (!utcTimestamp(item.published_at) || !utcTimestamp(item.metadata_expires_at)) return [];
    const published = Date.parse(item.published_at);
    const expires = Date.parse(item.metadata_expires_at);
    if (published > now + 5 * 60_000 || expires <= now || expires <= published || expires - published > 31 * 86_400_000) return [];
    if (typeof item.source_commit !== "string" || !/^[a-f0-9]{40}$/.test(item.source_commit)) return [];
    if (typeof item.worker_source_commit !== "string" || !/^[a-f0-9]{40}$/.test(item.worker_source_commit)) return [];
    return [item as unknown as NodeRelease];
  });
  return newestNonEquivocatingReleases(shaped);
}

export async function verifyNodeReleases(value: unknown, rootValue: unknown, now = Date.now()): Promise<NodeRelease[]> {
  const root = await parseReleaseRoot(rootValue, now);
  if (!root) return [];
  const releases = sanitizeNodeReleases(value, now);
  const verified = await Promise.all(releases.map(async (release): Promise<NodeRelease | null> => {
    const unsigned = { ...release } as Record<string, unknown>;
    delete unsigned.signatures;
    const payload = `verico-node-release-v2\0${canonicalJson(unsigned)}`;
    const valid = new Set<string>();
    for (const signature of release.signatures) {
      const key = root.keys.get(signature.key_id);
      if (key && await verifyP256Signature(key, payload, signature.signature)) valid.add(signature.key_id);
    }
    return valid.size >= root.threshold ? release : null;
  }));
  return newestNonEquivocatingReleases(verified.filter((item): item is NodeRelease => item !== null));
}

export function parseNodeReleaseIndex(
  value: unknown, now = Date.now(),
): ParsedNodeReleaseIndex | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const fields = new Set([
    "schema_version", "index_sequence", "generated_at", "metadata_expires_at", "minimum_agent_version",
    "recommended_agent_version", "supported_protocol_versions", "releases", "signatures",
  ]);
  if (Object.keys(item).length !== fields.size || Object.keys(item).some((key) => !fields.has(key))) return null;
  if (item.schema_version !== 2 || !Number.isSafeInteger(item.index_sequence) || Number(item.index_sequence) < 1) return null;
  if (typeof item.generated_at !== "string" || typeof item.metadata_expires_at !== "string") return null;
  if (!utcTimestamp(item.generated_at) || !utcTimestamp(item.metadata_expires_at)) return null;
  const generated = Date.parse(item.generated_at); const expires = Date.parse(item.metadata_expires_at);
  if (generated > now + 5 * 60_000 || expires <= now || expires <= generated || expires - generated > 31 * 86_400_000) return null;
  if (typeof item.minimum_agent_version !== "string" || !isSupportedAgentVersion(item.minimum_agent_version)) return null;
  if (typeof item.recommended_agent_version !== "string" || !isSupportedAgentVersion(item.recommended_agent_version)) return null;
  if (!Array.isArray(item.supported_protocol_versions) || item.supported_protocol_versions.length !== 1 || item.supported_protocol_versions[0] !== PROTOCOL_VERSION) return null;
  if (!Array.isArray(item.releases) || item.releases.length < 1 || item.releases.length > 8) return null;
  if (!Array.isArray(item.signatures) || item.signatures.length < 2 || item.signatures.length > 8) return null;
  if (item.signatures.some((signature) => !validReleaseSignature(signature))) return null;
  const keyIds = item.signatures.map((signature) => (signature as ReleaseSignature).key_id);
  if (new Set(keyIds).size !== keyIds.length) return null;
  const sequences = item.releases.map((release) => {
    if (!release || typeof release !== "object" || Array.isArray(release)) return Number.NaN;
    return Number((release as Record<string, unknown>).release_sequence);
  });
  if (sequences.some((sequence) => !Number.isSafeInteger(sequence)) || Math.max(...sequences) !== item.index_sequence) return null;
  return item as unknown as ParsedNodeReleaseIndex;
}

export async function verifyNodeReleaseIndex(
  value: unknown, rootValue: unknown, now = Date.now(),
): Promise<ParsedNodeReleaseIndex | null> {
  const index = parseNodeReleaseIndex(value, now);
  const root = await parseReleaseRoot(rootValue, now);
  if (!index || !root) return null;
  const valid = new Set<string>();
  const payload = releaseIndexPayload(index);
  for (const signature of index.signatures) {
    const key = root.keys.get(signature.key_id);
    if (key && await verifyP256Signature(key, payload, signature.signature)) valid.add(signature.key_id);
  }
  if (valid.size < root.threshold) return null;
  const releases = await verifyNodeReleases(index.releases, rootValue, now);
  if (releases.length !== index.releases.length) return null;
  const earliestExpiry = releases.map((release) => release.metadata_expires_at).sort()[0];
  if (index.metadata_expires_at !== earliestExpiry) return null;
  const earliestPublication = releases.map((release) => release.published_at).sort()[0];
  if (index.generated_at !== earliestPublication) return null;
  const versions = releases.map((release) => release.agent_version).sort(compareSemver);
  if (index.minimum_agent_version !== versions[0] || index.recommended_agent_version !== versions.at(-1)) return null;
  return { ...index, releases };
}

async function acceptNodeReleaseCheckpoint(index: ParsedNodeReleaseIndex): Promise<boolean> {
  const digest = await sha256Hex(releaseIndexPayload(index));
  const accepted = await rawDb().prepare(`INSERT INTO node_release_checkpoints
    (repository, index_sequence, metadata_digest, updated_at)
    VALUES ('verico-node', ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(repository) DO UPDATE SET
      index_sequence = excluded.index_sequence,
      metadata_digest = excluded.metadata_digest,
      updated_at = CURRENT_TIMESTAMP
    WHERE excluded.index_sequence > node_release_checkpoints.index_sequence
       OR (excluded.index_sequence = node_release_checkpoints.index_sequence
           AND excluded.metadata_digest = node_release_checkpoints.metadata_digest)
    RETURNING index_sequence, metadata_digest`)
    .bind(index.index_sequence, digest).first<{ index_sequence: number; metadata_digest: string }>();
  return accepted?.index_sequence === index.index_sequence && accepted.metadata_digest === digest;
}

function releaseIndexPayload(index: ParsedNodeReleaseIndex): string {
  const unsigned = { ...index } as Record<string, unknown>;
  delete unsigned.signatures;
  unsigned.releases = index.releases.map((release) => ({ ...release, signatures: [] }));
  return `verico-node-release-index-v2\0${canonicalJson(unsigned)}`;
}

function releaseIndexFloor(value: string | undefined, environment: string | undefined): number {
  if (value === undefined || value === "") {
    if (environment === "development" || environment === "test") return 1;
    throw new Error("production release index floor is not configured");
  }
  if (!/^[1-9]\d{0,15}$/.test(value)) throw new Error("release index floor is invalid");
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error("release index floor is invalid");
  return result;
}

function compareSemver(left: string, right: string): number {
  const parse = (value: string): [number, number, number, number, string] => {
    const [withoutBuild] = value.split("+", 1);
    const [core, prerelease = ""] = withoutBuild.split("-", 2);
    const [major, minor, patch] = core.split(".").map(Number);
    return [major, minor, patch, prerelease ? 0 : 1, prerelease];
  };
  const a = parse(left); const b = parse(right);
  for (let index = 0; index < 4; index += 1) {
    if (a[index] !== b[index]) return Number(a[index]) - Number(b[index]);
  }
  return String(a[4]).localeCompare(String(b[4]));
}

async function parseReleaseRoot(value: unknown, now: number): Promise<{ threshold: number; keys: Map<string, JsonWebKey> } | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const allowed = new Set(["schema_version", "repository", "root_version", "expires_at", "threshold", "keys"]);
  if (Object.keys(item).some((key) => !allowed.has(key)) || Object.keys(item).length !== allowed.size) return null;
  if (item.schema_version !== 1 || item.repository !== "verico-node" || !Number.isSafeInteger(item.root_version) || Number(item.root_version) < 1) return null;
  if (typeof item.expires_at !== "string" || !utcTimestamp(item.expires_at) || Date.parse(item.expires_at) <= now) return null;
  if (!Number.isSafeInteger(item.threshold) || Number(item.threshold) < 2 || Number(item.threshold) > 8) return null;
  if (!item.keys || typeof item.keys !== "object" || Array.isArray(item.keys)) return null;
  const descriptors = Object.entries(item.keys as Record<string, unknown>);
  if (descriptors.length < Number(item.threshold) || descriptors.length > 8) return null;
  const keys = new Map<string, JsonWebKey>();
  for (const [keyId, value] of descriptors) {
    if (!/^[a-f0-9]{64}$/.test(keyId) || !value || typeof value !== "object" || Array.isArray(value)) return null;
    const descriptor = value as Record<string, unknown>;
    if (Object.keys(descriptor).length !== 3 || descriptor.key_type !== "ecdsa-p256" || descriptor.scheme !== "ecdsa-sha2-nistp256") return null;
    const jwk = descriptor.public_key_jwk;
    if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) return null;
    const publicJwk = jwk as JsonWebKey;
    if (Object.keys(publicJwk).length !== 4) return null;
    if (publicJwk.kty !== "EC" || publicJwk.crv !== "P-256" || typeof publicJwk.x !== "string" || typeof publicJwk.y !== "string") return null;
    const point = new Uint8Array(65); point[0] = 4;
    const x = base64UrlBytes(publicJwk.x); const y = base64UrlBytes(publicJwk.y);
    if (x.length !== 32 || y.length !== 32) return null;
    point.set(x, 1); point.set(y, 33);
    if (await sha256Hex(point) !== keyId) return null;
    keys.set(keyId, { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, ext: true });
  }
  return { threshold: Number(item.threshold), keys };
}

function newestNonEquivocatingReleases(releases: NodeRelease[]): NodeRelease[] {
  const grouped = new Map<string, NodeRelease[]>();
  for (const release of releases) {
    const key = `${release.channel}:${release.platform}:${release.architecture}`;
    grouped.set(key, [...(grouped.get(key) ?? []), release]);
  }
  const selected: NodeRelease[] = [];
  for (const candidates of grouped.values()) {
    const highest = Math.max(...candidates.map((item) => item.release_sequence));
    const newest = candidates.filter((item) => item.release_sequence === highest);
    // A sequence identifies the entire signed target description, not only the
    // executable.  Treat a changed URL, SBOM, provenance, source revision, or
    // validity window at the same sequence as repository equivocation too.
    if (new Set(newest.map(releasePayloadIdentity)).size !== 1) continue;
    newest.sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
    selected.push(newest[0]);
  }
  return selected.sort((a, b) => a.platform.localeCompare(b.platform) || a.architecture.localeCompare(b.architecture));
}

function releasePayloadIdentity(release: NodeRelease): string {
  const unsigned = { ...release } as Record<string, unknown>;
  delete unsigned.signatures;
  return canonicalJson(unsigned);
}

function validReleaseSignature(value: unknown): value is ReleaseSignature {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).length === 2 && typeof item.key_id === "string" && /^[a-f0-9]{64}$/.test(item.key_id)
    && typeof item.signature === "string" && /^[A-Za-z0-9_-]{86}$/.test(item.signature);
}

function utcTimestamp(value: string): boolean { return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value)); }
function base64UrlBytes(value: string): Uint8Array {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    return Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
  } catch { return new Uint8Array(); }
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}

function publicDeviceSession(row: PairingRow): Record<string, unknown> {
  return {
    schema_version: 1, pairing_id: row.id, status: row.status,
    onboarding_state: row.onboarding_state, expires_at: row.expires_at,
  };
}

function expired(row: PairingRow): boolean { return new Date(row.expires_at).getTime() <= Date.now(); }
async function expireSession(id: string): Promise<void> {
  await rawDb().prepare(`UPDATE node_pairing_sessions SET status = 'EXPIRED', onboarding_state = 'ACTION_REQUIRED',
    error_code = 'PAIRING_EXPIRED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('PENDING','APPROVED')`).bind(id).run();
}
function createUserCode(): string {
  const raw = randomNonce().replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 8);
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}
function normalizeUserCode(value: string): string {
  const code = value.trim().toUpperCase();
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) throw new InputError("Connection code is invalid");
  return code;
}
function safeId(value: string, name: string): string {
  if (!/^[A-Za-z0-9_-]{8,160}$/.test(value)) throw new InputError(`${name} is malformed`);
  return value;
}
function boundedText(value: unknown, name: string, minimum: number, maximum: number): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum) throw new InputError(`${name} is invalid`);
  return value;
}
export function isSupportedAgentVersion(value: string): boolean {
  const minimum = MINIMUM_AGENT_VERSION;
  const parse = (input: string): { core: number[]; prerelease: boolean } | null => {
    const match = input.match(/^(\d+)\.(\d+)\.(\d+)(-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/);
    return match ? { core: match.slice(1, 4).map(Number), prerelease: Boolean(match[4]) } : null;
  };
  const current = parse(value);
  const required = parse(minimum);
  if (!current || !required) return false;
  for (let index = 0; index < 3; index += 1) {
    if (current.core[index] !== required.core[index]) return current.core[index] > required.core[index];
  }
  return required.prerelease || !current.prerelease;
}
function rejectUnknown(body: Record<string, unknown>, allowed: Set<string>): void {
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length) throw new InputError(`Unsupported fields: ${unknown.join(", ")}`);
}

type PairingRow = {
  id: string; status: "PENDING" | "APPROVED" | "EXCHANGED" | "REGISTERED" | "DENIED" | "EXPIRED";
  onboarding_state: string; error_code: string | null; expires_at: string; organization_id: string | null;
  approved_by: string | null; provider_invite_id: string | null; node_id: string | null;
};

type NodeRelease = {
  metadata_version: 2; release_sequence: number; channel: "stable"; version: string; agent_version: string;
  protocol_version: 1; platform: "windows" | "linux"; architecture: "x86_64";
  artifact_type: "windows_installer" | "linux_deb"; url: string; artifact_size_bytes: number; sha256: string;
  sbom_url: string; sbom_sha256: string; provenance_url: string; provenance_sha256: string;
  signatures: ReleaseSignature[]; minimum_os_version: string; published_at: string; metadata_expires_at: string;
  source_commit: string; worker_source_commit: string; automatic_update: false;
};

type ReleaseSignature = { key_id: string; signature: string };

type ParsedNodeReleaseIndex = {
  schema_version: 2; index_sequence: number; generated_at: string; metadata_expires_at: string;
  minimum_agent_version: string; recommended_agent_version: string; supported_protocol_versions: [1];
  releases: NodeRelease[]; signatures: ReleaseSignature[];
};

function json(body: unknown, status: number, requestId: string): Response {
  return new Response(JSON.stringify(body), { status, headers: headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Request-Id": requestId }) });
}
function problem(status: number, code: string, detail: string, requestId: string): Response {
  return new Response(JSON.stringify({ type: `https://verico.example/problems/${code}`, title: code.replace(/_/g, " "), status, detail, code, request_id: requestId }), {
    status, headers: headers({ "Content-Type": "application/problem+json; charset=utf-8", "Cache-Control": "no-store", "X-Request-Id": requestId }),
  });
}
function headers(values: Record<string, string>): Headers {
  const output = new Headers(values);
  output.set("X-Content-Type-Options", "nosniff");
  output.set("Referrer-Policy", "no-referrer");
  output.set("Vary", "Cookie, Authorization");
  return output;
}
