/* jshint esversion: 11, expr: true */
// offscreen.js - Yoink Image Processing Engine
//
// Accepts tasks only from Yoink extension contexts (never content scripts).
// Every task answers via sendResponse. Nothing is broadcast.
//
// All Yoink Proof™ canonicalization, hashing, steganography, and container
// injection come from the shared proof core (proof-core.js) — the same module
// the background worker and Studio UI use — so signatures are byte-identical
// across contexts (AUD-007). The signing identity itself is always passed in
// per message from the worker (the single identity authority, AUD-001).
//
// NOTE: keep the proof-core import below on a single line — the test harness
// strips import lines when evaluating this file inside a classic-script VM.

import { IPTC_SCREEN_CAPTURE_URI, bytesToDataUrl, computeAlphaDigest, computeMaskedPixelHash, computeVisualBitstreamHash, createSignedProofManifest, embedLsbWatermark, injectContainerMetadata, isValidProofIdentity, proofSiteOrigin, stripYoinkAndColorChunks } from './proof-core.js';

const EXT_ORIGIN = chrome.runtime.getURL('');
const MAX_DIMENSION = 16000;
// Stay under Chrome's maximum canvas area (~268M px) with headroom.
const MAX_AREA = 16000 * 8192;
const JOB_TTL_MS = 2 * 60 * 1000;
const DATA_IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,/;

/** jobId -> stitch job */
const jobs = new Map();

const HANDLERS = {
  STITCH_BEGIN: stitchBegin,
  STITCH_ADD: stitchAdd,
  STITCH_END: stitchEnd,
  STITCH_ABORT: stitchAbort,
  CROP_SELECTION: cropSelection,
  CONVERT_FORMAT: convertFormat,
  COPY_TO_CLIPBOARD: writeToClipboard,
  CAPTURE_DESKTOP_FRAME: captureDesktopFrame,
  SLICE_IMAGE: sliceImageTask,
  PROCESS_CAPTURE: processCapture,
  SAVE_TO_FOLDER: saveToFolderTask,
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;
  if (sender.id !== chrome.runtime.id || sender.tab || !(sender.url || '').startsWith(EXT_ORIGIN)) return false;

  const handler = Object.prototype.hasOwnProperty.call(HANDLERS, message.type) ? HANDLERS[message.type] : null;
  if (!handler) {
    sendResponse({ error: `Unknown offscreen task "${message.type}"` });
    return false;
  }

  Promise.resolve()
    .then(() => handler(message.payload || {}))
    .then(sendResponse, (err) => sendResponse({ error: err?.message || String(err) }));
  return true;
});

// ---------------------------------------------------------------------------
// Incremental stitching (1 chunk per message keeps each message small)
// ---------------------------------------------------------------------------
function stitchBegin({ jobId, kind, totalWidth, totalHeight, dpr, cropRect, settings, proofContext, segmentOriginCssY, autoSegment }) {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      releaseCanvas(job.canvas);
      jobs.delete(id);
    }
  }
  if (typeof jobId !== 'string' || !jobId) throw new Error('Missing job id');
  jobs.set(jobId, {
    createdAt: now,
    kind: kind === 'element' ? 'element' : 'full',
    totalWidth: Number(totalWidth) || 0,
    totalHeight: Number(totalHeight) || 0,
    dpr: Number(dpr) || 1,
    segmentOriginCssY: Number(segmentOriginCssY) || 0,
    autoSegment: autoSegment === true,
    segmentedClose: false,
    cropRect,
    settings,
    proofContext,
    canvas: null,
    ctx: null,
    scale: 1,
    src: null,
    bottom: 0,
  });
  return { ok: true };
}

function stitchAbort({ jobId }) {
  const job = jobs.get(jobId);
  if (job) {
    releaseCanvas(job.canvas);
    jobs.delete(jobId);
  }
  return { ok: true };
}

