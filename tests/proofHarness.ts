import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { loadExtensionScript } from './vmSources';
import type { ProofIdentity } from '../src/types';

/**
 * Shared harness for the Phase 1 proof-system verification gate.
 *
 * Worker and offscreen contexts are booted from the real extension sources
 * (shared proof core concatenated in front, mirroring the production module
 * graph) inside isolated node:vm contexts, talking to one FIFO-serialized
 * chrome.storage.local mock so two "service worker instances" can race on the
 * same storage exactly like the audit's trigger scenario.
 */

// ---------------------------------------------------------------------------
// Fixed golden identity (AUD-007 cross-context golden vectors)
// ---------------------------------------------------------------------------

export const GOLDEN_PRIVATE_JWK = {
  key_ops: ['sign'],
  ext: true,
  kty: 'EC',
  x: 'zcnfoIIuIQGPMoALogDd6_R6I2RUDd7SBJE9n7D1_TI',
  y: 'GNVMzTpWQdAfev4wQnLT4F4JjlsdjB-35uGFdvvbQXA',
  crv: 'P-256',
  d: 'sGr2Aboph3eK6px1ve7FQPWTJQzgfjSyRGnGk1RD4xA',
} as JsonWebKey;

export const GOLDEN_PUBLIC_JWK = {
  key_ops: ['verify'],
  ext: true,
  kty: 'EC',
  x: 'zcnfoIIuIQGPMoALogDd6_R6I2RUDd7SBJE9n7D1_TI',
  y: 'GNVMzTpWQdAfev4wQnLT4F4JjlsdjB-35uGFdvvbQXA',
  crv: 'P-256',
} as JsonWebKey;

export const GOLDEN_PUB_RAW_B64URL =
  'BM3J36CCLiEBjzKAC6IA3ev0eiNkVA3e0gSRPZ-w9f0yGNVMzTpWQdAfev4wQnLT4F4JjlsdjB-35uGFdvvbQXA';

export const GOLDEN_KID = '3A77-7A99-01F7';

export const GOLDEN_IDENTITY: ProofIdentity = {
  keyFingerprint: GOLDEN_KID,
  pubRawB64Url: GOLDEN_PUB_RAW_B64URL,
  publicKeyJwk: GOLDEN_PUBLIC_JWK,
  privateKeyJwk: GOLDEN_PRIVATE_JWK,
  createdAt: 1730000000000,
};

// ---------------------------------------------------------------------------
// FIFO-serialized chrome.storage.local mock shared across VM contexts
// ---------------------------------------------------------------------------

type ChangeListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  area: string
) => void;

export class SharedStorageArea {
  private data = new Map<string, unknown>();
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<ChangeListener>();
  /** Every `set` call, tagged with the writer context label. */
  readonly writes: { key: string; writer: string }[] = [];

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private emit(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) {
    for (const fn of this.listeners) {
      try {
        fn(changes, 'local');
      } catch {
        // listener errors never break storage semantics
      }
    }
  }

  /** chrome.storage.local bindings tagged per writer context. */
  bind(writer: string) {
    return {
      get: (keys: string | string[] | null): Promise<Record<string, unknown>> =>
        this.enqueue(async () => {
          const out: Record<string, unknown> = {};
          const list =
            keys == null
              ? [...this.data.keys()]
              : Array.isArray(keys)
              ? keys
              : [keys];
          for (const key of list) {
            if (this.data.has(key)) out[key] = structuredClone(this.data.get(key));
          }
          return out;
        }),
      set: (values: Record<string, unknown>): Promise<void> =>
        this.enqueue(async () => {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = {
              oldValue: this.data.has(key) ? structuredClone(this.data.get(key)) : undefined,
              newValue: structuredClone(value),
            };
            this.data.set(key, structuredClone(value));
            this.writes.push({ key, writer });
          }
          this.emit(changes);
        }),
      remove: (keys: string | string[] | null): Promise<void> =>
        this.enqueue(async () => {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          const list =
            keys == null
              ? [...this.data.keys()]
              : Array.isArray(keys)
              ? keys
              : [keys];
          for (const key of list) {
            if (this.data.has(key)) {
              changes[key] = { oldValue: structuredClone(this.data.get(key)), newValue: undefined };
              this.data.delete(key);
            }
          }
          this.emit(changes);
        }),
    };
  }

  readonly onChanged = {
    addListener: (fn: ChangeListener) => {
      this.listeners.add(fn);
    },
    removeListener: (fn: ChangeListener) => {
      this.listeners.delete(fn);
    },
    listenerCount: () => this.listeners.size,
  };

  snapshot(key: string): unknown {
    return structuredClone(this.data.get(key));
  }
}

