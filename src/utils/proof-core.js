/* jshint esversion: 11, expr: true, asi: true */
// proof-core.js — Yoink Proof™ shared core (single source of truth)
//
// This module is the ONLY implementation of Yoink proof canonicalization, key
// fingerprinting, identity generation, masked pixel / alpha hashing, LSB
// steganography, and PNG/JPEG/WebP container injection. Every extension context
// consumes these exact bytes:
//   - the background service worker imports it (identity authority, AUD-001),
//   - the offscreen document imports it (capture signing),
//   - the Studio UI (src/utils/proof.ts) imports it (annotation derivatives,
//     slicing, and verification).
// vite copies this file to dist/proof-core.js at build time so the worker and
// offscreen document load the same source the UI bundle was built from.
//
// Rules that keep cross-context drift impossible (AUD-007):
// - Keep every export declaration single-line (`export function name(...)`,
//   `export const NAME = ...`) so the test harness can strip the `export `
//   prefix and evaluate this file as a classic script next to background.js
//   and offscreen.js.
// - Never import anything here: the raw file must stay loadable as a classic
//   script inside test VM contexts, and workers load the copied file verbatim.
// - All cryptography goes through the platform WebCrypto (crypto.subtle).

export const IPTC_SCREEN_CAPTURE_URI =
  'http://cv.iptc.org/newscodes/digitalsourcetype/screenCapture';

/**
 * Checks whether IPTC_SCREEN_CAPTURE_URI appears as a complete attribute value
 * (bounded by non-URL characters), not as a substring of a larger URL.
 * Prevents false positives from attacker-controlled URLs that merely contain
 * the URI as a substring (e.g. http://evil.com/...cv.iptc.org/.../screenCapture).
 * @param {string} text
 * @returns {boolean}
 */
function containsIptcScreenCaptureValue(text) {
  const uri = IPTC_SCREEN_CAPTURE_URI;
  let idx = text.indexOf(uri);
  while (idx !== -1) {
    // Preceding char must not be a URL character
    if (idx > 0) {
      const prev = text[idx - 1];
      if (/[a-zA-Z0-9:/._-]/.test(prev)) {
        idx = text.indexOf(uri, idx + 1);
        continue;
      }
    }
    // Following char must not be a URL character
    const endIdx = idx + uri.length;
    if (endIdx < text.length) {
      const next = text[endIdx];
      if (/[a-zA-Z0-9:/._-]/.test(next)) {
        idx = text.indexOf(uri, idx + 1);
        continue;
      }
    }
    return true;
  }
  return false;
}
export const PROOF_STORAGE_KEY = 'yoink_proof_identity';
export const WATERMARK_CARRIER_PIXELS = 4096; // 4096 pixels * 3 RGB bits = 1,536 bytes capacity

const MAGIC_BYTES = new Uint8Array([0x59, 0x4e, 0x4b, 0x50]); // "YNKP"
const PROOF_VERSION = 1;

// ---------------------------------------------------------------------------
// Base64 / Base64URL & Binary Helpers
// ---------------------------------------------------------------------------

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 8192)));
  }
  return btoa(binary);
}

/**
 * @param {string} b64
 * @returns {Uint8Array}
 */
export function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * @param {string} b64url
 * @returns {Uint8Array}
 */
export function base64UrlToBytes(b64url) {
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  return base64ToBytes(b64);
}

/**
 * @param {string} dataUrl
 * @returns {{ mime: string, bytes: Uint8Array }}
 */
export function dataUrlToBytes(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) throw new Error('Invalid data URL');
  const header = dataUrl.slice(0, commaIdx);
  const mimeMatch = header.match(/^data:([^;]+);base64$/i);
  const mime = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/png';
  const bytes = base64ToBytes(dataUrl.slice(commaIdx + 1));
  return { mime, bytes };
}

/**
 * @param {Uint8Array} bytes
 * @param {string} mime
 * @returns {string}
 */
export function bytesToDataUrl(bytes, mime) {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

// ---------------------------------------------------------------------------
// CRC32 Table & Calculation (used for PNG chunks and LSB packet integrity)
// ---------------------------------------------------------------------------
const CRC32_POLYNOMIAL = -306674912; // IEEE 802.3 polynomial in signed 32-bit two's complement

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? CRC32_POLYNOMIAL ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (~crc) >>> 0;
}

// ---------------------------------------------------------------------------
// Cryptographic Identity (ECDSA P-256)
//
// Key GENERATION lives here so the background worker (the single identity
// authority, AUD-001) can create identities. UI code never imports
// `generateProofIdentity`; it requests identities from the worker instead, so
// bundlers tree-shake generation out of the UI chunk.
// ---------------------------------------------------------------------------

/**
 * @param {Uint8Array} pubRawBytes 65-byte uncompressed P-256 public key
 * @returns {Promise<string>} 12-hex-char fingerprint, e.g. "8F3A-9C21-B40E"
 */