function initJobCanvas(job, img) {
  job.scale = job.totalWidth > 0 && img.width > 0 ? img.width / job.totalWidth : job.dpr;
  let width;
  let height;

  if (job.kind === 'full') {
    width = img.width;
    const remainingCssH = Math.max(0, job.totalHeight - (job.segmentOriginCssY || 0));
    height = Math.round(remainingCssH * job.scale) || img.height;
  } else {
    const r = job.cropRect;
    if (!r) throw new Error('Missing crop rectangle for element capture');
    const x = clamp(Math.round(r.x * job.scale), 0, img.width - 1);
    const y = clamp(Math.round(r.y * job.scale), 0, img.height - 1);
    const w = Math.max(1, Math.min(Math.round(r.width * job.scale), img.width - x));
    const h = Math.max(1, Math.min(Math.round(r.height * job.scale), img.height - y));
    job.src = { x, y, w, h };
    width = w;
    height = Math.max(h, Math.round(job.totalHeight * job.scale));
  }

  job.requestedHeight = height;
  job.maxAllowedHeight = Math.max(1, Math.min(MAX_DIMENSION, Math.floor(MAX_AREA / width)));
  height = Math.max(1, Math.min(height, job.maxAllowedHeight));
  job.canvas = new OffscreenCanvas(width, height);
  job.ctx = job.canvas.getContext('2d', { willReadFrequently: true });
}

function ensureCanvasCapacity(job, requiredBottom) {
  if (!job.canvas || requiredBottom <= job.canvas.height) return;
  const maxAllowed = job.maxAllowedHeight || Math.max(1, Math.min(MAX_DIMENSION, Math.floor(MAX_AREA / job.canvas.width)));
  if (job.canvas.height >= maxAllowed) return;

  const nextHeight = Math.min(maxAllowed, requiredBottom);
  if (nextHeight <= job.canvas.height) return;

  const grown = new OffscreenCanvas(job.canvas.width, nextHeight);
  const grownCtx = grown.getContext('2d');
  grownCtx.drawImage(job.canvas, 0, 0);
  releaseCanvas(job.canvas);
  job.canvas = grown;
  job.ctx = grownCtx;
}

async function stitchAdd({ jobId, dataUrl, yOffset }) {
  const job = jobs.get(jobId);
  if (!job) throw new Error('Unknown stitch job');

  const img = await loadBitmap(dataUrl);
  try {
    if (!job.canvas) initJobCanvas(job, img);
    const relativeCssY = Math.max(0, (Number(yOffset) || 0) - (job.segmentOriginCssY || 0));
    const destY = Math.round(relativeCssY * job.scale);
    const chunkH = job.kind === 'full' ? img.height : job.src.h;
    const maxAllowed = job.maxAllowedHeight || Math.max(1, Math.min(MAX_DIMENSION, Math.floor(MAX_AREA / job.canvas.width)));

    if (job.autoSegment && job.kind === 'full' && job.bottom > 0 && destY + chunkH > maxAllowed) {
      job.segmentedClose = true;
      return { ok: false, segmentFull: true, nextSegmentOriginCssY: Number(yOffset) || 0 };
    }

    // Dynamically expand canvas if lazy-loaded content grew the page past initial totalHeight.
    ensureCanvasCapacity(job, destY + chunkH);

    if (destY < job.canvas.height) {
      if (job.kind === 'full') {
        job.ctx.drawImage(img, 0, destY);
        job.bottom = Math.max(job.bottom, Math.min(job.canvas.height, destY + img.height));
      } else {
        const h = Math.min(job.src.h, job.canvas.height - destY);
        job.ctx.drawImage(img, job.src.x, job.src.y, job.src.w, h, 0, destY, job.src.w, h);
        job.bottom = Math.max(job.bottom, destY + h);
      }
    }
  } finally {
    img.close?.();
  }
  return { ok: true };
}

async function stitchEnd({ jobId, segmented }) {
  const job = jobs.get(jobId);
  jobs.delete(jobId);
  if (!job?.canvas) throw new Error('No image chunks received for stitching');

  let canvas = job.canvas;
  // Trim blank space when the chunk limit stopped the scan early.
  if (job.bottom > 0 && job.bottom < canvas.height) {
    const trimmed = new OffscreenCanvas(canvas.width, job.bottom);
    trimmed.getContext('2d', { willReadFrequently: true }).drawImage(canvas, 0, 0);
    releaseCanvas(canvas);
    canvas = trimmed;
  }

  try {
    const result = await encodeCanvas(canvas, job.settings, job.proofContext);
    const isSegmentedPart = segmented === true || job.segmentedClose === true || (job.segmentOriginCssY || 0) > 0;
    const incomplete = !isSegmentedPart && job.bottom + Math.max(2, job.scale) < job.requestedHeight;
    return {
      ...result,
      warning: incomplete
        ? 'Partial capture: the page exceeded the capture limit. The bottom is missing.'
        : undefined,
    };
  } finally {
    releaseCanvas(canvas);
  }
}

