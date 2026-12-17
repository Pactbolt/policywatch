import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** The repository, two folders up from the compiled test in dist/test. */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const PackSchema = z.tuple([z.object({ files: z.array(z.object({ path: z.string(), mode: z.number().int() })) })]);

/** The files `npm pack` would put in the package, with their modes. Offline, and without running any package script. */
function packedFiles(): Map<string, number> {
  const json = execFileSync('npm', ['pack', '--dry-run', '--json', '--offline', '--ignore-scripts', '--no-update-notifier'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [pack] = PackSchema.parse(JSON.parse(json));
  return new Map(pack.files.map((file) => [file.path, file.mode]));
}

test('the npm package holds the README, LICENSE, package.json and the compiled JS of every source file, and nothing else, with the CLI executable', async () => {
  const sources = (await readdir(path.join(ROOT, 'src'))).filter((name) => name.endsWith('.ts'));
  const compiled = sources.map((name) => `dist/src/${name.slice(0, -'.ts'.length)}.js`);
  const files = packedFiles();
  assert.deepEqual([...files.keys()].sort(), ['LICENSE', 'README.md', 'package.json', ...compiled].sort());
  assert.equal(files.get('dist/src/index.js'), 0o755);
});
