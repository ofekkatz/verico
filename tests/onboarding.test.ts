import assert from "node:assert/strict";
import test from "node:test";

import { canonicalJson, generateP256SigningKeyPair, sha256Hex, signP256 } from "../lib/crypto";
import {
  handleOnboardingApi, isSupportedAgentVersion, parseNodeReleaseIndex, sanitizeNodeReleases,
  verifyNodeReleaseIndex, verifyNodeReleases,
} from "../lib/onboarding/api";
import { publicNodeLifecycle, terminalNodeControl, type NodeLifecycle } from "../lib/nodes/lifecycle";
import { setRuntimeEnv } from "../lib/runtime";

const now = Date.now();
const release = {
  metadata_version: 2,
  release_sequence: 8123,
  channel: "stable",
  version: "0.2.0",
  agent_version: "0.2.0",
  protocol_version: 1,
  platform: "windows",
  architecture: "x86_64",
  artifact_type: "windows_installer",
  url: "https://downloads.verico.test/verico-node-0.2.0-windows-x86_64.exe",
  artifact_size_bytes: 123_456,
  sha256: "a".repeat(64),
  sbom_url: "https://downloads.verico.test/verico-node-0.2.0-windows-x86_64.cdx.json",
  sbom_sha256: "b".repeat(64),
  provenance_url: "https://downloads.verico.test/verico-node-0.2.0-windows-x86_64.provenance.json",
  provenance_sha256: "c".repeat(64),
  signatures: [
    { key_id: "d".repeat(64), signature: "A".repeat(86) },
    { key_id: "e".repeat(64), signature: "B".repeat(86) },
  ],
  minimum_os_version: "Windows 10 22H2",
  published_at: new Date(now - 60_000).toISOString(),
  metadata_expires_at: new Date(now + 14 * 86_400_000).toISOString(),
  source_commit: "f".repeat(40),
  worker_source_commit: "0".repeat(40),
  automatic_update: false,
};

test("compatibility advertises the network-free built-in self-test and supported hosts", async () => {
  const response = await handleOnboardingApi(
    new Request("https://verico.test/api/v1/onboarding/compatibility"), ["compatibility"], "req_test",
  );
  assert.ok(response);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.minimum_agent_version, "0.2.0");
  assert.equal(body.vista_adapter_version, "vista.builtin.linear-regression/1.0.0");
  assert.equal(body.vista_runtime_version, "verico-linear-runner/1.0.0");
  assert.deepEqual(body.supported_platforms, [
    { operating_system: "windows", architecture: "x86_64" },
    { operating_system: "linux", architecture: "x86_64" },
  ]);
});

test("release metadata is strict, HTTPS-only, finite-lived, and manual-apply", () => {
  assert.deepEqual(sanitizeNodeReleases([release], now), [release]);
  assert.deepEqual(sanitizeNodeReleases([{ ...release, url: "http://downloads.test/node.exe" }], now), []);
  assert.deepEqual(sanitizeNodeReleases([{ ...release, automatic_update: true }], now), []);
  assert.deepEqual(sanitizeNodeReleases([{ ...release, shell: "powershell -Command calc" }], now), []);
  assert.deepEqual(sanitizeNodeReleases([{ ...release, sha256: "changed" }], now), []);
  assert.deepEqual(sanitizeNodeReleases([{ ...release, metadata_expires_at: new Date(now - 1).toISOString() }], now), []);
  assert.deepEqual(sanitizeNodeReleases([{ ...release, architecture: "arm64" }], now), []);
  assert.deepEqual(sanitizeNodeReleases([{
    ...release, platform: "linux", artifact_type: "linux_deb",
    url: "https://downloads.verico.test/verico-node-0.2.0-linux-x86_64.deb",
  }], now), []);
});

test("newest release wins deterministically and sequence equivocation poisons a target", () => {
  const older = { ...release, release_sequence: release.release_sequence - 1, version: "0.0.9", sha256: "1".repeat(64) };
  assert.deepEqual(sanitizeNodeReleases([release, older], now), [release]);
  assert.deepEqual(sanitizeNodeReleases([older, release], now), [release]);
  const equivocation = { ...release, sha256: "2".repeat(64) };
  assert.deepEqual(sanitizeNodeReleases([release, equivocation], now), []);
  const provenanceEquivocation = {
    ...release,
    provenance_url: "https://downloads.verico.test/reissued.provenance.json",
  };
  assert.deepEqual(sanitizeNodeReleases([release, provenanceEquivocation], now), []);
  const sourceEquivocation = { ...release, source_commit: "1".repeat(40) };
  assert.deepEqual(sanitizeNodeReleases([sourceEquivocation, release], now), []);
  const conflictingOlder = { ...older, sha256: "3".repeat(64) };
  assert.deepEqual(sanitizeNodeReleases([older, conflictingOlder, release], now), [release]);
});

