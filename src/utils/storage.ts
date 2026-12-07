import { CaptureSettings, CaptureAsset, HistoryIndexEntry } from '../types';
import { saveToCustomFolder, dataUrlToBlob } from './saveDestination';
export { dataUrlToBlob };

export const DEFAULT_SETTINGS: CaptureSettings = {
  format: 'png',
  quality: 0.92,
  scrollDelayMs: 600,
  hideStickyElements: true,
  autoDownload: true,
  copyToClipboard: false,
  filenameTemplate: '{title}_{date}_{time}',
  captureDelaySec: 0,
  optimalQualityMode: false,
  scaleFactor: 1,
  autoSliceLongPages: false,
  maxSliceHeight: 4000,
  losslessWebp: false,
  enableProof: true,
  proofAuthor: '',
  proofVisualStamp: false,
  saveLocationMode: 'downloads',
  customSaveFolderName: '',
  captureAllWindows: false,
};

/**
 * Optimal Quality Configuration Preset
 * Automatically sets lossless PNG, 2x Retina scale, 900ms scroll delay,
 * and anti-squish slicing for ultra-crisp results that won't be crushed by upload platforms.
 */
export const OPTIMAL_QUALITY_PRESET: Partial<CaptureSettings> = {
  optimalQualityMode: true,
  format: 'png',
  scaleFactor: 2,
  scrollDelayMs: 900,
  autoSliceLongPages: true,
  maxSliceHeight: 4000,
  losslessWebp: true,
  quality: 1.0,
};

export function applyOptimalQualityPreset(current: CaptureSettings): CaptureSettings {
  return {
    ...current,
    ...OPTIMAL_QUALITY_PRESET,
    scrollDelayMs: Math.max(current.scrollDelayMs || 600, 900),
  };
}

const SETTINGS_KEY = 'omnicapture_settings';
const HISTORY_KEY = 'omnicapture_history';
const FULL_IMAGE_PREFIX = 'yoink_full_';
const MAX_HISTORY_ITEMS = 40;

// In-memory full-resolution image cache
const memoryFullImageCache = new Map<string, string>();

function cacheFullImage(key: string, dataUrl: string): void {
  if (!dataUrl) return;
  memoryFullImageCache.delete(key);
  memoryFullImageCache.set(key, dataUrl);
  if (memoryFullImageCache.size > MAX_HISTORY_ITEMS) {
    const oldestKey = memoryFullImageCache.keys().next().value;
    if (oldestKey) memoryFullImageCache.delete(oldestKey);
  }
}

async function mutateExtensionHistory(action: string, payload: object): Promise<HistoryIndexEntry[] | null> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.id || !chrome.runtime.sendMessage) return null;
  const response = await chrome.runtime.sendMessage({ action, payload });
  if (response?.error) throw new Error(response.error);
  if (!Array.isArray(response?.history)) throw new Error('Could not update capture history.');
  return response.history as HistoryIndexEntry[];
}

/**
 * Generate a downscaled thumbnail from full dataUrl for fast index rendering.
 *
 * AUD-017: returns '' on every failure path — the full dataUrl is NEVER
 * returned as a stand-in, so a failed thumbnail can no longer smuggle a
 * multi-megabyte original into the history index.
 */
export async function createThumbnail(dataUrl: string, targetWidth: number = 720): Promise<string> {
  if (!dataUrl) return '';
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return '';
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const { width, height } = img;
        // For tall pages, capture top hero region so preview is crisp and recognizable
        const cropHeight = Math.min(height, Math.round(width * 0.75));
        const scale = Math.min(1, targetWidth / width);
        const targetW = Math.max(1, Math.round(width * scale));
        const targetH = Math.max(1, Math.round(cropHeight * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve('');

        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, width, cropHeight, 0, 0, targetW, targetH);
        resolve(canvas.toDataURL('image/jpeg', 0.92));
      } catch {
        resolve('');
      }
    };
    img.onerror = () => resolve('');
    img.src = dataUrl;
  });
}

/**
 * Dev-browser fallback only (no extension worker exists): mirrors the full
 * image into localStorage so on-demand retrieval keeps working outside the
 * extension. In the extension, the background worker is the single writer for
 * `yoink_full_*` keys (AUD-003) and this path is never taken.
 */
async function saveFullResolutionImageLocal(id: string, dataUrl: string): Promise<void> {
  if (typeof localStorage === 'undefined') {
    // No non-extension store exists (server/test contexts): degrade
    // gracefully instead of failing the capture, matching the split's
    // original behavior.
    return;
  }
  const key = `${FULL_IMAGE_PREFIX}${id}`;
  try {
    localStorage.setItem(key, dataUrl);
  } catch (e) {
    throw new Error('Could not save the original image to the gallery.', { cause: e });
  }
}

