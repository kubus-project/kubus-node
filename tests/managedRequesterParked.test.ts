import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { KubusApiError } from '../src/backend/kubusApiClient.js';
import type { ManagedReconstruction } from '../src/backend/models.js';
import { ManagedRequesterBridge, type ManagedRequesterDeps, type PrepareOutcome, type ReviewPrepare } from '../src/compute/managedRequesterBridge.js';
import { applyDocument, canonicalSha256 } from '../src/compute/maskReview.js';
import { PRIVATE_OUTPUT_PROTOCOL, SPATIAL_OUTPUT_PROTOCOL } from '../src/compute/privateOutputTransport.js';

/**
 * Several attempts on one requester Node, against a backend that keeps each attempt's review apart (contract section 8, ruling 18).
 * A review the artist is deciding is parked: the backend does not hand it out, and the Node does not renew it. Claims come in the order
 * the test asks for, since the backend's claim order is not the Node's to decide; what the Node must get right is every piece of state
 * it keeps for each attempt, and the rule that no run starts over another attempt's recorded run.
 */

const nodeId = '44444444-4444-4444-8444-444444444444';
const A = '9b6f6f0e-2d3c-4b8a-9a52-6c1f3e0d7a11';
const B = '3d1f9c2a-7b4e-4c1d-8e2f-5a6b7c8d9e0f';
const providerA = '66666666-6666-4666-8666-666666666666';
const PHOTO_ID = '11111111-1111-4111-8111-111111111111';
const photo = Buffer.from('a photo of the artwork, eleven bytes over a chunk');
const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
const providerKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const EXPECTED = ['thumb/photo_00000', 'original/photo_00000', 'crop/photo_00000.0'];
const DECISIONS = { images: { photo_00000: { exclude: false, regions: { 0: 'show' } } } };

interface Review { state: string | null; digest: string | null; manifest?: unknown; images: Map<string, Buffer>; decisions?: Record<string, unknown>; decisionsSha256?: string; summary?: unknown }

let dataRoot: string;
let reviews: Map<string, Review>;
let cancelled: Set<string>;
let claims: string[];
let calls: Array<{ id: string; action: string; body: Record<string, unknown> }>;
let failures: Array<{ id: string; code: string }>;

const root = (id: string) => path.join(dataRoot, 'private', 'reconstructions', id);
const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const review = (id: string): Review => {
  let current = reviews.get(id);
  if (!current) { current = { state: null, digest: null, images: new Map() }; reviews.set(id, current); }
  return current;
};
const manifest = () => ({
  schema: 'kubus.mask-review-set/1', workerVersion: 'kubus-spatial-worker/14', groups: [{ names: ['photo_00000.jpg'], sameCamera: false }],
  images: [{ name: 'photo_00000', input: 'photos/IMG_1.jpg', kind: 'photo', width: 1600, height: 1200, regions: [{ index: 0, kind: 'masked', box: [0.1, 0.2, 0.3, 0.4] }] }],
});

/** The attempt as the claim returns it now: this Node's own attempt, with the review's state the backend holds at this moment. */
function claimView(id: string, overrides: Partial<ManagedReconstruction> = {}): ManagedReconstruction {
  const current = review(id);
  const state = cancelled.has(id) ? 'closed' : current.state;
  return {
    id, artworkId: '53b99c8b-8503-545c-8a13-55f60cfb8342', attempt: 1, state: 'preparing', stage: null, sourceRevision: 3, sourceDigest: 'd'.repeat(64),
    chunkSizeBytes: 16, cancelRequested: cancelled.has(id), computeJobId: null, providerNodeId: null, candidateDraftId: null, leaseExpiresAt: null,
    files: [{ id: PHOTO_ID, format: 'jpeg', sizeBytes: photo.length, sha256: sha(photo) }],
    maskReview: { required: id === A, state: id === A ? state : null } as ManagedReconstruction['maskReview'],
    ...overrides,
  } as ManagedReconstruction;
}