// ---------------------------------------------------------------------------
// Isolated extension contexts
// ---------------------------------------------------------------------------

function baseVmGlobals() {
  return {
    crypto: webcrypto,
    btoa,
    atob,
    TextEncoder,
    TextDecoder,
    console,
    URL,
    setTimeout,
    clearTimeout,
  };
}

export interface WorkerContextHandle {
  ctx: vm.Context;
  chrome: Record<string, unknown>;
  /** Routes a runtime message into the worker VM exactly like the real port. */
  onMessage: (message: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown;
  api: {
    getOrCreateProofIdentity: () => Promise<ProofIdentity | null>;
    adoptLegacyProofIdentity: (candidate: unknown) => Promise<boolean>;
  };
}

/**
 * Boots an isolated "background service worker" (shared proof core + real
 * background.js) against the given storage area. Real webcrypto and real
 * timers, so identity creation and the lease lock behave as in production.
 */
export function makeWorkerContext(area: SharedStorageArea, extId: string): WorkerContextHandle {
  let onMessageListener: ((...args: unknown[]) => unknown) | null = null;
  const chrome = {
    runtime: {
      id: extId,
      getURL: (p: string) => `chrome-extension://${extId}/${p || ''}`,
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
      local: area.bind(`worker:${extId}`),
      onChanged: area.onChanged,
    },
    downloads: { download: async () => 1 },
  };
  const ctx = vm.createContext({ chrome, ...baseVmGlobals() });
  vm.runInContext(
    `${loadExtensionScript('background.js')}\n;globalThis.__proofApi = { getOrCreateProofIdentity, adoptLegacyProofIdentity };`,
    ctx
  );
  return {
    ctx,
    chrome,
    onMessage: (...args) => (onMessageListener as (...a: unknown[]) => unknown)(...args),
    api: (ctx as unknown as { __proofApi: WorkerContextHandle['api'] }).__proofApi,
  };
}

export interface OffscreenContextHandle {
  ctx: vm.Context;
  api: {
    signAndWatermarkOffscreenCanvas: (
      canvas: unknown,
      params: { identity: ProofIdentity; url?: string; title?: string; author?: string; timestamp?: number }
    ) => Promise<Record<string, unknown>>;
  };
}

/** Boots an isolated offscreen document (shared proof core + real offscreen.js). */
export function makeOffscreenContext(): OffscreenContextHandle {
  const chrome = {
    runtime: {
      id: 'test-ext-id',
      getURL: (p: string) => `chrome-extension://test-ext-id/${p || ''}`,
      onMessage: { addListener() {} },
    },
  };
  const ctx = vm.createContext({ chrome, ...baseVmGlobals() });
  vm.runInContext(
    `${loadExtensionScript('offscreen.js')}\n;globalThis.__offscreenApi = { signAndWatermarkOffscreenCanvas };`,
    ctx
  );
  return {
    ctx,
    api: (ctx as unknown as { __offscreenApi: OffscreenContextHandle['api'] }).__offscreenApi,
  };
}

/** Deterministic synthetic RGBA fixture (same generator as tests/proof.test.ts). */
export function createSyntheticRgba(width: number, height: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 17) & 0xff;
    rgba[i + 1] = (i * 31 + 80) & 0xff;
    rgba[i + 2] = (i * 13 + 140) & 0xff;
    rgba[i + 3] = 255;
  }
  return rgba;
}

/** Minimal valid PNG skeleton used for container-injection fixtures. */
export function createMinimalPngBytes(): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length = 13
    0x49, 0x48, 0x44, 0x52, // "IHDR"
    0x00, 0x00, 0x00, 0x64, // width = 100
    0x00, 0x00, 0x00, 0x64, // height = 100
    0x08, 0x06, 0x00, 0x00, 0x00, // bit depth, color type, etc.
    0x70, 0xe2, 0x95, 0x54, // IHDR CRC
    0x00, 0x00, 0x00, 0x00, // IEND length = 0
    0x49, 0x45, 0x4e, 0x44, // "IEND"
    0xae, 0x42, 0x60, 0x82, // IEND CRC
  ]);
}
