import {
  ProofIdentity,
  ProofVerificationResult,
  YoinkProofManifest,
  YoinkProofParentRef,
} from '../types';

// Yoink Proof™ UI adapter.
//
// All canonicalization, hashing, steganography, and container injection live in
// the single shared core (`./proof-core.js`) that is also imported by the
// background worker and the offscreen document (AUD-007). This module adds only
// UI-context responsibilities:
//   - requesting the signing identity from the background worker (AUD-001):
//     the UI never generates keys and never writes identity storage;
//   - migrating the legacy localStorage identity copy through the worker, then
//     removing it;
//   - invalidating the cached identity when chrome.storage broadcasts a change;
//   - DOM-canvas orchestration (stamp, encode, decode-and-verify).
import {
  IPTC_SCREEN_CAPTURE_URI,
  PROOF_STORAGE_KEY,
  WATERMARK_CARRIER_PIXELS,
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToDataUrl,
  canonicalManifestString,
  computeAlphaDigest,
  computeMaskedPixelHash,
  computeVisualBitstreamHash,
  createSignedProofManifest as createSignedProofManifestCore,
  crc32,
  dataUrlToBytes,
  deriveKeyFingerprint,
  embedLsbWatermark,
  extractContainerMetadata,
  extractLsbWatermark,
  injectContainerMetadata,
  isDerivativeManifest,
  isValidProofIdentity,
  proofSiteOrigin,
  stripYoinkAndColorChunks,
  verifyImageBufferAndPixels as verifyImageBufferAndPixelsCore,
  verifyProofManifestSignature,
} from './proof-core.js';

export { IPTC_SCREEN_CAPTURE_URI, PROOF_STORAGE_KEY, WATERMARK_CARRIER_PIXELS };
export {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToDataUrl,
  canonicalManifestString,
  computeAlphaDigest,
  computeMaskedPixelHash,
  computeVisualBitstreamHash,
  crc32,
  dataUrlToBytes,
  deriveKeyFingerprint,
  embedLsbWatermark,
  extractContainerMetadata,
  extractLsbWatermark,
  injectContainerMetadata,
  proofSiteOrigin,
  stripYoinkAndColorChunks,
  verifyProofManifestSignature,
};
export type { ProofIdentity };
export { buildXmpPacket } from './proof-core.js';

// ---------------------------------------------------------------------------
// Identity: requested from the background worker (AUD-001)
//
// The worker is the sole identity authority. This UI context:
//   1. serves its in-memory cache, then reads the authoritative storage copy;
//   2. asks the worker to create the identity when storage has none;
//   3. refreshes the cache from chrome.storage.onChanged broadcasts.
// It never generates a key and never writes to storage.
// ---------------------------------------------------------------------------
let cachedIdentity: ProofIdentity | null = null;
let identityInFlight: Promise<ProofIdentity> | null = null;
let legacyMigrationDone = false;

// Invalidate the cached identity whenever the authoritative storage key changes
// (worker replaced it, profile reset, or a fresh install). Registered once per
// UI context.
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
  try {
    chrome.storage.onChanged.addListener((changes: Record<string, any>, area: string) => {
      if (area !== 'local') return;
      const change = changes[PROOF_STORAGE_KEY];
      if (!change) return;
      cachedIdentity = isValidProofIdentity(change.newValue) ? change.newValue : null;
    });
  } catch {}
}

function sendRuntimeMessage<T = any>(action: string, payload?: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    chrome.runtime.sendMessage({ action, payload }, (response: T) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        return reject(new Error(lastError.message || 'Extension message port closed.'));
      }
      resolve(response);
    });
  });
}

/**
 * One-time migration (AUD-001): hand any legacy localStorage proof key to the
 * worker (the only context allowed to write identity storage), then remove the
 * localStorage copy whether or not it was adopted.
 */
async function migrateLegacyProofIdentity(): Promise<void> {
  if (legacyMigrationDone) return;
  legacyMigrationDone = true;
  if (typeof localStorage === 'undefined') return;

  let legacy: unknown = null;
  try {
    const raw = localStorage.getItem(PROOF_STORAGE_KEY);
    if (raw) legacy = JSON.parse(raw);
  } catch {
    legacy = null;
  }
  try {
    localStorage.removeItem(PROOF_STORAGE_KEY);
  } catch {}

  if (!isValidProofIdentity(legacy)) return;
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      await sendRuntimeMessage('PROOF_ADOPT_LEGACY_IDENTITY', { identity: legacy });
    }
  } catch {
    // Best effort: the worker's stored identity stays authoritative.
  }
}

