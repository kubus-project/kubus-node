import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  appendFaceKeepDecision,
  faceKeepForRead,
  faceRegionId,
  keptFaceRegions,
  newFaceKeepRecord,
  type FaceBox,
  type FaceKeepDecision,
} from '../src/captures/faceKeep.js';

const imageSha256 = 'a'.repeat(64);
const boxA: FaceBox = [10, 10, 30, 40];
const boxB: FaceBox = [60, 10, 80, 40];
const target = {
  imageSha256,
  width: 100,
  height: 60,
  regions: [boxA, boxB].map((box) => ({ box, regionId: faceRegionId(imageSha256, 100, 60, box) })),
};

function decision(box: FaceBox, overrides: Partial<FaceKeepDecision> = {}): FaceKeepDecision {
  return {
    decisionId: '11111111-1111-4111-8111-111111111111',
    imageSha256,
    width: 100,
    height: 60,
    regionId: faceRegionId(imageSha256, 100, 60, box),
    box,
    action: 'keep',
    actorRef: '22222222-2222-4222-8222-222222222222',
    decidedAt: '2026-12-05T00:00:00.000Z',
    evidenceRef: `sha256:${'b'.repeat(64)}`,
    ...overrides,
  };
}

describe('versioned per-face keep records', () => {
  it('creates new records with blur on and no decisions', () => {
    expect(newFaceKeepRecord()).toEqual({ schema: 'kubus.face-keep/1', defaultAction: 'blur', enabled: false, decisions: [] });
  });

  it('reads absent, old, unknown, and corrupt records as the blur default', () => {
    for (const raw of [undefined, null, '{bad json', {}, { schema: 'kubus.face-keep/99', enabled: true, decisions: [decision(boxA)] }]) {
      expect(faceKeepForRead(raw)).toEqual(newFaceKeepRecord());
      expect(keptFaceRegions(raw, [target], { allowKeeps: true })).toEqual(new Set());
    }
  });

  it('keeps one exact evidenced region without exposing a neighboring region, only under the test policy gate', () => {
    const record = { ...newFaceKeepRecord(), enabled: true, decisions: [decision(boxA)] };
    expect(keptFaceRegions(record, [target])).toEqual(new Set());
    expect(keptFaceRegions(record, [target], { allowKeeps: true })).toEqual(new Set([`${imageSha256}:${target.regions[0]!.regionId}`]));
    expect(target.regions[1]!.regionId).not.toBe(target.regions[0]!.regionId);
  });

  it.each([
    ['missing actor', { actorRef: '' }],
    ['missing time', { decidedAt: '' }],
    ['missing consent basis', { evidenceRef: '' }],
    ['unknown free-text field', { displayName: 'not stored' }],
  ])('fails closed for a decision with %s', (_label, overrides) => {
    const record = { ...newFaceKeepRecord(), enabled: true, decisions: [decision(boxA, overrides as Partial<FaceKeepDecision>)] };
    expect(keptFaceRegions(record, [target], { allowKeeps: true })).toEqual(new Set());
  });

  it('fails closed for moved or missing regions and stale image hashes', () => {
    const record = { ...newFaceKeepRecord(), enabled: true, decisions: [decision(boxA)] };
    const moved = { ...target, regions: [{ ...target.regions[0]!, box: [11, 10, 30, 40] as FaceBox, regionId: faceRegionId(imageSha256, 100, 60, [11, 10, 30, 40]) }] };
    const staleImage = { ...target, imageSha256: 'c'.repeat(64) };
    expect(keptFaceRegions(record, [moved], { allowKeeps: true })).toEqual(new Set());
    expect(keptFaceRegions(record, [staleImage], { allowKeeps: true })).toEqual(new Set());
  });

  it('fails closed for overlapping regions and conflicting events', () => {
    const overlapBox: FaceBox = [25, 20, 45, 50];
    const overlapping = { ...target, regions: [...target.regions, { box: overlapBox, regionId: faceRegionId(imageSha256, 100, 60, overlapBox) }] };
    const first = decision(boxA);
    const conflict = decision(boxA, { decisionId: '33333333-3333-4333-8333-333333333333', action: 'blur' });
    expect(keptFaceRegions({ ...newFaceKeepRecord(), enabled: true, decisions: [first] }, [overlapping], { allowKeeps: true })).toEqual(new Set());
    expect(keptFaceRegions({ ...newFaceKeepRecord(), enabled: true, decisions: [first, conflict] }, [target], { allowKeeps: true })).toEqual(new Set());
  });

  it('appends audit events without mutating earlier records', () => {
    const initial = { ...newFaceKeepRecord(), enabled: true };
    const next = appendFaceKeepDecision(initial, decision(boxA));
    expect(initial.decisions).toEqual([]);
    expect(next.decisions).toHaveLength(1);
    expect(next.decisions[0]).toMatchObject({ actorRef: '22222222-2222-4222-8222-222222222222', evidenceRef: `sha256:${'b'.repeat(64)}` });
  });

  it('allows only the tiny metadata fixture and no media files', async () => {
    const directory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'face-keep');
    const names = (await fs.readdir(directory)).sort();
    expect(names).toEqual(['fixture-policy.json']);
    for (const name of names) expect((await fs.stat(path.join(directory, name))).size).toBeLessThanOrEqual(4096);
  });
});