export async function deriveKeyFingerprint(pubRawBytes) {
  const hashBuf = await crypto.subtle.digest('SHA-256', pubRawBytes);
  const hashBytes = new Uint8Array(hashBuf);
  const hex = Array.from(hashBytes.slice(0, 6))
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

/**
 * @param {unknown} value
 * @returns {boolean} structural validity of a stored/serialized proof identity
 */
export function isValidProofIdentity(value) {
  if (!value || typeof value !== 'object') return false;
  const id = /** @type {any} */ (value);
  return (
    typeof id.keyFingerprint === 'string' &&
    id.keyFingerprint.length > 0 &&
    typeof id.pubRawB64Url === 'string' &&
    id.pubRawB64Url.length > 0 &&
    !!id.privateKeyJwk &&
    typeof id.privateKeyJwk === 'object' &&
    typeof id.privateKeyJwk.d === 'string' &&
    !!id.publicKeyJwk &&
    typeof id.publicKeyJwk === 'object'
  );
}

/**
 * Deep identity check: the stored fingerprint must match the embedded public key.
 * Used by the worker before adopting a legacy/migrated identity.
 * @param {any} identity
 * @returns {Promise<boolean>}
 */
export async function proofIdentityFingerprintMatches(identity) {
  try {
    if (!isValidProofIdentity(identity)) return false;
    const pubRawBytes = base64UrlToBytes(identity.pubRawB64Url);
    if (pubRawBytes.length !== 65 || pubRawBytes[0] !== 0x04) return false;
    return (await deriveKeyFingerprint(pubRawBytes)) === identity.keyFingerprint;
  } catch {
    return false;
  }
}

/**
 * Generates a fresh ECDSA P-256 identity. Only the background worker calls
 * this (single identity authority, AUD-001).
 * @returns {Promise<import('../types').ProofIdentity>}
 */
export async function generateProofIdentity() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const privateKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  const pubRawBuf = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  const pubRawBytes = new Uint8Array(pubRawBuf);
  const keyFingerprint = await deriveKeyFingerprint(pubRawBytes);

  return {
    keyFingerprint,
    pubRawB64Url: bytesToBase64Url(pubRawBytes),
    publicKeyJwk,
    privateKeyJwk,
    createdAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Masked Pixel Hash, Alpha Digest & Bitstream Hash
// ---------------------------------------------------------------------------

/**
 * Masked pixel SHA-256: masks the LSB of R, G, B on watermark carrier pixels
 * and normalizes alpha to 255 so LSB watermark embedding is hash-invariant.
 * (Alpha coverage is provided separately by computeAlphaDigest, AUD-004.)
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {Promise<string>} base64url digest
 */
export async function computeMaskedPixelHash(rgba, width, height) {
  const totalPixels = Math.min(Math.floor(rgba.length / 4), width * height);
  const carrierCount = Math.min(totalPixels, WATERMARK_CARRIER_PIXELS);

  // Prefix with width & height (8 bytes) so dimension changes invalidate hash
  const buf = new Uint8Array(8 + totalPixels * 4);
  const view = new DataView(buf.buffer);
  view.setUint32(0, width >>> 0, false);
  view.setUint32(4, height >>> 0, false);

  buf.set(rgba.subarray(0, totalPixels * 4), 8);

  // Mask out LSB of R, G, B on carrier pixels and normalize Alpha to 255 across all pixels
  const carrierEndByte = 8 + carrierCount * 4;
  for (let i = 8; i < carrierEndByte; i += 4) {
    buf[i] = buf[i] & 0xfe;
    buf[i + 1] = buf[i + 1] & 0xfe;
    buf[i + 2] = buf[i + 2] & 0xfe;
    buf[i + 3] = 0xff;
  }
  const totalEndByte = 8 + totalPixels * 4;
  for (let i = carrierEndByte; i < totalEndByte; i += 4) {
    buf[i + 3] = 0xff;
  }

  const digest = await crypto.subtle.digest('SHA-256', buf);
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * Signed alpha digest (AUD-004): SHA-256 over the actual per-pixel alpha bytes.
 * Included in every newly signed manifest as `ah` so alpha-only tampering
 * (e.g. making a region fully transparent) fails verification even when the
 * masked pixel hash is alpha-blind. Legacy manifests without `ah` simply have
 * no alpha coverage.
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @returns {Promise<string>} base64url digest
 */
export async function computeAlphaDigest(rgba, width, height) {
  const totalPixels = Math.min(Math.floor(rgba.length / 4), width * height);
  const buf = new Uint8Array(8 + totalPixels);
  const view = new DataView(buf.buffer);
  view.setUint32(0, width >>> 0, false);
  view.setUint32(4, height >>> 0, false);
  for (let i = 0; i < totalPixels; i++) {
    buf[8 + i] = rgba[i * 4 + 3];
  }
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * Strips PNG color-space chunks (sRGB, gAMA, cHRM, iCCP) and Yoink's own injected
 * metadata chunks from PNG, JPEG, or WebP containers to produce the canonical
 * encoded visual bitstream.
 * - Stripping sRGB/gAMA/cHRM/iCCP from PNG prevents browsers from applying
 *   OS monitor ICC profile conversions that would alter LSB watermark bits.
 * - Hashing the canonical visual bitstream (`bh`) makes container verification
 *   100% invariant to display color profiles and JPEG/WebP compression.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function stripYoinkAndColorChunks(bytes) {
  // 1. PNG Container
  if (
    bytes.length > 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const keptRanges = [[0, 8]];
    let totalLen = 8;
    let offset = 8;

    while (offset + 12 <= bytes.length) {
      const len = view.getUint32(offset, false);
      const chunkEnd = offset + 12 + len;
      if (chunkEnd > bytes.length) {
        keptRanges.push([offset, bytes.length]);
        totalLen += bytes.length - offset;
        break;
      }
      const type = String.fromCharCode(
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7]
      );

      let skip = false;
      if (type === 'sRGB' || type === 'gAMA' || type === 'cHRM' || type === 'iCCP') {
        skip = true;
      } else if (type === 'tEXt' || type === 'iTXt') {
        const keySlice = bytes.subarray(offset + 8, Math.min(offset + 8 + len, offset + 40));
        const keyStr = new TextDecoder('utf-8', { fatal: false }).decode(keySlice);
        if (
          keyStr.startsWith('XML:com.adobe.xmp\0') ||
          keyStr.startsWith('DigitalSourceType\0') ||
          keyStr.startsWith('yoink-proof\0')
        ) {
          skip = true;
        }
      }

      if (!skip) {
        keptRanges.push([offset, chunkEnd]);
        totalLen += chunkEnd - offset;
      }

      offset = chunkEnd;
      if (type === 'IEND') break;
    }

    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const [start, end] of keptRanges) {
      out.set(bytes.subarray(start, end), pos);
      pos += end - start;
    }
    return out;
  }

  // 2. JPEG Container
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const keptRanges = [[0, 2]];
    let totalLen = 2;
    let offset = 2;

    while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
      const marker = bytes[offset + 1];
      // SOS (0xDA) or EOI (0xD9) or standalone markers
      if (marker === 0xda || marker === 0xd9) {
        break;
      }
      if (marker === 0xff) {
        offset++;
        continue;
      }
      const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (segLen < 2 || offset + 2 + segLen > bytes.length) {
        break;
      }
      const segEnd = offset + 2 + segLen;
      let skip = false;

      if (marker === 0xfe) {
        // COM segment
        const head = new TextDecoder('utf-8', { fatal: false }).decode(
          bytes.subarray(offset + 4, Math.min(segEnd, offset + 20))
        );
        if (head.startsWith('YOINK_PROOF:')) {
          skip = true;
        }
      } else if (marker === 0xe1) {
        // APP1 segment
        const body = new TextDecoder('utf-8', { fatal: false }).decode(
          bytes.subarray(offset + 4, Math.min(segEnd, offset + 512))
        );
        if (body.startsWith('http://ns.adobe.com/xap/1.0/\0') && body.includes('yoink:')) {
          skip = true;
        }
      }

      if (!skip) {
        keptRanges.push([offset, segEnd]);
        totalLen += segEnd - offset;
      }
      offset = segEnd;
    }

    if (offset < bytes.length) {
      keptRanges.push([offset, bytes.length]);
      totalLen += bytes.length - offset;
    }

    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const [start, end] of keptRanges) {
      out.set(bytes.subarray(start, end), pos);
      pos += end - start;
    }
    return out;
  }

  // 3. WebP Container (RIFF....WEBP)
  if (
    bytes.length > 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    let cutOffset = -1;

    while (offset + 8 <= bytes.length) {
      const fourCC = String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3]
      );
      const chunkLen = view.getUint32(offset + 4, true);
      const paddedLen = chunkLen + (chunkLen & 1);
      const nextOffset = offset + 8 + paddedLen;
      if (fourCC === 'XMP ' && nextOffset <= bytes.length) {
        const xmpText = new TextDecoder('utf-8', { fatal: false }).decode(
          bytes.subarray(offset + 8, Math.min(offset + 8 + chunkLen, offset + 512))
        );
        if (xmpText.includes('yoink:')) {
          cutOffset = offset;
          break;
        }
      }
      if (nextOffset <= offset || nextOffset > bytes.length) break;
      offset = nextOffset;
    }

    if (cutOffset !== -1) {
      const out = new Uint8Array(cutOffset);
      out.set(bytes.subarray(0, cutOffset), 0);
      new DataView(out.buffer).setUint32(4, out.length - 8, true);
      return out;
    }
  }

  return bytes;
}