/**
 * Returns this browser's proof signing identity, creating it on first use via
 * the background worker (the single identity authority, serialized behind a
 * storage-backed lock). Throws when the extension worker is unreachable.
 */
export async function getOrCreateProofIdentity(): Promise<ProofIdentity> {
  if (cachedIdentity) return cachedIdentity;
  if (identityInFlight) return identityInFlight;

  identityInFlight = (async () => {
    try {
      await migrateLegacyProofIdentity();

      // Fast path: read the authoritative storage copy (never write it).
      if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
        try {
          const res = await chrome.storage.local.get([PROOF_STORAGE_KEY]);
          const stored = res?.[PROOF_STORAGE_KEY];
          if (isValidProofIdentity(stored)) {
            cachedIdentity = stored as ProofIdentity;
            return cachedIdentity;
          }
        } catch {}
      }

      // Ask the worker to create the identity under its storage-backed lock.
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        const res = await sendRuntimeMessage<{ identity?: ProofIdentity; error?: string }>(
          'PROOF_GET_IDENTITY'
        );
        const identity = res?.identity;
        if (isValidProofIdentity(identity)) {
          cachedIdentity = identity;
          return cachedIdentity;
        }
        throw new Error(res?.error || 'The background worker did not return a proof identity.');
      }
      throw new Error('Yoink Proof identity requires the extension background worker.');
    } finally {
      identityInFlight = null;
    }
  })();

  return identityInFlight;
}

// ---------------------------------------------------------------------------
// Manifest Signing (identity always supplied; UI requests it from the worker)
// ---------------------------------------------------------------------------

export async function createSignedProofManifest(params: {
  rgba?: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
  url?: string;
  title?: string;
  author?: string;
  source?: string;
  timestamp?: number;
  identity?: ProofIdentity;
  bitstreamHash?: string;
  precomputedPixelHash?: string;
  precomputedAlphaDigest?: string;
  kind?: 'original' | 'derivative' | 'imported';
  parent?: YoinkProofParentRef;
}): Promise<YoinkProofManifest> {
  const identity = params.identity || (await getOrCreateProofIdentity());
  return createSignedProofManifestCore({ ...params, identity });
}

// ---------------------------------------------------------------------------
// Verification Engine (local identity injected for isOwnCapture comparison)
// ---------------------------------------------------------------------------

export async function verifyImageBufferAndPixels(params: {
  fileBytes?: Uint8Array;
  rgba: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
  localIdentity?: ProofIdentity | null;
}): Promise<ProofVerificationResult> {
  // Verification itself never requires the local key; it is only used to mark
  // "this browser" captures, so an unreachable worker degrades gracefully.
  const localIdentity =
    params.localIdentity || (await getOrCreateProofIdentity().catch(() => null));
  return verifyImageBufferAndPixelsCore({ ...params, localIdentity });
}

// ---------------------------------------------------------------------------
// Receipt Stamp (DOM canvas)
// ---------------------------------------------------------------------------

/**
 * Renders a sleek provenance receipt bar at the bottom of a 2D canvas (returns a new taller canvas)
 */
