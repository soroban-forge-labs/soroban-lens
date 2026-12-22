/**
 * This package's own version, recorded against each batch of events it
 * writes (#184).
 *
 * Read from `package.json` at module load rather than hardcoded, so it
 * tracks whatever version actually got published/installed without a
 * second place to remember to bump. Falls back to `'unknown'` rather than
 * throwing: a store that cannot attribute its writes should still be able
 * to write them.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export const LENS_VERSION: string = readVersion();
