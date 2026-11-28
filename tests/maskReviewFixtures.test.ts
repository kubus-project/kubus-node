import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { WORKER_TYPED_ERROR_CODES, WORKER_UNNAMED_TYPED_ERROR_CODES } from '../src/spatial/workerClient.js';
import { applyDocument, canonicalSha256, expectedReviewUploads, validateReviewManifest } from '../src/compute/maskReview.js';

/**
 * The mask review shapes the Node and the worker share, read from one set of literal files. The worker reads the same
 * files in spatial-worker/test_mask_review_shared.py (scripts/test_worker_python.sh mounts them into the worker image), so a
 * change on one side that the other does not follow fails in one of the two suites.
 */
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mask-review');
const read = async <T>(name: string): Promise<T> => JSON.parse(await fs.readFile(path.join(fixtures, name), 'utf8')) as T;

describe('mask review: the shapes the worker and the Node share', () => {
  test('the shared review set is accepted, and the uploads the Node expects for it are the shared upload list', async () => {
    const manifest = validateReviewManifest(await read('review.json'));
    expect(expectedReviewUploads(manifest).map(upload => upload.relative).sort()).toEqual(await read<string[]>('expected-uploads.json'));
  });

  test('the shared decisions are hashed over the decisions as the backend reduces them, and apply.json is what the Node writes', async () => {
    const apply = await read<{ decisionsSha256: string; images: Record<string, unknown>; schema: string }>('apply.json');
    expect(apply.schema).toBe('kubus.mask-review-apply/1');
    expect(canonicalSha256({ images: apply.images })).toBe(apply.decisionsSha256);
    expect(applyDocument(apply.decisionsSha256, apply.images)).toEqual(apply);
  });

  test('the shared record names the decisions digest and carries counts only', async () => {
    const apply = await read<{ decisionsSha256: string }>('apply.json');
    const record = await read<Record<string, unknown>>('maskreview-record.json');
    expect(record.decisionsSha256).toBe(apply.decisionsSha256);
    expect(record.schema).toBe('kubus.mask-review/1');
    expect(Object.keys(record).sort()).toEqual(['addedMasks', 'decisionsSha256', 'excludedImages', 'reviewedImages', 'schema', 'shownRegions']);
  });

  test('the typed codes the Node names and the codes it passes on unnamed are exactly the codes the worker raises, each in one list', async () => {
    const known = [...WORKER_TYPED_ERROR_CODES, ...WORKER_UNNAMED_TYPED_ERROR_CODES].sort();
    expect(new Set(known).size).toBe(known.length);
    expect(known).toEqual(await read<string[]>('worker-error-codes.json'));
  });
});