function reviewRoute(id: string, action: string, body: Record<string, unknown>): unknown {
  const current = review(id);
  if (action === 'mask-review') {
    const digest = canonicalSha256(body.manifest);
    if (current.digest !== digest) Object.assign(current, { state: 'collecting', digest, manifest: body.manifest, images: new Map() });
    return { state: current.state, missing: EXPECTED.filter(item => !current.images.has(item)).map(item => ({ kind: item.split('/')[0], name: item.split('/')[1] })), manifestSha256: current.digest };
  }
  if (action === 'mask-review/ready') {
    if (current.state === 'awaiting') return { state: 'awaiting', missing: [] };
    const lacking = EXPECTED.filter(item => !current.images.has(item));
    if (lacking.length) throw new KubusApiError('incomplete', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_INCOMPLETE', missing: lacking.map(item => ({ kind: item.split('/')[0], name: item.split('/')[1] })) });
    current.state = 'awaiting';
    return { state: 'awaiting', missing: [] };
  }
  if (action === 'mask-review/applied') {
    if (current.state === 'applied') return { state: 'applied' };
    if (current.state !== 'decided' || body.decisionsSha256 !== current.decisionsSha256) throw new KubusApiError('state', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_STATE' });
    Object.assign(current, { state: 'applied', summary: body.summary });
    current.images.clear();
    return { state: 'applied' };
  }
  return undefined;
}

/** The fake worker: a plain run, stage A (`collect`) and stage B (`reviewed_set`), each writing what the real one writes. */
async function worker(input: { captureDirectory: string; outputDirectory: string; review?: ReviewPrepare }): Promise<PrepareOutcome> {
  const dataset = path.join(input.outputDirectory, 'dataset');
  const clean = { images: 0, weakExcluded: 0, largeBelowCertain: 0, items: [] };
  const record = (maskReview?: Record<string, unknown>) => JSON.stringify({
    schema: 'kubus.prepared-dataset/1', sfm: { registeredViews: 30, submittedViews: 34, sparsePointsInitialisation: true },
    faceMasking: { photos: { ran: true, needsLook: clean }, video: { ran: true, needsLook: clean } }, ...(maskReview ? { maskReview } : {}),
  });
  if (input.review?.kind === 'apply') {
    const apply = JSON.parse(await fs.readFile(path.join(input.captureDirectory, 'apply.json'), 'utf8')) as { decisionsSha256: string };
    await writeTree(dataset, { 'images/photo_00000.jpg': 'final copy', 'transforms.json': '{"frames":[]}', 'sparse_pc.ply': 'ply',
      'prepared.json': record({ schema: 'kubus.mask-review/1', decisionsSha256: apply.decisionsSha256, reviewedImages: 1, shownRegions: 1, addedMasks: 0, excludedImages: 0 }) });
  } else {
    await writeTree(dataset, { 'images/photo_00000.jpg': input.review ? 'masked copy' : 'clean copy', 'transforms.json': '{"frames":[]}', 'sparse_pc.ply': 'ply', 'prepared.json': record() });
    if (input.review?.kind === 'collect') {
      await writeTree(input.outputDirectory, {
        'review/review.json': JSON.stringify(manifest()), 'review/original/photo_00000.jpg': 'UNMASKED', 'review/thumb/photo_00000.jpg': 'thumb',
        'review/thumb-original/photo_00000.jpg': 'thumb, unmasked', 'review/crop/photo_00000.0.jpg': 'crop, unmasked',
      });
    }
  }
  return { ok: true, datasetDirectory: dataset, inputs: [], sfm: { registeredViews: 30, submittedViews: 34 } };
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), content);
  }
}