test("malformed release configuration fails closed", () => {
  assert.deepEqual(sanitizeNodeReleases(null, now), []);
  assert.deepEqual(sanitizeNodeReleases({ releases: [release] }, now), []);
  assert.deepEqual(sanitizeNodeReleases(["not-an-object"], now), []);
});

test("release discovery accepts only a current strict v2 index", () => {
  const index = {
    schema_version: 2,
    index_sequence: release.release_sequence,
    generated_at: new Date(now - 60_000).toISOString(),
    metadata_expires_at: new Date(now + 14 * 86_400_000).toISOString(),
    minimum_agent_version: "0.2.0", recommended_agent_version: "0.2.0",
    supported_protocol_versions: [1], releases: [release],
    signatures: [
      { key_id: "d".repeat(64), signature: "A".repeat(86) },
      { key_id: "e".repeat(64), signature: "B".repeat(86) },
    ],
  };
  assert.deepEqual(parseNodeReleaseIndex(index, now)?.releases, [release]);
  assert.equal(parseNodeReleaseIndex([release], now), null);
  assert.equal(parseNodeReleaseIndex({ ...index, schema_version: 1 }, now), null);
  assert.equal(parseNodeReleaseIndex({ ...index, unsigned_extension: true }, now), null);
  assert.equal(parseNodeReleaseIndex({ ...index, metadata_expires_at: new Date(now - 1).toISOString() }, now), null);
});

test("release entries and snapshot require threshold trust and a durable checkpoint", async () => {
  const pairs = await Promise.all([generateP256SigningKeyPair(), generateP256SigningKeyPair()]);
  const keys: Record<string, unknown> = {};
  const unsigned = { ...release } as Record<string, unknown>;
  delete unsigned.signatures;
  const payload = `verico-node-release-v2\0${canonicalJson(unsigned)}`;
  const signatures: Array<{ key_id: string; signature: string }> = [];
  for (const pair of pairs) {
    const point = new Uint8Array(65); point[0] = 4;
    point.set(base64UrlBytes(pair.publicJwk.x!), 1); point.set(base64UrlBytes(pair.publicJwk.y!), 33);
    const keyId = await sha256Hex(point);
    keys[keyId] = {
      key_type: "ecdsa-p256", scheme: "ecdsa-sha2-nistp256",
      public_key_jwk: { kty: "EC", crv: "P-256", x: pair.publicJwk.x, y: pair.publicJwk.y },
    };
    signatures.push({ key_id: keyId, signature: await signP256(pair.privateJwk, payload) });
  }
  const root = {
    schema_version: 1, repository: "verico-node", root_version: 1,
    expires_at: new Date(now + 365 * 86_400_000).toISOString(), threshold: 2, keys,
  };
  const signed = { ...release, signatures };
  assert.deepEqual(await verifyNodeReleases([signed], root, now), [signed]);
  assert.deepEqual(await verifyNodeReleases([{ ...signed, signatures: signatures.slice(0, 1) }], root, now), []);
  assert.deepEqual(await verifyNodeReleases([{ ...signed, url: "https://attacker.test/node.exe" }], root, now), []);

  const unsignedIndex = {
    schema_version: 2,
    index_sequence: signed.release_sequence,
    generated_at: signed.published_at,
    metadata_expires_at: signed.metadata_expires_at,
    minimum_agent_version: "0.2.0", recommended_agent_version: "0.2.0",
    supported_protocol_versions: [1], releases: [{ ...signed, signatures: [] }],
  };
  const indexPayload = `verico-node-release-index-v2\0${canonicalJson(unsignedIndex)}`;
  const indexSignatures = await Promise.all(pairs.map(async (pair, index) => ({
    key_id: signatures[index].key_id,
    signature: await signP256(pair.privateJwk, indexPayload),
  })));
  const signedIndex = { ...unsignedIndex, releases: [signed], signatures: indexSignatures };
  assert.deepEqual((await verifyNodeReleaseIndex(signedIndex, root, now))?.releases, [signed]);
  assert.equal(await verifyNodeReleaseIndex({ ...signedIndex, recommended_agent_version: "0.2.1" }, root, now), null);

  const signSnapshot = async (changes: Record<string, unknown>) => {
    const changedUnsigned: Record<string, unknown> = { ...unsigned, ...changes };
    const changedSignatures = await Promise.all(pairs.map(async (pair, index) => ({
      key_id: signatures[index].key_id,
      signature: await signP256(pair.privateJwk, `verico-node-release-v2\0${canonicalJson(changedUnsigned)}`),
    })));
    const changedRelease: Record<string, unknown> = { ...changedUnsigned, signatures: changedSignatures };
    const changedIndexUnsigned = {
      ...unsignedIndex,
      index_sequence: Number(changedRelease.release_sequence),
      releases: [{ ...changedRelease, signatures: [] }],
    };
    const changedIndexSignatures = await Promise.all(pairs.map(async (pair, index) => ({
      key_id: signatures[index].key_id,
      signature: await signP256(
        pair.privateJwk, `verico-node-release-index-v2\0${canonicalJson(changedIndexUnsigned)}`,
      ),
    })));
    return { ...changedIndexUnsigned, releases: [changedRelease], signatures: changedIndexSignatures };
  };

  let served: unknown = signedIndex;
  let checkpoint: { sequence: number; digest: string } | null = null;
  const database = {
    prepare(sql: string) {
      assert.match(sql, /INSERT INTO node_release_checkpoints/);
      return {
        bind(sequence: number, digest: string) {
          return {
            async first() {
              if (checkpoint === null || sequence > checkpoint.sequence
                || (sequence === checkpoint.sequence && digest === checkpoint.digest)) {
                checkpoint = { sequence, digest };
                return { index_sequence: sequence, metadata_digest: digest };
              }
              return null;
            },
          };
        },
      };
    },
  };
  const bucket = {
    async get() {
      const body = JSON.stringify(served);
      return { size: Buffer.byteLength(body), text: async () => body };
    },
  };
  const bindings = {
    DB: database as unknown as D1Database,
    BUCKET: bucket as unknown as R2Bucket,
    VERICO_NODE_RELEASE_INDEX_KEY: "releases/stable/index.json",
    VERICO_NODE_RELEASE_ROOT_JSON: JSON.stringify(root),
    ENVIRONMENT: "production",
  };
  const request = new Request("https://verico.test/api/v1/onboarding/releases");
  setRuntimeEnv(bindings);
  assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_floor"))?.status, 503);
  assert.equal(checkpoint, null);
  setRuntimeEnv({ ...bindings, ENVIRONMENT: undefined });
  assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_missing_env"))?.status, 503);
  setRuntimeEnv({ ...bindings, ENVIRONMENT: "prodution" });
  assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_bad_env"))?.status, 503);
  setRuntimeEnv({
    ...bindings,
    VERICO_NODE_RELEASE_INDEX_KEY: undefined,
    VERICO_NODE_RELEASES_JSON: JSON.stringify(signedIndex),
    VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE: "1",
  });
  assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_inline_prod"))?.status, 503);
  setRuntimeEnv({ ...bindings, VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE: "1" });
  try {
    assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_1"))?.status, 200);
    assert.equal((checkpoint as { sequence: number } | null)?.sequence, release.release_sequence);
    assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_2"))?.status, 200);

    served = await signSnapshot({ release_sequence: release.release_sequence - 1 });
    assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_3"))?.status, 503);
    assert.equal((checkpoint as { sequence: number } | null)?.sequence, release.release_sequence);

    served = await signSnapshot({ sha256: "9".repeat(64) });
    assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_4"))?.status, 503);
    assert.equal((checkpoint as { sequence: number } | null)?.sequence, release.release_sequence);

    served = await signSnapshot({ release_sequence: release.release_sequence + 1 });
    assert.equal((await handleOnboardingApi(request, ["releases"], "req_release_5"))?.status, 200);
    assert.equal((checkpoint as { sequence: number } | null)?.sequence, release.release_sequence + 1);
  } finally {
    globalThis.__vericoRuntimeEnv = undefined;
  }
});

