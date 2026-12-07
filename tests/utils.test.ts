import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  OPTIMAL_QUALITY_PRESET,
  applyOptimalQualityPreset,
  getStoredSettings,
  saveStoredSettings,
  getStoredHistory,
  addHistoryItem,
  deleteStoredHistoryItem,
  clearStoredHistory,
  createThumbnail,
  getFullResolutionImage,
} from '../src/utils/storage';
import { formatFilename, isChromeExtension } from '../src/utils/capture';
import { HistoryItem, CaptureSettings } from '../src/types';

// Mock localStorage for Node test environment
class LocalStorageMock {
  private store: Record<string, string> = {};

  getItem(key: string): string | null {
    return this.store[key] ?? null;
  }

  setItem(key: string, value: string): void {
    this.store[key] = String(value);
  }

  removeItem(key: string): void {
    delete this.store[key];
  }

  clear(): void {
    this.store = {};
  }
}

// Attach mock localStorage to globalThis
const mockStorage = new LocalStorageMock();
(globalThis as any).localStorage = mockStorage;

describe('Capture Utilities - formatFilename', () => {
  test('formats filename with standard tokens', () => {
    const template = '{title}_{date}_{type}';
    const result = formatFilename(
      template,
      'My Dashboard Page',
      'https://app.yoink.com/dashboard',
      'full',
      'png'
    );
    assert.match(result, /^My_Dashboard_Page_\d{4}-\d{2}-\d{2}_full\.png$/);
  });

  test('formats filename with {domain} and {time} tokens', () => {
    const template = '{domain}_{type}_{time}';
    const result = formatFilename(
      template,
      'Test Title',
      'https://github.com/google/project',
      'selection',
      'jpeg'
    );
    assert.match(result, /^github_com_selection_\d{6}\.jpeg$/);
  });

  test('formats filename with {width} and {height} tokens (P2-8)', () => {
    const template = '{title}_{width}x{height}';
    const result = formatFilename(
      template,
      'App View',
      'https://example.com',
      'visible',
      'png',
      1920,
      1080
    );
    assert.equal(result, 'App_View_1920x1080.png');
  });

  test('replaces multiple occurrences of tokens across the template', () => {
    const template = '{type}_{title}_{type}';
    const result = formatFilename(
      template,
      'Page',
      'https://example.com',
      'full',
      'png'
    );
    assert.equal(result, 'full_Page_full.png');
  });

  test('handles invalid or empty URLs gracefully', () => {
    const template = '{domain}_{title}';
    const result = formatFilename(template, 'Snapshot', 'not-a-valid-url', 'visible', 'webp');
    assert.match(result, /^page_Snapshot\.webp$/);
  });

  test('ensures correct extension format is appended without duplicate extensions', () => {
    const template = 'capture_{title}.png';
    const result = formatFilename(template, 'Image', 'https://example.com', 'visible', 'png');
    assert.equal(result, 'capture_Image.png');
  });

  test('sanitizes unsafe characters from filename title', () => {
    const template = '{title}';
    const result = formatFilename(
      template,
      'Dangerous: <File> / Path * "?',
      'https://example.com',
      'visible',
      'png'
    );
    assert.equal(result.includes('<'), false);
    assert.equal(result.includes('>'), false);
    assert.equal(result.includes(':'), false);
    assert.equal(result.includes('?'), false);
    assert.equal(result.includes('*'), false);
    assert.equal(result, 'Dangerous_File_Path.png');
  });

  test('falls back to capture if title consists solely of symbols or spaces', () => {
    const template = '{title}';
    const result = formatFilename(template, '   ***???   ', 'https://example.com', 'visible', 'png');
    assert.equal(result, 'capture.png');
  });
});

describe('Environment Detection - isChromeExtension', () => {
  test('returns false in non-extension (standard Node / mock) environment', () => {
    assert.equal(isChromeExtension(), false);
  });
});

