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
 * Several attempts on one requester Node, against a backend that keeps each attempt's review apart.
 * A review the artist is deciding is parked: the backend does not hand it out, and the Node does not renew it. Claims come in the order
 * the test asks for, since the backend's claim order is not the Node's to decide; what the Node must get right is every piece of state
 * it keeps for each attempt, and the rule that no run starts over another attempt's recorded run.
 */

const nodeId = '44444444-4444-4444-8444-444444444444';
const A = '9b6f6f0e-2d3c-4b8a-9a52-6c1f3e0d7a11';
const B = '3d1f9c2a-7b4e-4c1d-8e2f-5a6b7c8d9e0f';
const C = '5c1e0a7b-3f2d-4e6a-9b8c-1d2e3f4a5b6c';
const D = '7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b';
const providerA = '66666666-6666-4666-8666-666666666666';
const PHOTO_ID = '11111111-1111-4111-8111-111111111111';
const photo = Buffer.from('a photo of the artwork, eleven bytes over a chunk');
const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
const providerKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const EXPECTED = ['thumb/photo_00000'];
const DECISIONS = { images: { photo_00000: { exclude: false, regions: { 0: 'show' } } } };

interface Review { state: string | null; digest: string | null; manifest?: unknown; images: Map<string, Buffer>; decisions?: Record<string, unknown>; decisionsSha256?: string; summary?: unknown }

let dataRoot: string;
let reviews: Map<string, Review>;
let cancelled: Set<string>;
let claims: string[];
let calls: Array<{ id: string; action: string; body: Record<string, unknown> }>;
let failures: Array<{ id: string; code: string }>;
/** What the claim says of an attempt beyond its review: a state the attempt is in (`waiting_for_node`, say) for the claims that follow. */
let attemptOverrides: Map<string, Partial<ManagedReconstruction>>;
/** The attempts no provider has capacity for: their matching waits, and a waiting attempt keeps its capture. */
let providerless: Set<string>;

const root = (id: string) => path.join(dataRoot, 'private', 'reconstructions', id);
const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const review = (id: string): Review => {
  let current = reviews.get(id);
  if (!current) { current = { state: null, digest: null, images: new Map() }; reviews.set(id, current); }
  return current;
};
const manifest = () => ({
  schema: 'kubus.mask-review-set/1', workerVersion: 'kubus-spatial-worker/16', artifactPolicy: 'blurred-only/1',
  artifacts: [{ kind: 'thumb', name: 'photo_00000', relative: 'thumb/photo_00000.jpg' }],
  groups: [{ names: ['photo_00000.jpg'], sameCamera: false }],
  images: [{ name: 'photo_00000', input: 'photos/11111111-1111-4111-8111-111111111111.jpg', kind: 'photo', width: 1600, height: 1200, regions: [{ index: 0, kind: 'masked', box: [0.1, 0.2, 0.3, 0.4] }] }],
});

