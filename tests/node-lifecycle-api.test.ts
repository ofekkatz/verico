import assert from "node:assert/strict";
import test from "node:test";

import { handleApi } from "../lib/api";
import { setRuntimeEnv } from "../lib/runtime";

type LifecycleState = {
  node_id: string;
  desired_state: "RUNNING" | "STOPPED";
  observed_state: "READY" | "DRAINING" | "STOPPED";
  credential_state: "ACTIVE" | "CONTROL_ONLY" | "REVOKED";
  work_state: "IDLE" | "DRAINING" | "STOPPED";
  revocation_command_id: string | null;
  revocation_reason: string | null;
  revocation_requested_at: string | null;
  revocation_acknowledged_at: string | null;
  revoked_at: string | null;
  control_credential_expires_at: string | null;
};

const NODE_ID = "node_lifecycle_12345678";
const ORGANIZATION_ID = "org_provider_12345678";

class LifecycleDb {
  readonly batches: string[][] = [];
  readonly auditActions: string[] = [];
  readonly auditIds = new Set<string>();
  role: "owner" | "operator";
  lifecycle: LifecycleState = {
    node_id: NODE_ID,
    desired_state: "RUNNING",
    observed_state: "READY",
    credential_state: "ACTIVE",
    work_state: "IDLE",
    revocation_command_id: null,
    revocation_reason: null,
    revocation_requested_at: null,
    revocation_acknowledged_at: null,
    revoked_at: null,
    control_credential_expires_at: null,
  };

  constructor(role: "owner" | "operator" = "owner") {
    this.role = role;
  }

  prepare(sql: string): LifecycleStatement {
    return new LifecycleStatement(this, sql);
  }

  async batch(statements: LifecycleStatement[]): Promise<D1Result<unknown>[]> {
    this.batches.push(statements.map((statement) => statement.sql));
    const results: D1Result<unknown>[] = [];
    for (const statement of statements) {
      let changes = 0;
      if (statement.sql.includes("UPDATE nodes SET status = 'disabled'")
          && this.lifecycle.desired_state !== "STOPPED") {
        const [commandId, reason] = statement.bindings as [string, string, string];
        this.lifecycle = {
          ...this.lifecycle,
          desired_state: "STOPPED",
          observed_state: "DRAINING",
          credential_state: "CONTROL_ONLY",
          work_state: "DRAINING",
          revocation_command_id: commandId,
          revocation_reason: reason,
          revocation_requested_at: "2026-08-29T00:00:00.000Z",
        };
        changes = 1;
      }
      if (statement.sql.includes("UPDATE nodes SET observed_state = 'STOPPED'")) {
        const [expiresAt, nodeId, commandId] = statement.bindings as [string, string, string];
        if (nodeId === NODE_ID && commandId === this.lifecycle.revocation_command_id
            && this.lifecycle.revocation_acknowledged_at === null) {
          changes = 1;
          this.lifecycle = {
            ...this.lifecycle,
            observed_state: "STOPPED",
            credential_state: "REVOKED",
            work_state: "STOPPED",
            revocation_acknowledged_at: "2026-08-29T00:00:01.000Z",
            revoked_at: "2026-08-29T00:00:01.000Z",
            control_credential_expires_at: expiresAt,
          };
        }
      }
      if (statement.sql.includes("INTO audit_events")) {
        const auditId = String(statement.bindings[0]);
        if (!this.auditIds.has(auditId)) {
          this.auditIds.add(auditId);
          this.auditActions.push(String(statement.bindings[3]));
          changes = 1;
        }
      }
      results.push(result(changes));
    }
    return results;
  }
}

class LifecycleStatement {
  bindings: unknown[] = [];

  constructor(readonly database: LifecycleDb, readonly sql: string) {}

  bind(...bindings: unknown[]): this {
    this.bindings = bindings;
    return this;
  }