describe('Storage Utilities', () => {
  beforeEach(() => {
    mockStorage.clear();
  });

  test('getStoredSettings returns DEFAULT_SETTINGS when storage is empty', async () => {
    const settings = await getStoredSettings();
    assert.deepEqual(settings, DEFAULT_SETTINGS);
    assert.equal(settings.format, 'png');
    assert.equal(settings.quality, 0.92);
  });

  test('saveStoredSettings persists settings and getStoredSettings retrieves them', async () => {
    const custom: CaptureSettings = {
      ...DEFAULT_SETTINGS,
      format: 'webp',
      quality: 0.85,
      scrollDelayMs: 900,
      autoDownload: false,
    };
    await saveStoredSettings(custom);
    const retrieved = await getStoredSettings();
    assert.equal(retrieved.format, 'webp');
    assert.equal(retrieved.quality, 0.85);
    assert.equal(retrieved.scrollDelayMs, 900);
    assert.equal(retrieved.autoDownload, false);
  });

  test('enforces local-only settings storage and never reads or writes chrome.storage.sync', async () => {
    const origChrome = (globalThis as any).chrome;
    const localStore: Record<string, any> = {};
    let syncReadCalls = 0;
    let syncWriteCalls = 0;

    (globalThis as any).chrome = {
      storage: {
        local: {
          get: async (keys: string[]) => {
            const out: Record<string, any> = {};
            for (const k of keys) out[k] = localStore[k];
            return out;
          },
          set: async (obj: Record<string, any>) => Object.assign(localStore, obj),
        },
        sync: {
          get: async () => {
            syncReadCalls++;
            return { omnicapture_settings: { format: 'jpeg' } };
          },
          set: async () => {
            syncWriteCalls++;
          },
        },
      },
    };

    try {
      await saveStoredSettings({ ...DEFAULT_SETTINGS, format: 'webp' });
      const loaded = await getStoredSettings();
      assert.equal(loaded.format, 'webp');
      assert.equal(syncWriteCalls, 0, 'saveStoredSettings must not write to chrome.storage.sync');
      assert.equal(syncReadCalls, 0, 'getStoredSettings must not read from chrome.storage.sync');
    } finally {
      (globalThis as any).chrome = origChrome;
    }
  });

  test('applyOptimalQualityPreset configures lossless PNG, 2x Retina scale, and anti-squish slicing', () => {
    const baseline: CaptureSettings = {
      ...DEFAULT_SETTINGS,
      format: 'webp',
      quality: 0.8,
      scrollDelayMs: 400,
      scaleFactor: 1,
      optimalQualityMode: false,
    };

    const optimal = applyOptimalQualityPreset(baseline);
    assert.equal(optimal.optimalQualityMode, true);
    assert.equal(optimal.format, 'png');
    assert.equal(optimal.scaleFactor, 2);
    assert.equal(optimal.autoSliceLongPages, true);
    assert.equal(optimal.maxSliceHeight, 4000);
    assert.equal(optimal.scrollDelayMs, 900);
    assert.equal(optimal.losslessWebp, true);
  });

  test('history operations: add, retrieve, delete, and clear', async () => {
    const initial = await getStoredHistory();
    assert.deepEqual(initial, []);

    const item1: HistoryItem = {
      id: 'item_1',
      title: 'First Capture',
      url: 'https://example.com/1',
      dataUrl: 'data:image/png;base64,sample1',
      timestamp: 1000,
      width: 1920,
      height: 1080,
      mode: 'full',
      format: 'png',
    };

    const item2: HistoryItem = {
      id: 'item_2',
      title: 'Second Capture',
      url: 'https://example.com/2',
      dataUrl: 'data:image/png;base64,sample2',
      timestamp: 2000,
      width: 800,
      height: 600,
      mode: 'selection',
      format: 'png',
    };

    // Add item 1
    let history = await addHistoryItem(item1);
    assert.equal(history.length, 1);
    assert.equal(history[0].id, 'item_1');

    // Add item 2 (should be prepended)
    history = await addHistoryItem(item2);
    assert.equal(history.length, 2);
    assert.equal(history[0].id, 'item_2');
    assert.equal(history[1].id, 'item_1');

    // Delete item 1
    history = await deleteStoredHistoryItem('item_1');
    assert.equal(history.length, 1);
    assert.equal(history[0].id, 'item_2');

    // Clear history
    await clearStoredHistory();
    const cleared = await getStoredHistory();
    assert.deepEqual(cleared, []);
  });

  test('separated storage: saves full-resolution image and retrieves it on demand', async () => {
    const fullData = 'data:image/png;base64,large_uncompressed_raw_image_data_here';
    const item: HistoryItem = {
      id: 'sep_1',
      title: 'Full Res Capture',
      url: 'https://example.com/hd',
      dataUrl: fullData,
      timestamp: Date.now(),
      width: 3840,
      height: 2160,
      mode: 'full',
      format: 'png',
    };

    await addHistoryItem(item);

    // Retrieve from separated storage
    const retrievedFull = await getFullResolutionImage('sep_1');
    assert.equal(retrievedFull, fullData);

    // Check that thumbnail or metadata was created
    const history = await getStoredHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].id, 'sep_1');
    assert.ok(history[0].thumbnailUrl !== undefined);

    // Clean up
    await deleteStoredHistoryItem('sep_1');
    const afterDeleteFull = await getFullResolutionImage('sep_1');
    assert.equal(afterDeleteFull, null);
  });

  test('createThumbnail reports failure explicitly instead of returning the full dataUrl (AUD-017)', async () => {
    const raw = 'data:image/png;base64,sample_string';
    const thumb = await createThumbnail(raw, 200);
    assert.equal(thumb, '', 'a failed thumbnail must be an explicit empty state, never the original payload');
  });

  test('separated storage maintains slim history index and on-demand full image retrieval', async () => {
    const fullImage = 'data:image/png;base64,rescued_full_resolution_image_data';
    const item: HistoryItem = {
      id: 'slim_item_1',
      title: 'Slim Item',
      url: 'https://example.com/test',
      dataUrl: fullImage,
      timestamp: Date.now(),
      width: 1920,
      height: 1080,
      mode: 'full',
      format: 'png',
    };

    const history = await addHistoryItem(item);
    assert.equal(history.length, 1);
    assert.equal(history[0].id, 'slim_item_1');
    // AUD-017: the payload field is stripped from the index entirely.
    assert.ok(!('dataUrl' in history[0]), 'dataUrl must not be persisted in the history index');
    // Thumbnail generation fails in Node (no DOM): explicit failure state,
    // never a full-resolution fallback.
    assert.equal(history[0].thumbnailUrl, '');
    assert.equal(history[0].thumbnailFailed, true);

    // Verify full resolution is accessible via separated storage
    const retrievedFull = await getFullResolutionImage('slim_item_1');
    assert.equal(retrievedFull, fullImage);
  });

  test('keeps originals and history entries beyond forty captures', async () => {
    for (let i = 0; i < 45; i++) {
      await addHistoryItem({
        id: `retained_${i}`, title: `Capture ${i}`, url: 'https://example.com',
        dataUrl: `data:image/png;base64,original_${i}`, timestamp: i,
        width: 100, height: 100, mode: 'visible', format: 'png',
      });
    }
    const history = await getStoredHistory();
    assert.equal(history.length, 45);
    assert.ok(history.some((item) => item.id === 'retained_0'));
    assert.equal(await getFullResolutionImage('retained_0'), 'data:image/png;base64,original_0');
  });
});

