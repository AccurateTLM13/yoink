import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateProofIdentity,
  isValidProofIdentity,
  PROOF_STORAGE_KEY,
} from '../src/utils/proof-core.js';
import { SharedStorageArea, makeWorkerContext, type WorkerContextHandle } from './proofHarness';

// AUD-001 verification gate — UI context.
//
// The UI proof module (src/utils/proof.ts) is loaded with a chrome mock that
// bridges chrome.runtime.sendMessage into a real background-worker VM sharing
// one storage mock. The UI must:
//   1. request identities from the worker and never generate or write storage;
//   2. migrate a legacy localStorage identity through the worker, then remove
//      the localStorage copy;
//   3. invalidate its cached identity from chrome.storage.onChanged broadcasts.

const area = new SharedStorageArea();
const worker: WorkerContextHandle = makeWorkerContext(area, 'test-ext-id');

let uiStorageWrites = 0;
const removedLocalStorageKeys: string[] = [];
const localStorageData = new Map<string, string>();

const previousChrome = (globalThis as { chrome?: unknown }).chrome;
const previousLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

(globalThis as { chrome?: unknown }).chrome = {
  runtime: {
    sendMessage: (
      message: { action?: string; payload?: unknown },
      callback: (response: unknown) => void
    ) => {
      // Bridge the UI message into the real worker VM (sender = extension page).
      worker.onMessage(
        message,
        { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/index.html?tab=true' },
        callback
      );
    },
  },
  storage: {
    local: {
      // The UI may read the authoritative storage copy but must never write it.
      get: (keys: string | string[]) => area.bind('ui').get(keys),
      set: () => {
        uiStorageWrites++;
        return Promise.reject(new Error('The UI must never write identity storage.'));
      },
      remove: () => {
        uiStorageWrites++;
        return Promise.reject(new Error('The UI must never remove identity storage.'));
      },
    },
    onChanged: area.onChanged,
  },
};

(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => localStorageData.get(k) ?? null,
  setItem: (k: string, v: string) => localStorageData.set(k, v),
  removeItem: (k: string) => {
    removedLocalStorageKeys.push(k);
    localStorageData.delete(k);
  },
};

after(() => {
  (globalThis as { chrome?: unknown }).chrome = previousChrome;
  (globalThis as { localStorage?: unknown }).localStorage = previousLocalStorage;
});

// Import the UI proof module AFTER the chrome mock exists so its module-level
// chrome.storage.onChanged cache-invalidation listener binds to this mock.
const proof = await import('../src/utils/proof');

describe('AUD-001: UI requests identities from the background worker', () => {
  test('legacy localStorage identity is adopted by the worker, then the local copy is removed', async () => {
    const legacy = await generateProofIdentity();
    localStorageData.set(PROOF_STORAGE_KEY, JSON.stringify(legacy));

    const identity = await proof.getOrCreateProofIdentity();
    assert.ok(isValidProofIdentity(identity));
    assert.equal(
      identity.keyFingerprint,
      legacy.keyFingerprint,
      'the UI must surface the migrated legacy identity, not a new key'
    );
    assert.equal(identity.pubRawB64Url, legacy.pubRawB64Url);
    assert.ok(
      removedLocalStorageKeys.includes(PROOF_STORAGE_KEY),
      'the obsolete localStorage copy must be removed'
    );
    assert.equal(localStorageData.size, 0);

    const stored = area.snapshot(PROOF_STORAGE_KEY) as { keyFingerprint?: string } | undefined;
    assert.ok(stored?.keyFingerprint, 'the worker must persist the adopted identity');
    assert.equal(stored!.keyFingerprint, legacy.keyFingerprint);
    assert.equal(
      area.writes.filter((w) => w.key === PROOF_STORAGE_KEY).every((w) => w.writer.startsWith('worker:')),
      true,
      'only the worker context may write identity storage'
    );
    assert.equal(uiStorageWrites, 0, 'the UI must never write or remove identity storage');
  });

  test('UI and worker calls race into the worker lock and converge on one identity', async () => {
    const [uiIdentity, workerIdentity] = await Promise.all([
      proof.getOrCreateProofIdentity(),
      worker.api.getOrCreateProofIdentity(),
    ]);
    assert.ok(uiIdentity);
    assert.ok(workerIdentity);
    assert.equal(uiIdentity!.keyFingerprint, workerIdentity!.keyFingerprint);
    assert.equal(uiIdentity!.pubRawB64Url, workerIdentity!.pubRawB64Url);
    assert.equal(uiStorageWrites, 0);
    assert.equal(
      area.writes.filter((w) => w.key === PROOF_STORAGE_KEY).length,
      1,
      'exactly one identity creation — already performed during migration'
    );
  });

  test('UI cache invalidates from chrome.storage.onChanged when the worker replaces the key', async () => {
    const before = await proof.getOrCreateProofIdentity();
    const replacement = await generateProofIdentity();
    assert.notEqual(replacement.keyFingerprint, before!.keyFingerprint);

    // Worker replaces the stored identity; the mock broadcasts onChanged.
    await area.bind('worker:test-ext-id').set({ [PROOF_STORAGE_KEY]: replacement });

    const uiAfter = await proof.getOrCreateProofIdentity();
    const workerAfter = await worker.api.getOrCreateProofIdentity();
    assert.equal(uiAfter!.keyFingerprint, replacement.keyFingerprint);
    assert.equal(workerAfter!.keyFingerprint, replacement.keyFingerprint);
  });

  test('UI proof adapter contains no key generation or localStorage persistence path', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../src/utils/proof.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(
      source,
      /generateProofIdentity\s*\(/,
      'the UI adapter must never generate ECDSA keys itself'
    );
    assert.doesNotMatch(
      source,
      /crypto\.subtle\.generateKey/,
      'raw key generation is reserved for the shared core used by the worker'
    );
    assert.doesNotMatch(
      source,
      /localStorage\.setItem/,
      'the UI must never persist identity material to localStorage'
    );
    assert.doesNotMatch(
      source,
      /chrome\.storage\.local\.set/,
      'the UI must never write identity storage directly'
    );
  });
});