export function renderVisualStampOnCanvas(
  sourceCanvas: HTMLCanvasElement,
  info: {
    url?: string;
    author?: string;
    keyFingerprint: string;
    timestamp: number;
  }
): HTMLCanvasElement {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const scale = Math.max(1, Math.min(2, w / 1000));
  const barHeight = Math.round(30 * scale);

  const out = document.createElement('canvas');
  out.width = w;
  out.height = h + barHeight;
  const ctx = out.getContext('2d');
  if (!ctx) return sourceCanvas;

  ctx.drawImage(sourceCanvas, 0, 0);

  // Dark provenance bar background
  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, h, w, barHeight);

  // Top divider line
  ctx.fillStyle = '#27272a';
  ctx.fillRect(0, h, w, Math.max(1, Math.round(scale)));

  // Left emerald accent stripe
  ctx.fillStyle = '#10b981';
  ctx.fillRect(0, h, Math.round(4 * scale), barHeight);

  const fontSize = Math.max(10, Math.round(11 * scale));
  ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  ctx.textBaseline = 'middle';
  const midY = h + barHeight / 2;

  // Left: Verified badge + URL
  const badgeText = '✓ YOINK PROOF';
  const padX = Math.round(12 * scale);
  ctx.fillStyle = '#10b981';
  ctx.fillText(badgeText, padX, midY);

  const badgeW = ctx.measureText(badgeText).width;
  const cleanUrl = (info.url || 'local-capture').replace(/^https?:\/\//, '').slice(0, 55);
  ctx.fillStyle = '#e4e4e7';
  ctx.font = `400 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  ctx.fillText(`  •  ${cleanUrl}`, padX + badgeW, midY);

  // Right: Author + Timestamp + Key ID + IPTC tag
  const iso = new Date(info.timestamp).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const authorPart = info.author ? `${info.author.trim()}  •  ` : '';
  const rightText = `${authorPart}${iso}  •  KEY #${info.keyFingerprint}  •  IPTC:screenCapture`;
  const rightW = ctx.measureText(rightText).width;
  if (w - rightW - padX > padX + badgeW + 120) {
    ctx.fillStyle = '#a1a1aa';
    ctx.fillText(rightText, w - rightW - padX, midY);
  }

  return out;
}

// ---------------------------------------------------------------------------
// Browser / UI helper: decode a dataUrl onto a 2D canvas without display color-profile mutation
// and verify both container & pixels.
// ---------------------------------------------------------------------------
export async function verifyImageDataUrl(dataUrl: string): Promise<ProofVerificationResult> {
  const { mime, bytes } = dataUrlToBytes(dataUrl);

  // Prefer createImageBitmap with colorSpaceConversion: 'none' & premultiplyAlpha: 'none'
  // so the OS monitor ICC profile never mutates the decoded RGB pixel values.
  if (typeof createImageBitmap === 'function' && typeof Blob !== 'undefined') {
    try {
      const blob = new Blob([bytes], { type: mime });
      const bitmap = await createImageBitmap(blob, {
        colorSpaceConversion: 'none',
        premultiplyAlpha: 'none',
      });
      try {
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          return verifyImageBufferAndPixels({
            fileBytes: bytes,
            rgba: imageData.data,
            width: canvas.width,
            height: canvas.height,
          });
        }
      } finally {
        bitmap.close?.();
      }
    } catch {
      // Fall through to HTMLImageElement decoder
    }
  }

  const { rgba, width, height } = await new Promise<{
    rgba: Uint8ClampedArray;
    width: number;
    height: number;
  }>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return reject(new Error('Canvas 2D context unavailable'));
      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      resolve({ rgba: imageData.data, width: canvas.width, height: canvas.height });
    };
    img.onerror = () => reject(new Error('Failed to decode image for verification'));
    img.src = dataUrl;
  });

  return verifyImageBufferAndPixels({ fileBytes: bytes, rgba, width, height });
}

/**
 * Extracts and cryptographically verifies a YoinkProofManifest from a data URL,
 * requiring both a valid cryptographic signature and intact image pixels before
 * returning it for derivative lineage.
 */
export async function extractProofManifestFromDataUrl(
  dataUrl: string
): Promise<YoinkProofManifest | null> {
  try {
    const res = await verifyImageDataUrl(dataUrl);
    if (res.verified === true && res.pixelsIntact === true && res.manifest) {
      return res.manifest;
    }
  } catch {
    // ignore decode issues
  }
  return null;
}

/**
 * Browser / UI helper: apply visual receipt stamp (if enabled), sign pixels, embed LSB watermark,
 * encode canvas, and inject XMP/IPTC screenCapture + yoink-proof metadata chunks.
 */