describe('Coordinate Clamping & Boundary Guards', () => {
  function clampSelection(
    x: number,
    y: number,
    width: number,
    height: number,
    dpr: number,
    imgWidth: number,
    imgHeight: number
  ) {
    const safeDpr = dpr || 1;
    const cropX = Math.max(0, Math.min(imgWidth - 1, Math.round(x * safeDpr)));
    const cropY = Math.max(0, Math.min(imgHeight - 1, Math.round(y * safeDpr)));
    const cropWidth = Math.max(1, Math.min(Math.round(width * safeDpr), imgWidth - cropX));
    const cropHeight = Math.max(1, Math.min(Math.round(height * safeDpr), imgHeight - cropY));
    return { cropX, cropY, cropWidth, cropHeight };
  }

  test('prevents IndexSizeError by strictly clamping crop rectangle inside image bounds', () => {
    // Selection coordinates that exceed image by 10px on right and bottom
    const imgW = 1920;
    const imgH = 1080;
    const result = clampSelection(100, 100, 1900, 1050, 1, imgW, imgH);

    assert.equal(result.cropX, 100);
    assert.equal(result.cropY, 100);
    assert.ok(result.cropX + result.cropWidth <= imgW);
    assert.ok(result.cropY + result.cropHeight <= imgH);
    assert.equal(result.cropWidth, 1820);
    assert.equal(result.cropHeight, 980);
  });

  test('correctly handles fractional devicePixelRatio (e.g. 1.25x / 1.5x) near screen edges', () => {
    const imgW = 1250;
    const imgH = 1000;
    // CSS viewport is 1000x800 with DPR=1.25 -> 1250x1000
    const result = clampSelection(0, 0, 1000, 800, 1.25, imgW, imgH);

    assert.equal(result.cropX, 0);
    assert.equal(result.cropY, 0);
    assert.equal(result.cropWidth, 1250);
    assert.equal(result.cropHeight, 1000);
    assert.ok(result.cropX + result.cropWidth <= imgW);
    assert.ok(result.cropY + result.cropHeight <= imgH);
  });

  test('guards against negative coordinates', () => {
    const result = clampSelection(-50, -30, 200, 200, 1, 1000, 800);
    assert.equal(result.cropX, 0);
    assert.equal(result.cropY, 0);
    assert.ok(result.cropWidth > 0);
    assert.ok(result.cropHeight > 0);
  });
});

