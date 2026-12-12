import { constants, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { containsSecretCredential, hasSecretPrefix } from './redact.js';

const MANIFEST_URL = new URL('../package.json', import.meta.url);
const MAX_MANIFEST_BYTES = 64 * 1024;

// Keep untrusted manifest or engine metadata out of the UI unless it looks like a release version.
export function safePluginVersion(value) {
  if (typeof value !== 'string' || value.length > 64) return null;
  const match = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?$/.exec(value);
  if (!match || match[1]?.split('.').some(id => /^0\d+$/.test(id))) return null;
  if (match[1] && (hasSecretPrefix(value) || containsSecretCredential(value))) return null;
  return value;
}

function manifestVersion(text) {
  const pkg = JSON.parse(text);
  return pkg?.name === 'dsh-compaction-weave' ? safePluginVersion(pkg.version) : null;
}

function sourceVersion() {
  try { return manifestVersion(readFileSync(MANIFEST_URL, 'utf8')); }
  catch { return null; }
}

// Each bundle records its own build identity. Direct source imports retain their load-time snapshot.
export const PLUGIN_VERSION = typeof __WEAVE_BUILD_VERSION__ === 'string'
  ? __WEAVE_BUILD_VERSION__
  : sourceVersion();

// Only inspect this module's own package. An update can replace the manifest between reads.
export async function readInstalledVersion() {
  let file;
  try {
    file = await open(MANIFEST_URL, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_MANIFEST_BYTES) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) return null;
    return manifestVersion(buffer.toString('utf8', 0, bytesRead));
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}
