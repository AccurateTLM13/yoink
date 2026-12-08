import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import {
  canonicalManifestString,
  createSignedProofManifest,
  embedLsbWatermark,
  verifyProofManifestSignature,
} from '../src/utils/proof';
import { IPTC_SCREEN_CAPTURE_URI } from '../src/utils/proof-core.js';
import {
  GOLDEN_IDENTITY,
  GOLDEN_KID,
  SharedStorageArea,
  createMinimalPngBytes,
  createSyntheticRgba,
  makeOffscreenContext,
  makeWorkerContext,
} from './proofHarness';
import { loadExtensionScript } from './vmSources';

// AUD-007 verification gate — one proof core, three contexts.
//
// Golden vectors for `original`, `derivative`, and `imported` manifests:
// canonical bytes must be identical across UI (tsx), worker (VM), and offscreen
// (VM) — and locked against hard-coded golden hashes — while signatures created
// in any context must verify in the others. Derivative/import manifests keep
// their `kind` and `parent` fields in every context.

const PH = 'cGl4ZWxoYXNoX2ZpeGVkX3ZlY3Rvcg';
const BH = 'Yml0c3RyZWFtX2hhc2hfZml4ZWRfdmVjdG9y';
const AH = 'YWxwaGFfZGlnZXN0X2ZpeGVkX3ZlY3Rvcg';
const PARENT = {
  kid: GOLDEN_KID,
  sig: 'cGFyZW50X3NpZ25hdHVyZV92ZWN0b3I',
  ph: 'cGFyZW50X3BpeGVsX2hhc2hfdmVjdG9y',
  ts: 1720000000000,
  u: 'https://parent.example.com',
};

// Hard-coded golden canonical strings (field order: header | bh | ah | lineage)
// with their SHA-256 digests. Any canonicalization drift in any context fails
// these literals.
const GOLDEN_CANONICAL = {
  original:
    'YNKP1|http://cv.iptc.org/newscodes/digitalsourcetype/screenCapture|ES256|3A77-7A99-01F7|BM3J36CCLiEBjzKAC6IA3ev0eiNkVA3e0gSRPZ-w9f0yGNVMzTpWQdAfev4wQnLT4F4JjlsdjB-35uGFdvvbQXA|cGl4ZWxoYXNoX2ZpeGVkX3ZlY3Rvcg|1730000000000|800x600|https://example.com|Golden Vector|@auditor|Yml0c3RyZWFtX2hhc2hfZml4ZWRfdmVjdG9y|YWxwaGFfZGlnZXN0X2ZpeGVkX3ZlY3Rvcg',
  derivative:
    'YNKP1||ES256|3A77-7A99-01F7|BM3J36CCLiEBjzKAC6IA3ev0eiNkVA3e0gSRPZ-w9f0yGNVMzTpWQdAfev4wQnLT4F4JjlsdjB-35uGFdvvbQXA|cGl4ZWxoYXNoX2ZpeGVkX3ZlY3Rvcg|1730000000000|800x600|https://example.com|Golden Vector|@auditor|Yml0c3RyZWFtX2hhc2hfZml4ZWRfdmVjdG9y|YWxwaGFfZGlnZXN0X2ZpeGVkX3ZlY3Rvcg|derivative|3A77-7A99-01F7|cGFyZW50X3NpZ25hdHVyZV92ZWN0b3I|cGFyZW50X3BpeGVsX2hhc2hfdmVjdG9y|1720000000000|https://parent.example.com',
  imported:
    'YNKP1||ES256|3A77-7A99-01F7|BM3J36CCLiEBjzKAC6IA3ev0eiNkVA3e0gSRPZ-w9f0yGNVMzTpWQdAfev4wQnLT4F4JjlsdjB-35uGFdvvbQXA|cGl4ZWxoYXNoX2ZpeGVkX3ZlY3Rvcg|1730000000000|800x600|https://example.com|Golden Vector|@auditor|Yml0c3RyZWFtX2hhc2hfZml4ZWRfdmVjdG9y|YWxwaGFfZGlnZXN0X2ZpeGVkX3ZlY3Rvcg|imported',
} as const;

const GOLDEN_CANONICAL_SHA256 = {
  original: 'f16ad625e2ef7104653e781f2f201cea988ed36327a34daf96515293748163b3',
  derivative: 'e48d2a8610cb8e767de8b28b606ad3cee50dc3df98f1e41fc68e7530fadc1315',
  imported: 'e1b2b2dc158814a0ff9c413dc1e3c9ac990c3d1117a4719f32dfe6d9a96573e2',
} as const;