  async first<T>(): Promise<T | null> {
    if (this.sql.includes("INSERT INTO rate_limits")) return { count: 1 } as T;
    if (this.sql.includes("FROM auth_sessions s JOIN users u")) {
      return {
        session_id: "session_lifecycle_12345678",
        id: "user_provider_12345678",
        organization_id: ORGANIZATION_ID,
        email: "provider@example.test",
        display_name: "Provider",
        account_type: "provider",
        role: this.database.role,
        created_at: "2026-08-29T00:00:00.000Z",
      } as T;
    }
    if (this.sql.includes("SELECT id FROM nodes WHERE id = ? AND organization_id = ?")) {
      return this.bindings[0] === NODE_ID && this.bindings[1] === ORGANIZATION_ID
        ? { id: NODE_ID } as T
        : null;
    }
    if (this.sql.includes("id AS node_id, desired_state")) {
      return this.bindings[0] === NODE_ID ? { ...this.database.lifecycle } as T : null;
    }
    if (this.sql.includes("SELECT id, organization_id, status, desired_state")) {
      return {
        id: NODE_ID,
        organization_id: ORGANIZATION_ID,
        status: this.database.lifecycle.desired_state === "STOPPED" ? "disabled" : "active",
        desired_state: this.database.lifecycle.desired_state,
        observed_state: this.database.lifecycle.observed_state,
        credential_state: this.database.lifecycle.credential_state,
        work_state: this.database.lifecycle.work_state,
        audit_rate_bps: 500,
        vram_mb: 0,
        trust_tier: "commodity",
      } as T;
    }
    throw new Error(`Unexpected first() SQL in lifecycle test: ${this.sql}`);
  }

  async run<T = unknown>(): Promise<D1Result<T>> {
    if (this.sql.includes("UPDATE nodes SET observed_state = 'STOPPED'")) {
      const [expiresAt, nodeId, commandId] = this.bindings as [string, string, string];
      let changed = 0;
      if (nodeId === NODE_ID && commandId === this.database.lifecycle.revocation_command_id
          && this.database.lifecycle.revocation_acknowledged_at === null) {
        changed = 1;
        this.database.lifecycle = {
          ...this.database.lifecycle,
          observed_state: "STOPPED",
          credential_state: "REVOKED",
          work_state: "STOPPED",
          revocation_acknowledged_at: "2026-08-29T00:00:01.000Z",
          revoked_at: "2026-08-29T00:00:01.000Z",
          control_credential_expires_at: expiresAt,
        };
      }
      return result<T>(changed);
    }
    if (this.sql.includes("INTO audit_events")) {
      this.database.auditActions.push(String(this.bindings[3]));
      return result<T>();
    }
    if (this.sql.includes("UPDATE auth_sessions SET last_seen_at")) return result<T>();
    throw new Error(`Unexpected run() SQL in lifecycle test: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    if (this.sql.includes("FROM nodes WHERE organization_id = ?")) {
      const hidden = this.database.lifecycle.desired_state === "STOPPED"
        && this.database.lifecycle.revocation_acknowledged_at !== null;
      const rows = hidden ? [] : [{
        id: NODE_ID,
        name: "Lifecycle test node",
        status: this.database.lifecycle.desired_state === "STOPPED" ? "disabled" : "active",
        capabilities_json: "[]",
        desired_state: this.database.lifecycle.desired_state,
        observed_state: this.database.lifecycle.observed_state,
        credential_state: this.database.lifecycle.credential_state,
        work_state: this.database.lifecycle.work_state,
        revocation_requested_at: this.database.lifecycle.revocation_requested_at,
        revocation_acknowledged_at: this.database.lifecycle.revocation_acknowledged_at,
        revoked_at: this.database.lifecycle.revoked_at,
      }];
      return result<T>(0, rows as T[]);
    }
    throw new Error(`Unexpected all() SQL in lifecycle test: ${this.sql}`);
  }
}

function result<T = unknown>(changes = 0, results: T[] = []): D1Result<T> {
  return { success: true, results, meta: { changes } } as unknown as D1Result<T>;
}

function install(database: LifecycleDb): void {
  setRuntimeEnv({
    DB: database as unknown as D1Database,
    BUCKET: {} as R2Bucket,
    ENVIRONMENT: "test",
  });
}

function ownerRequest(path: string, body: Record<string, unknown>): Request {
  return new Request(`https://verico.test/api/v1/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://verico.test",
      Cookie: "verico_session=vc_session_lifecycle-browser-token-12345678",
    },
    body: JSON.stringify(body),
  });
}

function nodeRequest(path: string, body: Record<string, unknown>): Request {
  return new Request(`https://verico.test/api/v1/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://verico.test",
      Authorization: "Bearer vc_node_lifecycle-token-12345678",
    },
    body: JSON.stringify(body),
  });
}

function ownerGet(path: string): Request {
  return new Request(`https://verico.test/api/v1/${path}`, {
    headers: {
      Cookie: "verico_session=vc_session_lifecycle-browser-token-12345678",
    },
  });
}

