import { canonicalJson, generateP256SigningKeyPair, randomId, signP256 } from "../crypto";
import { rawDb } from "../db";

export interface CoordinatorSigningKey {
  id: string;
  publicJwk: JsonWebKey;
  privateJwk: JsonWebKey;
}

export async function activeCoordinatorSigningKey(): Promise<CoordinatorSigningKey> {
  const existing = await rawDb().prepare(`SELECT id, public_jwk_json, private_jwk_json
    FROM vista_coordinator_keys WHERE status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`)
    .first<{ id: string; public_jwk_json: string; private_jwk_json: string }>();
  if (existing) {
    return { id: existing.id, publicJwk: JSON.parse(existing.public_jwk_json) as JsonWebKey, privateJwk: JSON.parse(existing.private_jwk_json) as JsonWebKey };
  }
  const generated = await generateP256SigningKeyPair();
  const id = randomId("vista_key");
  // SECURITY: The local-first MVP keeps the coordinator signing key in the
  // server-only D1 database. Production must move this key into a managed KMS
  // or HSM, support rotation, and pin public-key history in worker releases.
  await rawDb().prepare(`INSERT INTO vista_coordinator_keys
    (id, public_jwk_json, private_jwk_json) VALUES (?, ?, ?)`)
    .bind(id, canonicalJson(generated.publicJwk), canonicalJson(generated.privateJwk)).run();
  const winner = await rawDb().prepare(`SELECT id, public_jwk_json, private_jwk_json
    FROM vista_coordinator_keys WHERE status = 'ACTIVE' ORDER BY created_at ASC LIMIT 1`)
    .first<{ id: string; public_jwk_json: string; private_jwk_json: string }>();
  if (!winner) throw new Error("Coordinator signing key could not be initialized");
  return { id: winner.id, publicJwk: JSON.parse(winner.public_jwk_json) as JsonWebKey, privateJwk: JSON.parse(winner.private_jwk_json) as JsonWebKey };
}

export async function signLeasePayload(payload: Record<string, unknown>): Promise<{
  canonical: string;
  keyId: string;
  publicJwk: JsonWebKey;
  signatureBase64: string;
}> {
  const key = await activeCoordinatorSigningKey();
  const canonical = canonicalJson(payload);
  return {
    canonical,
    keyId: key.id,
    publicJwk: key.publicJwk,
    signatureBase64: await signP256(key.privateJwk, canonical),
  };
}
