import assert from "node:assert/strict";
import test from "node:test";

import {
  auditMissProbability,
  buildManifest,
  hashManifest,
  hashTraceLeaf,
  minimumBondMicros,
  verifyOpening,
  weightedChallengeIndices,
  type TraceLeaf,
} from "../lib/pomc";

const leaf: TraceLeaf = {
  job_id: "job_12345678",
  index: 0,
  weight: 10,
  relation: "verico.mock.prompt.v1",
  input_sha256: "1".repeat(64),
  output_sha256: "2".repeat(64),
  input: { id: "p1", prompt: "hello" },
  output: { id: "p1", text: "mock:example" },
};

test("manifest hashing is canonical and assurance changes the contract", async () => {
  const base = {
    workloadKind: "verico.mock.v1",
    modelId: "verico/mock-v1",
    modelRevision: "deterministic-mock-1",
    runtimeDigest: `sha256:${"0".repeat(63)}1`,
    inputSha256: "a".repeat(64),
    prompts: [{ id: "p1", prompt: "hello" }],
    maxOutputTokens: 128,
    requestedAssurance: "standard" as const,
  };
  const first = buildManifest(base);
  const second = buildManifest({ ...base });
  assert.equal(await hashManifest(first), await hashManifest(second));
  assert.notEqual(await hashManifest(first), await hashManifest(buildManifest({ ...base, requestedAssurance: "exact" })));
});

test("a Merkle opening is bound to the committed leaf", async () => {
  const root = await hashTraceLeaf(leaf);
  assert.equal(await verifyOpening({ leaf, path: [] }, root), true);
  assert.equal(await verifyOpening({ leaf: { ...leaf, weight: 11 }, path: [] }, root), false);
});

test("weighted challenges are deterministic and remain in range", async () => {
  const one = await weightedChallengeIndices("f".repeat(64), [1, 9, 3], 70);
  const two = await weightedChallengeIndices("f".repeat(64), [1, 9, 3], 70);
  assert.deepEqual(one, two);
  assert.equal(one.length, 70);
  assert.equal(one.every((index) => index >= 0 && index < 3), true);
  assert.equal(one.filter((index) => index === 1).length > one.filter((index) => index === 0).length, true);
});

test("published economics use bounded probabilities and integer-micro bonds", () => {
  assert.equal(auditMissProbability(0, 0.2), 1);
  assert.equal(auditMissProbability(70, 0.2) < 0.000001, true);
  assert.equal(minimumBondMicros({ payoutMicros: 800, honestCostMicros: 1_000, cheatingCostMicros: 100, decisiveAuditProbability: 0.5 }), 1_000);
});