/** The bridge's dependencies, shared by every bridge a test builds: a second bridge over the same data root is a restarted Node. */
function harness() {
  const api = {
    claimReconstruction: vi.fn(async (): Promise<ManagedReconstruction | null> => {
      const next = claims.shift();
      return next ? claimView(next) : null;
    }),
    reconstructionRetention: vi.fn(async () => ({ purge: [] as string[] })),
    ackReconstructionRetention: vi.fn(async (_nodeId: string, ids: string[]) => ({ acknowledged: ids.length })),
    readReconstructionChunk: vi.fn(async (_id: string, _fileId: string, offset: number) => photo.subarray(offset, offset + 16)),
    getReconstructionComputeJob: vi.fn(async () => null),
    appendReconstructionCandidate: vi.fn(async () => { throw new Error('not used'); }),
    getMaskReview: vi.fn(async (id: string) => {
      const current = review(id);
      if (cancelled.has(id)) return { state: 'closed' };
      return { state: current.state ?? 'none', manifestSha256: current.digest ?? undefined, ...(current.state === 'decided' || current.state === 'applied' ? { decisions: current.decisions, decisionsSha256: current.decisionsSha256 } : {}) };
    }),
    putMaskReviewImage: vi.fn(async (id: string, kind: string, name: string, bytes: Buffer, _nodeId: string, reviewSet: string) => {
      const current = review(id);
      if (reviewSet !== current.digest) throw new KubusApiError('superseded', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_SET_SUPERSEDED' });
      current.images.set(`${kind}/${name}`, Buffer.from(bytes));
      return { state: current.state ?? 'collecting' };
    }),
    reconstructionCall: vi.fn(async (id: string, action: string, body: Record<string, unknown>) => {
      calls.push({ id, action, body });
      if (action === 'progress') return claimView(id, { state: body.state as ManagedReconstruction['state'], cancelRequested: cancelled.has(id) });
      if (action.startsWith('mask-review')) return reviewRoute(id, action, body);
      if (action === 'providers') return [{ nodeId: providerA, encryptionPublicKey: 'key', privateOutputProtocol: PRIVATE_OUTPUT_PROTOCOL, spatialOutputProtocol: SPATIAL_OUTPUT_PROTOCOL }];
      if (action === 'compute-job') return { computeJobId: '88888888-8888-4888-8888-888888888888' };
      if (action === 'failure') { failures.push({ id, code: String(body.code) }); return {}; }
      return {};
    }),
  };
  const prepare = vi.fn(async (input: { captureDirectory: string; outputDirectory: string; review?: ReviewPrepare }) => worker(input));
  const cancelPrepare = vi.fn(async () => undefined);
  const captures = { registerRemote: vi.fn(async (record: unknown) => record), removeRemote: vi.fn(async () => undefined) };
  const transport = { encryptCapture: vi.fn(async () => ({ inputCid: 'bafyinput1', inputBytes: 11, inputHash: 'e'.repeat(64), inputKeyEnvelope: {}, jobSpec: { fileCount: 1 } })) };
  const remote = {
    stagePrivateOutput: vi.fn(), signedAcknowledgement: vi.fn(),
    releaseInput: vi.fn(async (): Promise<{ released: boolean } | undefined> => undefined),
    releaseUnusedInput: vi.fn(async (): Promise<{ released: boolean } | undefined> => undefined),
    releaseInputsOwnedBy: vi.fn(async (): Promise<{ released: boolean } | undefined> => undefined),
  };
  const bridgeWith = (extra: Partial<ManagedRequesterDeps> = {}) => new ManagedRequesterBridge({
    api: api as never, nodeId: () => nodeId, dataRoot, prepare, cancelPrepare, captures: captures as never, transport: transport as never, remote: remote as never, logger, ...extra,
  });
  return { api, prepare, cancelPrepare, bridgeWith };
}

/** Writes a record for an attempt as an earlier process would have left it (a run it never saw end, for one). */
async function leaveRecord(id: string, patch: Record<string, unknown>): Promise<void> {
  await fs.mkdir(root(id), { recursive: true });
  const current = await fs.readFile(path.join(root(id), 'state.json'), 'utf8').then(JSON.parse, () => ({ excludedProviders: [] }));
  await fs.writeFile(path.join(root(id), 'state.json'), JSON.stringify({ ...current, ...patch }));
}
const readRecord = async (id: string) => JSON.parse(await fs.readFile(path.join(root(id), 'state.json'), 'utf8')) as Record<string, unknown>;
const actionsFor = (id: string) => calls.filter(call => call.id === id).map(call => call.action);

beforeEach(async () => {
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-mask-review-parked-'));
  reviews = new Map();
  cancelled = new Set();
  claims = [];
  calls = [];
  failures = [];
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(dataRoot, { recursive: true, force: true });
});

describe('mask review: parked attempts on a Node that holds several', () => {
  test('A parks, B is claimed and runs, A is decided while B runs, B finishes, and A resumes and applies', async () => {
    const { api, prepare, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    expect(await readRecord(A)).toMatchObject({ maskReview: { state: 'awaiting' } });
    expect(actionsFor(A)).toEqual(expect.arrayContaining(['mask-review', 'mask-review/ready']));
    // B is a plain attempt. Its run is held until the test lets it finish, and A is decided in the meantime.
    let started!: () => void;
    const runStarted = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    prepare.mockImplementationOnce(async input => { started(); await released; return worker(input); });
    claims.push(B);
    const tickB = bridge.tick();
    await runStarted;
    review(A).state = 'decided';
    Object.assign(review(A), { decisions: DECISIONS, decisionsSha256: canonicalSha256(DECISIONS) });
    release();
    await tickB;
    expect(actionsFor(B)).toContain('compute-job');
    expect(actionsFor(A)).not.toContain('mask-review/applied');
    // Nothing stopped B's run, and A's record still says it is parked (decided, not yet applied here).
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(await readRecord(A)).toMatchObject({ maskReview: { state: 'awaiting' } });
    // A resumes: its decision is applied, and its capture is kept and matched.
    claims.push(A);
    await bridge.tick();
    expect(review(A).state).toBe('applied');
    expect(actionsFor(A)).toEqual(expect.arrayContaining(['mask-review/applied', 'compute-job']));
    expect(await exists(path.join(root(A), 'capture', 'dataset', 'prepared.json'))).toBe(true);
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(await exists(path.join(root(A), 'stage-a'))).toBe(false);
    expect(api.claimReconstruction).toHaveBeenCalledTimes(3);
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
  });

  test('a parked attempt the artist cancels is released by the sweep and then cancelled when it is claimed, nothing else run', async () => {
    const { prepare, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    cancelled.add(A);
    // Between claims the sweep asks the backend, which answers closed (ruling 19): the set is removed and the cleanup reported.
    await bridge.sweep(nodeId);
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } });
    // The backend hands the cancel-requested attempt out; the Node cancels it on the backend, once.
    claims.push(A);
    await bridge.tick();
    expect(actionsFor(A).filter(action => action === 'cancelled')).toHaveLength(1);
    expect(calls.at(-1)).toEqual({ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(cancelPrepare).not.toHaveBeenCalled();
  });

  test('a parked attempt the backend expires is released by the sweep, and nothing is failed or applied for it', async () => {
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    review(A).state = 'expired';
    await bridge.sweep(nodeId);
    expect(api.getMaskReview).toHaveBeenLastCalledWith(A, nodeId);
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(await exists(path.join(root(A), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } });
    expect(actionsFor(A)).not.toContain('mask-review/applied');
    expect(actionsFor(A)).not.toContain('failure');
    expect(failures).toEqual([]);
  });

  test('a parked attempt the backend no longer has (not found) is released by the sweep too', async () => {
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    api.getMaskReview.mockRejectedValueOnce(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_MASK_REVIEW_NOT_FOUND' }));
    await bridge.sweep(nodeId);
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a restarted Node with A parked and B mid-run keeps A parked, and stops B\'s recorded run before B runs again', async () => {
    const { api, prepare, cancelPrepare, bridgeWith } = harness();
    claims.push(A);
    await bridgeWith().tick();
    // B's run was started by the process that died: its record names the run, and its work directory is there.
    await leaveRecord(B, { prepareJobId: 'b-run-of-the-dead-process' });
    const restarted = bridgeWith();
    await restarted.sweep(nodeId);
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect(actionsFor(A)).not.toContain('cleanup');
    expect(api.getMaskReview).toHaveBeenCalledWith(A, nodeId);
    claims.push(B);
    await restarted.tick();
    expect(cancelPrepare).toHaveBeenCalledWith('b-run-of-the-dead-process');
    expect(cancelPrepare.mock.invocationCallOrder[0]).toBeLessThan(prepare.mock.invocationCallOrder[1]!);
    expect(actionsFor(B)).toContain('compute-job');
    expect(await readRecord(B)).not.toHaveProperty('prepareJobId');
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect(failures).toEqual([]);
  });

  test('a run another attempt\'s record still names is stopped before this attempt starts its own run', async () => {
    const { prepare, cancelPrepare, bridgeWith } = harness();
    await leaveRecord(B, { prepareJobId: 'b-orphan-run' });
    claims.push(A);
    await bridgeWith().tick();
    expect(cancelPrepare).toHaveBeenCalledWith('b-orphan-run');
    expect(cancelPrepare.mock.invocationCallOrder[0]).toBeLessThan(prepare.mock.invocationCallOrder[0]!);
    expect(await readRecord(B)).not.toHaveProperty('prepareJobId');
    expect(await readRecord(A)).toMatchObject({ maskReview: { state: 'awaiting' } });
  });

  test('a run that cannot be confirmed stopped keeps the other attempt\'s run recorded, and starts nothing', async () => {
    const { prepare, cancelPrepare, bridgeWith } = harness();
    await leaveRecord(B, { prepareJobId: 'b-unconfirmed' });
    cancelPrepare.mockRejectedValueOnce(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    claims.push(A);
    // The pass fails (the timer logs it, as for any failed pass) and the next one tries again.
    await expect(bridgeWith().tick()).rejects.toThrow('worker_quiescence_unverified');
    expect(prepare).not.toHaveBeenCalled();
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-unconfirmed');
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
  });

  test('a parked review the artist has decided is kept by the sweep until its attempt is claimed and applied', async () => {
    const { bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    review(A).state = 'decided';
    Object.assign(review(A), { decisions: DECISIONS, decisionsSha256: canonicalSha256(DECISIONS) });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
    await bridge.sweep(nodeId);
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect(actionsFor(A)).not.toContain('cleanup');
    vi.useRealTimers();
    claims.push(A);
    await bridge.tick();
    expect(actionsFor(A)).toContain('mask-review/applied');
    expect(review(A).state).toBe('applied');
    expect(applyDocument(canonicalSha256(DECISIONS), DECISIONS.images)).toMatchObject({ decisionsSha256: canonicalSha256(DECISIONS) });
  });

  test('a parked set is kept for days, the backend is asked no more often than every ten minutes, and nothing is removed', async () => {
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    // A sweep every minute for the first hour, then every hour for three days: the sweep runs between claims all that time.
    for (let minute = 1; minute <= 60; minute += 1) {
      vi.setSystemTime(start + minute * 60_000);
      await bridge.sweep(nodeId);
    }
    for (let hour = 2; hour <= 72; hour += 1) {
      vi.setSystemTime(start + hour * 60 * 60_000);
      await bridge.sweep(nodeId);
    }
    const asks = api.getMaskReview.mock.calls.length;
    // The first hour asks at minutes 1, 11, 21, 31, 41 and 51; each of the 71 hourly sweeps after it is ten minutes or more apart.
    expect(asks).toBe(6 + 71);
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect(await exists(path.join(root(A), 'stage-a', 'dataset', 'prepared.json'))).toBe(true);
    expect(actionsFor(A)).not.toContain('cleanup');
    expect(await readRecord(A)).toMatchObject({ maskReview: { state: 'awaiting' } });
  });
});