// ---------------------------------------------------------------------------
// Crop, convert, clipboard
// ---------------------------------------------------------------------------
async function cropSelection({ dataUrl, x, y, width, height, dpr, settings, proofContext }) {
  const img = await loadBitmap(dataUrl);
  const scale = Number(dpr) || 1;
  let canvas = null;
  try {
    const cx = clamp(Math.round(x * scale), 0, img.width - 1);
    const cy = clamp(Math.round(y * scale), 0, img.height - 1);
    const cw = Math.max(1, Math.min(Math.round(width * scale), img.width - cx));
    const ch = Math.max(1, Math.min(Math.round(height * scale), img.height - cy));
    canvas = new OffscreenCanvas(cw, ch);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(img, cx, cy, cw, ch, 0, 0, cw, ch);
  } finally {
    img.close?.();
  }
  try {
    return await encodeCanvas(canvas, settings, proofContext);
  } finally {
    releaseCanvas(canvas);
  }
}

async function processCapture({ dataUrl, settings, proofContext }) {
  const img = await loadBitmap(dataUrl);
  const canvas = new OffscreenCanvas(img.width, img.height);
  canvas.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
  img.close?.();
  try {
    return await encodeCanvas(canvas, settings, proofContext);
  } finally {
    releaseCanvas(canvas);
  }
}

async function convertFormat({ dataUrl, format, quality }) {
  const img = await loadBitmap(dataUrl);
  const canvas = new OffscreenCanvas(img.width, img.height);
  canvas.getContext('2d').drawImage(img, 0, 0);
  img.close?.();
  try {
    const { mime, q } = encoding({ format, quality });
    const blob = await canvas.convertToBlob({ type: mime, quality: q });
    return { dataUrl: await blobToDataUrl(blob) };
  } finally {
    releaseCanvas(canvas);
  }
}

async function writeToClipboard({ dataUrl }) {
  try {
    let blob = await (await fetch(assertImageDataUrl(dataUrl))).blob();
    if (blob.type !== 'image/png') {
      const img = await createImageBitmap(blob, {
        colorSpaceConversion: 'none',
        premultiplyAlpha: 'none',
      });
      const canvas = new OffscreenCanvas(img.width, img.height);
      canvas.getContext('2d').drawImage(img, 0, 0);
      img.close();
      blob = await canvas.convertToBlob({ type: 'image/png' });
      releaseCanvas(canvas);
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return { success: true };
  } catch (e) {
    console.warn('writeToClipboard failed in offscreen document:', e);
    return { success: false, error: e?.message || 'Clipboard write failed' };
  }
}

// ---------------------------------------------------------------------------
// Desktop capture
// ---------------------------------------------------------------------------
async function captureDesktopFrame({ streamId, settings, proofContext }) {
  if (typeof streamId !== 'string' || !streamId) throw new Error('Missing desktop stream id');

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: streamId,
        maxWidth: 7680,
        maxHeight: 4320,
      },
    },
  });

  const video = document.createElement('video');
  let timer = null;
  try {
    video.muted = true;
    video.srcObject = stream;
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Desktop stream timeout')), 10000);
      video.onloadedmetadata = () => video.play().then(resolve, reject);
      video.onerror = () => reject(new Error('Video stream failed to load'));
    });
    await new Promise((r) => setTimeout(r, 120));

    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) throw new Error('Desktop stream returned no frames');

    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, w, h);
    try {
      return await encodeCanvas(canvas, settings, proofContext);
    } finally {
      releaseCanvas(canvas);
    }
  } finally {
    clearTimeout(timer);
    stream.getTracks().forEach((t) => t.stop());
    video.onloadedmetadata = null;
    video.onerror = null;
    video.srcObject = null;
  }
}

