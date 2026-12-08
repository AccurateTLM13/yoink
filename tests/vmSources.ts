import { readFileSync } from 'node:fs';

const MODULE_IMPORT_RE = /^[ \t]*import[^\n]*$/gm;

/**
 * The shared Yoink Proof core with its `export ` prefixes removed, so it can be
 * evaluated as a classic script inside node:vm contexts. background.js and
 * offscreen.js import this module in production; the VM harnesses concatenate
 * it in front of those sources to mirror the production module graph.
 */
export const proofCoreSource: string = readFileSync(
  new URL('../src/utils/proof-core.js', import.meta.url),
  'utf8'
).replace(/^export\s+/gm, '');

/**
 * Loads public/background.js or public/offscreen.js for classic-script
 * evaluation: the single-line ES module import statements are stripped and the
 * shared proof core is prepended, so proof functions resolve exactly as they
 * do in the built extension.
 */
export function loadExtensionScript(name: 'background.js' | 'offscreen.js' | 'content.js'): string {
  const source = readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
  const stripped = source.replace(MODULE_IMPORT_RE, '');
  return name === 'content.js' ? stripped : `${proofCoreSource}\n${stripped}`;
}
