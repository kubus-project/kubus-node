import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { reportedReviewCode } from '../src/compute/managedRequesterBridge.js';

/**
 * The codes a requester Node reports for a failed mask review. The app and the admin label exactly these, and the backend's failure
 * route takes them. Every other internal reason the bridge distinguishes is reported as `mask_review_failed`, and its reason goes only
 * to the Node's log, so a new internal reason cannot reach the artist under a name nobody labels.
 */
const LISTED = [
  'mask_review_failed', 'mask_review_unsupported', 'mask_review_incomplete', 'mask_review_invalid',
  'mask_review_too_many_regions', 'mask_review_too_large', 'face_masking_failed', 'face_review_required',
];

/** The internal reasons the bridge gives to a failure of its own review steps, as the review's design lists them. */
const NAMED_INTERNAL = [
  'mask_review_refused', 'mask_review_state_unexpected', 'mask_review_state_missing', 'mask_review_decisions_missing',
  'mask_review_decisions_mismatch', 'mask_review_not_ready', 'mask_review_record_mismatch', 'mask_review_missing_unknown',
  'mask_review_capture_unreviewed', 'mask_review_file_missing',
];

/** Every review reason the bridge source names as a code or an error, so a reason added later is enumerated too. */
const bridgeSource = readFileSync(new URL('../src/compute/managedRequesterBridge.ts', import.meta.url), 'utf8');
const SOURCE_REASONS = [...new Set([...bridgeSource.matchAll(/(?:\bcode: |new Error\(')(mask_review_[a-z_]+)'/g)].map(match => match[1]!))];

describe('mask review: the codes a requester Node reports', () => {
  test('the bridge source names every reason the review design lists', () => {
    for (const reason of NAMED_INTERNAL) expect(SOURCE_REASONS).toContain(reason);
  });

  test('every internal review reason the bridge names is reported as a listed code', () => {
    const reasons = [...new Set([...NAMED_INTERNAL, ...SOURCE_REASONS])];
    expect(reasons.length).toBeGreaterThan(NAMED_INTERNAL.length - 1);
    for (const reason of reasons) {
      expect(LISTED, `reason ${reason}`).toContain(reportedReviewCode(reason));
    }
  });

  test('a listed code is reported as itself, and any other reason as mask_review_failed', () => {
    for (const code of LISTED) expect(reportedReviewCode(code)).toBe(code);
    for (const reason of NAMED_INTERNAL) expect(reportedReviewCode(reason)).toBe('mask_review_failed');
    expect(reportedReviewCode('reconstruction_state_unreadable')).toBe('mask_review_failed');
    expect(reportedReviewCode('')).toBe('mask_review_failed');
  });
});