test("terminal node control exposes only the fixed stop-and-unlink contract", () => {
  const lifecycle: NodeLifecycle = {
    node_id: "node_12345678", desired_state: "STOPPED", observed_state: "DRAINING",
    credential_state: "CONTROL_ONLY", work_state: "DRAINING",
    revocation_command_id: "node_command_12345678", revocation_reason: "Removed by owner",
    revocation_requested_at: "2026-08-29T00:00:00Z", revocation_acknowledged_at: null,
    revoked_at: null, control_credential_expires_at: null,
  };
  assert.deepEqual(terminalNodeControl(lifecycle), {
    command: "STOP_AND_UNLINK", command_id: "node_command_12345678",
    requested_at: "2026-08-29T00:00:00Z", acknowledged: false,
  });
  assert.equal("revocation_reason" in publicNodeLifecycle(lifecycle), false);
  assert.equal(terminalNodeControl({ ...lifecycle, desired_state: "RUNNING" }), null);
});

test("terminal-control support is mandatory for newly paired node agents", () => {
  assert.equal(isSupportedAgentVersion("0.1.99"), false);
  assert.equal(isSupportedAgentVersion("0.2.0-rc.1"), false);
  assert.equal(isSupportedAgentVersion("0.2.0"), true);
  assert.equal(isSupportedAgentVersion("1.0.0+build.7"), true);
  assert.equal(isSupportedAgentVersion("not-semver"), false);
});

function base64UrlBytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "base64url"));
}
