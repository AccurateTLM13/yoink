import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { loadExtensionScript } from './vmSources';
import { SharedStorageArea, type WorkerContextHandle } from './proofHarness';

// Phase 2 verification gate — storage & history integrity (AUD-003, AUD-017).
//
// 1. Orphaned yoink_full_* blobs are reclaimed by migration/reconciliation
//    while referenced blobs survive every history mutation.
// 2. A delayed CAPTURE_FINISHED event can never resurrect a deleted capture:
//    the UI has no chrome.storage write path at all — the worker is the single
//    writer for both namespaces.
// 3. Thumbnail failure produces an explicit placeholder state: the index stays
//    slim and never carries a full dataUrl.

const HISTORY_KEY = 'omnicapture_history';
const FULL_PREFIX = 'yoink_full_';

interface StorageWorkerHandle extends WorkerContextHandle {
  storageApi: {
    saveHistoryItem: (item: unknown) => Promise<unknown[]>;
    mutateHistory: (operation: string, payload: unknown) => Promise<{ history: unknown[] }>;
    migrateStorage: () => Promise<void>;
    reconcileHistoryStorage: () => Promise<number>;
  };
}

/** Boots an isolated background worker with the real history/reconciliation code. */
function makeStorageWorker(area: SharedStorageArea): StorageWorkerHandle {
  const worker = ((): WorkerContextHandle => {
    let onMessageListener: ((...args: unknown[]) => unknown) | null = null;
    const chrome = {
      runtime: {
        id: 'test-ext-id',
        getURL: (p: string) => `chrome-extension://test-ext-id/${p || ''}`,
        onInstalled: { addListener() {} },
        onMessage: {
          addListener: (fn: (...args: unknown[]) => unknown) => {
            onMessageListener = fn;
          },
        },
        getContexts: async () => [] as unknown[],
        sendMessage: async () => ({ ok: true }),
      },
      commands: { onCommand: { addListener() {} } },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      tabs: { onRemoved: { addListener() {} }, query: async () => [] as unknown[] },
      storage: {
        local: area.bind('worker'),
        onChanged: area.onChanged,
      },
      downloads: { download: async () => 1 },
    };
    const ctx = vm.createContext({
      chrome,
      crypto: webcrypto,
      btoa,
      atob,
      TextEncoder,
      TextDecoder,
      console,
      URL,
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(
      `${loadExtensionScript('background.js')}\n;globalThis.__storageApi = { saveHistoryItem, mutateHistory, migrateStorage, reconcileHistoryStorage };`,
      ctx
    );
    return {
      ctx,
      chrome,
      onMessage: (...args) => (onMessageListener as (...a: unknown[]) => unknown)(...args),
      api: (ctx as unknown as Record<string, unknown>).__proofApi as never,
    };
  })();

  return {
    ...worker,
    storageApi: (worker.ctx as unknown as { __storageApi: StorageWorkerHandle['storageApi'] }).__storageApi,
  };
}

describe('AUD-003: single storage writer & orphan reclamation', () => {
  test('migration deletes orphaned yoink_full_* blobs and keeps every referenced original', async () => {
    const area = new SharedStorageArea();
    await area.bind('seed').set({
      [HISTORY_KEY]: [
        { id: 'kept_a', title: 'A', url: '', timestamp: 1, width: 10, height: 10, mode: 'full', format: 'png' },
        { id: 'kept_b', title: 'B', url: '', timestamp: 2, width: 10, height: 10, mode: 'full', format: 'png' },
      ],
      [`${FULL_PREFIX}kept_a`]: 'original_a',
      [`${FULL_PREFIX}kept_b`]: 'original_b',
      [`${FULL_PREFIX}orphan_1`]: 'deleted_after_failed_write',
      [`${FULL_PREFIX}orphan_2`]: 'deleted_after_user_action',
    });
    const worker = makeStorageWorker(area);

    await worker.storageApi.migrateStorage();

    assert.equal(area.snapshot(`${FULL_PREFIX}kept_a`), 'original_a');
    assert.equal(area.snapshot(`${FULL_PREFIX}kept_b`), 'original_b');
    assert.equal(area.snapshot(`${FULL_PREFIX}orphan_1`), undefined, 'orphaned blob must be reclaimed');
    assert.equal(area.snapshot(`${FULL_PREFIX}orphan_2`), undefined, 'orphaned blob must be reclaimed');
    const history = area.snapshot(HISTORY_KEY) as Array<Record<string, unknown>>;
    assert.equal(history.length, 2);
    assert.ok(!('dataUrl' in history[0]), 'migrated index entries never carry the payload (AUD-017)');
  });

  test('every history mutation reconciles orphans; referenced blobs always survive', async () => {
    const area = new SharedStorageArea();
    const worker = makeStorageWorker(area);

    // Seed an orphan that predates the worker.
    await area.bind('seed').set({ [`${FULL_PREFIX}ghost`]: 'haunted' });

    // save: keeps its own blob, reclaims the ghost.
    await worker.storageApi.saveHistoryItem({ id: 'one', title: 'One', dataUrl: 'data:image/png;base64,ONE' });
    assert.equal(area.snapshot(`${FULL_PREFIX}one`), 'data:image/png;base64,ONE');
    assert.equal(area.snapshot(`${FULL_PREFIX}ghost`), undefined);

    // A second save reconciles again without touching the first blob.
    await worker.storageApi.saveHistoryItem({ id: 'two', title: 'Two', dataUrl: 'data:image/png;base64,TWO' });
    assert.equal(area.snapshot(`${FULL_PREFIX}one`), 'data:image/png;base64,ONE');
    assert.equal(area.snapshot(`${FULL_PREFIX}two`), 'data:image/png;base64,TWO');

    // update: no blob is dropped.
    await worker.storageApi.mutateHistory('update', { id: 'one', updates: { ocrText: 'scanned' } });
    assert.equal(area.snapshot(`${FULL_PREFIX}one`), 'data:image/png;base64,ONE');

    // delete: removes the referenced blob and any strays.
    await area.bind('seed').set({ [`${FULL_PREFIX}stray`]: 'stray' });
    await worker.storageApi.mutateHistory('delete', { id: 'two' });
    assert.equal(area.snapshot(`${FULL_PREFIX}two`), undefined);
    assert.equal(area.snapshot(`${FULL_PREFIX}stray`), undefined);
    assert.equal(area.snapshot(`${FULL_PREFIX}one`), 'data:image/png;base64,ONE');

    // clear: empties both namespaces completely.
    await worker.storageApi.mutateHistory('clear', {});
    assert.equal(area.snapshot(`${FULL_PREFIX}one`), undefined);
    assert.ok(!(Array.isArray(area.snapshot(HISTORY_KEY)) && (area.snapshot(HISTORY_KEY) as unknown[]).length > 0));
  });

  test('worker startup reconciliation sweeps orphans left by previous sessions', async () => {
    const area = new SharedStorageArea();
    await area.bind('seed').set({
      [HISTORY_KEY]: [{ id: 'live', title: 'Live', url: '', timestamp: 1, width: 8, height: 8, mode: 'full', format: 'png' }],
      [`${FULL_PREFIX}live`]: 'current',
      [`${FULL_PREFIX}dead`]: 'stale_from_last_session',
    });
    // Booting the worker runs the startup reconciliation (top-level call).
    makeStorageWorker(area);
    // Give the boot reconciliation promise a moment to drain.
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(area.snapshot(`${FULL_PREFIX}live`), 'current');
    assert.equal(area.snapshot(`${FULL_PREFIX}dead`), undefined, 'startup reconciliation must reclaim session leftovers');
  });

  test('a delayed CAPTURE_FINISHED event cannot resurrect a deleted capture', async () => {
    const area = new SharedStorageArea();
    const worker = makeStorageWorker(area);

    // The capture completes: the worker (single writer) persists index + blob.
    await worker.storageApi.saveHistoryItem({ id: 'late', title: 'Late', dataUrl: 'data:image/png;base64,LATE' });
    assert.ok(area.snapshot(`${FULL_PREFIX}late`));

    // The user deletes it before the delayed broadcast event arrives.
    await worker.storageApi.mutateHistory('delete', { id: 'late' });
    assert.equal(area.snapshot(`${FULL_PREFIX}late`), undefined);

    // The delayed event now arrives in the UI. The UI must have NO storage
    // write path left: its only reaction is in-memory state. Prove it with a
    // chrome.storage trap while running the real UI storage module end-to-end.
    const uiSetCalls: string[] = [];
    const previousChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'test-ext-id',
        sendMessage: (message: { action?: string; payload?: unknown }) =>
          new Promise((resolve) => {
            worker.onMessage(
              message,
              { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/index.html?tab=true' },
              resolve
            );
          }),
      },
      storage: {
        local: {
          get: (keys: string | string[]) => area.bind('ui').get(keys),
          set: (values: Record<string, unknown>) => {
            uiSetCalls.push(...Object.keys(values));
            return Promise.reject(new Error('The UI must never write chrome.storage.local (AUD-003).'));
          },
          remove: (keys: string | string[]) => {
            uiSetCalls.push(`remove:${String(keys)}`);
            return Promise.reject(new Error('The UI must never remove chrome.storage.local keys (AUD-003).'));
          },
        },
        onChanged: area.onChanged,
      },
    };
    const storage = await import('../src/utils/storage');
    try {
      // A different capture finishing through the UI path routes entirely
      // through the worker and never touches chrome.storage directly.
      const history = await storage.addHistoryItem({
        id: 'next',
        title: 'Next',
        url: '',
        dataUrl: 'data:image/png;base64,NEXT',
        timestamp: Date.now(),
        width: 10,
        height: 10,
        mode: 'visible',
        format: 'png',
      });
      assert.equal(uiSetCalls.length, 0, 'the UI storage module must never write chrome.storage.local');
      assert.ok(history.some((entry) => entry.id === 'next'));
      assert.equal(area.snapshot(`${FULL_PREFIX}next`), 'data:image/png;base64,NEXT');

      // The deleted capture stays deleted — nothing resurrected it.
      assert.equal(area.snapshot(`${FULL_PREFIX}late`), undefined);
    } finally {
      (globalThis as { chrome?: unknown }).chrome = previousChrome;
    }

    // Source-level lock: the resurrecting calls are gone from the UI surface.
    const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(
      appSource,
      /saveFullResolutionImage/,
      'the CAPTURE_FINISHED listener and capture handlers must never write yoink_full_* keys'
    );
    const storageSource = readFileSync(new URL('../src/utils/storage.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(
      storageSource,
      /export async function saveFullResolutionImage/,
      'the UI must not export a direct full-image storage writer'
    );
    assert.doesNotMatch(
      storageSource,
      /storage\.local\.set\(\{\s*\[\s*key\s*\]/,
      'the UI must never set a raw yoink_full_* key in chrome.storage.local'
    );
  });
});

describe('AUD-017: slim index, honest thumbnails', () => {
  const previousChrome = (globalThis as { chrome?: unknown }).chrome;

  after(() => {
    (globalThis as { chrome?: unknown }).chrome = previousChrome;
  });

  test('thumbnail failure keeps the index bounded and never stores the full dataUrl', async () => {
    const area = new SharedStorageArea();
    const worker = makeStorageWorker(area);
    const payload = `data:image/png;base64,${'A'.repeat(20000)}`;

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'test-ext-id',
        sendMessage: (message: { action?: string; payload?: unknown }) =>
          new Promise((resolve) => {
            worker.onMessage(
              message,
              { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/index.html?tab=true' },
              resolve
            );
          }),
      },
      storage: {
        local: {
          get: (keys: string | string[]) => area.bind('ui').get(keys),
          set: () => Promise.reject(new Error('The UI must never write chrome.storage.local (AUD-003).')),
          remove: () => Promise.reject(new Error('The UI must never remove chrome.storage.local keys (AUD-003).')),
        },
        onChanged: area.onChanged,
      },
    };
    const storage = await import('../src/utils/storage');

    // Node has no DOM, so thumbnail generation fails deterministically here.
    const history = await storage.addHistoryItem({
      id: 'thumbfail',
      title: 'Thumbnail Failure',
      url: '',
      dataUrl: payload,
      timestamp: Date.now(),
      width: 1920,
      height: 1080,
      mode: 'full',
      format: 'png',
    });

    const entry = history.find((item) => item.id === 'thumbfail');
    assert.ok(entry, 'the capture lands in the index');
    assert.equal(entry!.thumbnailUrl, '', 'failed thumbnails are reported as an explicit empty state');
    assert.equal(entry!.thumbnailFailed, true, 'the failure is flagged explicitly (AUD-017)');

    // The persisted index entry is slim: no dataUrl payload anywhere.
    const storedHistory = area.snapshot(HISTORY_KEY) as Array<Record<string, unknown>>;
    const storedEntry = storedHistory.find((item) => item.id === 'thumbfail');
    assert.ok(storedEntry);
    assert.ok(!('dataUrl' in storedEntry), 'the index must never persist the image payload');
    const indexBytes = JSON.stringify(storedHistory).length;
    assert.ok(
      indexBytes < payload.length,
      `index size (${indexBytes} bytes) must stay bounded far below the payload (${payload.length} bytes)`
    );

    // The full image lives only under its dedicated blob key.
    assert.equal(area.snapshot(`${FULL_PREFIX}thumbfail`), payload);
    assert.equal(await storage.getFullResolutionImage('thumbfail'), payload);
  });

  test('CaptureThumbnail renders a placeholder instead of pulling the full image', () => {
    const source = readFileSync(
      new URL('../src/components/studio/CaptureThumbnail.tsx', import.meta.url),
      'utf8'
    );

    assert.doesNotMatch(
      source,
      /getFullResolutionImage/,
      'gallery thumbnails must never fetch the full-resolution original'
    );
    assert.doesNotMatch(
      source,
      /item\.dataUrl/,
      'the component must never fall back to the raw payload'
    );
    assert.match(source, /resolvedFullDataUrl/, 'a parent-resolved original may be displayed deliberately');
    // The missing-thumbnail placeholder path exists and is reachable when no
    // thumbnail and no parent-resolved original are available.
    assert.match(source, /preview unavailable/, 'placeholder carries an accessible label');
    assert.match(source, /loadFailed/, 'broken thumbnails degrade to the placeholder, not the original');
  });
});