/**
 * Retrieve full resolution image on-demand (for preview, download, copy, or proof verification)
 */
export async function getFullResolutionImage(id: string): Promise<string | null> {
  const key = `${FULL_IMAGE_PREFIX}${id}`;
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      const res = await chrome.storage.local.get([key]);
      if (res && typeof res[key] === 'string' && res[key].length > 0) {
        cacheFullImage(key, res[key] as string);
        return res[key] as string;
      }
    }
  } catch (e) {
    console.warn('Chrome storage full image fetch failed', e);
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const local = localStorage.getItem(key);
      if (local && local.length > 0) {
        cacheFullImage(key, local);
        return local;
      }
    }
  } catch {}

  return null;
}

/**
 * Load user settings locally with fallback to defaults.
 * Checks chrome.storage.local and localStorage (100% local, never synced externally).
 */
export async function getStoredSettings(): Promise<CaptureSettings> {
  let localStored: Partial<CaptureSettings> | null = null;
  let domStored: Partial<CaptureSettings> | null = null;

  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      const res = await chrome.storage.local.get([SETTINGS_KEY]);
      if (res && res[SETTINGS_KEY] && typeof res[SETTINGS_KEY] === 'object') {
        localStored = res[SETTINGS_KEY] as Partial<CaptureSettings>;
      }
    }
  } catch {}

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        domStored = JSON.parse(raw) as Partial<CaptureSettings>;
      }
    }
  } catch (e) {
    console.warn('localStorage not accessible', e);
  }

  if (!localStored && !domStored) {
    return { ...DEFAULT_SETTINGS };
  }

  return {
    ...DEFAULT_SETTINGS,
    ...(domStored || {}),
    ...(localStored || {}),
  };
}

/**
 * Save user settings locally to localStorage and chrome.storage.local (never synced externally).
 */
export async function saveStoredSettings(settings: CaptureSettings): Promise<void> {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    }
  } catch (e) {
    console.warn('localStorage save failed', e);
  }

  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
    }
  } catch (e) {
    console.warn('Chrome local storage settings save failed', e);
  }
}

/**
 * Load capture history metadata (slim index entries; AUD-017).
 * Full-resolution images are retrieved on demand via getFullResolutionImage.
 */
export async function getStoredHistory(): Promise<HistoryIndexEntry[]> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      const result = await chrome.storage.local.get([HISTORY_KEY]);
      return Array.isArray(result?.[HISTORY_KEY]) ? (result[HISTORY_KEY] as HistoryIndexEntry[]) : [];
    }
  } catch (e) {
    console.warn('Chrome local storage history fetch failed', e);
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (raw) {
        const history: HistoryIndexEntry[] = JSON.parse(raw);
        if (Array.isArray(history)) return history;
      }
    }
  } catch (e) {
    console.warn('localStorage history fetch failed', e);
  }

  return [];
}

/**
 * Save new item to history with lightweight indexing and separated full image
 * storage. In the extension the background worker (the single storage writer,
 * AUD-003) persists both the slim index entry and the `yoink_full_<id>` blob
 * atomically; this function only routes the message and keeps an in-memory
 * copy for instant previews.
 */
export async function addHistoryItem(item: CaptureAsset): Promise<HistoryIndexEntry[]> {
  let thumb = item.thumbnailUrl;
  if (!thumb && item.dataUrl) {
    thumb = await createThumbnail(item.dataUrl);
  }

  // AUD-017: a failed thumbnail is reported explicitly ('' + thumbnailFailed)
  // and the full dataUrl is never stored as the preview fallback.
  const effectiveThumb = thumb || '';
  const thumbnailFailed = !effectiveThumb;

  const extensionHistory = await mutateExtensionHistory('HISTORY_ADD', {
    item: { ...item, thumbnailUrl: effectiveThumb, thumbnailFailed },
  });
  if (extensionHistory) {
    cacheFullImage(`${FULL_IMAGE_PREFIX}${item.id}`, item.dataUrl);
    return extensionHistory;
  }

  // Dev-browser fallback (no extension worker): localStorage only.
  if (item.dataUrl) await saveFullResolutionImageLocal(item.id, item.dataUrl);

  const { dataUrl: _payload, ...indexMeta } = item;
  const indexItem: HistoryIndexEntry = { ...indexMeta, thumbnailUrl: effectiveThumb, thumbnailFailed };

  const current = await getStoredHistory();
  const updated = [indexItem, ...current.filter((i) => i.id !== item.id)];
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    await chrome.storage.local.set({ [HISTORY_KEY]: updated });
  } else if (typeof localStorage !== 'undefined') {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));
  }

  return updated;
}

/**
 * Update an existing history item in storage (e.g. OCR text, title, tags)
 */