test("only a provider owner can permanently remove a computer", async () => {
  const database = new LifecycleDb("operator");
  install(database);
  const response = await handleApi(ownerRequest(`vista/nodes/${NODE_ID}/revoke`, {
    schema_version: 1,
    confirm_node_id: NODE_ID,
  }));
  assert.equal(response.status, 403);
  assert.equal((await response.json() as { title: string }).title, "provider_owner_required");
  assert.equal(database.lifecycle.desired_state, "RUNNING");
});

test("computer removal requires an exact node-id confirmation", async () => {
  const database = new LifecycleDb();
  install(database);
  const response = await handleApi(ownerRequest(`vista/nodes/${NODE_ID}/revoke`, {
    schema_version: 1,
    confirm_node_id: "node_some_other_machine",
  }));
  assert.equal(response.status, 422);
  assert.equal((await response.json() as { title: string }).title, "computer_removal_confirmation_required");
  assert.equal(database.lifecycle.desired_state, "RUNNING");
});

test("pairing rejects targets outside the released platform matrix with a stable code", async () => {
  for (const [platform, architecture] of [["macos", "x86_64"], ["windows", "arm64"]]) {
    const database = new LifecycleDb();
    install(database);
    const response = await handleApi(ownerRequest("onboarding/pairing-sessions", {
      schema_version: 1,
      protocol_version: 1,
      agent_version: "0.2.0",
      platform,
      architecture,
      public_key_jwk: { kty: "EC", crv: "P-256", x: "unused", y: "unused" },
    }));
    assert.equal(response.status, 422);
    assert.equal((await response.json() as { code: string }).code, "unsupported_platform");
  }
});

test("owner removal is idempotent across pending and acknowledged terminal states", async () => {
  const database = new LifecycleDb();
  install(database);
  const remove = () => handleApi(ownerRequest(`vista/nodes/${NODE_ID}/revoke`, {
    schema_version: 1,
    confirm_node_id: NODE_ID,
    reason: "Retired provider computer",
  }));

  const first = await remove();
  const firstBody = await first.json() as {
    removal_status: string;
    control_command: { command: string; command_id: string };
  };
  assert.equal(first.status, 202);
  assert.equal(firstBody.removal_status, "AWAITING_NODE_ACKNOWLEDGEMENT");
  assert.equal(firstBody.control_command.command, "STOP_AND_UNLINK");
  const commandId = firstBody.control_command.command_id as string;

  const replay = await remove();
  const replayBody = await replay.json() as {
    control_command: { command_id: string };
  };
  assert.equal(replay.status, 202);
  assert.equal(replayBody.control_command.command_id, commandId);

  const wrongAck = await handleApi(nodeRequest(
    `onboarding/nodes/${NODE_ID}/revocation-acknowledgement`,
    { schema_version: 1, command_id: "node_command_wrong_12345678", observed_state: "STOPPED" },
  ));
  assert.equal(wrongAck.status, 409);
  assert.equal((await wrongAck.json() as { code: string }).code, "control_command_mismatch");

  const ack = await handleApi(nodeRequest(
    `onboarding/nodes/${NODE_ID}/revocation-acknowledgement`,
    { schema_version: 1, command_id: commandId, observed_state: "STOPPED" },
  ));
  assert.equal(ack.status, 200);

  const acknowledgedReplay = await remove();
  const acknowledgedBody = await acknowledgedReplay.json() as {
    removal_status: string;
    lifecycle: { credential_state: string };
  };
  assert.equal(acknowledgedReplay.status, 200);
  assert.equal(acknowledgedBody.removal_status, "ACKNOWLEDGED");
  assert.equal(acknowledgedBody.lifecycle.credential_state, "REVOKED");
  assert.equal(
    database.auditActions.filter((action) => action === "vista.node.revocation.requested").length,
    1,
  );
  assert.equal(
    database.auditActions.filter((action) => action === "node.revocation.acknowledged").length,
    1,
  );

  const lifecycleBatch = database.batches[0];
  const attempt = lifecycleBatch.findIndex((sql) => sql.includes("UPDATE vista_vwu_attempts"));
  const assignment = lifecycleBatch.findIndex((sql) => sql.includes("UPDATE vista_vwus"));
  const lease = lifecycleBatch.findIndex((sql) => sql.includes("UPDATE vista_leases"));
  const legacyTask = lifecycleBatch.findIndex((sql) => sql.includes("UPDATE tasks SET status = 'queued'"));
  const legacyLease = lifecycleBatch.findIndex((sql) => sql.includes("UPDATE leases SET status = 'revoked'"));
  const stop = lifecycleBatch.findIndex((sql) => sql.includes("UPDATE nodes SET status = 'disabled'"));
  assert.equal(attempt >= 0 && attempt < assignment && assignment < lease && lease < stop, true);
  assert.equal(lease < legacyTask && legacyTask < legacyLease && legacyLease < stop, true);
});

