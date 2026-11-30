import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/**
 * The lead's planning contract numbers its rulings and sections, and that document is not part of this repository. A comment, a
 * test title or a doc that cites "ruling 18" or "contract section 8" points a maintainer at nothing, so the numbering stays out of
 * the node's source, tests, worker and docs. The walk below covers every text file in those trees; this file names the pattern,
 * so it is the one file skipped.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TREES = ['src', 'tests', 'spatial-worker', 'scripts', 'docs'];
const TEXT_FILE = /\.(ts|js|mjs|cjs|py|md|sh|json)$/;
const NUMBERING = /\brulings?\s+\d|\bcontract\s+(?:rulings?|sections?)\b|\bcontract\s+\d+\.\d+\b|\bsections?\s+\d+(?:\.\d+)?\b|\bfix wave\b/i;

// Vendored third-party code is not ours to edit: the viewer bundle's shader comments cite the paper's section numbers.
const SKIPPED_DIRECTORIES = new Set(['vendor']);

async function walk(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => {
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : walk(path.join(directory, entry.name));
    return [path.join(directory, entry.name)];
  }));
  return nested.flat();
}

describe('the node cites no lead-contract numbering', () => {
  test('no text file under src, tests, spatial-worker, scripts or docs names a ruling, a contract section or number, or a fix wave', async () => {
    const self = fileURLToPath(import.meta.url);
    const files = (await Promise.all(TREES.map(tree => walk(path.join(ROOT, tree))))).flat()
      .filter(file => TEXT_FILE.test(file) && file !== self);
    const hits: string[] = [];
    for (const file of files) {
      const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
      lines.forEach((line, index) => {
        if (NUMBERING.test(line)) hits.push(`${path.relative(ROOT, file)}:${index + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