export async function updateStoredHistoryItem(
  id: string,
  updates: Partial<HistoryIndexEntry>
): Promise<HistoryIndexEntry[]> {
  const extensionHistory = await mutateExtensionHistory('HISTORY_UPDATE', { id, updates });
  if (extensionHistory) return extensionHistory;
  const current = await getStoredHistory();
  const updated = current.map((item) => {
    if (item.id === id) {
      return { ...item, ...updates };
    }
    return item;
  });

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    await chrome.storage.local.set({ [HISTORY_KEY]: updated });
  } else if (typeof localStorage !== 'undefined') {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));
  }

  return updated;
}

/**
 * Delete single history item and its full-resolution cache.
 */
export async function deleteStoredHistoryItem(id: string): Promise<HistoryIndexEntry[]> {
  const key = `${FULL_IMAGE_PREFIX}${id}`;
  const extensionHistory = await mutateExtensionHistory('HISTORY_DELETE', { id });
  if (extensionHistory) {
    memoryFullImageCache.delete(key);
    return extensionHistory;
  }

  const current = await getStoredHistory();
  const updated = current.filter((i) => i.id !== id);

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    await chrome.storage.local.set({ [HISTORY_KEY]: updated });
    await chrome.storage.local.remove([key]);
  } else if (typeof localStorage !== 'undefined') {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));
    localStorage.removeItem(key);
  }

  memoryFullImageCache.delete(key);

  return updated;
}

/**
 * Clear all history items and full-resolution image caches.
 */
export async function clearStoredHistory(): Promise<void> {
  const extensionHistory = await mutateExtensionHistory('HISTORY_CLEAR', {});
  if (extensionHistory) {
    memoryFullImageCache.clear();
    return;
  }
  const current = await getStoredHistory();
  const fullKeys = current.map((i) => `${FULL_IMAGE_PREFIX}${i.id}`);
  memoryFullImageCache.clear();

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    await chrome.storage.local.remove([HISTORY_KEY, ...fullKeys]);
  } else if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(HISTORY_KEY);
    fullKeys.forEach((k) => localStorage.removeItem(k));
  }
}

/**
 * Generates a unique ID using Web Crypto CSPRNG instead of Math.random().
 */
export function createRandomId(prefix: string): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now()}_${token}`;
}

/**
 * Copy a base64 / dataUrl image to the user's clipboard as PNG blob.
 */
export async function copyImageToClipboard(dataUrl: string): Promise<boolean> {
  try {
    const blob = dataUrlToBlob(dataUrl);

    let pngBlob = blob;
    if (blob.type !== 'image/png') {
      pngBlob = await convertBlobToPng(blob);
    }

    await navigator.clipboard.write([
      new ClipboardItem({
        'image/png': pngBlob,
      }),
    ]);
    return true;
  } catch (err) {
    console.error('Failed to copy image to clipboard:', err);
    return false;
  }
}

/**
 * Convert non-PNG blob to PNG blob for clipboard
 */
function convertBlobToPng(blob: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return reject(new Error('Canvas context unavailable'));
      ctx.drawImage(img, 0, 0);
      canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('Conversion to PNG failed'));
      }, 'image/png');
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(blob);
  });
}

/**
 * Trigger file download directly from dataUrl or URL, routing to custom local/external folder,
 * Save-As prompt, or default Chrome Downloads folder based on user settings.
 */
export async function downloadDataUrl(
  dataUrl: string,
  filename: string,
  options?: { settings?: CaptureSettings; requestPermission?: boolean }
): Promise<void> {
  const effectiveSettings = options?.settings ?? (await getStoredSettings());
  const mode = effectiveSettings.saveLocationMode || 'downloads';

  if (mode === 'folder') {
    await saveToCustomFolder(dataUrl, filename, {
      requestPermission: options?.requestPermission ?? true,
    });
    return;
  }

  const saveAs = mode === 'ask';

  if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.download) {
    const id = await chrome.downloads.download({
      url: dataUrl,
      filename: filename,
      saveAs,
      conflictAction: 'uniquify',
    });
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      const finish = (error?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        chrome.downloads.onChanged.removeListener(onChanged);
        if (error) reject(new Error(error)); else resolve();
      };
      const onChanged = (delta: chrome.downloads.DownloadDelta) => {
        if (delta.id !== id) return;
        if (delta.state?.current === 'complete') finish();
        else if (delta.state?.current === 'interrupted') finish(delta.error?.current || 'Download interrupted');
      };
      const timer = setTimeout(() => finish('Timed out while checking download status'), 60000);
      chrome.downloads.onChanged.addListener(onChanged);
      chrome.downloads.search({ id }).then((items) => {
        const item = items[0];
        if (item?.state === 'complete') finish();
        else if (item?.state === 'interrupted') finish(item.error || 'Download interrupted');
      }, (error) => finish(error?.message || 'Could not check download status'));
    });
  } else {
    const link = document.createElement('a');
    link.href = dataUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
}