/**
 * @param {Uint8Array} bytes
 * @returns {Promise<string>} base64url SHA-256 of the canonical visual bitstream
 */
export async function computeVisualBitstreamHash(bytes) {
  const clean = stripYoinkAndColorChunks(bytes);
  const digest = await crypto.subtle.digest('SHA-256', clean);
  return bytesToBase64Url(new Uint8Array(digest));
}

/** Include only the site origin in newly created proof, never a path, query or fragment.
 * @param {string|undefined} value
 * @returns {string}
 */
export function proofSiteOrigin(value) {
  try {
    const url = new URL(value || '');
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Canonical Manifest String & Signing / Verification
// ---------------------------------------------------------------------------

/**
 * @param {string|undefined} kind
 * @param {import('../types').YoinkProofParentRef|undefined} parent
 * @returns {boolean}
 */
export function isDerivativeManifest(kind, parent) {
  return kind === 'derivative' || !!parent;
}

/**
 * Canonical signed payload for a Yoink proof manifest. Field order is frozen:
 * header fields, then `bh`, then `ah`, then derivative/import lineage. Every
 * context signs and verifies this exact byte sequence (AUD-007 golden vector).
 * @param {Omit<import('../types').YoinkProofManifest, 'sig'>} m
 * @returns {string}
 */
export function canonicalManifestString(m) {
  const parts = [
    `YNKP${m.v}`,
    m.src,
    m.alg,
    m.kid,
    m.pub,
    m.ph,
    String(m.ts),
    `${m.w}x${m.h}`,
    m.u,
    m.t,
    m.a,
  ];
  if (m.bh) {
    parts.push(m.bh);
  }
  if (m.ah) {
    parts.push(m.ah);
  }
  if (isDerivativeManifest(m.kind, m.parent) || m.kind === 'imported') {
    parts.push(m.kind || 'derivative');
    if (m.parent) {
      parts.push(m.parent.kid, m.parent.sig, m.parent.ph, String(m.parent.ts), m.parent.u || '');
    }
  }
  return parts.join('|');
}

/**
 * Creates an ECDSA-signed proof manifest. The identity MUST be supplied by the
 * caller — the UI requests it from the background worker (AUD-001) and the
 * worker/offscreen pass their own.
 * @param {Object} params
 * @param {Uint8ClampedArray|Uint8Array} [params.rgba]
 * @param {number} params.width
 * @param {number} params.height
 * @param {string} [params.url]
 * @param {string} [params.title]
 * @param {string} [params.author]
 * @param {string} [params.source]
 * @param {number} [params.timestamp]
 * @param {import('../types').ProofIdentity} params.identity
 * @param {string} [params.bitstreamHash]
 * @param {string} [params.precomputedPixelHash]
 * @param {string} [params.precomputedAlphaDigest]
 * @param {'original'|'derivative'|'imported'} [params.kind]
 * @param {import('../types').YoinkProofParentRef} [params.parent]
 * @returns {Promise<import('../types').YoinkProofManifest>}
 */
export async function createSignedProofManifest(params) {
  const identity = params.identity;
  if (!isValidProofIdentity(identity)) {
    throw new Error('createSignedProofManifest requires a valid proof identity.');
  }
  const ph =
    params.precomputedPixelHash ||
    (await computeMaskedPixelHash(params.rgba, params.width, params.height));
  const ah =
    params.precomputedAlphaDigest ||
    (params.rgba ? await computeAlphaDigest(params.rgba, params.width, params.height) : undefined);
  const isDerivative = isDerivativeManifest(params.kind, params.parent);

  const unsigned = {
    v: PROOF_VERSION,
    src: params.source ?? (isDerivative || params.kind === 'imported' ? '' : IPTC_SCREEN_CAPTURE_URI),
    alg: 'ES256',
    kid: identity.keyFingerprint,
    pub: identity.pubRawB64Url,
    ph,
    ...(params.bitstreamHash ? { bh: params.bitstreamHash } : {}),
    ...(ah ? { ah } : {}),
    ts: params.timestamp ?? Date.now(),
    w: params.width,
    h: params.height,
    u: proofSiteOrigin(params.url).slice(0, 180),
    t: (params.title || 'Screenshot').slice(0, 100),
    a: (params.author || '').trim().slice(0, 60),
    ...(params.kind ? { kind: params.kind } : isDerivative ? { kind: 'derivative' } : {}),
    ...(params.parent ? { parent: params.parent } : {}),
  };

  const privateKey = await crypto.subtle.importKey(
    'jwk',
    identity.privateKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const payloadBytes = new TextEncoder().encode(canonicalManifestString(unsigned));
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    payloadBytes
  );

  return {
    ...unsigned,
    sig: bytesToBase64Url(new Uint8Array(sigBuf)),
  };
}

/**
 * @param {import('../types').YoinkProofManifest} manifest
 * @returns {Promise<boolean>}
 */
export async function verifyProofManifestSignature(manifest) {
  try {
    if (!manifest || manifest.v !== PROOF_VERSION || manifest.alg !== 'ES256') return false;
    if (!manifest.pub || !manifest.sig || !manifest.kid || !manifest.ph) return false;

    const pubRawBytes = base64UrlToBytes(manifest.pub);
    if (pubRawBytes.length !== 65 || pubRawBytes[0] !== 0x04) return false;

    // Verify key fingerprint matches embedded public key
    const expectedKid = await deriveKeyFingerprint(pubRawBytes);
    if (expectedKid !== manifest.kid) return false;

    const publicKey = await crypto.subtle.importKey(
      'raw',
      pubRawBytes,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );

    const payloadBytes = new TextEncoder().encode(canonicalManifestString(manifest));
    const sigBytes = base64UrlToBytes(manifest.sig);

    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      sigBytes,
      payloadBytes
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Invisible LSB Pixel Steganography
// ---------------------------------------------------------------------------

/**
 * @param {Uint8ClampedArray|Uint8Array} rgba mutated in place
 * @param {import('../types').YoinkProofManifest} manifest
 * @returns {boolean} whether the LSB watermark was embedded
 */
export function embedLsbWatermark(rgba, manifest) {
  const payloadBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const packetLen = 11 + payloadBytes.length;
  const totalBits = packetLen * 8;
  const requiredPixels = Math.ceil(totalBits / 3);
  const availablePixels = Math.min(Math.floor(rgba.length / 4), WATERMARK_CARRIER_PIXELS);

  if (requiredPixels > availablePixels) {
    return false;
  }

  // LSBs cannot be reliably preserved through canvas encoding on transparent pixels.
  // Keep transparency intact and use signed container metadata instead.
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) return false;
  }

  const packet = new Uint8Array(packetLen);
  packet.set(MAGIC_BYTES, 0);
  packet[4] = PROOF_VERSION;
  const view = new DataView(packet.buffer);
  view.setUint16(5, payloadBytes.length, false);
  view.setUint32(7, crc32(payloadBytes), false);
  packet.set(payloadBytes, 11);

  let bitIdx = 0;
  for (let p = 0; p < requiredPixels && bitIdx < totalBits; p++) {
    const base = p * 4;
    for (let c = 0; c < 3 && bitIdx < totalBits; c++) {
      const bytePos = bitIdx >>> 3;
      const bitOffset = 7 - (bitIdx & 7);
      const bit = (packet[bytePos] >>> bitOffset) & 1;
      rgba[base + c] = (rgba[base + c] & 0xfe) | bit;
      bitIdx++;
    }
  }

  return true;
}

/**
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @returns {import('../types').YoinkProofManifest|null}
 */
export function extractLsbWatermark(rgba) {
  const availablePixels = Math.min(Math.floor(rgba.length / 4), WATERMARK_CARRIER_PIXELS);
  const maxBytes = Math.floor((availablePixels * 3) / 8);
  if (maxBytes < 16) return null;

  const readBytes = (count) => {
    const out = new Uint8Array(count);
    const totalBits = count * 8;
    let bitIdx = 0;
    for (let p = 0; p < availablePixels && bitIdx < totalBits; p++) {
      const base = p * 4;
      for (let c = 0; c < 3 && bitIdx < totalBits; c++) {
        const bit = rgba[base + c] & 1;
        const bytePos = bitIdx >>> 3;
        const bitOffset = 7 - (bitIdx & 7);
        out[bytePos] |= bit << bitOffset;
        bitIdx++;
      }
    }
    return out;
  };

  const header = readBytes(11);
  if (
    header[0] !== MAGIC_BYTES[0] ||
    header[1] !== MAGIC_BYTES[1] ||
    header[2] !== MAGIC_BYTES[2] ||
    header[3] !== MAGIC_BYTES[3] ||
    header[4] !== PROOF_VERSION
  ) {
    return null;
  }

  const view = new DataView(header.buffer);
  const payloadLen = view.getUint16(5, false);
  const expectedCrc = view.getUint32(7, false);

  if (payloadLen === 0 || 11 + payloadLen > maxBytes) {
    return null;
  }

  const fullPacket = readBytes(11 + payloadLen);
  const payloadBytes = fullPacket.subarray(11, 11 + payloadLen);
  if (crc32(payloadBytes) !== expectedCrc) {
    return null;
  }

  try {
    const json = new TextDecoder('utf-8', { fatal: false }).decode(payloadBytes);
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && parsed.kid ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// File Container Metadata Injection & Extraction (PNG / JPEG / WebP + XMP/IPTC)
// ---------------------------------------------------------------------------
/**
 * @param {string} str
 * @returns {string}
 */
function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * @param {import('../types').YoinkProofManifest} manifest
 * @returns {string}
 */
export function buildXmpPacket(manifest) {
  const manifestB64 = bytesToBase64(new TextEncoder().encode(JSON.stringify(manifest)));
  const isoDate = new Date(manifest.ts).toISOString();
  const creator = escapeXml(manifest.a || `Unspecified (${manifest.kid})`);

  return [
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description rdf:about=""',
    ' xmlns:xmp="http://ns.adobe.com/xap/1.0/"',
    ' xmlns:dc="http://purl.org/dc/elements/1.1/"',
    ' xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"',
    ' xmlns:yoink="https://yoink.capture/ns/1.0/"',
    ' xmp:CreatorTool="Yoink Chrome Extension"',
    ` xmp:CreateDate="${isoDate}"`,
    manifest.src ? ` Iptc4xmpExt:DigitalSourceType="${escapeXml(manifest.src)}"` : '',
    manifest.src ? ` yoink:DigitalSourceType="${escapeXml(manifest.src)}"` : '',
    ` yoink:KeyFingerprint="${escapeXml(manifest.kid)}"`,
    ` yoink:PixelHash="${escapeXml(manifest.ph)}"`,
    ` yoink:Signature="${escapeXml(manifest.sig)}"`,
    ` yoink:ProofManifest="${manifestB64}">`,
    `<dc:creator><rdf:Seq><rdf:li>${creator}</rdf:li></rdf:Seq></dc:creator>`,
    '</rdf:Description>',
    '</rdf:RDF>',
    '</x:xmpmeta>',
    '<?xpacket end="w"?>',
  ].join('');
}

/**
 * @param {string} type 4-char PNG chunk type
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
function makePngChunk(type, data) {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const crcVal = crc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crcVal, false);
  return chunk;
}

/**
 * @param {string} keyword
 * @param {string} value
 * @returns {Uint8Array}
 */
function makePngTextChunk(keyword, value) {
  const keyBytes = new TextEncoder().encode(keyword);
  const valBytes = new TextEncoder().encode(value);
  const data = new Uint8Array(keyBytes.length + 1 + valBytes.length);
  data.set(keyBytes, 0);
  data[keyBytes.length] = 0;
  data.set(valBytes, keyBytes.length + 1);
  return makePngChunk('tEXt', data);
}

/**
 * @param {string} keyword
 * @param {string} value
 * @returns {Uint8Array}
 */
function makePngItxtChunk(keyword, value) {
  const keyBytes = new TextEncoder().encode(keyword);
  const valBytes = new TextEncoder().encode(value);
  // keyword + null + compressionFlag(0) + compressionMethod(0) + langTag(null) + translatedKeyword(null) + text
  const data = new Uint8Array(keyBytes.length + 5 + valBytes.length);
  data.set(keyBytes, 0);
  // 5 zero bytes follow keyword
  data.set(valBytes, keyBytes.length + 5);
  return makePngChunk('iTXt', data);
}

/**
 * @param {Uint8Array} rawBytes
 * @param {string} mime
 * @param {import('../types').YoinkProofManifest} manifest
 * @returns {Uint8Array}
 */
export function injectContainerMetadata(rawBytes, mime, manifest) {
  const bytes = stripYoinkAndColorChunks(rawBytes);
  const manifestJson = JSON.stringify(manifest);
  const xmp = buildXmpPacket(manifest);

  // 1. PNG Container
  if (
    mime === 'image/png' &&
    bytes.length > 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const ihdrLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, false);
    const insertOffset = 8 + 12 + ihdrLen; // Right after IHDR chunk (typically 33)
    if (insertOffset <= bytes.length) {
      const xmpChunk = makePngItxtChunk('XML:com.adobe.xmp', xmp);
      const iptcChunk = manifest.src ? makePngTextChunk('DigitalSourceType', manifest.src) : new Uint8Array();
      const proofChunk = makePngTextChunk('yoink-proof', manifestJson);

      const out = new Uint8Array(
        bytes.length + xmpChunk.length + iptcChunk.length + proofChunk.length
      );
      let pos = 0;
      out.set(bytes.subarray(0, insertOffset), pos);
      pos += insertOffset;
      out.set(xmpChunk, pos);
      pos += xmpChunk.length;
      out.set(iptcChunk, pos);
      pos += iptcChunk.length;
      out.set(proofChunk, pos);
      pos += proofChunk.length;
      out.set(bytes.subarray(insertOffset), pos);
      return out;
    }
  }

  // 2. JPEG Container
  if (mime === 'image/jpeg' && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const comPayload = new TextEncoder().encode(`YOINK_PROOF:${manifestJson}`);
    const comLen = comPayload.length + 2;
    const comSegment = new Uint8Array(2 + comLen);
    comSegment[0] = 0xff;
    comSegment[1] = 0xfe; // COM marker
    comSegment[2] = (comLen >>> 8) & 0xff;
    comSegment[3] = comLen & 0xff;
    comSegment.set(comPayload, 4);

    const xmpNamespace = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
    const xmpBytes = new TextEncoder().encode(xmp);
    const app1BodyLen = xmpNamespace.length + xmpBytes.length + 2;
    const includeApp1 = app1BodyLen < 65500;
    let app1Segment = new Uint8Array(0);
    if (includeApp1) {
      app1Segment = new Uint8Array(2 + app1BodyLen);
      app1Segment[0] = 0xff;
      app1Segment[1] = 0xe1; // APP1 marker
      app1Segment[2] = (app1BodyLen >>> 8) & 0xff;
      app1Segment[3] = app1BodyLen & 0xff;
      app1Segment.set(xmpNamespace, 4);
      app1Segment.set(xmpBytes, 4 + xmpNamespace.length);
    }

    const out = new Uint8Array(bytes.length + comSegment.length + app1Segment.length);
    out.set(bytes.subarray(0, 2), 0);
    out.set(comSegment, 2);
    out.set(app1Segment, 2 + comSegment.length);
    out.set(bytes.subarray(2), 2 + comSegment.length + app1Segment.length);
    return out;
  }

  // 3. WebP Container (RIFF....WEBP)
  if (
    mime === 'image/webp' &&
    bytes.length > 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  ) {
    const xmpBytes = new TextEncoder().encode(xmp);
    const paddedLen = xmpBytes.length + (xmpBytes.length & 1);
    const xmpChunk = new Uint8Array(8 + paddedLen);
    xmpChunk[0] = 0x58; // 'X'
    xmpChunk[1] = 0x4d; // 'M'
    xmpChunk[2] = 0x50; // 'P'
    xmpChunk[3] = 0x20; // ' '
    new DataView(xmpChunk.buffer).setUint32(4, xmpBytes.length, true);
    xmpChunk.set(xmpBytes, 8);

    const out = new Uint8Array(bytes.length + xmpChunk.length);
    out.set(bytes, 0);
    out.set(xmpChunk, bytes.length);
    new DataView(out.buffer).setUint32(4, out.length - 8, true);
    return out;
  }

  return bytes;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ manifest: import('../types').YoinkProofManifest|null, hasIptcScreenCapture: boolean }}
 */
export function extractContainerMetadata(bytes) {
  let manifest = null;
  let hasIptcScreenCapture = false;

  // 1. Check PNG chunks
  if (
    bytes.length > 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const len = view.getUint32(offset, false);
      if (offset + 12 + len > bytes.length) break;
      const type = String.fromCharCode(
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7]
      );
      if (type === 'tEXt' || type === 'iTXt') {
        const textData = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(offset + 8, offset + 8 + len));
        if (containsIptcScreenCaptureValue(textData)) {
          hasIptcScreenCapture = true;
        }
        if (type === 'tEXt' && textData.startsWith('yoink-proof\0')) {
          try {
            manifest = JSON.parse(textData.slice('yoink-proof\0'.length));
          } catch {}
        } else if (!manifest && textData.includes('yoink:ProofManifest="')) {
          const m = textData.match(/yoink:ProofManifest="([^"]+)"/);
          if (m?.[1]) {
            try {
              const json = new TextDecoder('utf-8', { fatal: false }).decode(base64ToBytes(m[1]));
              manifest = JSON.parse(json);
            } catch {}
          }
        }
      }
      if (type === 'IEND') break;
      offset += 12 + len;
    }
    return { manifest, hasIptcScreenCapture };
  }

  // 2. Check JPEG segments / XMP / COM
  const textScan = new TextDecoder('utf-8', { fatal: false }).decode(
    bytes.subarray(0, Math.min(bytes.length, 65536))
  );
  const tailScan =
    bytes.length > 65536
      ? new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(bytes.length - 16384))
      : '';
  const combined = textScan + '\n' + tailScan;

  if (containsIptcScreenCaptureValue(combined)) {
    hasIptcScreenCapture = true;
  }

  const comIdx = combined.indexOf('YOINK_PROOF:{');
  if (comIdx !== -1) {
    const start = comIdx + 'YOINK_PROOF:'.length;
    const end = combined.indexOf('}', start);
    if (end !== -1) {
      try {
        manifest = JSON.parse(combined.slice(start, end + 1));
      } catch {}
    }
  }

  if (!manifest && combined.includes('yoink:ProofManifest="')) {
    const m = combined.match(/yoink:ProofManifest="([^"]+)"/);
    if (m?.[1]) {
      try {
        const json = new TextDecoder('utf-8', { fatal: false }).decode(base64ToBytes(m[1]));
        manifest = JSON.parse(json);
      } catch {}
    }
  }

  return { manifest, hasIptcScreenCapture };
}

