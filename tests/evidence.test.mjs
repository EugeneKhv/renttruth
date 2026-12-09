import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEvidenceProcessor, evidenceFormat, encryptEvidence, decryptEvidence, syntheticPng } from "./evidence-integration.mjs";
import { verifyEvidencePipeline } from "../scripts/evidence/smoke.mjs";

test("evidence encryption authenticates ciphertext and its object ID", () => {
  const id = randomUUID();
  const keys = { active: "old", keys: new Map([["old", randomBytes(32)]]) };
  const stored = encryptEvidence(id, syntheticPng, keys);
  assert.equal(stored.includes(syntheticPng), false);
  assert.notDeepEqual(stored, encryptEvidence(id, syntheticPng, keys));
  assert.deepEqual(decryptEvidence(id, stored, keys).contents, syntheticPng);
  assert.throws(() => decryptEvidence(randomUUID(), stored, keys));
  const invalidHeader = Buffer.from(stored);
  invalidHeader[5] |= 128;
  assert.throws(() => decryptEvidence(id, invalidHeader, keys));
  stored[stored.length - 1] ^= 1;
  assert.throws(() => decryptEvidence(id, stored, keys));
});

test("evidence recognizes allowed signatures and enforces the actual byte limit", () => {
  assert.equal(evidenceFormat(syntheticPng), "image/png");
  assert.equal(evidenceFormat(Buffer.from("ffd8ffe000000000", "hex")), "image/jpeg");
  assert.equal(evidenceFormat(Buffer.from("%PDF-1.7")), "application/pdf");
  assert.throws(() => evidenceFormat(Buffer.alloc(10_000_001)), /size/);
  assert.throws(() => evidenceFormat(Buffer.from("synthetic unsupported input")), /format/);
});

test("Linux evidence sandbox and ClamAV process synthetic PDF, PNG and JPEG", {
  skip: process.platform !== "linux" || !process.env.RENTTRUTH_TEST_EVIDENCE_CLAMD_SOCKET,
  timeout: 120_000,
}, async () => {
  const script = fileURLToPath(new URL("../scripts/evidence/sanitize.py", import.meta.url));
  const processEvidence = createEvidenceProcessor(process.env.RENTTRUTH_TEST_EVIDENCE_CLAMD_SOCKET, script);
  await verifyEvidencePipeline(processEvidence, evidenceFormat);
});