export async function applyProofToCanvasAndEncode(
  sourceCanvas: HTMLCanvasElement,
  options: {
    format?: 'png' | 'jpeg' | 'webp';
    quality?: number;
    enableProof?: boolean;
    proofAuthor?: string;
    proofVisualStamp?: boolean;
    url?: string;
    title?: string;
    source?: string;
    kind?: 'original' | 'derivative' | 'imported';
    parent?: YoinkProofParentRef;
    identity?: ProofIdentity;
  }
): Promise<{
  dataUrl: string;
  width: number;
  height: number;
  proofKeyId?: string;
  proofSigned: boolean;
}> {
  const format = options.format || 'png';
  const mime = format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  const quality = options.quality ?? 0.92;
  const timestamp = Date.now();

  let targetCanvas = sourceCanvas;
  // The identity is requested from the worker (sole authority) lazily, only
  // when signing or the receipt stamp actually needs it.
  let identity: ProofIdentity | null = options.identity || null;
  const resolveIdentity = async (): Promise<ProofIdentity> => {
    if (!identity) identity = await getOrCreateProofIdentity();
    return identity;
  };

  if (options.proofVisualStamp) {
    targetCanvas = renderVisualStampOnCanvas(sourceCanvas, {
      url: proofSiteOrigin(options.url),
      author: options.proofAuthor,
      keyFingerprint: (await resolveIdentity()).keyFingerprint,
      timestamp,
    });
  }

  let pixelManifest: YoinkProofManifest | null = null;
  let precomputedPh: string | undefined;
  let precomputedAh: string | undefined;
  let pixelWatermarkEmbedded = false;

  if (options.enableProof !== false) {
    const ctx = targetCanvas.getContext('2d');
    if (ctx && typeof ctx.getImageData === 'function' && typeof ctx.putImageData === 'function') {
      const signingIdentity = await resolveIdentity();
      const imageData = ctx.getImageData(0, 0, targetCanvas.width, targetCanvas.height);
      precomputedPh = await computeMaskedPixelHash(
        imageData.data,
        targetCanvas.width,
        targetCanvas.height
      );
      precomputedAh = await computeAlphaDigest(
        imageData.data,
        targetCanvas.width,
        targetCanvas.height
      );
      pixelManifest = await createSignedProofManifestCore({
        rgba: imageData.data,
        width: targetCanvas.width,
        height: targetCanvas.height,
        url: options.url,
        title: options.title,
        author: options.proofAuthor,
        source: options.source,
        timestamp,
        identity: signingIdentity,
        precomputedPixelHash: precomputedPh,
        precomputedAlphaDigest: precomputedAh,
        kind: options.kind,
        parent: options.parent,
      });
      pixelWatermarkEmbedded = embedLsbWatermark(imageData.data, pixelManifest);
      if (pixelWatermarkEmbedded) ctx.putImageData(imageData, 0, 0);
    }
  }

  const rawDataUrl = targetCanvas.toDataURL(mime, quality);
  if (pixelManifest && rawDataUrl.includes(',')) {
    try {
      const { bytes } = dataUrlToBytes(rawDataUrl);
      const bh = await computeVisualBitstreamHash(bytes);
      const containerManifest = await createSignedProofManifestCore({
        rgba: new Uint8Array(0),
        width: targetCanvas.width,
        height: targetCanvas.height,
        url: options.url,
        title: options.title,
        author: options.proofAuthor,
        source: options.source,
        timestamp,
        identity: await resolveIdentity(),
        precomputedPixelHash: precomputedPh || pixelManifest.ph,
        precomputedAlphaDigest: precomputedAh || pixelManifest.ah,
        bitstreamHash: bh,
        kind: options.kind,
        parent: options.parent,
      });
      const tagged = injectContainerMetadata(bytes, mime, containerManifest);
      return {
        dataUrl: bytesToDataUrl(tagged, mime),
        width: targetCanvas.width,
        height: targetCanvas.height,
        proofKeyId: containerManifest.kid,
        proofSigned: true,
      };
    } catch {
      // Fallback if mock canvas in test environment returns short placeholder
    }
  }

  return {
    dataUrl: rawDataUrl,
    width: targetCanvas.width,
    height: targetCanvas.height,
    proofKeyId: pixelManifest?.kid,
    proofSigned: pixelWatermarkEmbedded,
  };
}

// Keep the derivative heuristic importable for UI consumers that mirror the
// engine's lineage classification.
export { isDerivativeManifest };
