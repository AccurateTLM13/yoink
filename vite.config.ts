import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';

type PluginFactory = () => unknown;

interface NodeProcessLike {
  cwd?: () => string;
  env?: Record<string, string | undefined>;
}

const createReactPlugin = react as unknown as PluginFactory;
const createTailwindPlugin = tailwindcss as unknown as PluginFactory;
const nodeProcess = (globalThis as { process?: NodeProcessLike }).process;
const rootDir: string = nodeProcess?.cwd ? nodeProcess.cwd() : '.';
const disableHmr: boolean = nodeProcess?.env?.DISABLE_HMR === 'true';

/**
 * Copies the shared Yoink Proof core (src/utils/proof-core.js) into dist/ so the
 * background service worker and the offscreen document import the exact bytes
 * the Studio UI bundle was built from — one proof implementation across UI,
 * worker, and offscreen.
 */
const copyProofCorePlugin = {
  name: 'copy-yoink-proof-core',
  apply: 'build' as const,
  closeBundle() {
    fs.copyFileSync(`${rootDir}/src/utils/proof-core.js`, `${rootDir}/dist/proof-core.js`);
  },
};

export default {
  base: './',
  plugins: [createReactPlugin(), createTailwindPlugin(), copyProofCorePlugin],
  build: {
    emptyOutDir: false,
  },
  resolve: {
    alias: {
      '@': rootDir,
    },
  },
  server: {
    // HMR is disabled in AI Studio via DISABLE_HMR env var.
    // Do not modify—file watching is disabled to prevent flickering during agent edits.
    hmr: !disableHmr,
    watch: disableHmr
      ? null
      : {
          ignored: ['**/docs/**', '**/.git/**', '**/*.zip', '**/dist/**'],
        },
  },
};
