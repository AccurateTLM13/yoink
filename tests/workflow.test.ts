import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { downloadDataUrl } from '../src/utils/storage';
import { loadExtensionScript } from './vmSources';

// background.js and offscreen.js import the shared proof core as ES modules in
// production; the VM harness concatenates that core in front of the stripped
// sources so proof functions resolve exactly as in the built extension.
const backgroundSource = loadExtensionScript('background.js');
const offscreenSource = loadExtensionScript('offscreen.js');

function event() {
  const listeners = new Set<(...args: any[]) => void>();
  return {
    addListener: (fn: (...args: any[]) => void) => listeners.add(fn),
    removeListener: (fn: (...args: any[]) => void) => listeners.delete(fn),
    emit: (...args: any[]) => listeners.forEach((fn) => fn(...args)),
  };
}

function backgroundHarness(initial: Record<string, any> = {}) {
  const data = structuredClone(initial);
  let downloadState = 'complete';
  let storageFails = false;
  const changed = event();
  const chrome = {
    runtime: { id: 'test', getURL: (path: string) => `chrome-extension://test/${path}`, onInstalled: event(), onMessage: event(), sendMessage: async () => ({}) },
    commands: { onCommand: event() },
    alarms: { onAlarm: event(), create() { } },
    tabs: { onRemoved: event(), onUpdated: event(), setZoom: async () => { }, query: async () => [], get: async () => ({ status: 'complete' }) },
    permissions: { contains: async () => true },
    windows: {
      create: async ({ url }: { url: string }) => {
        if (url.includes('/bad')) throw new Error('Page could not be opened');
        return { id: 1, tabs: [{ id: 1 }] };
      },
      remove: async () => { },
    },
    downloads: {
      onChanged: changed,
      download: async () => 7,
      search: async () => [{ state: downloadState, error: downloadState === 'interrupted' ? 'DISK_FULL' : undefined }],
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const result: Record<string, any> = {};
          for (const key of Array.isArray(keys) ? keys : [keys]) result[key] = structuredClone(data[key]);
          return result;
        },
        getKeys: async () => Object.keys(data),
        set: async (values: Record<string, any>) => {
          if (storageFails) throw new Error('Disk unavailable');
          Object.assign(data, structuredClone(values));
        },
        remove: async (keys: string | string[]) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; },
      },
    },
  };
  const context = createContext({ chrome, crypto: webcrypto, console, setTimeout, clearTimeout, URL, structuredClone });
  runInContext(`${backgroundSource}\n;globalThis.__api = { saveHistoryItem, mutateHistory, migrateStorage, downloadSafe, finishCapture, recordCaptureFailure, handleCaptureUrlList, handleCaptureAllTabs };`, context);
  return {
    context, data, api: (context as any).__api,
    setDownloadState: (value: string) => { downloadState = value; },
    setStorageFails: (value: boolean) => { storageFails = value; },
  };
}

test('worker serializes concurrent history writes and keeps more than forty originals', async () => {
  const { api, data } = backgroundHarness();
  await Promise.all(Array.from({ length: 45 }, (_, index) => api.saveHistoryItem({
    id: `capture_${index}`, title: `Capture ${index}`, dataUrl: `data:image/png;base64,${index}`,
  })));
  assert.equal(data.omnicapture_history.length, 45);
  assert.equal(data.yoink_full_capture_0, 'data:image/png;base64,0');
  assert.equal(data.yoink_full_capture_44, 'data:image/png;base64,44');
});

test('upgrade migration reclaims orphaned full-image blobs while retaining every indexed capture (AUD-003)', async () => {
  const items = Array.from({ length: 45 }, (_, index) => ({ id: `old_${index}`, dataUrl: `original_${index}` }));
  const { api, data } = backgroundHarness({
    omnicapture_history: items,
    yoink_full_orphan: 'recoverable_no_more',
    yoink_full_old_0: 'original_0',
  });
  await api.migrateStorage();
  assert.equal(data.omnicapture_history.length, 45);
  // Referenced blobs survive migration...
  assert.equal(data.yoink_full_old_0, 'original_0');
  assert.equal(data.yoink_full_old_44, 'original_44');
  // ...and the migrated index stays slim (no dataUrl payload, AUD-017).
  assert.ok(!('dataUrl' in data.omnicapture_history[0]));
  // Unreferenced blobs are deleted instead of lingering forever.
  assert.equal(data.yoink_full_orphan, undefined, 'orphaned yoink_full_* blobs must be reclaimed');
});

