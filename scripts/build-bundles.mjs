import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { safePluginVersion } from '../lib/version.js';

export const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const BUNDLE_TARGETS = Object.freeze([
  { entry: 'lib/index.js', outfile: 'lib/bundle-index.mjs' },
  { entry: 'lib/engine-entry.js', outfile: 'lib/bundle-engine.mjs' },
  { entry: 'lib/client/entry.js', outfile: 'lib/client.js', format: 'dsh-client' },
]);

export const BUNDLE_OUTPUT_SET = new Set(BUNDLE_TARGETS.map((t) => t.outfile));

export function listBundleSourceFiles(root = projectRoot) {
  const files = [];
  function visit(relDir) {
    const absDir = path.join(root, relDir);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(rel);
      } else if (entry.isFile() && entry.name.endsWith('.js') && !BUNDLE_OUTPUT_SET.has(rel)) {
        files.push(rel);
      }
    }
  }
  visit('lib');
  return files.sort();
}

export function computeBundleSourceSha256(root = projectRoot) {
  const hash = createHash('sha256');
  for (const rel of listBundleSourceFiles(root)) {
    const normalized = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
    hash.update(rel);
    hash.update('\0');
    hash.update(normalized);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function assertNoRelativeImports(code, label) {
  const relImportRe = /(?:^|[;\n])\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*['"](\.\.?\/[^'"]*)['"]|(?:^|[;\n])\s*import\s*['"](\.\.?\/[^'"]*)['"]|\bimport\s*\(\s*['"](\.\.?\/[^'"]*)['"]\s*\)/gm;
  const match = relImportRe.exec(code);
  if (match) {
    const spec = match[1] || match[2] || match[3];
    throw new Error(`${label} contains disallowed relative import: ${spec}`);
  }
}

function wrapDshClient(code) {
  // Source consumers rely on single-quoted UI identifiers and decimal millisecond factors.
  // Keep the factory body indented for tools that extract its function declarations.
  const body = code
    .replaceAll(' * 1e3)', ' * 1000)')
    .replace(/(\b(?:t|tr|require)\(|\bid: )"([\w-]+)"/g, "$1'$2'");
  return `window.__ModuleLoader__.load({
  id: 'dsh-compaction-weave',
  factory(require) {
    const module = { exports: {} };
    const exports = module.exports;
${body.trimEnd().replace(/^(?=.)/gm, '    ')}
    return module.exports.default ?? module.exports;
  },
});
`;
}

export async function generateBundles({ root = projectRoot, checkOnly = false } = {}) {
  const { build } = await import('esbuild');
  const sourceSha256 = computeBundleSourceSha256(root);
  const version = safePluginVersion(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
  if (!version) throw new Error('Invalid Weave package version');
  const results = [];

  for (const { entry, outfile, format } of BUNDLE_TARGETS) {
    const client = format === 'dsh-client';
    const built = await build({
      entryPoints: [path.join(root, entry)],
      bundle: true,
      platform: client ? 'browser' : 'node',
      format: client ? 'cjs' : 'esm',
      target: client ? 'es2022' : 'node24',
      // Indenting a literal newline inside a template would change the UI text.
      ...(client ? { charset: 'utf8', supported: { 'template-literal': false } } : {}),
      define: { __WEAVE_BUILD_VERSION__: JSON.stringify(version) },
      external: client ? ['react', 'react-dom'] : ['node:*'],
      sourcemap: false,
      minify: false,
      legalComments: 'none',
      write: false,
    });
    if (!built.outputFiles || built.outputFiles.length !== 1) {
      throw new Error(`Expected single output for ${entry}`);
    }
    const header = `// @weave-bundle entry=${entry} sourceSha256=${sourceSha256} version=${version}\n`;
    const code = built.outputFiles[0].text;
    const content = header + (client ? wrapDshClient(code) : code);
    assertNoRelativeImports(content, outfile);

    const outPath = path.join(root, outfile);
    if (checkOnly) {
      if (!fs.existsSync(outPath)) {
        throw new Error(`Missing compiled bundle: ${outfile}. Run npm run build:bundles.`);
      }
      if (!fs.readFileSync(outPath).equals(Buffer.from(content, 'utf8'))) {
        throw new Error(`Stale compiled bundle: ${outfile}. Run npm run build:bundles.`);
      }
    } else {
      fs.writeFileSync(outPath, content, 'utf8');
    }
    results.push({ entry, outfile, bytes: Buffer.byteLength(content, 'utf8'), sourceSha256 });
  }
  return results;
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const checkOnly = process.argv.includes('--check');
  const results = await generateBundles({ checkOnly });
  console.log(JSON.stringify({ ok: true, checkOnly, bundles: results }, null, 2));
}
