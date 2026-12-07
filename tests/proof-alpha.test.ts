import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateProofIdentity } from '../src/utils/proof-core.js';
import {
  computeAlphaDigest,
  computeMaskedPixelHash,
  createSignedProofManifest,
  embedLsbWatermark,
  injectContainerMetadata,
  verifyImageBufferAndPixels,
  computeVisualBitstreamHash,
} from '../src/utils/proof';
import { formatProofVerdict } from '../src/utils/studioFormat';
import { createMinimalPngBytes, createSyntheticRgba } from './proofHarness';

// AUD-004 verification gate — alpha-aware pixel integrity & honest layers.
//
// 1. An alpha-only tamper fixture must verify false.
// 2. A transparent capture must report hasPixelWatermark: false with a
//    container-only verdict.
// 3. Legacy manifests (pre-alpha-digest) keep verifying — the boundary is
//    documented, not silently broken.

describe('AUD-004: alpha tampering is detected and proof layers are reported honestly', () => {
  test('alpha-only tampering fails verification while an untouched image verifies', async () => {
    const identity = await generateProofIdentity();
    const width = 80;
    const height = 80;
    const rgba = createSyntheticRgba(width, height);

    const manifest = await createSignedProofManifest({
      rgba,
      width,
      height,
      url: 'https://bank.example/receipt',
      title: 'Alpha Tamper Fixture',
      author: '@auditor',
      identity,
    });
    assert.ok(manifest.ah, 'newly signed manifests must carry a signed alpha digest');

    const alphaBefore = await computeAlphaDigest(rgba, width, height);
    assert.equal(embedLsbWatermark(rgba, manifest), true);
    // LSB embedding touches only RGB channels: the alpha digest is invariant.
    assert.equal(await computeAlphaDigest(rgba, width, height), alphaBefore);
    // The masked pixel hash stays alpha-blind and embedding-invariant.
    assert.equal(await computeMaskedPixelHash(rgba, width, height), manifest.ph);

    const intact = await verifyImageBufferAndPixels({ rgba, width, height, localIdentity: identity });
    assert.equal(intact.verified, true);
    assert.equal(intact.status, 'authentic');
    assert.equal(intact.hasPixelWatermark, true);
    assert.equal(intact.pixelsIntact, true);

    // Alpha-only tamper: flip one alpha byte 255 -> 0. RGB (and the embedded
    // LSB payload) are untouched, and the masked pixel hash is alpha-blind —
    // only the signed alpha digest can catch it.
    const tampered = new Uint8ClampedArray(rgba);
    tampered[7] = 0;
    assert.notEqual(await computeAlphaDigest(tampered, width, height), alphaBefore);

    const result = await verifyImageBufferAndPixels({
      rgba: tampered,
      width,
      height,
      localIdentity: identity,
    });
    assert.equal(result.verified, false, 'alpha-only tampering must not verify');
    assert.equal(result.status, 'tampered');
    assert.equal(result.signatureValid, true, 'the ECDSA signature itself is still valid');
    assert.equal(result.pixelsIntact, false, 'the signed alpha digest must fail the pixel check');
  });

  test('transparent capture reports hasPixelWatermark false with a container-only verdict', async () => {
    const identity = await generateProofIdentity();
    const width = 80;
    const height = 80;
    const rgba = createSyntheticRgba(width, height);
    rgba[3] = 0; // one transparent pixel blocks LSB embedding

    const raw = createMinimalPngBytes();
    const bh = await computeVisualBitstreamHash(raw);
    const manifest = await createSignedProofManifest({
      rgba,
      width,
      height,
      identity,
      bitstreamHash: bh,
      source: '',
    });
    assert.ok(manifest.ah, 'transparent captures still sign their alpha channel');
    assert.equal(embedLsbWatermark(rgba, manifest), false, 'transparent pixels cannot carry an LSB watermark');

    const tagged = injectContainerMetadata(raw, 'image/png', manifest);
    const result = await verifyImageBufferAndPixels({
      fileBytes: tagged,
      rgba,
      width,
      height,
      localIdentity: identity,
    });

    assert.equal(result.verified, true);
    assert.equal(result.hasPixelWatermark, false, 'no LSB watermark exists in this image');
    assert.equal(result.hasContainerProof, true, 'the proof layer present is the signed container');
    assert.match(
      result.summary,
      /container metadata only/i,
      'the engine must report a container-only verdict, not full pixel integrity'
    );

    // The verdict surface (Proof Vault headline/stamp) stays honest too.
    const verdict = formatProofVerdict(result);
    assert.deepEqual(verdict, {
      tone: 'valid',
      headline: 'Verified (container only)',
      stamp: 'ECDSA · CONTAINER',
    });
  });

  test('legacy manifests without an alpha digest keep verifying (documented boundary)', async () => {
    const identity = await generateProofIdentity();
    const width = 80;
    const height = 80;
    const rgba = createSyntheticRgba(width, height);
    const ph = await computeMaskedPixelHash(rgba, width, height);

    // v1 manifests signed before AUD-004 carry no `ah` field: sign with a
    // precomputed pixel hash and no rgba so the core omits the alpha digest.
    const legacy = await createSignedProofManifest({
      width,
      height,
      precomputedPixelHash: ph,
      url: 'https://example.com/legacy',
      title: 'Legacy Fixture',
      identity,
    });
    assert.equal(legacy.ah, undefined, 'fixture must look like a pre-AUD-004 manifest');
    assert.equal(embedLsbWatermark(rgba, legacy), true);

    const ok = await verifyImageBufferAndPixels({ rgba, width, height, localIdentity: identity });
    assert.equal(ok.verified, true, 'legacy captures must keep verifying after the upgrade');
    assert.equal(ok.signatureValid, true);

    // Their signatures are frozen without alpha coverage — this is the
    // documented limit of the backward-compatible fix, asserted so any future
    // change to the boundary is a deliberate decision.
    const tampered = new Uint8ClampedArray(rgba);
    tampered[7] = 0;
    const legacyResult = await verifyImageBufferAndPixels({
      rgba: tampered,
      width,
      height,
      localIdentity: identity,
    });
    assert.equal(
      legacyResult.verified,
      true,
      'legacy manifests have no signed alpha coverage — documented AUD-004 boundary'
    );
  });

  test('VerifyModal reports container-only verdicts instead of implying full pixel integrity', () => {
    const source = readFileSync(new URL('../src/components/VerifyModal.tsx', import.meta.url), 'utf8');

    // Layer chip: images without an LSB watermark are labeled container-only.
    assert.match(source, /Container proof only/);
    assert.match(source, /LSB pixel watermark/);
    // Pixel integrity cell distinguishes container-only from "Intact".
    assert.match(source, /Container-only/);
    assert.match(source, /result\.hasPixelWatermark/);
    // The integrity scope note explains container-only coverage.
    assert.match(source, /no invisible pixel watermark was embedded/);
    // The local signing key display follows identity replacement (AUD-001).
    assert.match(source, /chrome\.storage\.onChanged/);
  });

  test('the proof engine returns explicit container and pixel layer flags', async () => {
    const identity = await generateProofIdentity();
    const rgba = createSyntheticRgba(64, 64);

    const unsigned = await verifyImageBufferAndPixels({ rgba, width: 64, height: 64 });
    assert.equal(unsigned.status, 'unsigned');
    assert.equal(unsigned.hasContainerProof, false);
    assert.equal(unsigned.hasPixelWatermark, false);

    const manifest = await createSignedProofManifest({ rgba, width: 64, height: 64, identity });
    embedLsbWatermark(rgba, manifest);
    const signed = await verifyImageBufferAndPixels({
      rgba,
      width: 64,
      height: 64,
      localIdentity: identity,
    });
    assert.equal(signed.hasPixelWatermark, true);
    assert.equal(signed.hasContainerProof, false, 'metadata-stripped copy: LSB layer only');
  });
});