test('history mutations reconcile orphaned yoink_full_* blobs (AUD-003)', async () => {
  const { api, data } = backgroundHarness({ yoink_full_stale: 'leftover', yoink_full_live: 'current' });
  // Saving a capture keeps its own blob and reclaims unrelated orphans.
  await api.saveHistoryItem({ id: 'live', title: 'Live', dataUrl: 'data:image/png;base64,LIVE' });
  assert.equal(data.yoink_full_live, 'data:image/png;base64,LIVE');
  assert.equal(data.yoink_full_stale, undefined, 'saving must reconcile pre-existing orphans');

  // Deleting the capture removes its blob; clear() sweeps any leftovers too.
  await api.mutateHistory('delete', { id: 'live' });
  assert.equal(data.yoink_full_live, undefined);
  await api.saveHistoryItem({ id: 'final', title: 'Final', dataUrl: 'data:image/png;base64,F' });
  await api.mutateHistory('clear', {});
  assert.ok(!Array.isArray(data.omnicapture_history) || data.omnicapture_history.length === 0);
  assert.equal(data.yoink_full_final, undefined, 'clear must remove every full-image blob');
});

test('download confirmation rejects interrupted downloads', async () => {
  const { api, setDownloadState } = backgroundHarness();
  await assert.doesNotReject(api.downloadSafe('data:image/png;base64,AA==', 'ok.png'));
  setDownloadState('interrupted');
  await assert.rejects(api.downloadSafe('data:image/png;base64,AA==', 'failed.png'), /DISK_FULL/);
});

test('UI downloads wait for completion and surface interrupted transfers', async () => {
  const changed = event();
  const previousChrome = (globalThis as any).chrome;
  let state = 'in_progress';
  (globalThis as any).chrome = {
    downloads: {
      download: async () => 12,
      onChanged: changed,
      search: async () => [{ state, error: state === 'interrupted' ? 'NETWORK_FAILED' : undefined }],
    },
  };
  try {
    const pending = downloadDataUrl('data:image/png;base64,AA==', 'test.png');
    setTimeout(() => changed.emit({ id: 12, state: { current: 'complete' } }), 5);
    await assert.doesNotReject(pending);
    state = 'interrupted';
    await assert.rejects(downloadDataUrl('data:image/png;base64,AA==', 'test.png'), /NETWORK_FAILED/);
  } finally {
    (globalThis as any).chrome = previousChrome;
  }
});

test('capture reports download failures and does not claim an unsaved image is safe', async () => {
  const harness = backgroundHarness();
  harness.setDownloadState('interrupted');
  const capture = {
    dataUrl: 'data:image/png;base64,AA==', thumbnailUrl: 'thumb', width: 1, height: 1,
    mode: 'visible', title: 'Test', url: 'https://example.test',
    settings: { format: 'png', filenameTemplate: 'test', autoDownload: true, copyToClipboard: false },
  };
  const item = await harness.api.finishCapture(capture);
  assert.match(item.warning, /Download could not be confirmed/);
  assert.match(harness.data.omnicapture_history[0].warning, /Download could not be confirmed/);
  harness.setStorageFails(true);
  await assert.rejects(harness.api.finishCapture(capture), /could not be saved to the gallery/i);
  harness.setDownloadState('complete');
  const downloadOnly = await harness.api.finishCapture(capture);
  assert.equal(downloadOnly.historySaved, false);
  assert.match(downloadOnly.warning, /gallery could not save/i);
});

test('capture failures remain available after the popup closes', async () => {
  const { api, data } = backgroundHarness();
  await api.recordCaptureFailure('full', new Error('The active tab changed'));
  assert.equal(data.yoink_last_capture_error.mode, 'full');
  assert.equal(data.yoink_last_capture_error.error, 'The active tab changed');
});

