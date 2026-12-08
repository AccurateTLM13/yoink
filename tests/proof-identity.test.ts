import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateProofIdentity, PROOF_STORAGE_KEY } from '../src/utils/proof-core.js';
import { SharedStorageArea, makeWorkerContext, type WorkerContextHandle } from './proofHarness';

// AUD-001 verification gate — single identity authority.
//
// Two isolated background-worker contexts (fresh VMs, each with its own cache
// and queue) race against ONE shared chrome.storage.local mock. Only the lease
// holder may generate, so exactly one key is created and both contexts return
// it. Replacing the stored key must converge every context without a reload.

const area = new SharedStorageArea();
const workerA: WorkerContextHandle = makeWorkerContext(area, 'ext-alpha');
const workerB: WorkerContextHandle = makeWorkerContext(area, 'ext-beta');

describe('AUD-001: background worker is the single proof identity authority', () => {
  test('two isolated worker contexts concurrently create exactly one identity and both return it', async () => {
    assert.equal(
      (area.snapshot(PROOF_STORAGE_KEY) as { keyFingerprint?: string } | undefined),
      undefined,
      'fixture: storage starts empty'
    );

    const [identityA, identityB] = await Promise.all([
      workerA.api.getOrCreateProofIdentity(),
      workerB.api.getOrCreateProofIdentity(),
    ]);

    assert.ok(identityA, 'context A must obtain an identity');
    assert.ok(identityB, 'context B must obtain an identity');
    assert.equal(identityA!.keyFingerprint, identityB!.keyFingerprint);
    assert.equal(identityA!.pubRawB64Url, identityB!.pubRawB64Url);
    assert.equal(identityA!.privateKeyJwk.d, identityB!.privateKeyJwk.d);

    const identityWrites = area.writes.filter((w) => w.key === PROOF_STORAGE_KEY);
    assert.equal(
      identityWrites.length,
      1,
      `exactly one context must create the identity (got ${identityWrites.length} writes: ${JSON.stringify(identityWrites)})`
    );
    assert.match(identityWrites[0].writer, /^worker:/, 'only a worker context may write the identity');

    const stored = area.snapshot(PROOF_STORAGE_KEY) as { keyFingerprint?: string };
    assert.ok(stored?.keyFingerprint, 'the identity must be persisted in chrome.storage.local');
    assert.equal(stored.keyFingerprint, identityA!.keyFingerprint);

    assert.equal(
      area.snapshot('yoink_proof_identity_lock'),
      undefined,
      'the storage-backed lease must be released after creation'
    );
  });

  test('both worker contexts converge on a replaced storage key without reload', async () => {
    const before = await workerA.api.getOrCreateProofIdentity();
    assert.ok(before);

    const replacement = await generateProofIdentity();
    assert.notEqual(replacement.keyFingerprint, before!.keyFingerprint);

    // Simulate the worker replacing the key: a storage write fires
    // chrome.storage.onChanged, which must invalidate every context's cache.
    await area.bind('test').set({ [PROOF_STORAGE_KEY]: replacement });

    const [afterA, afterB] = await Promise.all([
      workerA.api.getOrCreateProofIdentity(),
      workerB.api.getOrCreateProofIdentity(),
    ]);
    assert.equal(afterA!.keyFingerprint, replacement.keyFingerprint);
    assert.equal(afterB!.keyFingerprint, replacement.keyFingerprint);
    assert.notEqual(afterA!.keyFingerprint, before!.keyFingerprint);

    // Still exactly one creation write; the replacement came from the test.
    assert.equal(area.writes.filter((w) => w.key === PROOF_STORAGE_KEY && w.writer.startsWith('worker:')).length, 1);
  });

  test('the worker refuses to adopt a legacy identity once storage already has one', async () => {
    const stored = area.snapshot(PROOF_STORAGE_KEY) as { keyFingerprint?: string };
    const legacy = await generateProofIdentity();
    assert.notEqual(legacy.keyFingerprint, stored.keyFingerprint);
    const adopted = await workerA.api.adoptLegacyProofIdentity(legacy);
    assert.equal(adopted, false, 'the stored identity always wins over a legacy candidate');
    const after = await workerA.api.getOrCreateProofIdentity();
    assert.equal(after!.keyFingerprint, stored.keyFingerprint);
  });

  test('the worker refuses structurally invalid or fingerprint-mismatched legacy identities', async () => {
    const freshArea = new SharedStorageArea();
    const worker = makeWorkerContext(freshArea, 'ext-gamma');

    assert.equal(await worker.api.adoptLegacyProofIdentity({ keyFingerprint: 'NOPE' }), false);
    assert.equal(await worker.api.adoptLegacyProofIdentity('not-an-object'), false);

    // Valid shape but a forged fingerprint that does not match the public key.
    const real = await generateProofIdentity();
    const forged = { ...real, keyFingerprint: '0000-0000-0000' };
    assert.equal(await worker.api.adoptLegacyProofIdentity(forged), false);
    assert.equal(freshArea.snapshot(PROOF_STORAGE_KEY), undefined, 'nothing may be persisted');
  });
});