test("dashboard node list shows pending lifecycle and hides acknowledged tombstones", async () => {
  const database = new LifecycleDb();
  install(database);
  const removal = await handleApi(ownerRequest(`vista/nodes/${NODE_ID}/revoke`, {
    schema_version: 1,
    confirm_node_id: NODE_ID,
  }));
  const removalBody = await removal.json() as {
    control_command: { command_id: string };
  };
  assert.equal(removal.status, 202);

  const pending = await handleApi(ownerGet("nodes"));
  const pendingBody = await pending.json() as {
    nodes: Array<{
      id: string;
      lifecycle: { desired_state: string; credential_state: string; work_state: string };
    }>;
  };
  assert.equal(pending.status, 200);
  assert.equal(pendingBody.nodes.length, 1);
  assert.equal(pendingBody.nodes[0].id, NODE_ID);
  assert.deepEqual(pendingBody.nodes[0].lifecycle, {
    desired_state: "STOPPED",
    observed_state: "DRAINING",
    credential_state: "CONTROL_ONLY",
    work_state: "DRAINING",
    revocation_requested_at: "2026-08-29T00:00:00.000Z",
    revocation_acknowledged_at: null,
    revoked_at: null,
  });

  const acknowledgement = await handleApi(nodeRequest(
    `onboarding/nodes/${NODE_ID}/revocation-acknowledgement`,
    {
      schema_version: 1,
      command_id: removalBody.control_command.command_id,
      observed_state: "STOPPED",
    },
  ));
  assert.equal(acknowledgement.status, 200);

  const acknowledged = await handleApi(ownerGet("nodes"));
  const acknowledgedBody = await acknowledged.json() as { nodes: unknown[] };
  assert.equal(acknowledged.status, 200);
  assert.deepEqual(acknowledgedBody.nodes, []);
});

test("control-only credentials receive terminal control but cannot use work endpoints", async () => {
  const database = new LifecycleDb();
  install(database);
  await handleApi(ownerRequest(`vista/nodes/${NODE_ID}/revoke`, {
    schema_version: 1,
    confirm_node_id: NODE_ID,
  }));
  assert.equal(database.lifecycle.credential_state, "CONTROL_ONLY");

  const claim = await handleApi(nodeRequest("vista/leases/claim", {}));
  assert.equal(claim.status, 410);
  const claimBody = await claim.json() as {
    code: string;
    control_command: { command: string };
  };
  assert.equal(claimBody.code, "node_revoked");
  assert.equal(claimBody.control_command.command, "STOP_AND_UNLINK");

  const work = await handleApi(nodeRequest(
    "vista/leases/lease_lifecycle_12345678/fail",
    { execution_token: "execution-token-12345678", code: "FAILED", reason: "test" },
  ));
  assert.equal(work.status, 401);
  assert.equal((await work.json() as { title: string }).title, "unauthorized");
});

test("node self-uninstall revokes, acknowledges, and replays idempotently", async () => {
  const database = new LifecycleDb();
  install(database);
  const revoke = () => handleApi(nodeRequest(
    `onboarding/nodes/${NODE_ID}/revoke`, { schema_version: 1 },
  ));
  for (let replay = 0; replay < 2; replay += 1) {
    const response = await revoke();
    const body = await response.json() as {
      revoked: boolean;
      lifecycle: { desired_state: string; credential_state: string };
    };
    assert.equal(response.status, 200);
    assert.equal(body.revoked, true);
    assert.equal(body.lifecycle.desired_state, "STOPPED");
    assert.equal(body.lifecycle.credential_state, "REVOKED");
  }
  assert.equal(database.auditActions.filter((action) => action === "node.self_revoked").length, 1);
});