// ---------------------------------------------------------------------------
// Encoding helpers & Slicing
// ---------------------------------------------------------------------------
function encoding(settings) {
  const format = settings?.format;
  const mime = format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  let qn = Number(settings?.quality);
  if (settings?.losslessWebp && format === 'webp') {
    qn = 1.0;
  }
  return { mime, q: Number.isFinite(qn) ? clamp(qn, 0.1, 1) : 0.92 };
}

async function sliceImageTask({ dataUrl, maxSliceHeight = 4000, settings, proofContext }) {
  const img = await loadBitmap(dataUrl);
  try {
    const w = img.width;
    const h = img.height;
    const limit = Math.max(500, Math.min(Number(maxSliceHeight) || 4000, 16000));
    if (h <= limit) {
      return { slices: [{ dataUrl, part: 1, total: 1 }] };
    }
    const slices = [];
    const totalParts = Math.ceil(h / limit);
    for (let part = 0; part < totalParts; part++) {
      const y = part * limit;
      const sliceHeight = Math.min(limit, h - y);
      const canvas = new OffscreenCanvas(w, sliceHeight);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (settings?.format === 'jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, sliceHeight);
      }
      ctx.drawImage(img, 0, y, w, sliceHeight, 0, 0, w, sliceHeight);
      try {
        const encodedSlice = await encodeCanvas(canvas, settings, proofContext);
        slices.push({
          dataUrl: encodedSlice.dataUrl,
          part: part + 1,
          total: totalParts,
        });
      } finally {
        releaseCanvas(canvas);
      }
    }
    return { slices };
  } finally {
    img.close?.();
  }
}

async function encodeCanvas(canvas, settings, proofContext) {
  let targetCanvas = canvas;
  let stampedCanvas = null;

  try {
    const useProof = settings?.enableProof !== false && isValidProofIdentity(proofContext?.identity);
    const useVisualStamp = settings?.proofVisualStamp === true && isValidProofIdentity(proofContext?.identity);
    const timestamp = Date.now();

    if (useVisualStamp && targetCanvas.height + 60 <= MAX_DIMENSION) {
      stampedCanvas = drawVisualStampOffscreen(targetCanvas, {
        url: proofSiteOrigin(proofContext.url),
        author: settings?.proofAuthor || proofContext.author || '',
        keyFingerprint: proofContext.identity.keyFingerprint,
        timestamp,
      });
      targetCanvas = stampedCanvas;
    }

    let pixelManifest = null;
    if (useProof) {
      try {
        pixelManifest = await signAndWatermarkOffscreenCanvas(targetCanvas, {
          identity: proofContext.identity,
          url: proofContext.url || '',
          title: proofContext.title || 'Screenshot',
          author: settings?.proofAuthor || proofContext.author || '',
          timestamp,
        });
      } catch (err) {
        console.warn('Yoink Proof canvas signing skipped:', err);
      }
    }

    const { mime, q } = encoding(settings);
    const blob = await targetCanvas.convertToBlob({ type: mime, quality: q });
    let dataUrl;
    let finalManifest = pixelManifest;

    if (pixelManifest) {
      const rawBytes = new Uint8Array(await blob.arrayBuffer());
      const cleanBytes = stripYoinkAndColorChunks(rawBytes);
      const bh = await computeVisualBitstreamHash(cleanBytes);
      // The container manifest mirrors the pixel manifest (same pixel + alpha
      // digests, same derivative/import lineage) and adds the bitstream hash,
      // signed through the shared core so every context canonicalizes `kind`
      // and `parent` identically.
      finalManifest = await createSignedProofManifest({
        rgba: null,
        width: targetCanvas.width,
        height: targetCanvas.height,
        url: proofContext.url || '',
        title: proofContext.title || 'Screenshot',
        author: settings?.proofAuthor || proofContext.author || '',
        timestamp: pixelManifest.ts,
        identity: proofContext.identity,
        precomputedPixelHash: pixelManifest.ph,
        precomputedAlphaDigest: pixelManifest.ah,
        bitstreamHash: bh,
        source: pixelManifest.src,
        kind: pixelManifest.kind,
        parent: pixelManifest.parent,
      });
      const taggedBytes = injectContainerMetadata(cleanBytes, mime, finalManifest);
      dataUrl = bytesToDataUrl(taggedBytes, mime);
    } else {
      dataUrl = await blobToDataUrl(blob);
    }

    return {
      dataUrl,
      thumbnailUrl: await makeThumbnail(targetCanvas),
      width: targetCanvas.width,
      height: targetCanvas.height,
      proofKeyId: finalManifest?.kid || undefined,
      proofSigned: !!finalManifest,
    };
  } finally {
    if (stampedCanvas) releaseCanvas(stampedCanvas);
  }
}

