import assert from "node:assert/strict";
import test from "node:test";

import { handleApi } from "../lib/api";
import { setRuntimeEnv, type VericoEnv } from "../lib/runtime";

class EnrollmentPolicyDb {
  readonly queries: string[] = [];

  prepare(sql: string) {
    this.queries.push(sql);
    return {
      bind: (...values: unknown[]) => {
        void values;
        return { first: async () => {
          if (sql.includes("INSERT INTO rate_limits")) return { count: 1 };
          if (sql.includes("FROM provider_invites i JOIN users u")) {
            return {
              id: "invite_manual_12345678",
              organization_id: "org_provider_12345678",
              created_by: "user_provider_12345678",
              pairing_id: null,
              pairing_public_key: null,
            };
          }
          throw new Error(`Unexpected enrollment-policy query: ${sql}`);
        } };
      },
    };
  }
}

function install(environment?: string): EnrollmentPolicyDb {
  const database = new EnrollmentPolicyDb();
  setRuntimeEnv({
    DB: database as unknown as D1Database,
    BUCKET: {} as R2Bucket,
    ...(environment === undefined ? {} : { ENVIRONMENT: environment }),
  } as VericoEnv);
  return database;
}

function post(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://verico.test/api/v1/${path}`, {
    method: "POST",
    headers: { Origin: "https://verico.test", ...headers },
  });
}

test("manual provider invitations are unavailable outside explicit development environments", async () => {
  for (const environment of [undefined, "production", "prodution"]) {
    const database = install(environment);
    const response = await handleApi(post("provider/invitations"));
    assert.equal(response.status, 404);
    assert.equal((await response.json() as { title: string }).title, "not_found");
    assert.equal(database.queries.length, 0);
  }
});

test("legacy enrollment fails closed when the environment binding is absent or misspelled", async () => {
  for (const environment of [undefined, "production", "prodution"]) {
    const database = install(environment);
    const response = await handleApi(post("nodes/register", {
      "X-Verico-Enrollment-Token": "vc_invite_manual-legacy-token-12345678",
    }));
    assert.equal(response.status, 410);
    assert.equal((await response.json() as { title: string }).title, "legacy_enrollment_disabled");
    assert.equal(database.queries.filter((sql) => sql.includes("INSERT INTO rate_limits")).length, 1);
  }
});

test("the obsolete worker scheduler is unreachable outside explicit development environments", async () => {
  for (const environment of [undefined, "production", "prodution"]) {
    const database = install(environment);
    for (const path of [
      "leases/claim",
      "leases/lease_legacy_12345678/heartbeat",
      "leases/lease_legacy_12345678/commit",
      "leases/lease_legacy_12345678/complete",
    ]) {
      const response = await handleApi(post(path, {
        Authorization: "Bearer vc_node_legacy-token-12345678",
      }));
      assert.equal(response.status, 410);
      assert.equal((await response.json() as { title: string }).title, "legacy_worker_api_disabled");
    }
    assert.equal(database.queries.length, 0);
  }
});

test("production cannot reserve work for the disabled legacy scheduler", async () => {
  for (const environment of [undefined, "production", "prodution"]) {
    const database = install(environment);
    const response = await handleApi(post("jobs"));
    assert.equal(response.status, 410);
    assert.equal((await response.json() as { title: string }).title, "legacy_job_api_disabled");
    assert.equal(database.queries.length, 0);
  }
});

test("maintenance and forced-development seams fail closed on an unknown environment", async () => {
  for (const environment of [undefined, "production", "prodution"]) {
    const database = install(environment);
    const response = await handleApi(post("vista/maintenance/reap"));
    assert.equal(response.status, 404);
    assert.equal((await response.json() as { title: string }).title, "not_found");
    assert.equal(database.queries.length, 0);
  }
});

test("production VISTA registration rejects a valid manual pass before accepting a profile", async () => {
  for (const environment of [undefined, "production", "prodution"]) {
    install(environment);
    const response = await handleApi(post("vista/nodes/register", {
      "X-Verico-Enrollment-Token": "vc_invite_manual-provider-token-12345678",
    }));
    assert.equal(response.status, 410);
    assert.equal((await response.json() as { title: string }).title, "pairing_required");
  }
});

test("explicit test mode keeps the local manual-pass sample reachable", async () => {
  install("test");
  const response = await handleApi(post("vista/nodes/register", {
    "X-Verico-Enrollment-Token": "vc_invite_manual-provider-token-12345678",
  }));
  assert.equal(response.status, 400);
  assert.equal((await response.json() as { title: string }).title, "invalid_request");
});
