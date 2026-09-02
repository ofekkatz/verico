import { drizzle } from "drizzle-orm/d1";
import * as schema from "@/db/schema";
import { runtimeEnv } from "./runtime";

export function rawDb(): D1Database {
  return runtimeEnv().DB;
}

export function ormDb() {
  return drizzle(rawDb(), { schema });
}

export async function applyRateLimit(key: string, limit: number, windowSeconds = 60): Promise<boolean> {
  const db = rawDb();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + windowSeconds * 1_000).toISOString();
  const result = await db.prepare(`
    INSERT INTO rate_limits (key, count, expires_at)
    VALUES (?, 1, ?)
    ON CONFLICT(key) DO UPDATE SET
      count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
      expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
    RETURNING count
  `).bind(key, expiresAt, now.toISOString(), now.toISOString()).first<{ count: number }>();
  return (result?.count ?? limit + 1) <= limit;
}

export async function insertAuditEvent(input: {
  actorType: string;
  actorId: string;
  action: string;
  objectType: string;
  objectId: string;
  requestId: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const { randomId } = await import("./crypto");
  await rawDb().prepare(`
    INSERT INTO audit_events
      (id, actor_type, actor_id, action, object_type, object_id, request_id, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    randomId("audit"), input.actorType, input.actorId, input.action,
    input.objectType, input.objectId, input.requestId,
    JSON.stringify(input.metadata ?? {}),
  ).run();
}