// ---------------------------------------------------------------------------
// Yoink Proof™ Capture Signing (via the shared proof core, AUD-007)
// All canonicalization, hashing, LSB embedding, and container injection come
// from proof-core.js — the same module the background worker and Studio UI
// use — so signatures verify identically in every context.
// ---------------------------------------------------------------------------
function drawVisualStampOffscreen(sourceCanvas, info) {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const scale = Math.max(1, Math.min(2, w / 1000));
  const barHeight = Math.round(30 * scale);

  const out = new OffscreenCanvas(w, h + barHeight);
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(sourceCanvas, 0, 0);

  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, h, w, barHeight);

  ctx.fillStyle = '#27272a';
  ctx.fillRect(0, h, w, Math.max(1, Math.round(scale)));

  ctx.fillStyle = '#10b981';
  ctx.fillRect(0, h, Math.round(4 * scale), barHeight);

  const fontSize = Math.max(10, Math.round(11 * scale));
  ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  ctx.textBaseline = 'middle';
  const midY = h + barHeight / 2;

  const badgeText = '✓ YOINK PROOF';
  const padX = Math.round(12 * scale);
  ctx.fillStyle = '#10b981';
  ctx.fillText(badgeText, padX, midY);

  const badgeW = ctx.measureText(badgeText).width;
  const cleanUrl = String(info.url || 'local-capture').replace(/^https?:\/\//, '').slice(0, 55);
  ctx.fillStyle = '#e4e4e7';
  ctx.font = `400 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  ctx.fillText(`  •  ${cleanUrl}`, padX + badgeW, midY);

  const iso = new Date(info.timestamp).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const authorPart = info.author ? `${String(info.author).trim()}  •  ` : '';
  const rightText = `${authorPart}${iso}  •  KEY #${info.keyFingerprint}  •  IPTC:screenCapture`;
  const rightW = ctx.measureText(rightText).width;
  if (w - rightW - padX > padX + badgeW + 120) {
    ctx.fillStyle = '#a1a1aa';
    ctx.fillText(rightText, w - rightW - padX, midY);
  }

  return out;
}

/**
 * Signs an offscreen capture canvas through the shared proof core: masked pixel
 * hash + signed alpha digest (AUD-004), ECDSA manifest, then LSB watermark
 * embedding when the canvas is fully opaque. Returns the signed manifest even
 * when transparency blocks the LSB layer — the caller injects the signed
 * container manifest instead.
 */
async function signAndWatermarkOffscreenCanvas(canvas, { identity, url, title, author, timestamp }) {
  const width = canvas.width;
  const height = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const imageData = ctx.getImageData(0, 0, width, height);
  const rgba = imageData.data;

  // Preserve transparent pixels; transparent images use signed container metadata.
  let opaque = true;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) { opaque = false; break; }
  }

  const ph = await computeMaskedPixelHash(rgba, width, height);
  const ah = await computeAlphaDigest(rgba, width, height);

  const manifest = await createSignedProofManifest({
    rgba,
    width,
    height,
    url,
    title,
    author,
    timestamp,
    identity,
    source: IPTC_SCREEN_CAPTURE_URI, // offscreen signs screen captures
    precomputedPixelHash: ph,
    precomputedAlphaDigest: ah,
  });

  if (opaque && embedLsbWatermark(rgba, manifest)) {
    ctx.putImageData(imageData, 0, 0);
  }

  return manifest;
}

async function makeThumbnail(source, targetWidth = 720) {
  try {
    const sw = source.width;
    const sh = source.height;
    if (!sw || !sh) return '';
    const cropHeight = Math.min(sh, Math.round(sw * 0.75));
    const scale = Math.min(1, targetWidth / sw);
    const tw = Math.max(1, Math.round(sw * scale));
    const th = Math.max(1, Math.round(cropHeight * scale));
    const thumb = new OffscreenCanvas(tw, th);
    const ctx = thumb.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, sw, cropHeight, 0, 0, tw, th);
    const blob = await thumb.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    releaseCanvas(thumb);
    return await blobToDataUrl(blob);
  } catch (e) {
    console.warn('Thumbnail generation failed:', e);
    return '';
  }
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Failed to encode image'));
    reader.readAsDataURL(blob);
  });
}