/** The attempt as the claim returns it now: this Node's own attempt, with the review's state the backend holds at this moment. */
function claimView(id: string, overrides: Partial<ManagedReconstruction> = {}): ManagedReconstruction {
  const current = review(id);
  const state = cancelled.has(id) ? 'closed' : current.state;
  return {
    id, artworkId: '53b99c8b-8503-545c-8a13-55f60cfb8342', attempt: 1, state: 'preparing', stage: null, sourceRevision: 3, sourceDigest: 'd'.repeat(64),
    ownerRoute: { artworkId: '53b99c8b-8503-545c-8a13-55f60cfb8342', requesterNodeId: nodeId, providerNodeId: providerA },
    chunkSizeBytes: 16, cancelRequested: cancelled.has(id), computeJobId: null, providerNodeId: null, candidateDraftId: null, leaseExpiresAt: null,
    files: [{ id: PHOTO_ID, format: 'jpeg', sizeBytes: photo.length, sha256: sha(photo) }],
    maskReview: id === A ? { required: true, state } : undefined,
    ...attemptOverrides.get(id),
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
        'review/review.json': JSON.stringify(manifest()), 'review/thumb/photo_00000.jpg': 'blurred thumbnail',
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
    ackReconstructionRetention: vi.fn(async (_nodeId: string, ids: string[], _pending?: string[], _failed?: string[], reports: { id: string; sequence: number }[] = []) => ({ acknowledged: ids.length, sequences: Object.fromEntries(reports.map(item => [item.id, item.sequence])) })),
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
      // Keep the action trace focused on state. The API spy retains the complete report for replay assertions.
      if (action === 'cleanup') {
        expect(body.sequence).toEqual(expect.any(Number));
        expect(['pending', 'removed', 'unresolved']).toContain(body.pins);
        if (body.state === 'complete') expect(body.pins).toBe('removed');
        calls.push({ id, action, body: { nodeId: body.nodeId, state: body.state } });
        return { sequence: body.sequence };
      }
      calls.push({ id, action, body });
      if (action === 'progress') return claimView(id, { state: body.state as ManagedReconstruction['state'], cancelRequested: cancelled.has(id) });
      if (action.startsWith('mask-review')) return reviewRoute(id, action, body);
      if (action === 'providers') return providerless.has(id) ? [] : [{ nodeId: providerA, encryptionPublicKey: 'key', privateOutputProtocol: PRIVATE_OUTPUT_PROTOCOL, spatialOutputProtocol: SPATIAL_OUTPUT_PROTOCOL }];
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
    releaseInput: vi.fn(async (): Promise<{ released: boolean } | undefined> => ({ released: true })),
    releaseUnusedInput: vi.fn(async (): Promise<{ released: boolean } | undefined> => ({ released: true })),
    releaseInputsOwnedBy: vi.fn(async (): Promise<{ released: boolean } | undefined> => ({ released: true })),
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
  attemptOverrides = new Map();
  providerless = new Set();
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
    // Between claims the sweep asks the backend, which answers closed: the set is removed and the cleanup reported.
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

  test('a parked attempt answered with a 404 that carries no typed code keeps its set, and reports nothing', async () => {
    // Only the backend's typed answers end a review. An untyped 404 (a route this backend does not serve, or a proxy in front of it)
    // is no answer, so the artist's decision stays reachable and the cleanup is not reported as complete.
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    api.getMaskReview.mockRejectedValueOnce(new KubusApiError('Cannot GET', 404, undefined));
    await bridge.sweep(nodeId);
    expect(api.getMaskReview).toHaveBeenCalledWith(A, nodeId);
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect(calls.some(call => call.action === 'cleanup')).toBe(false);
  });

  test.each<[string, unknown]>([
    ['an untyped 404 (a route this backend does not serve, or a proxy in front of it)', new KubusApiError('Cannot GET', 404, undefined)],
    ['a 500', new KubusApiError('busy', 500, { success: false })],
  ])('a decision read that answers %s is no answer: the pass throws, nothing is failed, released or reported, and the next pass applies the decision', async (_label, refusal) => {
    // Only the typed answers say anything about the review. The decision read is the one place a Node acts on a decided review,
    // so an answer that is not typed cannot end the attempt: the set stays, the decision is read again on the next pass.
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    review(A).state = 'decided';
    Object.assign(review(A), { decisions: DECISIONS, decisionsSha256: canonicalSha256(DECISIONS) });
    api.getMaskReview.mockRejectedValueOnce(refusal);
    claims.push(A);
    await expect(bridge.tick()).rejects.toBe(refusal);
    expect(failures).toEqual([]);
    expect(actionsFor(A)).not.toContain('cleanup');
    expect(actionsFor(A)).not.toContain('failure');
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect(await readRecord(A)).toMatchObject({ maskReview: { state: 'awaiting' } });
    expect(review(A).state).toBe('decided');
    claims.push(A);
    await bridge.tick();
    expect(review(A).state).toBe('applied');
    expect(actionsFor(A)).toContain('mask-review/applied');
    expect(failures).toEqual([]);
  });

  test('a decision read the backend answers with a typed not-found releases the set as an ended review: nothing is failed or applied, and the cleanup is reported', async () => {
    // The review's not-found ends the review once `ready` has been answered, and the decision read is a read of the same route
    // as the sweep's. The set is released as an expired review is. The backend holds no review to decide on any more, so nothing is failed.
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    review(A).state = 'decided';
    Object.assign(review(A), { decisions: DECISIONS, decisionsSha256: canonicalSha256(DECISIONS) });
    api.getMaskReview.mockRejectedValueOnce(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_MASK_REVIEW_NOT_FOUND' }));
    claims.push(A);
    await bridge.tick();
    expect(failures).toEqual([]);
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(await exists(path.join(root(A), 'stage-a'))).toBe(false);
    expect(actionsFor(A)).not.toContain('mask-review/applied');
    expect(actionsFor(A)).not.toContain('failure');
    expect(calls.at(-1)).toEqual({ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test.each<[string, unknown]>([
    ['closed', { state: 'closed' }],
    ['expired', { state: 'expired' }],
    ['the attempt-level not-found (this Node no longer holds the attempt)', new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_RECONSTRUCTION_NOT_FOUND' })],
  ])('a decision read that answers %s ends the review: the set is released, nothing is failed or applied, and the cleanup is reported', async (_label, answer) => {
    // These answers end the review on any read of the review route, and the decision read is one. The release is the one an
    // expired review gets on the sweep, so the attempt is not failed and nothing is applied for it.
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    review(A).state = 'decided';
    Object.assign(review(A), { decisions: DECISIONS, decisionsSha256: canonicalSha256(DECISIONS) });
    if (answer instanceof Error) api.getMaskReview.mockRejectedValueOnce(answer);
    else api.getMaskReview.mockResolvedValueOnce(answer as never);
    claims.push(A);
    await bridge.tick();
    expect(failures).toEqual([]);
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(await exists(path.join(root(A), 'stage-a'))).toBe(false);
    expect(actionsFor(A)).not.toContain('mask-review/applied');
    expect(actionsFor(A)).not.toContain('failure');
    expect(calls.at(-1)).toEqual({ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a decision read that answers closed for a cancel the artist has just asked for leaves the cancel to the next pass, which reports it once', async () => {
    // advance() carries a cancel out before anything else, so a release here would leave the attempt cancel-requested on the backend.
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    review(A).state = 'decided';
    Object.assign(review(A), { decisions: DECISIONS, decisionsSha256: canonicalSha256(DECISIONS) });
    // The artist cancels between the claim and the read: the backend answers closed, and the claim that follows carries the request.
    api.getMaskReview.mockImplementationOnce(async () => {
      cancelled.add(A);
      return { state: 'closed' } as never;
    });
    claims.push(A);
    await bridge.tick();
    expect(actionsFor(A)).not.toContain('cleanup');
    expect(actionsFor(A)).not.toContain('failure');
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    claims.push(A);
    await bridge.tick();
    expect(actionsFor(A).filter(action => action === 'cancelled')).toHaveLength(1);
    expect(calls.at(-1)).toEqual({ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } });
    expect(failures).toEqual([]);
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

  test('a run another attempt\'s record still names makes this attempt wait: nothing is stopped, reported or started, and the claim returns it later', async () => {
    const { prepare, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    await leaveRecord(B, { prepareJobId: 'b-orphan-run' });
    claims.push(A);
    await bridge.tick();
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(actionsFor(A)).toEqual([]);
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-orphan-run');
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    // B is served: its own record names the run, so its own pass stops that run before it starts its own.
    claims.push(B);
    await bridge.tick();
    expect(cancelPrepare).toHaveBeenCalledWith('b-orphan-run');
    expect(cancelPrepare.mock.invocationCallOrder[0]).toBeLessThan(prepare.mock.invocationCallOrder[0]!);
    expect(await readRecord(B)).not.toHaveProperty('prepareJobId');
    // A is served again, and collects now that no run is recorded.
    claims.push(A);
    await bridge.tick();
    expect(await readRecord(A)).toMatchObject({ maskReview: { state: 'awaiting' } });
    expect(failures).toEqual([]);
  });

  test('a run another attempt\'s record names is left running, whatever a stop would answer: this attempt starts nothing and asks for no stop', async () => {
    const { prepare, cancelPrepare, bridgeWith } = harness();
    await leaveRecord(B, { prepareJobId: 'b-unconfirmed' });
    cancelPrepare.mockRejectedValueOnce(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    claims.push(A);
    await expect(bridgeWith().tick()).resolves.toBeUndefined();
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-unconfirmed');
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(failures).toEqual([]);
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

describe('mask review: a Node that serves its attempts in turn waits for another attempt\'s run and never stops it', () => {
  /** A plain attempt that has run its prepare and holds its capture; it then waits for a provider, which none has. */
  async function captured(bridge: ManagedRequesterBridge, id: string): Promise<void> {
    providerless.add(id);
    claims.push(id);
    await bridge.tick();
    attemptOverrides.set(id, { state: 'waiting_for_node' });
    expect(await readRecord(id)).toHaveProperty('captureId');
  }

  /** Decides the review the test parked: the backend holds the decisions, and the attempt is unparked. */
  function decide(): void {
    review(A).state = 'decided';
    Object.assign(review(A), { decisions: DECISIONS, decisionsSha256: canonicalSha256(DECISIONS) });
  }

  test('a decided review is applied on its own turn while another attempt waits for a provider, and that attempt is not disturbed', async () => {
    const { prepare, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    await captured(bridge, B);
    const capture = (await readRecord(B)).captureId;
    decide();
    const mark = calls.length;
    const runs = prepare.mock.calls.length;
    // The claims alternate: B waits, A applies and then matches, and B waits again.
    claims.push(B, A, B);
    await bridge.tick();
    await bridge.tick();
    await bridge.tick();
    expect(review(A).state).toBe('applied');
    expect(actionsFor(A)).toEqual(expect.arrayContaining(['mask-review/applied', 'compute-job']));
    // One run for A's stage B, and none for B, which is not stopped, failed or cleaned up.
    expect(prepare.mock.calls.length - runs).toBe(1);
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(calls.slice(mark).filter(call => call.id === B).map(call => call.action)).toEqual(['providers', 'progress', 'providers', 'progress']);
    expect(await readRecord(B)).toMatchObject({ captureId: capture });
    expect(await exists(path.join(root(B), 'capture', 'dataset', 'prepared.json'))).toBe(true);
  });

  test('a decided review waits, with no report and no read, while another attempt\'s worker run is recorded, and applies once that run has ended', async () => {
    const { api, prepare, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    decide();
    // B's run is started and its answer is lost: the pass fails, and B's record still names the run.
    prepare.mockImplementationOnce(async () => { throw new Error('the worker connection was lost'); });
    claims.push(B);
    await expect(bridge.tick()).rejects.toThrow('the worker connection was lost');
    expect(await readRecord(B)).toHaveProperty('prepareJobId');
    const mark = calls.length;
    const runs = prepare.mock.calls.length;
    const reads = api.getMaskReview.mock.calls.length;
    // A is served while B's run is recorded: it makes no call at all, runs nothing and stops nothing.
    claims.push(A);
    await bridge.tick();
    expect(calls.slice(mark)).toEqual([]);
    expect(api.getMaskReview.mock.calls.length).toBe(reads);
    expect(prepare.mock.calls.length).toBe(runs);
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(review(A).state).toBe('decided');
    // B is served: its own pass stops its own run, and its new run ends.
    claims.push(B);
    await bridge.tick();
    expect(cancelPrepare).toHaveBeenCalledTimes(1);
    expect(await readRecord(B)).not.toHaveProperty('prepareJobId');
    expect(actionsFor(B)).toContain('compute-job');
    // A is served after B's run has ended: it applies.
    claims.push(A);
    await bridge.tick();
    expect(review(A).state).toBe('applied');
    expect(actionsFor(A)).toContain('mask-review/applied');
    expect(failures).toEqual([]);
  });

  test('three leased attempts are served in turn, and each pass reports for the one it serves and for no other', async () => {
    const { bridgeWith } = harness();
    const bridge = bridgeWith();
    for (const id of [B, C, D]) await captured(bridge, id);
    const order = [B, C, D, B, C, D];
    claims.push(...order);
    for (const id of order) {
      const before = calls.length;
      await bridge.tick();
      const served = calls.slice(before);
      expect(served.map(call => call.action)).toEqual(['providers', 'progress']);
      expect(new Set(served.map(call => call.id))).toEqual(new Set([id]));
    }
    expect(failures).toEqual([]);
  });

  test('a cancel requested for a decided review is carried out while another attempt\'s run is recorded, and that run is not stopped', async () => {
    const { prepare, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    decide();
    await leaveRecord(B, { prepareJobId: 'b-live-run' });
    cancelled.add(A);
    const runs = prepare.mock.calls.length;
    claims.push(A);
    await bridge.tick();
    expect(actionsFor(A)).toEqual(expect.arrayContaining(['cancelled', 'cleanup']));
    expect(actionsFor(A).filter(action => action === 'cancelled')).toHaveLength(1);
    expect(prepare.mock.calls.length).toBe(runs);
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-live-run');
    expect(await exists(path.join(root(A), 'review'))).toBe(false);
    expect(failures).toEqual([]);
  });

  test('the parked review is asked about at most every ten minutes while the Node serves another attempt on every pass', async () => {
    const { api, bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    await captured(bridge, B);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const askedBefore = api.getMaskReview.mock.calls.filter(call => call[0] === A).length;
    // One pass a minute for half an hour, each serving B, with the sweep before it running as often as it is due.
    for (let minute = 1; minute <= 30; minute += 1) {
      vi.setSystemTime(start + minute * 60_000);
      claims.push(B);
      await bridge.tick();
    }
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === A).length - askedBefore).toBe(3); // minutes 1, 11 and 21
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect(actionsFor(A)).not.toContain('cleanup');
    expect(failures).toEqual([]);
  });
});

describe('mask review: a failure for one attempt in a pass does not stop the attempts after it', () => {
  test('a sweep whose release fails for one attempt still sweeps the attempts after it', async () => {
    // A is parked and the backend has expired its review, so the sweep releases it; B is a finished attempt whose cleanup is pending, so the
    // sweep releases it too. The release of A throws. Whichever of the two the directory lists first, B must still be swept.
    const { bridgeWith } = harness();
    const bridge = bridgeWith();
    claims.push(A);
    await bridge.tick();
    review(A).state = 'expired';
    await leaveRecord(B, { requesterCleanup: 'failed' });
    await fs.mkdir(path.join(root(B), 'prepare-1'), { recursive: true });
    await fs.writeFile(path.join(root(B), 'prepare-1', 'work.bin'), 'work');
    type Sweeps = { sweepRelease: (nodeId: string, id: string, state: unknown) => Promise<void> };
    const owner = bridge as unknown as Sweeps;
    const release = owner.sweepRelease.bind(bridge);
    const spy = vi.spyOn(owner, 'sweepRelease').mockImplementation(async (nodeId, id, state) => {
      if (id === A) throw new Error('the set could not be removed');
      return release(nodeId, id, state);
    });
    await bridge.sweep(nodeId);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await exists(path.join(root(B), 'prepare-1'))).toBe(false);
    expect(await exists(path.join(root(A), 'review', 'review.json'))).toBe(true);
    expect((logger as unknown as { warn: { mock: { calls: unknown[][] } } }).warn.mock.calls).toContainEqual([
      expect.objectContaining({ code: 'managed_requester_sweep_attempt_failed', reconstructionId: A }), expect.any(String),
    ]);
  });

  test('an attestation that cannot be recorded for one attempt does not stop the scan of the attempts after it', async () => {
    const { bridgeWith } = harness();
    const bridge = bridgeWith();
    const awaiting = (jobId: string) => ({ jobId, providerNodeId: providerA, finalState: 'FAILED', status: 'awaiting', attempts: 0, since: new Date().toISOString() });
    await leaveRecord(A, { providerCleanups: { [C]: awaiting(C) } });
    await leaveRecord(B, { providerCleanups: { [D]: awaiting(D) } });
    type Attestations = { recordAttestation: (id: string, job: unknown) => Promise<void> };
    const owner = bridge as unknown as Attestations;
    const visited: string[] = [];
    vi.spyOn(owner, 'recordAttestation').mockImplementation(async id => {
      visited.push(id);
      if (id === A) throw new Error('the record could not be written');
    });
    await bridge.collectAttestations(nodeId);
    expect(visited.sort()).toEqual([A, B].sort());
    expect((logger as unknown as { warn: { mock: { calls: unknown[][] } } }).warn.mock.calls).toContainEqual([
      expect.objectContaining({ code: 'managed_requester_attestation_failed', reconstructionId: A }), expect.any(String),
    ]);
  });
});

describe('mask review: a recorded worker run whose attempt claim no longer returns', () => {
  /** Ticks once a minute from the start, with claim answering empty (nothing is handed out), and returns what the run owner was asked. */
  async function minutesIdle(bridge: ManagedRequesterBridge, start: number, minutes: number): Promise<void> {
    for (let minute = 1; minute <= minutes; minute += 1) {
      vi.setSystemTime(start + minute * 60_000);
      await bridge.tick();
    }
  }

  test('a run whose attempt claim has not returned for ten minutes is stopped and its attempt cleaned up once the backend says the attempt is no longer this Node\'s', async () => {
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(B, { prepareJobId: 'b-run-no-longer-handed-out', lastAdvancedAt: new Date(start).toISOString() });
    api.getMaskReview.mockRejectedValueOnce(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_RECONSTRUCTION_NOT_FOUND' }));
    await minutesIdle(bridge, start, 12);
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === B)).toHaveLength(1);
    expect(cancelPrepare).toHaveBeenCalledWith('b-run-no-longer-handed-out');
    expect(await readRecord(B)).not.toHaveProperty('prepareJobId');
    expect(calls.filter(call => call.id === B && call.action === 'cleanup')).toEqual([{ id: B, action: 'cleanup', body: { nodeId, state: 'complete' } }]);
    expect(failures).toEqual([]);
  });

  test('a plain attempt whose review is not found is not ended by that answer: its run is left running, and the backend is asked every ten minutes', async () => {
    // An attempt without a review has no set for the backend to report missing, so its review not-found is no end. Closed, expired and
    // the attempt-level not-found end a run whether or not the attempt has a review (the tests above and below say so).
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(B, { prepareJobId: 'b-run-still-listed', lastAdvancedAt: new Date(start).toISOString() });
    api.getMaskReview.mockRejectedValue(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_MASK_REVIEW_NOT_FOUND' }));
    await minutesIdle(bridge, start, 25);
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === B)).toHaveLength(2); // minutes 11 and 21
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-run-still-listed');
    expect(failures).toEqual([]);
  });

  test('nothing is asked while claim is not answering: the backend is not questioned about a run during an outage of the claim', async () => {
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(B, { prepareJobId: 'b-run-during-outage', lastAdvancedAt: new Date(start).toISOString() });
    await minutesIdle(bridge, start, 2);
    api.claimReconstruction.mockRejectedValue(new Error('the backend is unreachable'));
    for (let minute = 3; minute <= 30; minute += 1) {
      vi.setSystemTime(start + minute * 60_000);
      await bridge.tick().catch(() => undefined);
    }
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === B)).toHaveLength(0);
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-run-during-outage');
  });

  test('an attempt claim keeps returning is not asked about, even while its own run cannot be stopped', async () => {
    // The attempt is served on every pass, so it is never unserved for ten minutes. Its stop fails on each pass, so its run stays recorded.
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(B, { prepareJobId: 'b-run-that-cannot-be-stopped', lastAdvancedAt: new Date(start).toISOString() });
    cancelPrepare.mockRejectedValue(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    for (let minute = 1; minute <= 30; minute += 1) {
      vi.setSystemTime(start + minute * 60_000);
      claims.push(B);
      await bridge.tick().catch(() => undefined);
    }
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === B)).toHaveLength(0);
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-run-that-cannot-be-stopped');
    expect(failures).toEqual([]);
  });

  test('a run whose attempt is answered ended by a state refusal is not released by the run owner check: the run is kept and the backend asked again', async () => {
    // A state refusal is not an end of a review, so the run owner check does not end the run on it either.
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(B, { prepareJobId: 'b-run-state-refused', lastAdvancedAt: new Date(start).toISOString() });
    api.getMaskReview.mockRejectedValue(new KubusApiError('ended', 409, { success: false, code: 'SPATIAL_RECONSTRUCTION_STATE_INVALID' }));
    await minutesIdle(bridge, start, 12);
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === B)).toHaveLength(1);
    expect(cancelPrepare).not.toHaveBeenCalled();
    expect(await readRecord(B)).toHaveProperty('prepareJobId', 'b-run-state-refused');
  });

  test('a plain attempt whose run is recorded and whose backend answer is closed is stopped and cleaned up: closed ends an attempt with no review', async () => {
    // The backend closes an ended attempt whether or not it has a review row, so a plain attempt answers closed too, and that is an end.
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(B, { prepareJobId: 'b-run-of-a-closed-plain-attempt', lastAdvancedAt: new Date(start).toISOString() });
    api.getMaskReview.mockResolvedValueOnce({ state: 'closed' });
    await minutesIdle(bridge, start, 12);
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === B)).toHaveLength(1);
    expect(cancelPrepare).toHaveBeenCalledWith('b-run-of-a-closed-plain-attempt');
    expect(await readRecord(B)).not.toHaveProperty('prepareJobId');
    expect(calls.filter(call => call.id === B && call.action === 'cleanup')).toEqual([{ id: B, action: 'cleanup', body: { nodeId, state: 'complete' } }]);
    expect(failures).toEqual([]);
  });

  test('a plain attempt whose run is recorded and whose backend answer is expired is stopped and cleaned up: expired ends a run with or without a review', async () => {
    // The run owner check asks every attempt the same question, so an expired answer ends a plain run as it ends a reviewed one.
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(B, { prepareJobId: 'b-run-of-an-expired-plain-attempt', lastAdvancedAt: new Date(start).toISOString() });
    api.getMaskReview.mockResolvedValueOnce({ state: 'expired' });
    await minutesIdle(bridge, start, 12);
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === B)).toHaveLength(1);
    expect(cancelPrepare).toHaveBeenCalledWith('b-run-of-an-expired-plain-attempt');
    expect(await readRecord(B)).not.toHaveProperty('prepareJobId');
    expect(calls.filter(call => call.id === B && call.action === 'cleanup')).toEqual([{ id: B, action: 'cleanup', body: { nodeId, state: 'complete' } }]);
    expect(failures).toEqual([]);
  });

  test('a reviewed attempt whose run is recorded but whose review record was never written, answered closed, is stopped and cleaned up', async () => {
    // Stage A started its run and the process stopped before it wrote the review record: the run id is in the record, the review is not.
    // The backend answers closed for the ended attempt, and that ends the run here too, since the record holds no review for a not-found to be about.
    const { api, cancelPrepare, bridgeWith } = harness();
    const bridge = bridgeWith();
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await leaveRecord(A, { prepareJobId: 'a-run-before-the-record', lastAdvancedAt: new Date(start).toISOString() });
    expect(await readRecord(A)).not.toHaveProperty('maskReview');
    api.getMaskReview.mockResolvedValueOnce({ state: 'closed' });
    await minutesIdle(bridge, start, 12);
    expect(api.getMaskReview.mock.calls.filter(call => call[0] === A)).toHaveLength(1);
    expect(cancelPrepare).toHaveBeenCalledWith('a-run-before-the-record');
    expect(await readRecord(A)).not.toHaveProperty('prepareJobId');
    expect(calls.filter(call => call.id === A && call.action === 'cleanup')).toEqual([{ id: A, action: 'cleanup', body: { nodeId, state: 'complete' } }]);
    expect(failures).toEqual([]);
  });
});