describe('URL Safety Utilities', () => {
  function safeHostname(url?: string): string {
    if (!url) return 'capture';
    try {
      return new URL(url).hostname || 'capture';
    } catch {
      return 'capture';
    }
  }

  test('extracts valid domain names correctly', () => {
    assert.equal(safeHostname('https://github.com/google/project'), 'github.com');
    assert.equal(safeHostname('http://localhost:3000/dashboard'), 'localhost');
  });

  test('does not throw on invalid, malformed, or empty URLs and falls back safely', () => {
    assert.doesNotThrow(() => {
      assert.equal(safeHostname(''), 'capture');
      assert.equal(safeHostname(undefined), 'capture');
      assert.equal(safeHostname('not-a-valid-url'), 'capture');
      assert.equal(safeHostname('///bad-slashes'), 'capture');
      assert.equal(safeHostname('javascript:void(0)'), 'capture');
    });
  });
});

// Regression coverage for gallery retention and original-image integrity.
describe('Gallery original preservation', () => {
  beforeEach(() => mockStorage.clear());

  test('keeps more than 40 captures and their original images', async () => {
    for (let i = 0; i < 101; i++) {
      await addHistoryItem({ id: `retained_${i}`, title: `Capture ${i}`, url: '',
        dataUrl: `data:image/png;base64,original_${i}`, timestamp: i,
        width: 10, height: 10, mode: 'urllist', format: 'png' });
    }
    assert.equal((await getStoredHistory()).length, 101);
    assert.equal(await getFullResolutionImage('retained_0'), 'data:image/png;base64,original_0');
  });

  test('does not return a thumbnail when the original is missing', async () => {
    await addHistoryItem({ id: 'missing_original', title: 'Missing', url: '',
      dataUrl: 'data:image/png;base64,original', thumbnailUrl: 'data:image/jpeg;base64,thumbnail',
      timestamp: 1, width: 10, height: 100, mode: 'full', format: 'png' });
    mockStorage.removeItem('yoink_full_missing_original');
    assert.equal(await getFullResolutionImage('missing_original'), null);
  });
});