type Kind = keyof typeof GOLDEN_CANONICAL;
const KINDS: Kind[] = ['original', 'derivative', 'imported'];

const worker = makeWorkerContext(new SharedStorageArea(), 'test-ext-id');
const offscreen = makeOffscreenContext();

function goldenParams(kind: Kind) {
  const base = {
    width: 800,
    height: 600,
    url: 'https://example.com/some/path?ignored=true',
    title: 'Golden Vector',
    author: '@auditor',
    timestamp: 1730000000000,
    identity: GOLDEN_IDENTITY,
    precomputedPixelHash: PH,
    precomputedAlphaDigest: AH,
    bitstreamHash: BH,
  };
  if (kind === 'original') return base;
  if (kind === 'imported') return { ...base, kind: 'imported' as const };
  return { ...base, kind: 'derivative' as const, parent: PARENT };
}

const sha256Hex = (s: string) =>
  createHash('sha256').update(s, 'utf8').digest('hex');

describe('AUD-007: golden proof vectors are byte-identical across UI, worker, and offscreen', () => {
  test('canonical bytes match the hard-coded golden vectors in every context', async () => {
    for (const kind of KINDS) {
      // Sign once in the UI context; the unsigned fields define the canonical payload.
      const manifest = await createSignedProofManifest(goldenParams(kind));
      const canonicalJson = JSON.stringify(manifest);

      const canonicalUi = canonicalManifestString(manifest);
      const canonicalWorker = vm.runInContext(
        `canonicalManifestString(${canonicalJson})`,
        worker.ctx
      ) as string;
      const canonicalOffscreen = vm.runInContext(
        `canonicalManifestString(${canonicalJson})`,
        offscreen.ctx
      ) as string;

      assert.equal(canonicalUi, GOLDEN_CANONICAL[kind], `${kind}: UI canonical bytes must match the golden vector`);
      assert.equal(canonicalWorker, canonicalUi, `${kind}: worker canonical bytes must match the UI`);
      assert.equal(canonicalOffscreen, canonicalUi, `${kind}: offscreen canonical bytes must match the UI`);
      assert.equal(sha256Hex(canonicalUi), GOLDEN_CANONICAL_SHA256[kind], `${kind}: golden SHA-256 lock`);
    }
  });

  test('signatures created in any context verify in all the others', async () => {
    for (const kind of KINDS) {
      const params = goldenParams(kind);
      const paramsJson = JSON.stringify(params);

      const uiManifest = await createSignedProofManifest(params);
      const workerManifest = (await vm.runInContext(
        `createSignedProofManifest(${paramsJson})`,
        worker.ctx
      )) as Record<string, unknown>;
      const offscreenManifest = (await vm.runInContext(
        `createSignedProofManifest(${paramsJson})`,
        offscreen.ctx
      )) as Record<string, unknown>;

      // ECDSA signatures are randomized per call, so each context produces its
      // own signature over the same canonical bytes — but every one of them
      // must verify everywhere.
      assert.notEqual(uiManifest.sig, workerManifest.sig);
      const manifests = { ui: uiManifest, worker: workerManifest, offscreen: offscreenManifest };
      const contexts: [string, (m: unknown) => Promise<boolean> | boolean][] = [
        ['ui', (m) => verifyProofManifestSignature(m as never)],
        ['worker', (m) => vm.runInContext(`verifyProofManifestSignature(${JSON.stringify(m)})`, worker.ctx) as Promise<boolean>],
        ['offscreen', (m) => vm.runInContext(`verifyProofManifestSignature(${JSON.stringify(m)})`, offscreen.ctx) as Promise<boolean>],
      ];
      for (const [signer, manifest] of Object.entries(manifests)) {
        for (const [verifier, verify] of contexts) {
          assert.equal(
            await verify(manifest),
            true,
            `${kind}: a manifest signed in the ${signer} context must verify in the ${verifier} context`
          );
        }
      }
    }
  });

  test('derivative and import lineage survives canonicalization in every context (kind + parent fields)', async () => {
    for (const kind of ['derivative', 'imported'] as const) {
      const params = goldenParams(kind);

      const workerManifest = (await vm.runInContext(
        `createSignedProofManifest(${JSON.stringify(params)})`,
        worker.ctx
      )) as Record<string, unknown>;
      const offscreenManifest = (await vm.runInContext(
        `createSignedProofManifest(${JSON.stringify(params)})`,
        offscreen.ctx
      )) as Record<string, unknown>;

      const workerStr = vm.runInContext(
        `canonicalManifestString(${JSON.stringify(workerManifest)})`,
        worker.ctx
      ) as string;
      const offscreenStr = vm.runInContext(
        `canonicalManifestString(${JSON.stringify(offscreenManifest)})`,
        offscreen.ctx
      ) as string;

      assert.ok(workerStr.includes(`|${kind}`), `${kind}: worker canonicalization must include the kind field`);
      assert.ok(offscreenStr.includes(`|${kind}`), `${kind}: offscreen canonicalization must include the kind field`);
      if (kind === 'derivative') {
        for (const canonical of [workerStr, offscreenStr]) {
          assert.ok(canonical.includes(PARENT.kid), 'derivative canonicalization must include the parent key id');
          assert.ok(canonical.includes(PARENT.sig), 'derivative canonicalization must include the parent signature');
          assert.ok(canonical.includes(String(PARENT.ts)), 'derivative canonicalization must include the parent timestamp');
        }
      }
    }
  });

  test('alpha digests are identical across contexts and LSB payloads interop', async () => {
    const width = 64;
    const height = 64;
    const rgba = createSyntheticRgba(width, height);
    const rgbaJson = JSON.stringify(Array.from(rgba));

    const uiAlpha = await import('../src/utils/proof').then((m) => m.computeAlphaDigest(rgba, width, height));
    const workerAlpha = await vm.runInContext(
      `computeAlphaDigest(new Uint8ClampedArray(${rgbaJson}), ${width}, ${height})`,
      worker.ctx
    );
    const offscreenAlpha = await vm.runInContext(
      `computeAlphaDigest(new Uint8ClampedArray(${rgbaJson}), ${width}, ${height})`,
      offscreen.ctx
    );
    assert.equal(workerAlpha, uiAlpha);
    assert.equal(offscreenAlpha, uiAlpha);

    // LSB watermark embedded in the UI must extract in the worker (and the
    // manifest must verify there), proving the steganography bytes interop.
    const manifest = await createSignedProofManifest({
      rgba,
      width,
      height,
      url: 'https://example.com',
      title: 'LSB Interop',
      author: '@auditor',
      identity: GOLDEN_IDENTITY,
    });
    assert.equal(embedLsbWatermark(rgba, manifest), true);
    // Serialize AFTER embedding so the worker reconstructs the watermarked pixels.
    const watermarkedJson = JSON.stringify(Array.from(rgba));
    worker.ctx.__testWatermarkedData = JSON.parse(watermarkedJson);
    const extracted = (await vm.runInContext(
      `(() => { const extracted = extractLsbWatermark(new Uint8ClampedArray(__testWatermarkedData)); return extracted; })()`,
      worker.ctx
    )) as { kid?: string; sig?: string } | null;
    assert.ok(extracted, 'LSB watermark embedded by the UI must extract in the worker context');
    assert.equal(extracted!.kid, GOLDEN_KID);
    assert.equal(extracted!.sig, manifest.sig);
    const workerVerified = await vm.runInContext(
      `verifyProofManifestSignature(${JSON.stringify(extracted)})`,
      worker.ctx
    );
    assert.equal(workerVerified, true);
  });

  test('the real offscreen signing path produces manifests that verify in UI and worker contexts', async () => {
    const width = 64;
    const height = 64;
    const rgba = createSyntheticRgba(width, height);
    const rgbaJson = JSON.stringify(Array.from(rgba));
    const signParams = {
      identity: GOLDEN_IDENTITY,
      url: 'https://studio.example.com/editor',
      title: 'Offscreen Capture',
      author: '@offscreen',
      timestamp: 1730000000000,
    };

    offscreen.ctx.__testWidth = width;
    offscreen.ctx.__testHeight = height;
    offscreen.ctx.__testRgbaData = JSON.parse(rgbaJson);
    offscreen.ctx.__testSignParams = signParams;

    const manifest = (await vm.runInContext(
      `signAndWatermarkOffscreenCanvas(
        { width: __testWidth, height: __testHeight, getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray(__testRgbaData) }), putImageData() {} }) },
        __testSignParams
      )`,
      offscreen.ctx
    )) as Record<string, unknown>;

    assert.equal(manifest.src, IPTC_SCREEN_CAPTURE_URI, 'offscreen signs screen captures');
    assert.equal(manifest.kind, undefined, 'captures are originals');
    assert.ok(manifest.ah, 'the offscreen signing path includes the signed alpha digest');

    const uiVerified = await verifyProofManifestSignature(manifest as never);
    const workerVerified = await vm.runInContext(
      `verifyProofManifestSignature(${JSON.stringify(manifest)})`,
      worker.ctx
    );
    assert.equal(uiVerified, true, 'offscreen-signed manifest must verify in the UI context');
    assert.equal(workerVerified, true, 'offscreen-signed manifest must verify in the worker context');
  });

  test('offscreen encodeCanvas injects a signed, cross-verifiable container manifest end-to-end', async () => {
    const pngBytes = createMinimalPngBytes();
    const pngJson = JSON.stringify(Array.from(pngBytes));

    const ctx = vm.createContext({
      chrome: {
        runtime: {
          id: 'test-ext-id',
          getURL: (p: string) => `chrome-extension://test-ext-id/${p || ''}`,
          onMessage: { addListener() {} },
        },
      },
      crypto: (await import('node:crypto')).webcrypto,
      btoa,
      atob,
      TextEncoder,
      TextDecoder,
      console,
      URL,
      setTimeout,
      clearTimeout,
      OffscreenCanvas: class {
        width: number;
        height: number;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage() {}, imageSmoothingEnabled: true, imageSmoothingQuality: 'high' };
        }
        async convertToBlob() {
          return { arrayBuffer: async () => new Uint8Array(pngBytes).buffer };
        }
      },
      FileReader: class {
        result = 'data:image/jpeg;base64,MOCKTHUMB';
        onload: (() => void) | null = null;
        readAsDataURL() {
          if (this.onload) this.onload();
        }
      },
    });
    vm.runInContext(
      `${loadExtensionScript('offscreen.js')}\n;globalThis.__api = { encodeCanvas };`,
      ctx
    );

    const encoded = (await vm.runInContext(
      `(async () => {
        const png = new Uint8Array(${pngJson});
        const rgba = new Uint8ClampedArray(64 * 64 * 4);
        rgba.fill(255);
        const canvas = {
          width: 64,
          height: 64,
          getContext: () => ({ getImageData: () => ({ data: rgba }), putImageData() {} }),
          convertToBlob: async () => ({ arrayBuffer: async () => png.slice().buffer }),
        };
        return await encodeCanvas(canvas, { format: 'png', enableProof: true }, {
          identity: ${JSON.stringify(GOLDEN_IDENTITY)},
          url: 'https://example.com/capture',
          title: 'Full Path Capture',
          author: '@offscreen',
        });
      })()`,
      ctx
    )) as { dataUrl: string; proofKeyId?: string; proofSigned?: boolean };

    assert.equal(encoded.proofSigned, true);
    assert.equal(encoded.proofKeyId, GOLDEN_KID);

    // Pull the container manifest back out of the injected PNG and verify it
    // through the UI-side (tsx) core — the exact bytes the offscreen encoder wrote.
    const { base64ToBytes, extractContainerMetadata } = await import('../src/utils/proof');
    const bytes = base64ToBytes(encoded.dataUrl.slice(encoded.dataUrl.indexOf(',') + 1));
    const { manifest } = extractContainerMetadata(bytes);
    assert.ok(manifest, 'the container manifest must be embedded in the encoded PNG');
    assert.equal(manifest!.kid, GOLDEN_KID);
    assert.ok(manifest!.bh, 'the container manifest carries the signed bitstream hash');
    assert.ok(manifest!.ah, 'the container manifest carries the signed alpha digest');
    assert.equal(
      await verifyProofManifestSignature(manifest!),
      true,
      'the container manifest injected by offscreen must verify in the UI context'
    );
    const workerVerified = await vm.runInContext(
      `verifyProofManifestSignature(${JSON.stringify(manifest)})`,
      worker.ctx
    );
    assert.equal(workerVerified, true, 'it must also verify in the worker context');
  });

  test('worker and offscreen sources consume the shared core instead of private proof copies', () => {
    const bg = readFileSync(new URL('../public/background.js', import.meta.url), 'utf8');
    const off = readFileSync(new URL('../public/offscreen.js', import.meta.url), 'utf8');
    const core = readFileSync(new URL('../src/utils/proof-core.js', import.meta.url), 'utf8');

    assert.match(bg, /from '\.\/proof-core\.js'/, 'the worker must import the shared proof core');
    assert.match(off, /from '\.\/proof-core\.js'/, 'offscreen must import the shared proof core');
    assert.doesNotMatch(
      off,
      /function\s+canonicalManifestStringOffscreen|function\s+canonicalManifestString\s*\(|function\s+crc32Offscreen|function\s+injectContainerMetadataOffscreen/,
      'offscreen must not keep private canonicalization, CRC, or injection copies'
    );
    assert.doesNotMatch(
      bg,
      /crypto\.subtle\.generateKey/,
      'the worker must generate identities through the shared core, not inline'
    );
    assert.match(core, /export function canonicalManifestString/, 'the core owns canonicalization');
    assert.match(core, /export async function computeAlphaDigest/, 'the core owns the alpha digest');
  });
});
