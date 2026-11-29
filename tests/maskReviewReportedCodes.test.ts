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
  'mask_review_decisions_mismatch', 'mask_review_set_mismatch', 'mask_review_not_ready', 'mask_review_record_mismatch', 'mask_review_missing_unknown',
  'mask_review_capture_unreviewed', 'mask_review_file_missing',
];

/**
 * The one code outside the review's list that a failure call site may name. A requester whose record cannot be read reports it on a
 * reviewed attempt as on a plain one: the reason is not about the review, so the review does not rename it.
 */
const PASSED_THROUGH = ['requester_unavailable'];

/** Every review reason the bridge source names as a code or an error, so a reason added later is enumerated too. */
const bridgeSource = readFileSync(new URL('../src/compute/managedRequesterBridge.ts', import.meta.url), 'utf8');
const SOURCE_REASONS = [...new Set([...bridgeSource.matchAll(/(?:\bcode: |new Error\(')(mask_review_[a-z_]+)'/g)].map(match => match[1]!))];

describe('mask review: the codes a requester Node reports', () => {
  test('the bridge source names every reason the review design lists', () => {
    for (const reason of NAMED_INTERNAL) expect(SOURCE_REASONS).toContain(reason);
  });

  test('every internal review reason the bridge names that is not listed is reported as mask_review_failed', () => {
    // reportedReviewCode can only return a listed code, so the useful check is the other direction: a reason outside the list must
    // never come back as itself. This fails when a reason is added to the sendable codes without this list changing.
    const reasons = [...new Set([...NAMED_INTERNAL, ...SOURCE_REASONS])].filter(reason => !LISTED.includes(reason));
    expect(reasons.length).toBeGreaterThan(NAMED_INTERNAL.length - 1);
    for (const reason of reasons) {
      expect(reportedReviewCode(reason), `reason ${reason}`).toBe('mask_review_failed');
    }
  });

  test('every code the bridge names literally at a failure call site is one the review lists, or one that passes through unchanged', () => {
    // The call sites that give a code as a literal: a reviewed failure (failReviewed) and a failure report (the failure route). A
    // literal internal reason at either would reach the backend as that reason. The codes held in a variable are checked where they
    // are sent (reportReviewFailure holds every reviewed failure to the sendable set, and the flow tests drive that path). Every code is
    // snake_case with an underscore, which tells a code apart from a word such as the gate's `flagged` kind on the same line.
    const literals = bridgeSource.split('\n').flatMap(line => {
      if (line.includes('this.failReviewed(')) return [...line.matchAll(/'([a-z]+_[a-z_]*)'/g)].map(match => match[1]!);
      if (line.includes("'failure'")) return [...line.matchAll(/\bcode: '([a-z]+_[a-z_]*)'/g)].map(match => match[1]!);
      return [];
    });
    expect(literals.length).toBeGreaterThan(2);
    for (const code of literals) expect([...LISTED, ...PASSED_THROUGH], `call site code ${code}`).toContain(code);
  });

  test('a listed code is reported as itself, and any other reason as mask_review_failed', () => {
    for (const code of LISTED) expect(reportedReviewCode(code)).toBe(code);
    for (const reason of NAMED_INTERNAL) expect(reportedReviewCode(reason)).toBe('mask_review_failed');
    expect(reportedReviewCode('reconstruction_state_unreadable')).toBe('mask_review_failed');
    expect(reportedReviewCode('')).toBe('mask_review_failed');
  });
});