function assertImageDataUrl(src) {
  if (typeof src !== 'string' || !DATA_IMAGE_RE.test(src)) {
    throw new Error('Only data:image URLs are accepted');
  }
  return src;
}

async function loadBitmap(src) {
  const blob = await (await fetch(assertImageDataUrl(src))).blob();
  return createImageBitmap(blob, {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
}

function releaseCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

// ---------------------------------------------------------------------------
// Custom Folder / External Drive Saving (File System Access API + IndexedDB)
// ---------------------------------------------------------------------------
const FS_DB_NAME = 'yoink_fs_db';
const FS_STORE_NAME = 'handles';
const FS_HANDLE_KEY = 'save_directory';
var __testDirHandleOverride = null;

function openFsHandleDbOffscreen() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable.'));
      return;
    }
    const req = indexedDB.open(FS_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FS_STORE_NAME)) {
        db.createObjectStore(FS_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Could not open folder storage database.'));
  });
}

async function getSavedDirHandleOffscreen() {
  if (__testDirHandleOverride) return __testDirHandleOverride;
  const db = await openFsHandleDbOffscreen();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(FS_STORE_NAME, 'readonly');
      const req = tx.objectStore(FS_STORE_NAME).get(FS_HANDLE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('Could not read saved folder handle.'));
    });
  } finally {
    db.close();
  }
}

function sanitizeOutputFilenameOffscreen(filename) {
  const parts = String(filename || '').split(/[\\/]+/);
  const base = (parts[parts.length - 1] || '').trim();
  let cleaned = '';
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    cleaned += code < 32 || '<>:"/\\|?*'.includes(ch) ? '_' : ch;
  }
  cleaned = cleaned.replace(/^\.+/, '').trim();
  return cleaned ? cleaned.slice(0, 180) : 'capture.png';
}

async function uniquifyFilenameOffscreen(dirHandle, rawFilename) {
  const base = sanitizeOutputFilenameOffscreen(rawFilename);
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';

  const exists = async (candidate) => {
    try {
      await dirHandle.getFileHandle(candidate, { create: false });
      return true;
    } catch (err) {
      if (err && err.name === 'NotFoundError') return false;
      throw err;
    }
  };

  if (!(await exists(base))) return base;
  for (let i = 1; i <= 999; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!(await exists(candidate))) return candidate;
  }
  return `${stem}_${Date.now()}${ext}`;
}

async function saveToFolderTask({ url, filename }) {
  const dirHandle = await getSavedDirHandleOffscreen().catch(() => null);
  if (!dirHandle) {
    return {
      ok: false,
      reason: 'unset',
      folderName: '',
      message: 'No custom save folder selected.',
    };
  }

  const folderName = dirHandle.name || 'Selected Folder';
  try {
    const perm = dirHandle.queryPermission
      ? await dirHandle.queryPermission({ mode: 'readwrite' })
      : 'granted';
    if (perm !== 'granted') {
      return {
        ok: false,
        reason: 'needs_permission',
        folderName,
        message: `Permission needed to save to "${folderName}".`,
      };
    }

    if (typeof dirHandle.values === 'function') {
      await dirHandle.values().next();
    }

    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} while reading capture bytes.`);
    const blob = await res.blob();

    const finalName = await uniquifyFilenameOffscreen(dirHandle, filename);
    const fileHandle = await dirHandle.getFileHandle(finalName, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(blob);
      await writable.close();
    } catch (writeErr) {
      if (typeof writable.abort === 'function') {
        await writable.abort().catch(() => {});
      }
      throw writeErr;
    }

    return { ok: true, filename: finalName, folderName };
  } catch (err) {
    if (err && err.name === 'NotFoundError') {
      return {
        ok: false,
        reason: 'not_found',
        folderName,
        message: `Folder or drive "${folderName}" is disconnected or missing.`,
      };
    }
    return {
      ok: false,
      reason: 'error',
      folderName,
      message: err?.message || String(err),
    };
  }
}