// ---------------------------------------------------------------------------
// Full Verification Engine
// ---------------------------------------------------------------------------

/**
 * @param {Object} params
 * @param {Uint8Array} [params.fileBytes]
 * @param {Uint8ClampedArray|Uint8Array} params.rgba
 * @param {number} params.width
 * @param {number} params.height
 * @param {import('../types').ProofIdentity|null} [params.localIdentity]
 * @returns {Promise<import('../types').ProofVerificationResult>}
 */
export async function verifyImageBufferAndPixels(params) {
  const localIdentity = isValidProofIdentity(params.localIdentity) ? params.localIdentity : null;
  const container = params.fileBytes
    ? extractContainerMetadata(params.fileBytes)
    : { manifest: null, hasIptcScreenCapture: false };
  const pixelManifest = extractLsbWatermark(params.rgba);

  // Prefer container manifest when present & valid (as it includes the bitstream hash `bh`),
  // falling back to the LSB pixel watermark when container metadata was stripped.
  const manifest = container.manifest || pixelManifest || undefined;
  const hasContainerProof = !!container.manifest;
  const hasPixelWatermark = !!pixelManifest;
  const hasIptcScreenCapture =
    container.hasIptcScreenCapture || manifest?.src === IPTC_SCREEN_CAPTURE_URI;

  if (!manifest) {
    return {
      verified: false,
      status: 'unsigned',
      summary: 'No Yoink Proof signature or invisible pixel watermark found in this image.',
      hasContainerProof: false,
      hasPixelWatermark: false,
      hasIptcScreenCapture,
      signatureValid: false,
      pixelsIntact: false,
      isOwnCapture: false,
      isDerivative: false,
      captureKind: 'unsigned',
      localKeyFingerprint: localIdentity?.keyFingerprint || '',
    };
  }

  let signatureValid = await verifyProofManifestSignature(manifest);
  let activeManifest = manifest;
  if (!signatureValid && pixelManifest && activeManifest !== pixelManifest) {
    const fallbackValid = await verifyProofManifestSignature(pixelManifest);
    if (fallbackValid) {
      signatureValid = true;
      activeManifest = pixelManifest;
    }
  }

  const dimensionsMatch =
    params.width === activeManifest.w && params.height === activeManifest.h;

  const actualPixelHash = await computeMaskedPixelHash(params.rgba, params.width, params.height);
  const pixelHashMatches =
    dimensionsMatch &&
    (actualPixelHash === activeManifest.ph ||
      (!!pixelManifest && actualPixelHash === pixelManifest.ph));

  // AUD-004: newly signed manifests carry a signed alpha digest (`ah`). Alpha
  // tampering therefore fails verification even though the masked pixel hash is
  // alpha-blind. Legacy manifests without `ah` keep their original coverage.
  const manifestAlphaDigest =
    activeManifest.ah || (activeManifest === container.manifest ? pixelManifest?.ah : null) || null;
  let alphaMatches = true;
  if (manifestAlphaDigest) {
    const actualAlphaDigest = await computeAlphaDigest(params.rgba, params.width, params.height);
    alphaMatches =
      actualAlphaDigest === manifestAlphaDigest ||
      (!!pixelManifest && actualAlphaDigest === pixelManifest.ah);
  }

  let bitstreamHashMatches = false;
  if (dimensionsMatch && params.fileBytes && container.manifest?.bh) {
    const actualBh = await computeVisualBitstreamHash(params.fileBytes);
    bitstreamHashMatches = actualBh === container.manifest.bh;
  }

  // A valid signed container hash covers transparency and the full encoded image.
  // Use the pixel hash only when no valid signed container hash is available.
  const hasSignedBitstream = signatureValid && activeManifest === container.manifest && !!container.manifest?.bh;
  const pixelsIntact = hasSignedBitstream
    ? bitstreamHashMatches && alphaMatches
    : pixelHashMatches && alphaMatches;
  const isOwnCapture =
    !!localIdentity &&
    activeManifest.pub === localIdentity.pubRawB64Url &&
    activeManifest.kid === localIdentity.keyFingerprint;
  const isDerivative = isDerivativeManifest(activeManifest.kind, activeManifest.parent);
  const captureKind = isDerivative
    ? 'derivative'
    : activeManifest.kind === 'imported' || !hasIptcScreenCapture
    ? 'imported'
    : 'original';

  // AUD-004: honest layer reporting — without an embedded LSB watermark the
  // proof is container-only and must not imply full pixel-level integrity.
  const containerOnlyNote = hasPixelWatermark
    ? ''
    : ' Proof is embedded in signed container metadata only — no invisible pixel watermark was found (the image contains transparency or was re-encoded), so metadata-stripped copies cannot fall back to pixel-level verification.';

  if (!signatureValid) {
    return {
      verified: false,
      status: 'invalid_signature',
      summary: 'Cryptographic ECDSA signature is invalid or forged.',
      hasContainerProof,
      hasPixelWatermark: !!pixelManifest,
      hasIptcScreenCapture,
      signatureValid: false,
      pixelsIntact,
      isOwnCapture: false,
      isDerivative,
      captureKind,
      localKeyFingerprint: localIdentity?.keyFingerprint || '',
      manifest: activeManifest,
    };
  }

  if (!pixelsIntact) {
    return {
      verified: false,
      status: 'tampered',
      summary:
        'Valid Yoink signature found, but the image pixels, transparency, or dimensions were modified or re-compressed after signing.',
      hasContainerProof,
      hasPixelWatermark: !!pixelManifest,
      hasIptcScreenCapture,
      signatureValid: true,
      pixelsIntact: false,
      isOwnCapture,
      isDerivative,
      captureKind,
      localKeyFingerprint: localIdentity?.keyFingerprint || '',
      manifest: activeManifest,
    };
  }

  return {
    verified: true,
    status: 'authentic',
    summary: (isDerivative
      ? isOwnCapture
        ? 'Edited or re-signed derivative verified with this browser’s key. Image has not been altered since re-signing; not an unedited original capture, and declared source/author are not independently verified.'
        : `Edited or re-signed derivative verified with key #${activeManifest.kid}. Image has not been altered since re-signing; not an unedited original capture, and signer, source, and author are not independently verified.`
      : isOwnCapture
      ? 'Signature and image integrity verified with this browser’s key (unchanged since signing). Declared source and author are not independently verified.'
      : `Signature and image integrity verified with key #${activeManifest.kid} (unchanged since signing). Signer, declared source, and author are not independently verified.`) + containerOnlyNote,
    hasContainerProof,
    hasPixelWatermark,
    hasIptcScreenCapture,
    signatureValid: true,
    pixelsIntact: true,
    isOwnCapture,
    isDerivative,
    captureKind,
    localKeyFingerprint: localIdentity?.keyFingerprint || '',
    manifest: activeManifest,
  };
}