test('batch capture reports individual failures alongside successful results', async () => {
  const { context, api } = backgroundHarness();
  runInContext(`
    sleep = async () => {};
    waitForTabComplete = async () => {};
    captureAndEncode = async () => ({ dataUrl: 'data:image/png;base64,AA==', width: 1, height: 1 });
    finishCapture = async (o) => ({ id: o.url, title: o.title, url: o.url, dataUrl: o.dataUrl });
    openGallery = async () => {};
  `, context);
  const result = await api.handleCaptureUrlList({
    urls: ['https://example.test/good', 'https://example.test/bad'], settings: {}, delayMs: 0,
  });
  assert.equal(result.results.length, 1);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].target, /bad/);
  assert.match(result.failures[0].error, /could not be opened/);
});

test('oversized stitch is explicitly marked partial while a complete stitch is not', async () => {
  class Canvas {
    constructor(public width: number, public height: number) { }
    getContext() { return { drawImage() { } }; }
  }
  const chrome = { runtime: { getURL: () => 'chrome-extension://test/', onMessage: event() } };
  const context = createContext({ chrome, OffscreenCanvas: Canvas, console, URL, setTimeout, clearTimeout });
  runInContext(`${offscreenSource}\n;globalThis.__api = { initJobCanvas, stitchEnd, jobs }; encodeCanvas = async () => ({ dataUrl: 'image' }); releaseCanvas = () => {};`, context);
  const api = (context as any).__api;
  for (const [id, totalHeight, bottom] of [['partial', 20000, 16000], ['complete', 1200, 1200]] as const) {
    const job: any = { kind: 'full', totalWidth: 1200, totalHeight, dpr: 1, settings: {}, proofContext: null, bottom };
    api.initJobCanvas(job, { width: 1200, height: 800 });
    api.jobs.set(id, job);
    const result = await api.stitchEnd({ jobId: id });
    if (id === 'partial') assert.match(result.warning, /Partial capture/);
    else assert.equal(result.warning, undefined);
  }
});

test('capture-all-tabs supports multi-window capture, restores per-window active tabs, and returns captured/skipped/failed report', async () => {
  const { context, api } = backgroundHarness();
  const activatedTabs: number[] = [];
  let queriedOpts: any = null;

  context.chrome.tabs.query = async (opts: any) => {
    queriedOpts = opts;
    return [
      { id: 10, windowId: 1, active: true, title: 'App One', url: 'https://one.example' },
      { id: 11, windowId: 1, active: false, title: 'Extensions', url: 'chrome://extensions' },
      { id: 20, windowId: 2, active: true, title: 'Window Two Orig', url: 'https://two-orig.example' },
      { id: 21, windowId: 2, active: false, title: 'App Two Fail', url: 'https://two-fail.example' },
    ];
  };
  context.chrome.tabs.update = async (id: number, props: any) => {
    if (props?.active) activatedTabs.push(id);
    return { id, active: true };
  };
  runInContext(`
    sleep = async () => {};
    waitForTabComplete = async () => {};
    captureAndEncode = async (_w, _s, meta) => {
      if (meta.url.includes('two-fail')) throw new Error('Tab crashed');
      return { dataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 };
    };
    finishCapture = async (o) => ({ id: o.url, title: o.title, url: o.url, dataUrl: o.dataUrl });
  `, context);

  const report = await api.handleCaptureAllTabs({
    settings: { captureAllWindows: true },
    allWindows: true,
  });

  assert.equal(queriedOpts?.windowType, 'normal', 'allWindows mode should query all normal windows');
  assert.equal('lastFocusedWindow' in (queriedOpts || {}), false, 'allWindows mode should not restrict to lastFocusedWindow');
  assert.equal(report.results.length, 2);
  assert.equal(report.captured.length, 2);
  assert.equal(report.skipped.length, 1);
  assert.match(report.skipped[0].target, /Extensions/);
  assert.equal(report.failures.length, 1);
  assert.match(report.failures[0].target, /App Two Fail/);
  // Must restore both window 1 active tab (10) and window 2 active tab (20)
  assert.ok(activatedTabs.includes(10));
  assert.ok(activatedTabs.includes(20));
});
