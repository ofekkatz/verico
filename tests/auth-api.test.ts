import assert from "node:assert/strict";
import test from "node:test";

import { handleApi } from "../lib/api";
import { AuthInputError, revokeBrowserSession, sessionCookie, switchBrowserSessionAccount, type BrowserSessionPrincipal } from "../lib/auth";
import { setRuntimeEnv } from "../lib/runtime";

const accountRow = {
  session_id: "ses_active0001",
  id: "usr_active0001",
  organization_id: "org_active0001",
  email: "active@example.com",
  display_name: "Active User",
  account_type: "buyer",
  role: "owner",
  created_at: "2026-08-29T00:00:00.000Z",
};

function installSessionDb(sessionPresent: boolean): void {
  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      return {
        bind(...values: unknown[]) { bindings = values; void bindings; return this; },
        async first() {
          if (sql.includes("FROM auth_sessions s JOIN users u")) return sessionPresent ? accountRow : null;
          return null;
        },
        async run() { return { success: true, meta: {}, results: [] }; },
      };
    },
    async batch() { return []; },
  };
  setRuntimeEnv({ DB: db as unknown as D1Database, BUCKET: {} as R2Bucket, ENVIRONMENT: "test" });
}

function authRequest(path: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Request {
  return new Request(`https://verico.test/api/v1/auth/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://verico.test",
      Cookie: "verico_session=vc_session_active-browser-token-000000000000",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

test("sign-in and signup reject accidental credential mutations over an active session", async () => {
  installSessionDb(true);
  const signin = await handleApi(authRequest("signin", { email: "other@example.com", password: "password" }));
  assert.equal(signin.status, 409);
  assert.equal((await signin.json() as { title: string }).title, "active_session");

  const signup = await handleApi(authRequest("signup", {}));
  assert.equal(signup.status, 409);
  assert.equal((await signup.json() as { title: string }).title, "active_session");
});

test("account switching requires matching explicit body and header intent", async () => {
  installSessionDb(true);
  const bodyOnly = await handleApi(authRequest("signin", {
    email: "other@example.com", password: "password", switch_account: true,
  }));
  assert.equal(bodyOnly.status, 400);
  assert.equal((await bodyOnly.json() as { title: string }).title, "invalid_switch_intent");

  installSessionDb(false);
  const missingSession = await handleApi(authRequest("signin", {
    email: "other@example.com", password: "password", switch_account: true,
  }, { "X-Verico-Auth-Intent": "switch-account" }));
  assert.equal(missingSession.status, 409);
  assert.equal((await missingSession.json() as { title: string }).title, "switch_session_missing");
});

test("auth responses are explicitly uncacheable and vary by browser/API credentials", async () => {
  installSessionDb(false);
  const response = await handleApi(new Request("https://verico.test/api/v1/auth/me"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(response.headers.get("pragma"), "no-cache");
  assert.equal(response.headers.get("expires"), "0");
  assert.match(response.headers.get("vary") ?? "", /Cookie/);
  assert.match(response.headers.get("vary") ?? "", /Authorization/);
});

test("authenticated requests cannot cross a stale browser account boundary", async () => {
  installSessionDb(true);
  const response = await handleApi(new Request("https://verico.test/api/v1/nodes", {
    headers: {
      Cookie: "verico_session=vc_session_active-browser-token-000000000000",
      "X-Verico-Expected-Account": "usr_different001",
    },
  }));
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { title: string }).title, "account_context_changed");
});

test("session cookies retain browser-only security attributes", () => {
  const cookie = sessionCookie(new Request("https://verico.test/"), "vc_session_example", "2030-01-01T00:00:00.000Z");
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
});

test("sign-out invalidation and its audit are submitted as one batch", async () => {
  let statementCount = 0;
  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      return {
        bind(...values: unknown[]) { bindings = values; return this; },
        async first() {
          statementCount += 1;
          if (sql.includes("UPDATE auth_sessions")) {
            assert.equal(bindings[1], accountRow.session_id);
            assert.equal(bindings[2], "active-token-hash");
            return { id: accountRow.session_id };
          }
          assert.match(sql, /INSERT INTO audit_events/);
          return null;
        },
      };
    },
    async batch(statements: unknown[]) {
      assert.equal(statements.length, 2);
      const output = [];
      for (const statement of statements as Array<{ first(): Promise<unknown> }>) {
        const row = await statement.first();
        output.push({ success: true, meta: {}, results: row ? [row] : [] });
      }
      return output;
    },
  };
  setRuntimeEnv({ DB: db as unknown as D1Database, BUCKET: {} as R2Bucket, ENVIRONMENT: "test" });
  const session: BrowserSessionPrincipal = {
    type: "customer", actorId: accountRow.id, organizationId: accountRow.organization_id,
    role: "owner", accountType: "buyer", displayName: accountRow.display_name,
    email: accountRow.email, scopes: new Set(), sessionId: accountRow.session_id,
    tokenHash: "active-token-hash",
  };
  await revokeBrowserSession({ session, requestId: "req_signouttest" });
  assert.equal(statementCount, 2);
});

test("concurrent account switches use a one-winner compare-and-swap", async () => {
  const password = "correct-password";
  const salt = "salt_for_auth_test";
  const passwordHash = await pbkdf2(password, salt, 1);
  let active = true;
  let rotations = 0;
  const db = {
    prepare(sql: string) {
      let bindings: unknown[] = [];
      return {
        bind(...values: unknown[]) { bindings = values; return this; },
        async first() {
          if (sql.includes("FROM users WHERE email")) return {
            ...accountRow,
            password_hash: passwordHash,
            password_salt: salt,
            password_iterations: 1,
          };
          if (sql.includes("UPDATE auth_sessions") && sql.includes("RETURNING id")) {
            assert.equal(bindings[0], accountRow.id);
            assert.equal(bindings[4], accountRow.session_id);
            assert.equal(bindings[5], "old-token-hash");
            if (!active) return null;
            active = false; rotations += 1;
            return { id: accountRow.session_id };
          }
          return null;
        },
      };
    },
    async batch(statements: unknown[]) {
      const output = [];
      for (const statement of statements as Array<{ first(): Promise<unknown> }>) {
        const row = await statement.first();
        output.push({ success: true, meta: {}, results: row ? [row] : [] });
      }
      return output;
    },
  };
  setRuntimeEnv({ DB: db as unknown as D1Database, BUCKET: {} as R2Bucket, ENVIRONMENT: "test" });

  const switchOnce = () => switchBrowserSessionAccount({
    email: accountRow.email,
    password,
    userAgent: "auth-test",
    currentSessionId: accountRow.session_id,
    currentTokenHash: "old-token-hash",
    previousUserId: accountRow.id,
    requestId: "req_authswitch",
  });
  const results = await Promise.allSettled([switchOnce(), switchOnce()]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejection = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
  assert.equal(rejection.reason instanceof AuthInputError, true);
  assert.equal((rejection.reason as AuthInputError).code, "switch_session_changed");
  assert.equal(rotations, 1);
});

async function pbkdf2(password: string, salt: string, iterations: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations }, key, 256);
  return Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
