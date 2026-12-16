import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { KubusApiClient, KubusApiError, requesterPass } from '../src/backend/kubusApiClient.js';
import type { ManagedReconstruction, RemoteComputeJob } from '../src/backend/models.js';
import { ManagedRequesterBridge, workerPrepare, renamePrepared, type ManagedRequesterDeps, type PrepareOutcome, type ReviewPrepare } from '../src/compute/managedRequesterBridge.js';
import { ComputeIdentityService } from '../src/compute/computeIdentity.js';
import { backendReviewManifest, canonicalJson, canonicalSha256, applyDocument, expectedReviewUploads, manifestHasTooManyImages, manifestHasTooManyRegions, reviewFileRefusal, reviewSizeRefusal, validateReviewManifest } from '../src/compute/maskReview.js';
import { PrivatePayloadTransport } from '../src/compute/privatePayloadTransport.js';
import { PRIVATE_OUTPUT_PROTOCOL, SPATIAL_OUTPUT_PROTOCOL } from '../src/compute/privateOutputTransport.js';
import { LocalStore } from '../src/state/localStore.js';
import { WORKER_TYPED_ERROR_CODES, WORKER_UNNAMED_TYPED_ERROR_CODES } from '../src/spatial/workerClient.js';
import { syntheticCid } from './fixtures/contentIds.js';

/**
 * The reviewed prepare on the requester Node. The worker is a fake that writes what stage A and
 * stage B write (the set, the dataset, `prepared.json`) and reads `apply.json` the way the real stage B does; the backend is
 * a stateful fake of the mask-review routes, so every step's state rules are the ones the bridge relies on.
 */

const nodeId = '44444444-4444-4444-8444-444444444444';
const reconstructionId = '9b6f6f0e-2d3c-4b8a-9a52-6c1f3e0d7a11';
const providerA = '66666666-6666-4666-8666-666666666666';
const providerB = '77777777-7777-4777-8777-777777777777';
const jobId = '88888888-8888-4888-8888-888888888888';
const PHOTO_ID = '11111111-1111-4111-8111-111111111111';
const CLIP_ID = '22222222-2222-4222-8222-222222222222';
const photo = Buffer.from('a photo of the artwork, eleven bytes over a chunk');
const clip = Buffer.alloc(40, 9);
const sha = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
const providerKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const BINDING = 'c'.repeat(64);

/** What the manifest of the blurred-only fixture says: one blurred thumbnail is expected. */
const EXPECTED_UPLOADS = [
  { kind: 'thumb', name: 'photo_00000' },
];
const FIXTURE_FILES: Record<string, string> = {
  'review/thumb/photo_00000.jpg': 'thumb, blurred',
};
/** The review set's files as stage A writes them; `missingThumb` leaves out its blurred thumbnail. */
function reviewFiles(): Record<string, string> {
  const files = worker.missingThumb ? {} : FIXTURE_FILES;
  // A thumbnail one byte over the backend's 1 MiB image limit.
  return {
    ...files,
    ...(worker.oversizeThumb ? { 'review/thumb/photo_00000.jpg': 'x'.repeat(1024 * 1024 + 1) } : {}),
    ...(worker.unexpectedReviewFile ? { 'review/crop/photo_00000.0.jpg': 'legacy unblurred crop' } : {}),
  };
}
const manifestFixture = () => ({
  schema: 'kubus.mask-review-set/1', workerVersion: 'kubus-spatial-worker/16', artifactPolicy: 'blurred-only/1',
  artifacts: [{ kind: 'thumb', name: 'photo_00000', relative: 'thumb/photo_00000.jpg' }],
  groups: [{ names: ['photo_00000.jpg'], sameCamera: false }],
  images: [{ name: 'photo_00000', input: `photos/${PHOTO_ID}.jpg`, kind: 'photo', width: 1600, height: 1200, regions: [{ index: 0, kind: 'masked', box: [0.1, 0.2, 0.3, 0.4] }] }],
});
/** A manifest with one image of 65 regions, one more than the backend takes. */
const manyRegionsFixture = () => {
  const manifest = manifestFixture();
  manifest.images[0]!.regions = Array.from({ length: 65 }, (_, index) => ({ index, kind: 'masked', box: [0, 0, 0.5, 0.5] }));
  return manifest;
};
/** A manifest with 1,201 photos and no regions: one more image than the backend takes. */
const manyImagesFixture = () => {
  const manifest = manifestFixture();
  manifest.images = Array.from({ length: 1201 }, (_, index) => ({
    name: `photo_${String(index).padStart(5, '0')}`, input: `photos/IMG_${index}.jpg`, kind: 'photo', width: 1600, height: 1200, regions: [],
  }));
  manifest.artifacts = manifest.images.map(image => ({ kind: 'thumb', name: image.name, relative: `thumb/${image.name}.jpg` }));
  return manifest;
};
const decisionsFixture = () => ({ images: { photo_00000: { exclude: false, regions: { 0: 'show' } } } });

type ReviewState = 'collecting' | 'awaiting' | 'decided' | 'applied' | 'expired' | 'closed' | null;
interface Review { state: ReviewState; digest: string | null; manifest?: unknown; images: Map<string, Buffer>; decisions?: Record<string, unknown>; decisionsSha256?: string; summary?: unknown }

let dataRoot: string;
let sources: Map<string, Buffer>;
let calls: Array<{ action: string; body: Record<string, unknown> }>;
let review: Review;
let puts: Array<{ kind: string; name: string; bytes: Buffer }>;
let putCount: number;
let failPutAt: number | null;
let failNextApplied: boolean;
let providers: Array<{ nodeId: string; encryptionPublicKey: string; privateOutputProtocol: string | null; spatialOutputProtocol?: string | null }>;
let worker: { flaggedStageA: boolean; flaggedStageB: boolean; wrongRecordDigest: boolean; unsupported: boolean; invalidReviewSet: boolean; unverifiedStageA: boolean; missingThumb: boolean; unexpectedReviewFile: boolean; noPointCloud: boolean; manyRegions: boolean; manyImages: boolean; oversizeThumb: boolean; oversizeManifest: boolean; sharedRecord: boolean };
/** The literal files the worker and the Node share (tests/fixtures/mask-review), read the same way by both suites. */
const sharedFixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mask-review');
const sharedFixture = async <T>(name: string): Promise<T> => JSON.parse(await fs.readFile(path.join(sharedFixtures, name), 'utf8')) as T;
/** A refusal the backend gives every call to one review route (`action`), with its status and code, until the test clears it. */
let refuseRoute: { action: string; status: number; code: string } | null;
/** The progress stage at which the backend reports a cancel, or null for never. */
let cancelOnStage: string | null;
/**
 * Whether the artist has cancelled, as the backend holds it now. Every progress answer carries it, whatever stage the report names, so
 * a test can cancel between two reports (after the last lease renewal) and see the bridge ask for it.
 */
let cancelNow: boolean;
let runs: Array<{ review: ReviewPrepare; captureDirectory: string; outputDirectory: string; seen: string[]; apply?: Record<string, unknown> }>;
let failures: string[];
/** How many `ready` calls the backend refuses as incomplete, naming a blurred thumbnail it lacks, before it accepts them. */
let readyRefusals: number;
let readyMissing: { kind: string; name: string };
/** Whether the backend refuses the manifest as too large (422). */
let refuseManifest: boolean;
/** How many failure reports the backend refuses (422, as for a code its failure route does not take) before it accepts one. */
let refuseFailures: number;
/**
 * How many of the next image uploads find the set superseded: the backend then holds another set, which a PUT that names
 * this one refuses with 409 SPATIAL_MASK_REVIEW_SET_SUPERSEDED, and the images it held are gone until the manifest is posted again.
 */
let supersessions: number;

function attempt(overrides: Partial<ManagedReconstruction> = {}): ManagedReconstruction {
  return {
    id: reconstructionId, artworkId: '53b99c8b-8503-545c-8a13-55f60cfb8342', attempt: 1, state: 'preparing', stage: null,
    ownerRoute: { artworkId: '53b99c8b-8503-545c-8a13-55f60cfb8342', requesterNodeId: nodeId, providerNodeId: providerA },
    sourceRevision: 3, sourceDigest: 'd'.repeat(64), chunkSizeBytes: 16, cancelRequested: false, computeJobId: null,
    providerNodeId: null, candidateDraftId: null, leaseExpiresAt: null,
    files: [
      { id: PHOTO_ID, format: 'jpeg', sizeBytes: photo.length, sha256: sha(photo) },
      { id: CLIP_ID, format: 'mp4', sizeBytes: clip.length, sha256: sha(clip) },
    ],
    ...overrides,
  };
}

/** The attempt as the backend's claim view shows it: required, and the review's state at this moment. */
function reviewAttempt(overrides: Partial<ManagedReconstruction> = {}): ManagedReconstruction {
  return attempt({ maskReview: { required: true, state: review.state }, ...overrides });
}

function job(): RemoteComputeJob {
  return {
    id: jobId, providerNodeId: providerA, type: 'spatial.reconstruct', protocolVersion: 'kubus.compute/1', jobSpecVersion: 'kubus.spatial-job/1',
    requirements: {}, inputCid: 'bafyinput', inputBytes: 10, inputHash: 'a'.repeat(64), inputKeyEnvelope: {}, canonicalJobSpec: {}, jobSpecHash: 'b'.repeat(64),
    state: 'PROCESSING', createdAt: '', expiresAt: '', outputCids: [], verification: { providerSigningPublicKey: providerKey }, requesterReceipt: { payload: { binding: BINDING } },
  } as RemoteComputeJob;
}

function missingUploads(): Array<{ kind: string; name: string }> {
  return EXPECTED_UPLOADS.filter(item => !review.images.has(`${item.kind}/${item.name}`));
}

/** The backend's review routes, with the state rules the bridge depends on. */
function reviewRoute(action: string, body: Record<string, unknown>): unknown {
  if (refuseRoute && refuseRoute.action === action) throw new KubusApiError('refused', refuseRoute.status, { success: false, code: refuseRoute.code });
  if (action === 'mask-review') {
    if (refuseManifest) throw new KubusApiError('too many images', 422, { success: false, code: 'SPATIAL_MASK_REVIEW_TOO_MANY_IMAGES' });
    const digest = canonicalSha256(body.manifest);
    if (review.digest !== digest) {
      // A different digest in any state resets the review to collecting (and forgets the images and decisions).
      review = { state: 'collecting', digest, manifest: body.manifest, images: new Map() };
    }
    return { state: review.state, missing: missingUploads(), manifestSha256: review.digest };
  }
  if (action === 'mask-review/ready') {
    if (review.state === 'awaiting') return { state: 'awaiting' };
    if (readyRefusals > 0) {
      readyRefusals -= 1;
      throw new KubusApiError('incomplete', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_INCOMPLETE', missing: [readyMissing] });
    }
    const lacking = missingUploads();
    if (lacking.length) throw new KubusApiError('incomplete', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_INCOMPLETE', missing: lacking });
    review.state = 'awaiting';
    return { state: 'awaiting' };
  }
  if (action === 'mask-review/applied') {
    if (failNextApplied) { failNextApplied = false; throw new KubusApiError('boom', 500, { success: false }); }
    if (review.state === 'applied') return { state: 'applied' };
    if (review.state !== 'decided' || body.decisionsSha256 !== review.decisionsSha256) throw new KubusApiError('state', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_STATE' });
    review.state = 'applied';
    review.summary = body.summary;
    review.images.clear();
    return { state: 'applied' };
  }
  return undefined;
}

function decide(decisions: Record<string, unknown>, digest = canonicalSha256(decisions)): void {
  review.state = 'decided';
  review.decisions = decisions;
  review.decisionsSha256 = digest;
}

function makeHarness(extra: Partial<ManagedRequesterDeps> = {}, captureOverride?: ManagedRequesterDeps['captures']) {
  const api = {
    claimReconstruction: vi.fn(async () => null as ManagedReconstruction | null),
    reconstructionRetention: vi.fn(async () => ({ purge: [] as string[] })),
    ackReconstructionRetention: vi.fn(async (_nodeId: string, ids: string[], _pending?: string[], _failed?: string[], reports: { id: string; sequence: number }[] = []) => ({ acknowledged: ids.length, sequences: Object.fromEntries(reports.map(item => [item.id, item.sequence])) })),
    readReconstructionChunk: vi.fn(async (_id: string, fileId: string, offset: number) => sources.get(fileId)!.subarray(offset, offset + 16)),
    getReconstructionComputeJob: vi.fn(async () => job()),
    appendReconstructionCandidate: vi.fn(async () => { throw new Error('not used'); }),
    getMaskReview: vi.fn(async () => ({
      state: review.state ?? 'none', manifestSha256: review.digest ?? undefined,
      ...(review.state === 'decided' || review.state === 'applied' ? { decisions: review.decisions, decisionsSha256: review.decisionsSha256 } : {}),
    })),
    putMaskReviewImage: vi.fn(async (_id: string, kind: string, name: string, bytes: Buffer, _nodeId: string, reviewSet: string) => {
      putCount += 1;
      if (failPutAt === putCount) { failPutAt = null; throw new Error('connection reset'); }
      if (supersessions > 0) {
        // Another set takes the review's place: the images of this one are gone, and the set named here is no longer held.
        supersessions -= 1;
        review = { state: 'collecting', digest: 'f'.repeat(64), manifest: undefined, images: new Map() };
      }
      if (reviewSet !== review.digest) throw new KubusApiError('superseded', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_SET_SUPERSEDED' });
      if (review.state !== 'collecting') throw new KubusApiError('state', 409, { success: false, code: 'SPATIAL_MASK_REVIEW_NOT_COLLECTING' });
      puts.push({ kind, name, bytes: Buffer.from(bytes) });
      review.images.set(`${kind}/${name}`, Buffer.from(bytes));
      return { state: 'collecting' };
    }),
    reconstructionCall: vi.fn(async (id: string, action: string, body: Record<string, unknown>) => {
      // Keep the action trace focused on state. The API spy retains the complete report for replay assertions.
      if (action === 'cleanup') {
        expect(body.sequence).toEqual(expect.any(Number));
        expect(['pending', 'removed', 'unresolved']).toContain(body.pins);
        if (body.state === 'complete') expect(body.pins).toBe('removed');
        calls.push({ action, body: { nodeId: body.nodeId, state: body.state } });
        return { sequence: body.sequence };
      }
      calls.push({ action, body });
      if (action === 'progress') return reviewAttempt({ state: body.state as ManagedReconstruction['state'], cancelRequested: cancelNow || (cancelOnStage !== null && body.stage === cancelOnStage) });
      const reviewed = reviewRoute(action, body);
      if (reviewed !== undefined) return reviewed;
      if (action === 'providers') return providers.filter(item => !((body.excludeNodeIds as string[] | undefined) ?? []).includes(item.nodeId));
      if (action === 'compute-job') return { computeJobId: jobId };
      if (action === 'failure') {
        if (refuseFailures > 0) { refuseFailures -= 1; throw new KubusApiError('failure code refused', 422, { success: false, code: 'SPATIAL_RECONSTRUCTION_FAILURE_CODE' }); }
        failures.push(String(body.code));
        return {};
      }
      return {};
    }),
  };
  const captures = captureOverride ?? { registerRemote: vi.fn(async (record: unknown) => record), removeRemote: vi.fn(async () => undefined) };
  const transport = { encryptCapture: vi.fn(async () => ({ inputCid: 'bafyinput1', inputBytes: 11, inputHash: 'e'.repeat(64), inputKeyEnvelope: {}, jobSpec: { fileCount: 2 } })) };
  const remote = {
    stagePrivateOutput: vi.fn(), signedAcknowledgement: vi.fn(),
    releaseInput: vi.fn(async (): Promise<{ released: boolean } | undefined> => ({ released: true })),
    releaseUnusedInput: vi.fn(async (): Promise<{ released: boolean } | undefined> => ({ released: true })),
    releaseInputsOwnedBy: vi.fn(async (): Promise<{ released: boolean } | undefined> => ({ released: true })),
  };
  const prepare = vi.fn(async (input: { captureDirectory: string; outputDirectory: string; review: ReviewPrepare }): Promise<PrepareOutcome> => runWorker(input));
  const cancelPrepare = vi.fn(async () => undefined);
  const bridge = new ManagedRequesterBridge({ api: api as never, nodeId: () => nodeId, dataRoot, prepare, cancelPrepare, captures: captures as never, transport: transport as never, remote: remote as never, logger, ...extra });
  return { bridge, api, captures, transport, remote, prepare, cancelPrepare };
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), content);
  }
}

async function listTree(root: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true }).catch(() => [])) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await listTree(root, relative));
    else out.push(relative);
  }
  return out.sort();
}

const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const PRIVATE_MODES_NOT_KEPT = 'managed_requester_private_modes_not_kept';
const privateModeWarnings = () => (logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn;

/** `prepared.json` as the worker writes it; `pointCloud` is the worker's own record of whether it wrote `sparse_pc.ply`. */
function prepared(flagged: boolean, maskReview?: Record<string, unknown>, pointCloud = true): string {
  const look = (images: number) => ({ images, weakExcluded: 0, largeBelowCertain: images, items: images ? [{ image: 0, largeBelowCertain: 1, file: 'dataset/images/photo_00000.jpg' }] : [] });
  const clean = { images: 0, weakExcluded: 0, largeBelowCertain: 0, items: [] };
  return JSON.stringify({
    schema: 'kubus.prepared-dataset/1', sfm: { registeredViews: 30, submittedViews: 34, sparsePointsInitialisation: pointCloud },
    faceMasking: { photos: { ran: true, needsLook: flagged ? look(1) : clean }, video: { ran: true, needsLook: clean } }, ...(maskReview ? { maskReview } : {}),
  });
}

/** The worker: stage A (`collect`) and stage B (`reviewed_set`), with the failures the tests ask for. */
async function runWorker(input: { captureDirectory: string; outputDirectory: string; review: ReviewPrepare }): Promise<PrepareOutcome> {
  const run: (typeof runs)[number] = { review: input.review, captureDirectory: input.captureDirectory, outputDirectory: input.outputDirectory, seen: [] };
  runs.push(run);
  const dataset = path.join(input.outputDirectory, 'dataset');
  if (worker.unsupported) return { ok: false, code: 'mask_review_unsupported', inputs: [], details: {} };
  if (input.review.kind === 'collect') {
    // An unverifiable record is one the face gate cannot read the masking result from (no `faceMasking`).
    await writeTree(dataset, {
      'images/photo_00000.jpg': 'masked copy', 'transforms.json': '{"frames":[]}',
      ...(worker.noPointCloud ? {} : { 'sparse_pc.ply': 'ply' }),
      'prepared.json': worker.unverifiedStageA ? '{"schema":"kubus.prepared-dataset/1"}' : prepared(worker.flaggedStageA, undefined, !worker.noPointCloud),
    });
    const manifest = worker.manyRegions ? manyRegionsFixture() : worker.manyImages ? manyImagesFixture() : manifestFixture();
    if (worker.oversizeManifest) {
      const first = manifest.images[0]!;
      manifest.images = Array.from({ length: 600 }, (_, i) => ({ ...first, name: 'photo_' + String(i).padStart(5, '0'),
        regions: Array.from({ length: 64 }, (_, index) => ({ ...first.regions[0]!, index })) }));
      manifest.artifacts = manifest.images.map(({ name }) => ({ kind: 'thumb', name, relative: 'thumb/' + name + '.jpg' }));
    }
    await writeTree(input.outputDirectory, { 'review/review.json': worker.invalidReviewSet ? '{"schema":"nope"}' : JSON.stringify(manifest), ...reviewFiles() });
    return { ok: true, datasetDirectory: dataset, inputs: [], sfm: { registeredViews: 30, submittedViews: 34 } };
  }
  run.seen = await listTree(input.captureDirectory);
  const apply = JSON.parse(await fs.readFile(path.join(input.captureDirectory, 'apply.json'), 'utf8')) as Record<string, unknown>;
  run.apply = apply;
  const record = worker.sharedRecord
    ? await sharedFixture<Record<string, unknown>>('maskreview-record.json')
    : { schema: 'kubus.mask-review/1', decisionsSha256: worker.wrongRecordDigest ? 'f'.repeat(64) : apply.decisionsSha256, reviewedImages: 1, shownRegions: 1, addedMasks: 0, excludedImages: 0 };
  await writeTree(dataset, { 'images/photo_00000.jpg': 'final copy', 'transforms.json': '{"frames":[]}', 'sparse_pc.ply': 'ply', 'prepared.json': prepared(worker.flaggedStageB, record) });
  return { ok: true, datasetDirectory: dataset, inputs: [], sfm: { registeredViews: 30, submittedViews: 34 } };
}

const root = () => path.join(dataRoot, 'private', 'reconstructions', reconstructionId);
const readRecord = async () => JSON.parse(await fs.readFile(path.join(root(), 'state.json'), 'utf8')) as Record<string, unknown>;
/** Adds to the attempt's local record, as an earlier process that stopped in the middle of a run would have left it. */
async function leaveRecord(patch: Record<string, unknown>): Promise<void> {
  const current = await readRecord().catch(() => ({ excludedProviders: [] }) as Record<string, unknown>);
  await fs.mkdir(root(), { recursive: true });
  await fs.writeFile(path.join(root(), 'state.json'), JSON.stringify({ ...current, ...patch }));
}
const actions = () => calls.map(call => call.action);

/** Waits until the bridge has reported `stage` to the backend, so a test can act while that run is in progress. */
async function untilProgressed(stage: string): Promise<void> {
  for (let tries = 0; tries < 5000; tries += 1) {
    if (calls.some(call => call.action === 'progress' && call.body.stage === stage)) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw new Error(`no progress report for ${stage}`);
}

/** Waits until a lease renewal has written the attempt's heartbeat at `atLeast` or later. Gives up after a while, so the test reports what it sees. */
async function untilHeartbeatAt(atLeast: number): Promise<void> {
  for (let tries = 0; tries < 300; tries += 1) {
    const written = await fs.readFile(path.join(root(), 'heartbeat'), 'utf8').then(text => Date.parse(text), () => NaN);
    if (written >= atLeast) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

/**
 * Stage A runs, the set is uploaded, and `ready` is refused with a server error: the set is held here and the review is NOT parked.
 * The sweep's window rules then apply to it, as they did before parking existed. Used by the tests of an unparked hold.
 */
async function holdUnparked(bridge: ManagedRequesterBridge): Promise<void> {
  refuseRoute = { action: 'mask-review/ready', status: 500, code: 'SPATIAL_MASK_REVIEW_BUSY' };
  await expect(bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('refused');
  refuseRoute = null;
}

beforeEach(async () => {
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-mask-review-'));
  sources = new Map([[PHOTO_ID, photo], [CLIP_ID, clip]]);
  calls = [];
  puts = [];
  putCount = 0;
  failPutAt = null;
  failNextApplied = false;
  failures = [];
  readyRefusals = 0;
  readyMissing = { kind: 'thumb', name: 'photo_00000' };
  refuseManifest = false;
  refuseFailures = 0;
  supersessions = 0;
  review = { state: null, digest: null, images: new Map() };
  providers = [{ nodeId: providerA, encryptionPublicKey: 'key', privateOutputProtocol: PRIVATE_OUTPUT_PROTOCOL, spatialOutputProtocol: SPATIAL_OUTPUT_PROTOCOL }];
  worker = { flaggedStageA: false, flaggedStageB: false, wrongRecordDigest: false, unsupported: false, invalidReviewSet: false, unverifiedStageA: false, missingThumb: false, unexpectedReviewFile: false, noPointCloud: false, manyRegions: false, manyImages: false, oversizeThumb: false, oversizeManifest: false, sharedRecord: false };
  refuseRoute = null;
  cancelOnStage = null;
  cancelNow = false;
  runs = [];
});

afterEach(async () => { await fs.rm(dataRoot, { recursive: true, force: true }); });

describe('mask review: the reviewed prepare on the requester bridge', () => {
  test('stage A keeps the set, the backend gets it, the artist decides, stage B makes the only capture, and then it is matched', async () => {
    const { bridge, api, prepare } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    // Stage A ran once, and the review is with the backend, waiting for a decision.
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }]);
    expect(review.state).toBe('awaiting');
    expect(actions()).toEqual(expect.arrayContaining(['mask-review', 'mask-review/ready']));
    // Only the blurred thumbnail is sent, and nothing is kept as a capture yet.
    expect(puts.map(put => `${put.kind}/${put.name}`).sort()).toEqual(EXPECTED_UPLOADS.map(item => `${item.kind}/${item.name}`).sort());
    expect(puts.every(put => put.kind === 'thumb')).toBe(true);
    const sent = calls.find(call => call.action === 'mask-review')!.body;
    expect(sent).toEqual({ nodeId, manifest: backendReviewManifest(validateReviewManifest(manifestFixture())) });
    expect(sent.manifest).not.toHaveProperty('groups');
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
    expect(api.getMaskReview).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(1);

    // The artist decides; the next pass applies the decisions and matches the result.
    decide(decisionsFixture());
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'apply' }]);
    expect(runs[1]!.apply).toEqual(applyDocument(canonicalSha256(decisionsFixture()), decisionsFixture().images));
    // Stage B saw stage A's blurred dataset, the blurred thumbnail and the apply file.
    expect(runs[1]!.seen).toEqual(expect.arrayContaining(['apply.json', 'dataset/prepared.json', 'review/review.json', 'review/thumb/photo_00000.jpg']));
    expect(runs[1]!.seen.some(file => /(?:^|\/)(?:original|crop|thumb-original)(?:\/|$)/.test(file))).toBe(false);
    // The backend hears that the decisions are applied before the attempt is matched to a provider.
    expect(actions().indexOf('mask-review/applied')).toBeGreaterThan(-1);
    expect(actions().indexOf('mask-review/applied')).toBeLessThan(actions().indexOf('compute-job'));
    expect(calls.find(call => call.action === 'mask-review/applied')!.body).toMatchObject({ nodeId, decisionsSha256: canonicalSha256(decisionsFixture()), summary: { schema: 'kubus.mask-review/1', shownRegions: 1 } });
    // Only the masked dataset is the capture; the review set, stage A and stage B are gone.
    expect(await listTree(path.join(root(), 'capture'))).toEqual(expect.arrayContaining(['capture.json', 'dataset/prepared.json', 'dataset/images/photo_00000.jpg']));
    expect((await listTree(path.join(root(), 'capture'))).some(file => file.includes('original') || file.startsWith('review'))).toBe(false);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-b'))).toBe(false);
    expect(review.state).toBe('applied');
    expect(review.summary).toMatchObject({ shownRegions: 1 });
    expect(await fs.readFile(path.join(root(), 'capture', 'dataset', 'images', 'photo_00000.jpg'), 'utf8')).toBe('final copy');
  });

  test('stage B is handed the shared apply document, and the summary the Node sends is the shared record', async () => {
    // The decisions digest and the apply document are the ones tests/fixtures/mask-review/apply.json pins, which the worker's
    // shared test reads too: the Node must hash the decisions it received the way the worker's fixture does, and write an
    // apply.json the worker's reader accepts. The worker's record is the shared record, and the Node sends it as the summary.
    const shared = await sharedFixture<{ decisionsSha256: string; images: Record<string, unknown>; schema: string }>('apply.json');
    worker.sharedRecord = true;
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide({ images: shared.images }, shared.decisionsSha256);
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs.at(-1)!.apply).toEqual(shared);
    expect(review.state).toBe('applied');
    expect(review.summary).toEqual(await sharedFixture('maskreview-record.json'));
    expect(failures).toEqual([]);
  });

  test('only the applied reviewed capture is encrypted to its provider, and the provider decrypts no original bytes', async () => {
    const records = new Map<string, { directory: string }>();
    const captures = {
      get: vi.fn((id: string) => records.get(id)),
      registerRemote: vi.fn(async (record: { id: string; directory: string }) => { records.set(record.id, record); return record; }),
      removeRemote: vi.fn(async (id: string) => { records.delete(id); }),
    };
    const requesterStore = new LocalStore(path.join(dataRoot, 'requester-store.json'));
    const providerStore = new LocalStore(path.join(dataRoot, 'provider-store.json'));
    const wrongProviderStore = new LocalStore(path.join(dataRoot, 'wrong-provider-store.json'));
    await Promise.all([requesterStore.load(), providerStore.load(), wrongProviderStore.load()]);
    const requesterIdentity = new ComputeIdentityService(requesterStore);
    const providerIdentity = new ComputeIdentityService(providerStore);
    const wrongProviderIdentity = new ComputeIdentityService(wrongProviderStore);
    const providerPublicKey = (await providerIdentity.publicIdentity()).encryptionPublicKey;
    const inputCid = syntheticCid('reviewed-private-input');
    let encrypted = Buffer.alloc(0);
    const kubo = {
      pinLs: vi.fn(async () => ({ Keys: {} })),
      pinAdd: vi.fn(async () => undefined),
      addBytes: vi.fn(async (bytes: Uint8Array) => { encrypted = Buffer.from(bytes); return { Hash: inputCid }; }),
    };
    const requesterTransport = new PrivatePayloadTransport({ captures: captures as never, kubo: kubo as never, store: requesterStore, identity: requesterIdentity, dataRoot, maxInputBytes: 1024 * 1024 });
    const encryptCapture = vi.spyOn(requesterTransport, 'encryptCapture');
    const providerTransport = new PrivatePayloadTransport({ captures: captures as never, kubo: kubo as never, store: providerStore, identity: providerIdentity, dataRoot, maxInputBytes: 1024 * 1024 });
    const wrongProviderTransport = new PrivatePayloadTransport({ captures: captures as never, kubo: kubo as never, store: wrongProviderStore, identity: wrongProviderIdentity, dataRoot, maxInputBytes: 1024 * 1024 });
    providers = [{ nodeId: providerA, encryptionPublicKey: providerPublicKey, privateOutputProtocol: PRIVATE_OUTPUT_PROTOCOL, spatialOutputProtocol: SPATIAL_OUTPUT_PROTOCOL }];
    const { bridge } = makeHarness({ transport: requesterTransport }, captures as never);

    await bridge.advance(nodeId, reviewAttempt());
    expect(review.state).toBe('awaiting');
    expect(captures.registerRemote).not.toHaveBeenCalled();
    expect(records.size).toBe(0);
    expect(encryptCapture).not.toHaveBeenCalled();
    expect(kubo.addBytes).not.toHaveBeenCalled();
    expect(actions()).not.toContain('compute-job');

    decide(decisionsFixture());
    await bridge.advance(nodeId, reviewAttempt());
    expect(review.state).toBe('applied');
    expect(encryptCapture).toHaveBeenCalledTimes(1);
    expect(encryptCapture.mock.calls[0]?.[1]).toBe(providerA);
    expect(actions()).toContain('mask-review/applied');
    expect(actions()).toContain('compute-job');
    expect(actions().indexOf('mask-review/applied')).toBeLessThan(actions().indexOf('compute-job'));
    expect(kubo.addBytes).toHaveBeenCalledTimes(1);

    const prepared = await encryptCapture.mock.results[0]!.value;
    const wrongOutput = path.join(dataRoot, 'wrong-provider-output');
    await expect(wrongProviderTransport.decryptToDirectory(encrypted, prepared.inputKeyEnvelope, wrongOutput, prepared.inputHash, { nodeId: providerB, inputCid }))
      .rejects.toMatchObject({ code: 'encrypted_payload_context_mismatch' });
    await expect(wrongProviderTransport.decryptToDirectory(encrypted, prepared.inputKeyEnvelope, wrongOutput, prepared.inputHash, { nodeId: providerA, inputCid }))
      .rejects.toThrow();
    await expect(fs.stat(wrongOutput)).rejects.toMatchObject({ code: 'ENOENT' });

    const providerOutput = path.join(dataRoot, 'provider-output');
    await providerTransport.decryptToDirectory(encrypted, prepared.inputKeyEnvelope, providerOutput, prepared.inputHash, { nodeId: providerA, inputCid });
    const received = await fs.readFile(path.join(providerOutput, 'dataset', 'images', 'photo_00000.jpg'));
    expect(received.toString()).toBe('final copy');
    // A prepared image alone cannot rule out a second, unreviewed file.
    // Check the entire decrypted delivery against both synthetic originals.
    const delivered = await listTree(providerOutput);
    expect(delivered).toContain('dataset/images/photo_00000.jpg');
    for (const file of delivered) {
      const bytes = await fs.readFile(path.join(providerOutput, file));
      for (const source of [photo, clip]) expect(bytes.includes(source), file).toBe(false);
    }
  });

  test('a restart after stage A resumes at the upload, without running stage A again', async () => {
    const first = makeHarness();
    failPutAt = 1;
    await expect(first.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('connection reset');
    expect(runs).toHaveLength(1);
    // The only blurred thumbnail upload failed: the backend has none, and the attempt is still `collected` here.
    expect(review.images.size).toBe(0);
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(runs).toHaveLength(1);
    expect(review.state).toBe('awaiting');
    // Each image is stored once: the one sent before the failure is not sent again.
    expect(review.images.size).toBe(EXPECTED_UPLOADS.length);
    expect(puts).toHaveLength(EXPECTED_UPLOADS.length);
  });

  test('a restart after the decision is applied but before the backend is told resumes the acknowledgement, without re-running stage B', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    failNextApplied = true;
    await expect(first.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('boom');
    // The capture exists and the decisions are recorded locally; the backend still says decided.
    expect(await exists(path.join(root(), 'capture', 'dataset', 'prepared.json'))).toBe(true);
    expect(review.state).toBe('decided');
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'apply' }]);
    expect(review.state).toBe('applied');
    expect(actions()).toEqual(expect.arrayContaining(['compute-job']));
    expect(await exists(path.join(root(), 'review'))).toBe(false);
  });

  test('a review set whose stage A dataset was lost is made again before anything is compared with the backend', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await fs.rm(path.join(root(), 'stage-a'), { recursive: true, force: true });
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'collect' }]);
    expect(await exists(path.join(root(), 'stage-a', 'dataset', 'prepared.json'))).toBe(true);
    // The same manifest again: the backend answers with the review it holds, and nothing is uploaded a second time.
    expect(review.state).toBe('awaiting');
    expect(puts).toHaveLength(EXPECTED_UPLOADS.length);
  });

  test('once ready answers awaiting the attempt is parked: nothing renews its lease or reports a stage while the artist decides', async () => {
    // The Node records the answer and moves on. No lease renewal is sent for a waiting attempt, and
    // no stage A or B run starts; the sweep between claims asks the backend, and only that (the next test).
    const { bridge, prepare, api } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    const before = calls.length;
    await bridge.sweep(nodeId);
    await bridge.sweep(nodeId);
    expect(calls.length).toBe(before);
    expect(calls.some(call => call.action === 'progress' && call.body.stage === 'awaiting_mask_review')).toBe(false);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(api.getMaskReview).toHaveBeenCalledTimes(1);
  });

  test('a parked review is asked about at most every ten minutes, and the sweeps in between ask nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { bridge, api } = makeHarness();
      await bridge.advance(nodeId, reviewAttempt());
      await bridge.sweep(nodeId);
      expect(api.getMaskReview).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 9 * 60_000);
      await bridge.sweep(nodeId);
      expect(api.getMaskReview).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60_000);
      await bridge.sweep(nodeId);
      expect(api.getMaskReview).toHaveBeenCalledTimes(2);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a lease renewal still in flight is finished before its step returns, and ready is never sent beside one', async () => {
    // A renewal reports the stage of the step that runs it. One the backend takes after `ready` would put the collecting stage back over
    // the awaiting one, so no renewal is in flight when `ready` is sent, and none outlives the pass. The renewals here are slow (40 ms) and
    // the reports around them are slower than the lease timer (10 ms), so a renewal started by the timer while a step is still running is
    // in flight when the next call starts. Without the wait, the check at `ready` and the check at the end both see one.
    const { bridge, api } = makeHarness({ leaseRenewMs: 1 });
    const answer = api.reconstructionCall.getMockImplementation()!;
    let inFlight = 0;
    const inFlightAtReady: number[] = [];
    api.reconstructionCall.mockImplementation(async (id: string, action: string, body: Record<string, unknown>) => {
      if (action === 'mask-review/ready') inFlightAtReady.push(inFlight);
      if (action !== 'progress') return answer(id, action, body);
      if (typeof body.stage !== 'string') {
        await new Promise(resolve => setTimeout(resolve, 10));
        return answer(id, action, body);
      }
      inFlight += 1;
      try {
        await new Promise(resolve => setTimeout(resolve, 40));
        return await answer(id, action, body);
      } finally {
        inFlight -= 1;
      }
    });
    await bridge.advance(nodeId, reviewAttempt());
    expect(review.state).toBe('awaiting');
    expect(inFlightAtReady).toEqual([0]);
    expect(inFlight).toBe(0);
  });

  test('a restart in the gap after ready is answered, before awaiting is recorded, finds the review parked with the backend: the sweep records it and keeps the set', async () => {
    // The record says `uploaded` although the backend has parked the review (the answer to `ready` was not recorded here). Its attempt is
    // parked, so the two-hour window does not release the set; the backend's answer, for the set this Node uploaded, is what counts.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      expect(review.state).toBe('awaiting');
      const recorded = await readRecord();
      await leaveRecord({ maskReview: { ...(recorded.maskReview as Record<string, unknown>), state: 'uploaded' } });
      const second = makeHarness();
      vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect((await readRecord()).maskReview).toMatchObject({ state: 'awaiting' });
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
      // Parked, so the set is kept for as long as the backend holds the review, and asked about at most every ten minutes.
      vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a review the backend holds for another set is not taken as the parked review of this record: the two-hour window applies', async () => {
    // The digest the backend names for its set must be the one this Node was given for its upload. Another set awaiting
    // is not this attempt's parked review, so the record stays uploaded and the ordinary window releases what it holds.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      const recorded = await readRecord();
      await leaveRecord({ maskReview: { ...(recorded.maskReview as Record<string, unknown>), state: 'uploaded' } });
      const second = makeHarness();
      second.api.getMaskReview.mockResolvedValueOnce({ state: 'awaiting', manifestSha256: 'f'.repeat(64) });
      vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a cancel while awaiting removes the review set and the stage directories, and the cleanup is reported complete', async () => {
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    expect(runs).toHaveLength(1);
  });

  test('decisions whose digest does not match what arrived are never applied, nothing is sent, and the attempt fails with its review files removed', async () => {
    const { bridge, transport } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture(), 'a'.repeat(64));
    // A mismatch is terminal: a retry would read the same decisions. The attempt is reported as failed rather than thrown
    // on every pass, and its blurred review set is released with the attempt.
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs).toHaveLength(1);
    expect(failures).toEqual(['mask_review_failed']);
    expect(actions()).not.toContain('mask-review/applied');
    expect(actions()).not.toContain('compute-job');
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('decisions the backend reads back for another review set are never applied, even when their own digest holds, and the attempt fails with its review files removed', async () => {
    // The decisions are valid for their own digest, but the decided view names a set other than the one this Node posted (the backend
    // holds another set, so the regions the decisions describe are not the regions held here). Nothing is applied for it.
    const { bridge, api, transport } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    api.getMaskReview.mockResolvedValueOnce({
      state: 'decided', manifestSha256: 'e'.repeat(64), decisions: decisionsFixture(), decisionsSha256: canonicalSha256(decisionsFixture()),
    });
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs).toHaveLength(1);
    expect(failures).toEqual(['mask_review_failed']);
    expect(actions()).not.toContain('mask-review/applied');
    expect(actions()).not.toContain('compute-job');
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a decided view that names no set digest is refused the same way: nothing is applied, and the attempt fails closed', async () => {
    const { bridge, api } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    api.getMaskReview.mockResolvedValueOnce({ state: 'decided', manifestSha256: undefined, decisions: decisionsFixture(), decisionsSha256: canonicalSha256(decisionsFixture()) });
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs).toHaveLength(1);
    expect(failures).toEqual(['mask_review_failed']);
    expect(actions()).not.toContain('mask-review/applied');
  });

  test('a capture kept without a review is never sent: a waiting attempt fails before any provider is asked', async () => {
    await leaveRecord({ captureId: 'legacy' });
    await fs.mkdir(path.join(root(), 'capture'), { recursive: true });
    calls.length = 0;
    const { bridge, transport } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt({ state: 'waiting_for_node' }));
    expect(failures).toEqual(['mask_review_failed']);
    expect(actions()).not.toContain('providers');
    expect(actions()).not.toContain('compute-job');
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a capture kept without a review fails a preparing attempt too, before anything is matched', async () => {
    await leaveRecord({ captureId: 'legacy' });
    calls.length = 0;
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_failed']);
    expect(actions()).not.toContain('providers');
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
  });

  test('a late successful manifest response cannot change a successor journal', async () => {
    const { bridge, api } = makeHarness();
    const answer = api.reconstructionCall.getMockImplementation()!;
    const digest = 'b'.repeat(64);
    api.reconstructionCall.mockImplementation(async (id, action, body) => {
      const result = await answer(id, action, body);
      if (action === 'mask-review') {
        const old = await readRecord();
        await fs.writeFile(path.join(root(), 'state.json'), JSON.stringify({ ...old, claimGeneration: 2,
          maskReview: { ...old.maskReview as object, backendManifestSha256: digest } }));
      }
      return result;
    });
    await bridge.advance(nodeId, reviewAttempt({ claimGeneration: 1 }));
    expect(await readRecord()).toMatchObject({ claimGeneration: 2, maskReview: { backendManifestSha256: digest } });
    expect(api.putMaskReviewImage).not.toHaveBeenCalled();
  });

  test('a refused renewal aborts an in-flight download before a late chunk can be written', async () => {
    const { bridge, api, prepare } = makeHarness({ leaseRenewMs: 2 });
    const answer = api.reconstructionCall.getMockImplementation()!;
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    api.readReconstructionChunk.mockImplementationOnce(async () => { await delayed; return photo.subarray(0, 16); });
    api.reconstructionCall.mockImplementation(async (id, action, body) => {
      if (action === 'progress' && api.readReconstructionChunk.mock.calls.length) throw new KubusApiError('closed', 403, {});
      return answer(id, action, body);
    });
    try { await bridge.advance(nodeId, reviewAttempt({ claimGeneration: 1 })); }
    finally { release(); }
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(await fs.readdir(path.join(root(), 'set', 'photos'))).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  });

  test('refused renewal stops the active worker and drops its late answer', async () => {
    const { bridge, api, prepare, cancelPrepare } = makeHarness({ leaseRenewMs: 2 });
    const answer = api.reconstructionCall.getMockImplementation()!;
    let running = false;
    api.reconstructionCall.mockImplementation(async (id, action, body) => {
      if (action === 'progress' && running) throw new KubusApiError('stale', 409, { code: 'SPATIAL_CLAIM_SUPERSEDED' });
      return answer(id, action, body);
    });
    prepare.mockImplementationOnce(async () => {
      running = true;
      return new Promise<never>(() => {});
    });
    await bridge.advance(nodeId, reviewAttempt({ claimGeneration: 1 }));
    expect(cancelPrepare).toHaveBeenCalledWith((await readRecord()).prepareJobId);
    expect((await readRecord()).maskReview).toBeUndefined();
    expect(review.state).not.toBe('awaiting');
  });

  test.each(['mask-review', 'put', 'mask-review/ready'])('a superseded %s pass leaves the review for its successor', async action => {
    const { bridge, api } = makeHarness();
    const code = 'SPATIAL_CLAIM_SUPERSEDED';
    if (action === 'put') api.putMaskReviewImage.mockRejectedValueOnce(new KubusApiError('stale', 409, { code }));
    else refuseRoute = { action, status: 409, code };
    await bridge.advance(nodeId, reviewAttempt({ claimGeneration: 1 }));
    expect(failures).toEqual([]);
    expect((await readRecord()).reviewFailure).toBeUndefined();
    expect(await exists(path.join(root(), 'review'))).toBe(true);
    refuseRoute = null;
    await makeHarness().bridge.advance(nodeId, reviewAttempt({ claimGeneration: 2 }));
    expect(review.state).toBe('awaiting');
    const successor = await readRecord();
    await bridge.advance(nodeId, reviewAttempt({ claimGeneration: 1, cancelRequested: true }));
    expect(await readRecord()).toEqual(successor);
    expect(api.reconstructionCall).not.toHaveBeenCalledWith(expect.anything(), 'cancelled', expect.anything());
  });

  test('a refused renewal during Windows backoff stops publication of the original', async () => {
    const controller = new AbortController();
    const refusal = new KubusApiError('stale', 409, { code: 'SPATIAL_CLAIM_SUPERSEDED' });
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async () => {
      setTimeout(() => controller.abort(refusal), 1);
      throw Object.assign(new Error('busy'), { code: 'EPERM' });
    }).mockResolvedValueOnce(undefined);
    try {
      const publish = () => renamePrepared('original.part', 'original', 'win32');
      await expect(requesterPass.run({ id: 'attempt', generation: 1, controller }, publish)).rejects.toBe(refusal);
      expect(rename).toHaveBeenCalledTimes(1);
    } finally { rename.mockRestore(); }
  });

  test('a transient Windows rename refusal retries the same prepared directory', async () => {
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }))
      .mockResolvedValueOnce(undefined);
    try {
      await renamePrepared('synthetic-a', 'synthetic-b', 'win32');
      expect(rename).toHaveBeenCalledTimes(2);
    } finally { rename.mockRestore(); }
  });

  test('a manifest the backend refuses (422) fails the attempt, and nothing is uploaded or kept', async () => {
    const { bridge } = makeHarness();
    refuseManifest = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_failed']);
    expect(puts).toHaveLength(0);
    expect(actions()).not.toContain('mask-review/ready');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a ready call refused as incomplete is answered with the blurred thumbnail it names, and ready is tried again', async () => {
    const { bridge } = makeHarness();
    readyRefusals = 1;
    await bridge.advance(nodeId, reviewAttempt());
    expect(review.state).toBe('awaiting');
    expect(calls.filter(call => call.action === 'mask-review/ready')).toHaveLength(2);
    // The blurred thumbnail named by the refusal was sent a second time.
    expect(puts.filter(put => put.kind === 'thumb')).toHaveLength(2);
    expect(puts).toHaveLength(EXPECTED_UPLOADS.length + 1);
    expect(failures).toEqual([]);
  });

  test('a ready call still incomplete after its blurred thumbnail was sent twice fails the attempt', async () => {
    const { bridge } = makeHarness();
    readyRefusals = 99;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_failed']);
    expect(calls.filter(call => call.action === 'mask-review/ready')).toHaveLength(3);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a backend request for an unblurred crop fails with a typed refusal and the Node never uploads it', async () => {
    const warn = (logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn;
    warn.mockClear();
    const { bridge, api } = makeHarness();
    readyRefusals = 1;
    readyMissing = { kind: 'crop', name: 'photo_00000.0' };
    await bridge.advance(nodeId, reviewAttempt());
    expect(api.putMaskReviewImage).toHaveBeenCalledTimes(1);
    expect(puts.map(item => item.kind)).toEqual(['thumb']);
    expect(failures).toEqual(['mask_review_failed']);
    expect(warn.mock.calls.some(([fields]) => (fields as { reason?: string })?.reason === 'mask_review_backend_requires_unblurred_files')).toBe(true);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
  });

  test('a legacy worker review set with raw folders is refused before posting and kept for cleanup review', async () => {
    const oldManifest = manifestFixture() as Record<string, unknown>;
    delete oldManifest.artifactPolicy;
    delete oldManifest.artifacts;
    await writeTree(root(), {
      'review/review.json': JSON.stringify(oldManifest),
      'review/thumb-original/photo_00000.jpg': 'legacy unblurred thumbnail',
      'review/crop/photo_00000.0.jpg': 'legacy unblurred crop',
    });
    const { bridge, prepare } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(prepare).not.toHaveBeenCalled();
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await fs.readFile(path.join(root(), 'review', 'crop', 'photo_00000.0.jpg'), 'utf8')).toBe('legacy unblurred crop');
    expect(await readRecord()).toMatchObject({ reviewCleanupRequired: 'mask_review_legacy_unblurred_files' });
  });

  test('an unexpected legacy file emitted with a blurred worker set is quarantined before any upload', async () => {
    const { bridge, prepare } = makeHarness();
    worker.unexpectedReviewFile = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await exists(path.join(root(), 'prepare-1', 'review', 'crop', 'photo_00000.0.jpg'))).toBe(true);
    expect(await readRecord()).toMatchObject({ reviewCleanupRequired: 'mask_review_legacy_unblurred_files' });
  });

  test('a cancel that arrives during the last upload stops the pass before ready is called', async () => {
    const { bridge, api } = makeHarness();
    const claimed = reviewAttempt();
    const realPut = api.putMaskReviewImage.getMockImplementation()!;
    let sent = 0;
    api.putMaskReviewImage.mockImplementation(async (id: string, kind: string, name: string, bytes: Buffer, nodeId: string, reviewSet: string) => {
      sent += 1;
      if (sent === EXPECTED_UPLOADS.length) claimed.cancelRequested = true;
      return realPut(id, kind, name, bytes, nodeId, reviewSet);
    });
    await bridge.advance(nodeId, claimed);
    expect(puts).toHaveLength(EXPECTED_UPLOADS.length);
    expect(actions()).not.toContain('mask-review/ready');
    expect(review.state).toBe('collecting');
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a cancel that arrives between two uploads stops them before ready, and the next pass cancels the attempt', async () => {
    const { bridge, api } = makeHarness();
    const claimed = reviewAttempt();
    const realPut = api.putMaskReviewImage.getMockImplementation()!;
    api.putMaskReviewImage.mockImplementationOnce(async (id: string, kind: string, name: string, bytes: Buffer, nodeId: string, reviewSet: string) => {
      // The artist cancels while the first image is sent; the pass holds this same attempt object.
      claimed.cancelRequested = true;
      return realPut(id, kind, name, bytes, nodeId, reviewSet);
    });
    await bridge.advance(nodeId, claimed);
    expect(puts).toHaveLength(1);
    expect(actions()).not.toContain('mask-review/ready');
    expect(review.state).toBe('collecting');
    // The review files stay until the cancel is handled.
    expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a cancel the backend took during the uploads, with no report since, is asked for before ready, and ready is not called', async () => {
    // The uploads report on the lease renewal only, so a cancel that arrives during the last upload is not in the attempt's flag. The
    // check before `ready` asks the backend: the set is not offered to the artist, and the next pass cancels the attempt.
    const { bridge, api } = makeHarness();
    const realPut = api.putMaskReviewImage.getMockImplementation()!;
    let sent = 0;
    api.putMaskReviewImage.mockImplementation(async (id: string, kind: string, name: string, bytes: Buffer, nodeId: string, reviewSet: string) => {
      sent += 1;
      if (sent === EXPECTED_UPLOADS.length) cancelNow = true;
      return realPut(id, kind, name, bytes, nodeId, reviewSet);
    });
    await bridge.advance(nodeId, reviewAttempt());
    expect(puts).toHaveLength(EXPECTED_UPLOADS.length);
    expect(actions()).not.toContain('mask-review/ready');
    expect(review.state).toBe('collecting');
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test.each([
    'review/review.json',
    'review/thumb/photo_00000.jpg',
    'stage-a/dataset/prepared.json',
    'stage-a/dataset/transforms.json',
    'stage-a/dataset/images/photo_00000.jpg',
    'stage-a/dataset/sparse_pc.ply',
  ])('a lost %s is either safely made again or quarantined without upload', async relative => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await fs.rm(path.join(root(), ...relative.split('/')), { force: true });
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    if (relative === 'review/review.json') {
      // Without its own manifest, a held set cannot prove its artifact policy. Quarantine it locally, with no retry or upload.
      expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }]);
      expect(failures).toEqual([]);
      expect(review.state).toBe('awaiting');
      expect(puts).toHaveLength(EXPECTED_UPLOADS.length);
      expect((await readRecord()).reviewCleanupRequired).toBe('mask_review_manifest_invalid');
      expect(await exists(path.join(root(), 'review', 'thumb', 'photo_00000.jpg'))).toBe(true);
      expect(actions().filter(action => action === 'mask-review')).toHaveLength(1);
      return;
    }
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'collect' }]);
    expect(failures).toEqual([]);
    expect(review.state).toBe('awaiting');
    // What the backend already holds is not sent again.
    expect(puts).toHaveLength(EXPECTED_UPLOADS.length);
    expect(await exists(path.join(root(), ...relative.split('/')))).toBe(true);
  });

  test('a stage A set the worker wrote without a point cloud is held as it is, and is not made again', async () => {
    // The worker says in its record that it wrote no point cloud, so none is needed: a set without one is not a lost set.
    worker.noPointCloud = true;
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    expect(await exists(path.join(root(), 'stage-a', 'dataset', 'sparse_pc.ply'))).toBe(false);
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }]);
    expect(review.state).toBe('awaiting');
    expect(failures).toEqual([]);
  });

  test('a cancel that arrives during stage A sends nothing to the backend, and the next pass cancels the attempt', async () => {
    cancelOnStage = 'solving_poses';
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }]);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
    cancelOnStage = null;
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a cancel the backend took during stage A, with no report since, sends nothing to the backend for the set', async () => {
    // Stage A reports on the lease renewal only, so a cancel after its last report is not in the attempt's flag. The check before the
    // manifest is the first call to the backend for the set, and it asks.
    const { bridge, prepare } = makeHarness();
    prepare.mockImplementationOnce(async input => {
      cancelNow = true;
      return runWorker(input);
    });
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }]);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a review the backend expired while the artist was deciding is released here, and the attempt is not touched again', async () => {
    // Defensive: a claim does not carry an expired review today (the expiry fails the attempt, and a claim is for a preparing one). The
    // route that does reach this Node is the sweep, which asks the backend (see the sweep tests below).
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    review.state = 'expired';
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual([]);
    expect(runs).toHaveLength(1);
    expect(actions()).not.toContain('mask-review/applied');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a review the backend reports expired on the repost is released here too', async () => {
    // Defensive: the repost of a manifest answers the stored state, and an expired review belongs to a failed attempt, which refuses it.
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await fs.rm(path.join(root(), 'stage-a'), { recursive: true, force: true });
    review.state = 'expired';
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'collect' }]);
    expect(failures).toEqual([]);
    expect(actions()).not.toContain('mask-review/applied');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a review the backend closed is released with no collect, upload or apply, even when the artist had decided', async () => {
    // The attempt failed or was cancelled on the backend while its review was open: every attempt view says `closed`.
    // Defensive: a claim is for a preparing attempt, which such a review never belongs to, so the backend does not send this on a
    // claim today. The route that reaches this Node is the sweep (see the sweep tests below).
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    calls.length = 0;
    await makeHarness().bridge.advance(nodeId, reviewAttempt({ maskReview: { required: true, state: 'closed' } }));
    expect(runs).toHaveLength(1);
    expect(actions()).not.toContain('mask-review');
    expect(actions()).not.toContain('mask-review/ready');
    expect(actions()).not.toContain('mask-review/applied');
    expect(actions()).not.toContain('failure');
    expect(actions()).not.toContain('cancelled');
    expect(failures).toEqual([]);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a cancel the artist requested reads closed on the backend, and is still carried out: cancelled once, the review removed', async () => {
    // The backend shows the review as `closed` from the moment a cancel is requested, while the attempt is still preparing. The cancel is
    // carried out first, so the backend hears `cancelled` (an attempt released without it stays cancel-requested).
    await makeHarness().bridge.advance(nodeId, reviewAttempt());
    calls.length = 0;
    await makeHarness().bridge.advance(nodeId, reviewAttempt({ cancelRequested: true, maskReview: { required: true, state: 'closed' } }));
    expect(actions().filter(action => action === 'cancelled')).toHaveLength(1);
    expect(actions()).not.toContain('compute-job/cancel');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a review the backend answers closed to the manifest is released after stage A, with nothing uploaded', async () => {
    // The claim showed the review open, so stage A runs; the backend has closed the review by the time the manifest is posted.
    // The backend answers a matching posted manifest with its already closed state.
    const backendManifest = backendReviewManifest(validateReviewManifest(manifestFixture()));
    review = { state: 'closed', digest: canonicalSha256(backendManifest), images: new Map() };
    await makeHarness().bridge.advance(nodeId, reviewAttempt({ maskReview: { required: true, state: 'awaiting' } }));
    expect(runs).toHaveLength(1);
    expect(puts).toHaveLength(0);
    expect(actions()).not.toContain('mask-review/ready');
    expect(actions()).not.toContain('failure');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test.each<[string, 'put' | 'ready' | 'applied', number, string, string]>([
    ['an image the backend refuses as too large (413)', 'put', 413, 'SPATIAL_MASK_REVIEW_IMAGE_TOO_LARGE', 'mask_review_too_large'],
    ['the review set the backend refuses as too large (413)', 'put', 413, 'SPATIAL_MASK_REVIEW_TOO_LARGE', 'mask_review_too_large'],
    // A blurred thumbnail over the backend's limit is terminal and is never retried.
    ['a blurred thumbnail the backend refuses as too large (422)', 'put', 422, 'SPATIAL_MASK_REVIEW_IMAGE_OVERSIZE', 'mask_review_unsupported'],
    ['an image of a review the backend no longer has (404)', 'put', 404, 'SPATIAL_MASK_REVIEW_NOT_FOUND', 'mask_review_failed'],
    ['a ready call the backend refuses in its state (409)', 'ready', 409, 'SPATIAL_MASK_REVIEW_STATE_INVALID', 'mask_review_failed'],
    ['an applied call the backend refuses for its digest (409)', 'applied', 409, 'SPATIAL_MASK_REVIEW_DECISIONS_MISMATCH', 'mask_review_failed'],
  ])('%s fails the attempt once as %s, and its review files are removed without a second request', async (_label, route, status, code, reported) => {
    const { bridge, api } = makeHarness();
    if (route === 'put') api.putMaskReviewImage.mockRejectedValueOnce(new KubusApiError('refused', status, { success: false, code }));
    else refuseRoute = { action: route === 'ready' ? 'mask-review/ready' : 'mask-review/applied', status, code };
    if (route === 'applied') {
      await bridge.advance(nodeId, reviewAttempt());
      decide(decisionsFixture());
    }
    await bridge.advance(nodeId, reviewAttempt());
    const sent = route === 'put' ? 'mask-review' : route === 'ready' ? 'mask-review/ready' : 'mask-review/applied';
    if (route === 'put') expect(api.putMaskReviewImage).toHaveBeenCalledTimes(1);
    else expect(actions().filter(action => action === sent)).toHaveLength(1);
    expect(failures).toEqual([reported]);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a manifest the backend refuses as too large (413) fails the attempt once, and nothing is uploaded or kept', async () => {
    const { bridge } = makeHarness();
    refuseRoute = { action: 'mask-review', status: 413, code: 'SPATIAL_MASK_REVIEW_MANIFEST_TOO_LARGE' };
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_too_large']);
    expect(actions().filter(action => action === 'mask-review')).toHaveLength(1);
    expect(puts).toHaveLength(0);
    expect(actions()).not.toContain('mask-review/ready');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a claim this Node has lost is not a review refusal: the call is thrown, and nothing is reported as failed', async () => {
    const { bridge, api } = makeHarness();
    api.putMaskReviewImage.mockRejectedValueOnce(new KubusApiError('not found', 404, { success: false, code: 'SPATIAL_RECONSTRUCTION_NOT_FOUND' }));
    await expect(bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('not found');
    expect(failures).toEqual([]);
    expect(await exists(path.join(root(), 'review'))).toBe(true);
  });

  test.each<[string, 'put' | 'ready' | 'applied']>([
    ['an image upload', 'put'],
    ['a ready call', 'ready'],
    ['an applied call', 'applied'],
  ])('%s that the backend refuses because it has ended the attempt (SPATIAL_RECONSTRUCTION_STATE_INVALID) is not a review refusal: nothing is reported or stored as failed, and the sweep releases the set once the backend says it ended', async (_label, route) => {
    // The backend's state rule for a review write (its attempt is no longer preparing) is an ended attempt, not a failure of the review. Such a
    // refusal is passed through as the ended-attempt refusal it is, so the attempt is not reported as `mask_review_refused` and no failure is kept.
    // The review files stay for the sweep, which asks the backend (see the sweep's ended check), and the sweep releases them.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ended = { success: false, code: 'SPATIAL_RECONSTRUCTION_STATE_INVALID' };
      const { bridge, api } = makeHarness();
      if (route === 'put') api.putMaskReviewImage.mockRejectedValueOnce(new KubusApiError('ended', 409, ended));
      else if (route === 'ready') refuseRoute = { action: 'mask-review/ready', status: 409, code: 'SPATIAL_RECONSTRUCTION_STATE_INVALID' };
      else {
        await bridge.advance(nodeId, reviewAttempt());
        decide(decisionsFixture());
        refuseRoute = { action: 'mask-review/applied', status: 409, code: 'SPATIAL_RECONSTRUCTION_STATE_INVALID' };
      }
      // The refusal reaches the caller as the backend gave it (a 409 with the ended-attempt code), not as a review refusal.
      await expect(bridge.advance(nodeId, reviewAttempt())).rejects.toMatchObject({ status: 409, details: { code: 'SPATIAL_RECONSTRUCTION_STATE_INVALID' } });
      refuseRoute = null;
      expect(failures).toEqual([]);
      expect(actions()).not.toContain('failure');
      expect((await readRecord()).reviewFailure).toBeUndefined();
      expect(await exists(path.join(root(), 'review'))).toBe(route !== 'applied');
      // The backend's review reads closed for the ended attempt: the sweep, asked once, releases what this Node holds.
      const second = makeHarness();
      second.api.getMaskReview.mockResolvedValueOnce({ state: 'closed', manifestSha256: 'a'.repeat(64) });
      vi.setSystemTime(Date.now() + 20 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
      expect(failures).toEqual([]);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a review set with an image over the backend limit of 1 MiB is refused before anything is sent, as too large', async () => {
    const { bridge } = makeHarness();
    worker.oversizeThumb = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_too_large']);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a manifest whose request body is over the backend limit of 2 MiB is refused before anything is sent, as too large', async () => {
    const { bridge } = makeHarness();
    worker.oversizeManifest = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_too_large']);
    expect(actions()).not.toContain('mask-review');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a manifest with more than 1,200 images is named as too large, and nothing is sent', async () => {
    const { bridge } = makeHarness();
    worker.manyImages = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_too_large']);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a stage A dataset whose masking cannot be verified fails the attempt, and nothing is uploaded or kept', async () => {
    const { bridge, transport } = makeHarness();
    worker.unverifiedStageA = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['face_masking_failed']);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(await exists(path.join(root(), 'prepare-1'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a restart after the capture is kept but before the review files are removed removes them, and does not run stage B again', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    const kept = path.join(dataRoot, 'kept-review');
    await fs.cp(path.join(root(), 'review'), kept, { recursive: true });
    decide(decisionsFixture());
    failNextApplied = true;
    await expect(first.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('boom');
    // The run removed the review files after keeping the capture. Putting them back is what a crash before that removal leaves.
    await fs.cp(kept, path.join(root(), 'review'), { recursive: true });
    expect(await exists(path.join(root(), 'capture', 'dataset', 'prepared.json'))).toBe(true);
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'apply' }]);
    expect(review.state).toBe('applied');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(await exists(path.join(root(), 'capture', 'dataset', 'prepared.json'))).toBe(true);
  });

  test('a restart that finds a stage A run it never saw end stops that run before stage A runs again', async () => {
    await leaveRecord({ prepareJobId: 'orphaned-stage-a-run' });
    const { bridge, prepare, cancelPrepare } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(cancelPrepare).toHaveBeenCalledWith('orphaned-stage-a-run');
    expect(cancelPrepare.mock.invocationCallOrder[0]).toBeLessThan(prepare.mock.invocationCallOrder[0]!);
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }]);
    expect(review.state).toBe('awaiting');
    expect(await readRecord()).not.toHaveProperty('prepareJobId');
  });

  test('a restart that finds a stage B run it never saw end stops that run before the decisions are applied again', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    await leaveRecord({ prepareJobId: 'orphaned-stage-b-run' });
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(second.cancelPrepare).toHaveBeenCalledWith('orphaned-stage-b-run');
    expect(second.cancelPrepare.mock.invocationCallOrder[0]).toBeLessThan(second.prepare.mock.invocationCallOrder[0]!);
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'apply' }]);
    expect(review.state).toBe('applied');
  });

  test('a cancel of an orphaned run that is not confirmed starts nothing, and the next pass cancels it and then runs', async () => {
    await leaveRecord({ prepareJobId: 'orphaned-run-not-confirmed' });
    const first = makeHarness();
    first.cancelPrepare.mockRejectedValueOnce(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    await expect(first.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('worker_quiescence_unverified');
    // Nothing is started over a run that may still be writing into the work directory, and the run's id is kept for the next pass.
    expect(runs).toHaveLength(0);
    expect(await readRecord()).toHaveProperty('prepareJobId', 'orphaned-run-not-confirmed');
    expect(failures).toEqual([]);
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(second.cancelPrepare).toHaveBeenCalledWith('orphaned-run-not-confirmed');
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }]);
    expect(review.state).toBe('awaiting');
  });

  test('a sweep leaves an unparked attempt nobody advances alone until it has been idle past the abandonment window', async () => {
    const first = makeHarness();
    await holdUnparked(first.bridge);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const second = makeHarness();
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
      vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('an unparked attempt holding a review set that nobody advances is swept after two hours, not after six hours', async () => {
    // The backend fails an attempt an hour after its lease lapses and never hands it out again, so the sweep is what releases
    // the blurred review set. The window is that hour plus the lease, not the six hours of an ordinary attempt. (A parked review is
    // not on this window at all: see the parked tests.)
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const first = makeHarness();
      await holdUnparked(first.bridge);
      const second = makeHarness();
      vi.setSystemTime(Date.now() + 119 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
      vi.setSystemTime(Date.now() + 2 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a restart inside the hour the backend keeps a claim resumable resumes the attempt with its review set, and removes nothing', async () => {
    // A Node that was off for thirty-five minutes starts again while the backend still hands the attempt back: its lease has
    // lapsed, but the claim only goes stale an hour later. The sweep that runs before the claim must keep the set.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const first = makeHarness();
      await holdUnparked(first.bridge);
      vi.setSystemTime(Date.now() + 35 * 60_000);
      const second = makeHarness();
      second.api.claimReconstruction.mockResolvedValueOnce(reviewAttempt());
      await second.bridge.tick();
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
      // Resumed at the review that is held, not made again: stage A ran once, and the set is offered (ready) and parked.
      expect(runs).toHaveLength(1);
      expect(calls.some(call => call.action === 'mask-review/ready')).toBe(true);
      expect(review.state).toBe('awaiting');
    } finally {
      vi.useRealTimers();
    }
  });

  test('a stage A run that stopped before its review set moved keeps the set on the review window, not for six hours', async () => {
    // Stage A writes review output into its work directory before the record names the set. A Node that stops inside
    // that run has only the directory to go by, so the directory alone must hold the set on the shorter window.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const first = makeHarness();
      first.prepare.mockImplementationOnce(async input => {
        await writeTree(input.outputDirectory, { 'review/original/photo_00000.jpg': 'legacy unblurred source bytes' });
        throw new Error('worker_lost');
      });
      await expect(first.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('worker_lost');
      const second = makeHarness();
      vi.setSystemTime(Date.now() + 90 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'prepare-1', 'review', 'original', 'photo_00000.jpg'))).toBe(true);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'prepare-1'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a cancel that arrives while stage B runs keeps nothing and reports nothing applied, and the next pass cancels the attempt', async () => {
    // Stage B can take an hour. A cancel that the lease renewal reports during the run must stop the attempt before its capture
    // is kept and before the backend is told the decisions are applied, since the backend deletes the review's images then.
    const { bridge, prepare, captures } = makeHarness({ leaseRenewMs: 1 });
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    cancelOnStage = 'applying_mask_review';
    prepare.mockImplementationOnce(async input => {
      await untilProgressed('applying_mask_review');
      return runWorker(input);
    });
    await bridge.advance(nodeId, reviewAttempt());
    expect(actions()).not.toContain('mask-review/applied');
    expect(captures.registerRemote).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(failures).toEqual([]);
    cancelOnStage = null;
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'apply-1'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a cancel the backend took after stage B\'s last report keeps nothing, applies nothing and matches nothing, and the next pass cancels the attempt', async () => {
    // Stage B runs for less than a lease renewal here, so no report carries the cancel while it runs. The cancel is only in the backend's
    // answer to the bridge's own check after the run, which must come before the capture is kept and before `applied` is sent.
    const { bridge, prepare, captures, transport } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    prepare.mockImplementationOnce(async input => {
      const outcome = await runWorker(input);
      cancelNow = true;
      return outcome;
    });
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'apply' }]);
    expect(actions()).not.toContain('mask-review/applied');
    expect(captures.registerRemote).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(actions()).not.toContain('providers');
    expect(actions()).not.toContain('compute-job');
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(review.state).toBe('decided');
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'apply-1'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('an applied call the backend refuses because the artist cancelled changes nothing, and the next pass carries out the cancel', async () => {
    // The cancel arrives after the bridge's own check before the capture is kept, so `applied` is the first call that hears it. The
    // backend refuses that call with the cancel-requested refusal and records nothing. The refusal is not a review failure: nothing is
    // reported as failed, nothing matches, and the next claim (which carries the cancel) cancels the attempt and removes the capture.
    const { bridge, api, captures, transport } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    refuseRoute = { action: 'mask-review/applied', status: 409, code: 'SPATIAL_RECONSTRUCTION_CANCEL_REQUESTED' };
    await bridge.advance(nodeId, reviewAttempt());
    refuseRoute = null;
    expect(actions().filter(action => action === 'mask-review/applied')).toHaveLength(1);
    expect(review.state).toBe('decided');
    expect(failures).toEqual([]);
    expect(actions()).not.toContain('failure');
    expect(actions()).not.toContain('providers');
    expect(actions()).not.toContain('compute-job');
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(api.putMaskReviewImage).toHaveBeenCalledTimes(EXPECTED_UPLOADS.length);
    await bridge.advance(nodeId, reviewAttempt({ cancelRequested: true, maskReview: { required: true, state: 'closed' } }));
    expect(actions().filter(action => action === 'cancelled')).toHaveLength(1);
    expect(failures).toEqual([]);
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    expect(captures.removeRemote).toHaveBeenCalled();
  });

  test('a stage A run longer than the review window does not make its review set look abandoned when the pass ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { bridge, prepare } = makeHarness();
      // Stage A takes two hours and five minutes, longer than the review window. The sweep that comes next must read the end of
      // the pass, not the start of it: the start stamp alone would look abandoned by then.
      prepare.mockImplementationOnce(async input => {
        vi.setSystemTime(Date.now() + 125 * 60_000);
        return runWorker(input);
      });
      await bridge.advance(nodeId, reviewAttempt());
      expect(review.state).toBe('awaiting');
      await bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a reviewed pass that dies two and a half hours in keeps its review set through the sweep after the restart', async () => {
    // A pass writes its record when it starts and when it ends, and a process that dies in the middle of a long run never writes
    // the end. Its lease renewals still leave a heartbeat, and the sweep reads that, so a restart ten minutes later keeps the set.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const started = Date.now();
      const first = makeHarness({ leaseRenewMs: 1 });
      first.prepare.mockImplementationOnce(async input => {
        vi.setSystemTime(started + 150 * 60_000);
        await untilHeartbeatAt(started + 150 * 60_000);
        await runWorker(input);
        throw new Error('worker_lost');
      });
      await expect(first.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('worker_lost');
      // The pass-end stamp is taken back: the process that died in the run never wrote it.
      await leaveRecord({ lastAdvancedAt: new Date(started).toISOString() });
      vi.setSystemTime(started + 160 * 60_000);
      const second = makeHarness();
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'prepare-1', 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
      // Two hours after the last renewal the set is released, as for any attempt nobody advances.
      vi.setSystemTime(started + 150 * 60_000 + 121 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'prepare-1'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a claim that hands back an attempt recorded as cleaned up reopens the record, so a later sweep still releases its review set', async () => {
    // A cleanup recorded for an earlier end does not describe an attempt the backend hands back: the claim is the backend's word that
    // it is live, so the record is reopened and the sweep treats the attempt as unfinished again.
    await makeHarness().bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ requesterCleanup: 'complete' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const second = makeHarness();
      await second.bridge.advance(nodeId, reviewAttempt());
      expect((await readRecord()).requesterCleanup).toBeUndefined();
      // The set is parked again (ready answers awaiting). The backend then ends the review, and the sweep reads the record as live.
      second.api.getMaskReview.mockResolvedValueOnce({ state: 'expired', manifestSha256: 'a'.repeat(64) });
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a sweep that the backend answers, because this Node no longer holds the attempt (attempt-level not found), releases the review set well before the two-hour window', async () => {
    // The backend fails an attempt whose lease lapsed while this Node was away, and the claim never hands that attempt back. The
    // review route says so when it is asked, and the set is released then rather than two hours after the Node last advanced it.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      const second = makeHarness();
      second.api.getMaskReview.mockRejectedValueOnce(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_RECONSTRUCTION_NOT_FOUND' }));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a sweep answered with the backend\'s state refusal (the attempt is no longer preparing) is no answer: the set is kept, nothing is reported', async () => {
    // A state refusal is not one of the answers that end a review: it says nothing about the review itself.
    // The set stays, and the question is asked again in a later window.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      const second = makeHarness();
      second.api.getMaskReview.mockRejectedValueOnce(new KubusApiError('ended', 409, { success: false, code: 'SPATIAL_RECONSTRUCTION_STATE_INVALID' }));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
      expect(failures).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a sweep that is answered the review has expired releases the set too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      const second = makeHarness();
      second.api.getMaskReview.mockResolvedValueOnce({ state: 'expired', manifestSha256: 'a'.repeat(64) });
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('an unparked hold the backend answers with the review still open keeps the set, and is asked again no more often than every five minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await holdUnparked(makeHarness().bridge);
      const second = makeHarness();
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(2);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a sweep the backend answers with the parked review still open keeps the set, and asks again no more often than every ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      const second = makeHarness();
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 9 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(2);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each<[string, unknown]>([
    ['a server error', new KubusApiError('busy', 503, { success: false })],
    ['a dropped connection', new Error('fetch failed')],
  ])('a sweep that gets no answer because of %s keeps the set, and reports nothing', async (_label, failure) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      const second = makeHarness();
      second.api.getMaskReview.mockRejectedValueOnce(failure);
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a sweep answered a 404 with no typed code keeps a posted set that is not parked, and reports nothing', async () => {
    // An untyped 404 comes from a route this backend does not serve, or from a proxy in front of it. It is no answer about the review, so
    // the set is kept and asked about again in a later window (the sweep before the window ends is rate limited).
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await holdUnparked(makeHarness().bridge);
      const second = makeHarness();
      second.api.getMaskReview.mockRejectedValueOnce(new KubusApiError('Cannot GET', 404, undefined));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(await exists(path.join(root(), 'stage-a'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a set the Node posted and was answered ready for, that the backend no longer holds (not found), is released by the sweep', async () => {
    // The set was posted and `ready` answered (the attempt is parked), so the backend's not-found means the review has gone: it is released,
    // as an ended review is.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await makeHarness().bridge.advance(nodeId, reviewAttempt());
      expect((await readRecord()).maskReview).toMatchObject({ state: 'awaiting' });
      const second = makeHarness();
      second.api.getMaskReview.mockRejectedValueOnce(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_MASK_REVIEW_NOT_FOUND' }));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a set posted whose ready was not answered is kept on the backend\'s not-found: ready has not been answered, so the review has not ended', async () => {
    // Posted (`uploaded`) but not yet answered ready: the not-found is an end only once ready was answered. The set stays.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await holdUnparked(makeHarness().bridge);
      expect((await readRecord()).maskReview).toMatchObject({ state: 'uploaded' });
      const second = makeHarness();
      second.api.getMaskReview.mockRejectedValueOnce(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_MASK_REVIEW_NOT_FOUND' }));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a set not yet posted is kept when the backend has no review for it (not found), and the two-hour window still ends it', async () => {
    // Before the post the backend holds no review, so its not-found answer is the expected one while the attempt is still being prepared.
    // Taking it as an end reported the cleanup of an attempt that is still claimable. The set is kept until the window ends it.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      refuseRoute = { action: 'mask-review', status: 500, code: 'SPATIAL_MASK_REVIEW_BUSY' };
      await expect(makeHarness().bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('refused');
      refuseRoute = null;
      expect((await readRecord()).maskReview).toMatchObject({ state: 'collected' });
      const second = makeHarness();
      second.api.getMaskReview.mockRejectedValueOnce(new KubusApiError('gone', 404, { success: false, code: 'SPATIAL_MASK_REVIEW_NOT_FOUND' }));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).toHaveBeenCalledTimes(1);
      expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
      expect(await exists(path.join(root(), 'stage-a', 'dataset'))).toBe(true);
      expect(calls.some(call => call.action === 'cleanup')).toBe(false);
      vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a sweep does not ask the backend about an unparked attempt this Node advanced a few minutes ago', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await holdUnparked(makeHarness().bridge);
      const second = makeHarness();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await second.bridge.sweep(nodeId);
      expect(second.api.getMaskReview).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a worker without the review stages fails the attempt before anything is sent', async () => {
    const { bridge, transport } = makeHarness();
    worker.unsupported = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(calls.find(call => call.action === 'failure')!.body).toMatchObject({ nodeId, code: 'mask_review_unsupported' });
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a flagged stage A dataset goes to the artist, it is not a failure', async () => {
    const { bridge } = makeHarness();
    worker.flaggedStageA = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(review.state).toBe('awaiting');
    expect(actions()).not.toContain('failure');
  });

  test('stage B that still shows a flagged face fails the attempt, and the review files go', async () => {
    const { bridge, transport } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    worker.flaggedStageB = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['face_review_required']);
    expect(actions()).not.toContain('mask-review/applied');
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-b'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a stage B record that names other decisions than the ones applied fails the attempt, and is not kept or re-run', async () => {
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    worker.wrongRecordDigest = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['face_masking_failed']);
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
    expect(actions()).not.toContain('mask-review/applied');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(runs).toHaveLength(2);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a review set the worker wrote unreadably fails as masking did not run, and nothing is uploaded', async () => {
    const { bridge } = makeHarness();
    worker.invalidReviewSet = true;
    await bridge.advance(nodeId, reviewAttempt());
    // An unrecognizable manifest is quarantined because the Node cannot establish what files it authorizes.
    expect(failures).toEqual([]);
    expect(actions()).not.toContain('mask-review');
    expect((await readRecord()).reviewCleanupRequired).toBe('mask_review_manifest_invalid');
    expect(await exists(path.join(root(), 'prepare-1', 'review', 'review.json'))).toBe(true);
  });

  test('a set with more than 64 regions in one image is named as too large, not as masking that did not run, and nothing is sent', async () => {
    // The worker refuses its own region limit with its own code (see the worker's tests). A set the Node measures over the backend's
    // limit, here one the worker let through, is named as too large.
    const { bridge } = makeHarness();
    worker.manyRegions = true;
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_too_large']);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('the worker refuses a set with more than 64 regions with its own code, and the attempt is named as too large, with nothing sent', async () => {
    // The real worker refuses the set at collect with `mask_review_too_many_regions` (mask_review.py, region_fractions).
    // The reviewed route names that refusal `mask_review_too_large`. This goes through the real adapter,
    // with the worker's answer mocked, so the code the bridge sees is the one the adapter returns.
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => (String(url).endsWith('/health')
      ? new Response(JSON.stringify({ status: 'ready', inputModes: ['source_set', 'reviewed_set'], faceMasking: true, workerInstanceId: 'w1', maskReview: 1 }))
      : new Response(JSON.stringify({ detail: { code: 'mask_review_too_many_regions', message: 'An image has 65 regions; the review takes at most 64', details: { regions: 65 } } }), { status: 422 })));
    try {
      const { bridge } = makeHarness({ prepare: workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue: async () => 'token' } as never }) });
      await bridge.advance(nodeId, reviewAttempt());
      expect(failures).toEqual(['mask_review_too_large']);
      expect(actions()).not.toContain('mask-review');
      expect(puts).toHaveLength(0);
      expect(await exists(path.join(root(), 'review'))).toBe(false);
      expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
      expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    } finally { fetchMock.mockRestore(); }
  });

  test('a fresh set that lacks a thumbnail its manifest names fails before anything is sent, and stage A is not run again on each pass', async () => {
    const { bridge } = makeHarness();
    worker.missingThumb = true;
    // The pass resolves: a rethrow here would be retried on every pass, each one a full stage A run with the review on disk.
    await bridge.advance(nodeId, reviewAttempt());
    expect(runs).toHaveLength(1);
    expect(failures).toEqual(['face_masking_failed']);
    expect(actions()).not.toContain('mask-review');
    expect(puts).toHaveLength(0);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a purge removes the review set and its stage directories with the attempt', async () => {
    const { bridge, api } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    api.reconstructionRetention.mockResolvedValueOnce({ purge: [reconstructionId] });
    await bridge.purgeExpired(nodeId);
    expect(await exists(root())).toBe(false);
    expect(api.ackReconstructionRetention).toHaveBeenCalledWith(nodeId, [reconstructionId], [], [], expect.any(Array));
  });

  test('a sweep of an unparked attempt nobody advances removes the review files and reports the cleanup complete', async () => {
    const first = makeHarness();
    await holdUnparked(first.bridge);
    const second = makeHarness({ abandonedAfterMs: -1 });
    await second.bridge.sweep(nodeId);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('an explicit review bypass stops before encryption', async () => {
    const { bridge, prepare } = makeHarness();
    await expect(bridge.advance(nodeId, attempt({ maskReview: { required: false, state: null } }))).rejects.toThrow('managed_owner_route_invalid');
    expect(prepare).not.toHaveBeenCalled();
    expect(await exists(root())).toBe(false);
    expect(actions()).not.toContain('compute-job');
  });

  test.skipIf(process.platform === 'win32')('the review and stage A trees are read back private, directories 0700 and files 0600, with no warning', async () => {
    // Windows keeps no POSIX modes, so this runs where the host keeps them; the next test covers a host that does not.
    const warn = privateModeWarnings();
    warn.mockClear();
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(review.state).toBe('awaiting');
    expect((await fs.stat(path.join(root(), 'review'))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(root(), 'review', 'review.json'))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.join(root(), 'review', 'thumb', 'photo_00000.jpg'))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.join(root(), 'stage-a'))).mode & 0o777).toBe(0o700);
    expect(warn.mock.calls.filter(([fields]) => (fields as { code?: string })?.code === PRIVATE_MODES_NOT_KEPT)).toEqual([]);
  });

  test('a host that keeps no private modes is warned once for the start, naming the review directory, and the attempt is not refused', async () => {
    // The modes are not kept (the chmod calls do nothing), as on Windows. The review tree and stage A's tree both read back wrong, and
    // only the first one is named: one warning per start, and the attempt goes on to the backend as it would on any other host.
    const warn = privateModeWarnings();
    warn.mockClear();
    const chmod = vi.spyOn(fs, 'chmod').mockResolvedValue(undefined);
    try {
      const { bridge } = makeHarness();
      await bridge.advance(nodeId, reviewAttempt());
      expect(review.state).toBe('awaiting');
      expect(failures).toEqual([]);
      const named = warn.mock.calls.filter(([fields]) => (fields as { code?: string })?.code === PRIVATE_MODES_NOT_KEPT);
      expect(named).toEqual([[{ code: PRIVATE_MODES_NOT_KEPT, directory: path.join(root(), 'review') }, expect.any(String)]]);
    } finally {
      chmod.mockRestore();
    }
  });

  test('disabling review cannot dispatch a prepared capture', async () => {
    await makeHarness().bridge.advance(nodeId, reviewAttempt());
    expect(await exists(path.join(root(), 'review', 'thumb', 'photo_00000.jpg'))).toBe(true);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(true);
    const { bridge, prepare } = makeHarness();
    await expect(bridge.advance(nodeId, attempt({ maskReview: { required: false, state: null } }))).rejects.toThrow('managed_owner_route_invalid');
    expect(prepare).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'review'))).toBe(true);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(true);
    expect(actions()).not.toContain('compute-job');
  });

  test('a claim missing the review field cannot start preparation', async () => {
    const { bridge, prepare } = makeHarness();
    await expect(bridge.advance(nodeId, attempt())).rejects.toThrow('managed_owner_route_invalid');
    expect(prepare).not.toHaveBeenCalled();
  });

  test('a cancel stops a stage A run an earlier process started before it removes the review set, and reports the cancel after that', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ prepareJobId: 'orphaned-run-at-cancel' });
    const second = makeHarness();
    let reviewAtStop: boolean | undefined;
    second.cancelPrepare.mockImplementationOnce(async () => { reviewAtStop = await exists(path.join(root(), 'review')); return undefined; });
    await second.bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    // The run is stopped while the review set is still in place: nothing is removed under a run that may still be writing.
    expect(second.cancelPrepare).toHaveBeenCalledWith('orphaned-run-at-cancel');
    expect(reviewAtStop).toBe(true);
    const reported = second.api.reconstructionCall.mock.calls.findIndex(call => call[1] === 'cancelled');
    expect(reported).toBeGreaterThan(-1);
    expect(second.cancelPrepare.mock.invocationCallOrder[0]).toBeLessThan(second.api.reconstructionCall.mock.invocationCallOrder[reported]!);
    expect(await readRecord()).not.toHaveProperty('prepareJobId');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
    expect(runs).toHaveLength(1);
  });

  test('a cancel whose run cannot be confirmed stopped removes nothing and reports nothing, and the next pass cancels once the run is stopped', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ prepareJobId: 'orphaned-run-not-confirmed-at-cancel' });
    const second = makeHarness();
    second.cancelPrepare.mockRejectedValueOnce(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    await expect(second.bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }))).rejects.toThrow('worker_quiescence_unverified');
    expect(actions()).not.toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(true);
    expect(await readRecord()).toHaveProperty('prepareJobId', 'orphaned-run-not-confirmed-at-cancel');
    const third = makeHarness();
    await third.bridge.advance(nodeId, reviewAttempt({ cancelRequested: true }));
    expect(third.cancelPrepare).toHaveBeenCalledWith('orphaned-run-not-confirmed-at-cancel');
    expect(actions()).toContain('cancelled');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a reviewed failure stops a run its record names before the review set is removed and the failure is reported', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ prepareJobId: 'run-left-with-a-failure', reviewFailure: { code: 'mask_review_failed', feedback: {} } });
    const second = makeHarness();
    let reviewAtStop: boolean | undefined;
    second.cancelPrepare.mockImplementationOnce(async () => { reviewAtStop = await exists(path.join(root(), 'review')); return undefined; });
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(second.cancelPrepare).toHaveBeenCalledWith('run-left-with-a-failure');
    expect(reviewAtStop).toBe(true);
    const reported = second.api.reconstructionCall.mock.calls.findIndex(call => call[1] === 'failure');
    expect(reported).toBeGreaterThan(-1);
    expect(second.cancelPrepare.mock.invocationCallOrder[0]).toBeLessThan(second.api.reconstructionCall.mock.invocationCallOrder[reported]!);
    expect(failures).toEqual(['mask_review_failed']);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(await readRecord()).not.toHaveProperty('prepareJobId');
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a reviewed failure whose run cannot be confirmed stopped removes nothing and reports nothing, and the next pass reports it once the run has stopped', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ prepareJobId: 'run-not-confirmed-with-a-failure', reviewFailure: { code: 'mask_review_failed', feedback: {} } });
    const second = makeHarness();
    second.cancelPrepare.mockRejectedValueOnce(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    await expect(second.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('worker_quiescence_unverified');
    expect(failures).toEqual([]);
    expect(await exists(path.join(root(), 'review'))).toBe(true);
    expect(await readRecord()).toHaveProperty('prepareJobId', 'run-not-confirmed-with-a-failure');
    const third = makeHarness();
    await third.bridge.advance(nodeId, reviewAttempt());
    expect(third.cancelPrepare).toHaveBeenCalledWith('run-not-confirmed-with-a-failure');
    expect(failures).toEqual(['mask_review_failed']);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test.each<[string, string]>([
    // A reason the bridge logs and never sends: a stored failure carrying one is reported as the generic review failure.
    ['mask_review_refused', 'mask_review_failed'],
    ['mask_review_state_unexpected', 'mask_review_failed'],
    ['reconstruction_state_unreadable', 'mask_review_failed'],
    ['provider_output_invalid', 'mask_review_failed'],
    // The codes the review names, and the worker codes it passes on, are reported as they are.
    ['mask_review_too_large', 'mask_review_too_large'],
    ['no_usable_inputs', 'no_usable_inputs'],
  ])('a failure stored with the code %s is reported as %s, so no reason the review does not name reaches the backend', async (stored, reported) => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ reviewFailure: { code: stored, feedback: {} } });
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual([reported]);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await readRecord()).not.toHaveProperty('prepareJobId');
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a closed review stops a run its record names before its work is removed', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ prepareJobId: 'run-left-when-closed' });
    calls.length = 0;
    const second = makeHarness();
    let reviewAtStop: boolean | undefined;
    second.cancelPrepare.mockImplementationOnce(async () => { reviewAtStop = await exists(path.join(root(), 'review')); return undefined; });
    await second.bridge.advance(nodeId, reviewAttempt({ maskReview: { required: true, state: 'closed' } }));
    expect(second.cancelPrepare).toHaveBeenCalledWith('run-left-when-closed');
    expect(reviewAtStop).toBe(true);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await readRecord()).not.toHaveProperty('prepareJobId');
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a closed review whose run cannot be confirmed stopped keeps its work and reports the cleanup failed, then releases it once the run has stopped', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ prepareJobId: 'run-not-confirmed-when-closed' });
    calls.length = 0;
    const second = makeHarness();
    second.cancelPrepare.mockRejectedValueOnce(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    await second.bridge.advance(nodeId, reviewAttempt({ maskReview: { required: true, state: 'closed' } }));
    expect(await exists(path.join(root(), 'review'))).toBe(true);
    expect(await readRecord()).toHaveProperty('prepareJobId', 'run-not-confirmed-when-closed');
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'failed' } });
    const third = makeHarness();
    await third.bridge.advance(nodeId, reviewAttempt({ maskReview: { required: true, state: 'closed' } }));
    expect(third.cancelPrepare).toHaveBeenCalledWith('run-not-confirmed-when-closed');
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a purge stops a run an earlier process started before it removes the work, and keeps the attempt for the next purge when the run cannot be stopped', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await leaveRecord({ prepareJobId: 'orphaned-run-at-purge' });
    const second = makeHarness();
    second.cancelPrepare.mockRejectedValueOnce(Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' }));
    second.api.reconstructionRetention.mockResolvedValueOnce({ purge: [reconstructionId] });
    expect(await second.bridge.purgeExpired(nodeId)).toEqual([]);
    expect(second.cancelPrepare).toHaveBeenCalledWith('orphaned-run-at-purge');
    expect(second.api.ackReconstructionRetention).not.toHaveBeenCalled();
    expect(await exists(path.join(root(), 'review'))).toBe(true);
    const third = makeHarness();
    third.api.reconstructionRetention.mockResolvedValueOnce({ purge: [reconstructionId] });
    expect(await third.bridge.purgeExpired(nodeId)).toEqual([reconstructionId]);
    expect(await exists(root())).toBe(false);
    expect(third.api.ackReconstructionRetention).toHaveBeenCalledWith(nodeId, [reconstructionId], [], [], expect.any(Array));
  });

  test('a purge of an attempt whose record cannot be read removes its review set and stage directories, and does not acknowledge the attempt', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    // A power loss left the record empty: it was renamed into place without its contents reaching the disk.
    await fs.writeFile(path.join(root(), 'state.json'), '');
    const second = makeHarness();
    second.api.reconstructionRetention.mockResolvedValueOnce({ purge: [reconstructionId] });
    expect(await second.bridge.purgeExpired(nodeId)).toEqual([]);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(await exists(path.join(root(), 'set'))).toBe(false);
    expect(second.api.ackReconstructionRetention).not.toHaveBeenCalled();
  });

  test('a sweep of an attempt whose record cannot be read removes its review files and leaves the record for review', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await fs.writeFile(path.join(root(), 'state.json'), '');
    const second = makeHarness();
    await second.bridge.sweep(nodeId);
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(await exists(path.join(root(), 'state.json'))).toBe(true);
  });

  test('an unreadable review journal stays held for reconciliation', async () => {
    const first = makeHarness();
    await first.bridge.advance(nodeId, reviewAttempt());
    await fs.writeFile(path.join(root(), 'state.json'), '');
    const second = makeHarness();
    await second.bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['requester_journal_lost']);
    expect(await exists(path.join(root(), 'review'))).toBe(true);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(true);
  });

  test('a refused failure report on a reviewed attempt leaves its review files removed, and the next pass sends the same failure without running stage A or B again', async () => {
    const { bridge, transport } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture(), 'a'.repeat(64));
    refuseFailures = 1;
    // The report is refused, so the pass ends with the error; the review data was removed before the report went out.
    await expect(bridge.advance(nodeId, reviewAttempt())).rejects.toThrow();
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    expect(failures).toEqual([]);
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['mask_review_failed']);
    expect(runs).toHaveLength(1);
    expect(actions()).not.toContain('compute-job');
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test('a refused failure report for a stage B that still shows a face leaves the review files removed, and the next pass does not run stage B again', async () => {
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    worker.flaggedStageB = true;
    refuseFailures = 1;
    await expect(bridge.advance(nodeId, reviewAttempt())).rejects.toThrow();
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-b'))).toBe(false);
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['face_review_required']);
    expect(runs.map(run => run.review)).toEqual([{ kind: 'collect' }, { kind: 'apply' }]);
    expect(actions()).not.toContain('mask-review/applied');
    expect(await exists(path.join(root(), 'capture'))).toBe(false);
  });

  test('a refused failure report for a stage A set that lacks a file leaves the review files removed, and the next pass does not run stage A again', async () => {
    const { bridge } = makeHarness();
    worker.missingThumb = true;
    refuseFailures = 1;
    await expect(bridge.advance(nodeId, reviewAttempt())).rejects.toThrow();
    expect(await exists(path.join(root(), 'review'))).toBe(false);
    expect(await exists(path.join(root(), 'stage-a'))).toBe(false);
    await bridge.advance(nodeId, reviewAttempt());
    expect(failures).toEqual(['face_masking_failed']);
    expect(runs).toHaveLength(1);
    expect(actions()).not.toContain('mask-review');
  });
});

describe('mask review: the job read of a reviewed attempt reads only a typed answer as no job', () => {
  /** The next compute-job request creates the job and its answer is lost, so the input stays pinned for the job the Node never heard of. */
  function loseComputeJobAnswer(api: ReturnType<typeof makeHarness>['api']): void {
    const original = api.reconstructionCall.getMockImplementation()!;
    api.reconstructionCall.mockImplementation(async (id: string, action: string, body: Record<string, unknown>) => {
      const out = await original(id, action, body);
      if (action !== 'compute-job') return out;
      api.reconstructionCall.mockImplementation(original);
      throw new KubusApiError('response lost', 503, { success: false });
    });
  }

  /** A reviewed attempt applied and matched to provider A, whose compute-job answer was lost: the input is pinned for A and no call is recorded after it. */
  async function pinnedInput(): Promise<ReturnType<typeof makeHarness>> {
    const harness = makeHarness();
    await harness.bridge.advance(nodeId, reviewAttempt());
    decide(decisionsFixture());
    loseComputeJobAnswer(harness.api);
    await expect(harness.bridge.advance(nodeId, reviewAttempt())).rejects.toThrow('response lost');
    expect(await readRecord()).toMatchObject({ pendingInput: { inputCid: 'bafyinput1', providerNodeId: providerA } });
    calls.length = 0;
    return harness;
  }

  function changeKey(): void {
    providers = [{ nodeId: providerA, encryptionPublicKey: 'key-b', privateOutputProtocol: PRIVATE_OUTPUT_PROTOCOL, spatialOutputProtocol: SPATIAL_OUTPUT_PROTOCOL }];
  }

  test('the claimed owner route wins over ranking and never encrypts to a substitute after a restart', async () => {
    const { bridge, transport } = makeHarness();
    const ownerRoute = { artworkId: attempt().artworkId, requesterNodeId: nodeId, providerNodeId: providerB };
    await bridge.advance(nodeId, reviewAttempt({ ownerRoute }));
    decide(decisionsFixture());
    await bridge.advance(nodeId, reviewAttempt({ ownerRoute }));
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(actions()).not.toContain('compute-job');
    const resumed = makeHarness();
    providers.push({ ...providers[0]!, nodeId: providerB, encryptionPublicKey: 'key-b' });
    await resumed.bridge.advance(nodeId, reviewAttempt({ state: 'waiting_for_node', ownerRoute }));
    expect(resumed.transport.encryptCapture).toHaveBeenCalledWith(expect.anything(), providerB, 'key-b', expect.anything());
    expect(calls.find(call => call.action === 'compute-job')?.body.providerNodeId).toBe(providerB);
  });

  test('an input the backend may hold is kept when the job read answers a 404 with no typed code, and the pass fails', async () => {
    // A route this backend does not serve, or a proxy in front of it, answers an untyped 404. That says nothing about the jobs, so the
    // input is not released as one no job holds: the pass fails, nothing new is sent, and the next pass asks again.
    const { bridge, api, transport, remote } = await pinnedInput();
    api.getReconstructionComputeJob.mockRejectedValue(new KubusApiError('Cannot GET', 404, undefined));
    changeKey();
    await expect(bridge.advance(nodeId, reviewAttempt({ state: 'waiting_for_node' }))).rejects.toThrow('Cannot GET');
    expect(remote.releaseUnusedInput).not.toHaveBeenCalled();
    expect(transport.encryptCapture).toHaveBeenCalledTimes(1);
    expect(actions()).not.toContain('compute-job');
    expect(await readRecord()).toMatchObject({ pendingInput: { inputCid: 'bafyinput1' } });
  });

  test('a typed no-job answer allows re-encryption for a changed key of the same provider', async () => {
    const { bridge, api, transport, remote } = await pinnedInput();
    api.getReconstructionComputeJob.mockRejectedValue(new KubusApiError('no job', 404, { success: false, code: 'SPATIAL_RECONSTRUCTION_COMPUTE_MISSING' }));
    transport.encryptCapture.mockResolvedValueOnce({ inputCid: 'bafyinput2', inputBytes: 11, inputHash: 'e'.repeat(64), inputKeyEnvelope: {}, jobSpec: { fileCount: 2 } });
    changeKey();
    await bridge.advance(nodeId, reviewAttempt({ state: 'waiting_for_node' }));
    expect(remote.releaseUnusedInput).toHaveBeenCalledWith('bafyinput1');
    expect(transport.encryptCapture).toHaveBeenCalledTimes(2);
    expect(calls.find(call => call.action === 'compute-job')!.body).toMatchObject({ providerNodeId: providerA, inputCid: 'bafyinput2' });
  });

  test('a cancel whose job read answers a 404 with no typed code stops before it reports anything, and keeps the stored input', async () => {
    const { bridge, api, remote } = await pinnedInput();
    api.getReconstructionComputeJob.mockRejectedValue(new KubusApiError('Cannot GET', 404, undefined));
    await expect(bridge.advance(nodeId, reviewAttempt({ state: 'waiting_for_node', cancelRequested: true }))).rejects.toThrow('Cannot GET');
    expect(actions()).not.toContain('compute-job/cancel');
    expect(actions()).not.toContain('cancelled');
    expect(actions()).not.toContain('cleanup');
    expect(remote.releaseUnusedInput).not.toHaveBeenCalled();
    expect(await readRecord()).toMatchObject({ pendingInput: { inputCid: 'bafyinput1' } });
  });

  test('cancellation resolves the descriptor once before confirmation and never guesses after it', async () => {
    const { bridge, api, remote } = await pinnedInput();
    api.getReconstructionComputeJob
      .mockRejectedValueOnce(new KubusApiError('no job', 404, { success: false, code: 'SPATIAL_RECONSTRUCTION_COMPUTE_MISSING' }))
      .mockRejectedValueOnce(new KubusApiError('Cannot GET', 404, undefined));
    await bridge.advance(nodeId, reviewAttempt({ state: 'waiting_for_node', cancelRequested: true }));
    expect(actions().slice(-2)).toEqual(['cancelled', 'cleanup']);
    expect(api.getReconstructionComputeJob).toHaveBeenCalledTimes(1);
    expect(calls.at(-1)!.body).toEqual({ nodeId, state: 'complete' });
    expect(remote.releaseUnusedInput).toHaveBeenCalledWith('bafyinput1');
  });

  test('a cancel the cleanup reads with the typed no-job answer releases the stored input, and the cleanup is reported complete', async () => {
    const { bridge, api, remote } = await pinnedInput();
    api.getReconstructionComputeJob.mockRejectedValue(new KubusApiError('no job', 404, { success: false, code: 'SPATIAL_RECONSTRUCTION_COMPUTE_MISSING' }));
    await bridge.advance(nodeId, reviewAttempt({ state: 'waiting_for_node', cancelRequested: true }));
    expect(actions().slice(-2)).toEqual(['cancelled', 'cleanup']);
    expect(remote.releaseUnusedInput).toHaveBeenCalledWith('bafyinput1');
    expect(calls.at(-1)!.body).toEqual({ nodeId, state: 'complete' });
    expect(await readRecord()).not.toHaveProperty('pendingInput');
  });
});

describe('mask review: the set the backend names', () => {
  test('every image is sent naming the digest the backend returned when the set was posted', async () => {
    const { bridge, api } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(api.putMaskReviewImage).toHaveBeenCalledTimes(EXPECTED_UPLOADS.length);
    const named = api.putMaskReviewImage.mock.calls.map(call => call[5]);
    expect(review.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(named)).toEqual(new Set([review.digest]));
  });

  test('a superseded set is posted again, what it lacks is sent, and nothing fails', async () => {
    supersessions = 1;
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    // The first upload found another set in place; the manifest was posted a second time and the whole set went up under it.
    expect(actions().filter(action => action === 'mask-review')).toHaveLength(2);
    expect(failures).toEqual([]);
    expect(puts).toHaveLength(EXPECTED_UPLOADS.length);
    expect(review.state).toBe('awaiting');
    expect(runs).toHaveLength(1);
  });

  test('a set superseded twice in one pass is posted three times and still reaches awaiting in that pass', async () => {
    supersessions = 2;
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(actions().filter(action => action === 'mask-review')).toHaveLength(3);
    expect(failures).toEqual([]);
    expect(review.state).toBe('awaiting');
  });

  test('the third supersession in one pass leaves the set to the next tick, which posts it again and parks it', async () => {
    supersessions = 3;
    const { bridge } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    // The post, then two posts after a supersession each: the third supersession ends the pass without another post.
    expect(actions().filter(action => action === 'mask-review')).toHaveLength(3);
    expect(actions()).not.toContain('mask-review/ready');
    expect(review.state).toBe('collecting');
    expect(failures).toEqual([]);
    expect(await exists(path.join(root(), 'review', 'review.json'))).toBe(true);
    await bridge.advance(nodeId, reviewAttempt());
    expect(review.state).toBe('awaiting');
    expect(failures).toEqual([]);
    expect(runs).toHaveLength(1);
  });

  test('a claim that hands back a review the backend already holds as awaiting parks it again, with ready and no upload or run', async () => {
    await makeHarness().bridge.advance(nodeId, reviewAttempt());
    const uploaded = puts.length;
    calls.length = 0;
    const { bridge, api, prepare } = makeHarness();
    await bridge.advance(nodeId, reviewAttempt());
    expect(prepare).not.toHaveBeenCalled();
    expect(api.putMaskReviewImage).not.toHaveBeenCalled();
    expect(puts).toHaveLength(uploaded);
    expect(actions()).toEqual(expect.arrayContaining(['mask-review', 'mask-review/ready']));
    expect(actions()).not.toContain('failure');
    expect(review.state).toBe('awaiting');
  });
});

describe('mask review: the requester side of the worker', () => {
  const health = (extra: Record<string, unknown> = {}) => ({ status: 'ready', inputModes: ['source_set', 'reviewed_set'], faceMasking: true, workerInstanceId: 'w1', maskReview: 1, ...extra });
  const masking = { photos: true, video: true };

  test('stage A asks for the review set on the source_set request, and binds that same request in the token', async () => {
    const issue = vi.fn(async () => 'token');
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/health')) return new Response(JSON.stringify(health()));
      bodies.push(JSON.parse(String((init as RequestInit).body)));
      return new Response(JSON.stringify({ prepared: { path: 'dataset', sfm: {}, inputs: [] } }));
    });
    try {
      const prepare = workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue } as never });
      await prepare({ jobId, captureDirectory: '/set', outputDirectory: '/out', fileIds: new Map(), review: { kind: 'collect' } });
      expect(bodies[0]!.input).toEqual({ mode: 'source_set', maskFaces: masking, maskReview: 'collect' });
      expect(issue).toHaveBeenCalledWith(jobId, 'spatial.reconstruct', { purpose: 'process', captureDirectory: '/set', outputDirectory: '/out', input: { mode: 'source_set', maskFaces: masking, maskReview: 'collect' } });
    } finally { fetchMock.mockRestore(); }
  });

  test('stage B runs in the reviewed_set mode with no review request of its own', async () => {
    const issue = vi.fn(async () => 'token');
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/health')) return new Response(JSON.stringify(health()));
      bodies.push(JSON.parse(String((init as RequestInit).body)));
      return new Response(JSON.stringify({ prepared: { path: 'dataset', sfm: {}, inputs: [] } }));
    });
    try {
      const prepare = workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue } as never });
      await prepare({ jobId, captureDirectory: '/apply', outputDirectory: '/out', fileIds: new Map(), review: { kind: 'apply' } });
      expect(bodies[0]!.input).toEqual({ mode: 'reviewed_set', maskFaces: masking });
    } finally { fetchMock.mockRestore(); }
  });

  test('a worker without maskReview >= 1 or the reviewed_set mode is refused as unsupported, before any run', async () => {
    for (const unsupported of [health({ maskReview: undefined }), health({ maskReview: 0 }), health({ inputModes: ['source_set'] })]) {
      const requests: string[] = [];
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        requests.push(String(url));
        return String(url).endsWith('/health') ? new Response(JSON.stringify(unsupported)) : new Response('{}', { status: 500 });
      });
      try {
        const prepare = workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue: async () => 'token' } as never });
        await expect(prepare({ jobId, captureDirectory: '/set', outputDirectory: '/out', fileIds: new Map(), review: { kind: 'collect' } }))
          .resolves.toEqual({ ok: false, code: 'mask_review_unsupported', inputs: [], details: {} });
        expect(requests.some(url => url.endsWith('/v1/process'))).toBe(false);
      } finally { fetchMock.mockRestore(); }
    }
  });

  test.each([
    ['prepared_dataset_invalid', 'mask_review_failed'],
    ['mask_review_write_failed', 'mask_review_failed'],
    ['review_hold_failed', 'mask_review_failed'],
    ['worker_code_added_in_a_future_release', 'mask_review_failed'],
    ['mask_review_invalid', 'mask_review_invalid'],
    ['mask_review_too_many_regions', 'mask_review_too_large'],
    ['no_usable_inputs', 'no_usable_inputs'],
    ['sfm_failed', 'sfm_failed'],
    ['frames_too_blurry', 'frames_too_blurry'],
    ['video_too_short', 'video_too_short'],
    ['face_masking_failed', 'face_masking_failed'],
    ['raw_frames_not_removed', 'mask_review_failed'],
    ['face_review_images_unavailable', 'mask_review_failed'],
    ['photos_unreadable', 'mask_review_failed'],
    ['video_unreadable', 'mask_review_failed'],
    ['output_conversion_failed', 'mask_review_failed'],
    ['provider_face_review_required', 'mask_review_failed'],
  ])('a typed worker failure %s is reported as %s on the reviewed route', async (workerCode, reported) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => (String(url).endsWith('/health')
      ? new Response(JSON.stringify(health()))
      : new Response(JSON.stringify({ detail: { code: workerCode, message: 'm', details: {} } }), { status: 422 })));
    try {
      const prepare = workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue: async () => 'token' } as never });
      await expect(prepare({ jobId, captureDirectory: '/apply', outputDirectory: '/out', fileIds: new Map(), review: { kind: 'apply' } }))
        .resolves.toMatchObject({ ok: false, code: reported });
    } finally { fetchMock.mockRestore(); }
  });

  test('every code the worker can raise reaches the backend on the reviewed route under a name the app or the backend knows', async () => {
    // The names the reviewed route may send: the app's review labels, the codes the backend routes on, and the generic review failure.
    const sendable = new Set(['mask_review_failed', 'mask_review_too_large', 'mask_review_incomplete', 'mask_review_invalid', 'face_masking_failed',
      'no_usable_inputs', 'sfm_failed', 'frames_too_blurry', 'video_too_short']);
    const sent: Array<[string, string]> = [];
    for (const workerCode of [...WORKER_TYPED_ERROR_CODES, ...WORKER_UNNAMED_TYPED_ERROR_CODES]) {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => (String(url).endsWith('/health')
        ? new Response(JSON.stringify(health()))
        : new Response(JSON.stringify({ detail: { code: workerCode, message: 'm', details: {} } }), { status: 422 })));
      try {
        const prepare = workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue: async () => 'token' } as never });
        const outcome = await prepare({ jobId, captureDirectory: '/apply', outputDirectory: '/out', fileIds: new Map(), review: { kind: 'apply' } });
        expect(outcome).toMatchObject({ ok: false });
        sent.push([workerCode, (outcome as { code: string }).code]);
      } finally { fetchMock.mockRestore(); }
    }
    expect(sent).toHaveLength(WORKER_TYPED_ERROR_CODES.size + WORKER_UNNAMED_TYPED_ERROR_CODES.size);
    expect(sent.filter(([, code]) => !sendable.has(code))).toEqual([]);
  });

  test('a generic worker failure maps to mask_review_failed', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => (String(url).endsWith('/health')
      ? new Response(JSON.stringify(health()))
      : new Response(JSON.stringify({ detail: 'the worker stopped' }), { status: 500 })));
    try {
      const prepare = workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue: async () => 'token' } as never });
      await expect(prepare({ jobId, captureDirectory: '/apply', outputDirectory: '/out', fileIds: new Map(), review: { kind: 'apply' } }))
        .resolves.toMatchObject({ ok: false, code: 'mask_review_failed' });
    } finally { fetchMock.mockRestore(); }
  });

  test('a typed review refusal from the worker keeps its code', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => (String(url).endsWith('/health')
      ? new Response(JSON.stringify(health()))
      : new Response(JSON.stringify({ detail: { code: 'mask_review_incomplete', message: 'a flagged region has no decision', details: {} } }), { status: 422 })));
    try {
      const prepare = workerPrepare({ workerUrl: 'http://worker', workerAuth: { issue: async () => 'token' } as never });
      await expect(prepare({ jobId, captureDirectory: '/apply', outputDirectory: '/out', fileIds: new Map(), review: { kind: 'apply' } }))
        .resolves.toMatchObject({ ok: false, code: 'mask_review_incomplete' });
    } finally { fetchMock.mockRestore(); }
  });
});

describe('mask review: the backend calls', () => {
  const client = (fetchFn: typeof fetch) => {
    vi.stubGlobal('fetch', fetchFn);
    return new KubusApiClient({ baseUrl: 'http://backend', auth: { headers: () => ({ Authorization: 'Bearer test' }) } as never, retries: 0 });
  };
  afterEach(() => { vi.unstubAllGlobals(); });

  test('an image is sent as a binary PUT that names its digest and the node, and the review is read with the node', async () => {
    const seen: Array<{ url: string; method?: string; headers: Record<string, string>; body?: Uint8Array }> = [];
    const api = client((async (url: string | URL | Request, init?: RequestInit) => {
      const request = init as RequestInit;
      seen.push({ url: String(url), method: request.method, headers: request.headers as Record<string, string>, body: request.body as Uint8Array | undefined });
      if (request.method === 'PUT') return new Response(JSON.stringify({ success: true, data: { state: 'collecting' } }));
      return new Response(JSON.stringify({ success: true, data: { state: 'decided', decisionsSha256: 'a'.repeat(64) } }));
    }) as typeof fetch);
    const bytes = Buffer.from('blurred thumbnail bytes');
    const reviewSet = 'e'.repeat(64);
    await expect(api.putMaskReviewImage(reconstructionId, 'thumb', 'photo_00000', bytes, nodeId, reviewSet)).resolves.toEqual({ state: 'collecting' });
    expect(seen[0]!.url).toBe(`http://backend/api/spatial/reconstruction-bridge/${reconstructionId}/mask-review/images/thumb/photo_00000?nodeId=${nodeId}`);
    expect(seen[0]!.method).toBe('PUT');
    expect(seen[0]!.headers['X-Kubus-Sha256']).toBe(sha(bytes));
    // The set the image belongs to is named on every upload.
    expect(seen[0]!.headers['X-Kubus-Review-Set']).toBe(reviewSet);
    expect(seen[0]!.headers['Content-Type']).toBe('application/octet-stream');
    expect(Buffer.from(seen[0]!.body!).equals(bytes)).toBe(true);
    await expect(api.getMaskReview(reconstructionId, nodeId)).resolves.toMatchObject({ state: 'decided' });
    expect(seen[1]!.url).toBe(`http://backend/api/spatial/reconstruction-bridge/${reconstructionId}/mask-review?nodeId=${nodeId}`);
  });
});

describe('mask review: the pure helpers', () => {
  test('canonical JSON sorts keys at every level, so the digest does not depend on key order', () => {
    const one = { b: [{ d: 1, c: 2 }], a: 'x' };
    const two = { a: 'x', b: [{ c: 2, d: 1 }] };
    expect(canonicalJson(one)).toBe('{"a":"x","b":[{"c":2,"d":1}]}');
    expect(canonicalSha256(one)).toBe(canonicalSha256(two));
    expect(canonicalSha256(one)).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalSha256({ a: 1 })).not.toBe(canonicalSha256({ a: 2 }));
  });

  test('a manifest is accepted only in the shape the backend and the worker agree on', () => {
    expect(() => validateReviewManifest(manifestFixture())).not.toThrow();
  });

  test('projects a mixed worker set before sizing and sending and refuses camera names', async () => {
    const shared = await fs.readFile(new URL('./fixtures/mask-review/covered-request.json', import.meta.url), 'utf8');
    const workerSet = manifestFixture();
    const raw = { ...workerSet, local: 'private', artifacts: [...workerSet.artifacts,
      { kind: 'thumb', name: 'video_00001', relative: 'thumb/video_00001.jpg', local: 'private' }],
      images: [{ ...workerSet.images[0]!, extra: 1, regions: [{ ...workerSet.images[0]!.regions[0]!, local: 'private' }] },
        { name: 'video_00001', input: 'videos/22222222-2222-4222-8222-222222222222.mp4', kind: 'frame',
          width: 1280, height: 720, seconds: 1.5, regions: [] }] };
    const wire = () => backendReviewManifest(validateReviewManifest(raw));
    expect(JSON.stringify({ nodeId, manifest: wire() })).toBe(shared.trim());
    raw.images[1]!.input = 'videos/camera.mp4';
    expect(wire).toThrow('mask_review_manifest_invalid');
    const bad = (mutate: (m: ReturnType<typeof manifestFixture>) => void) => { const m = manifestFixture(); mutate(m); return () => validateReviewManifest(m); };
    expect(bad(m => { m.images[0]!.name = '../etc'; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.regions[0]!.index = 1; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.regions[0]!.box = [0.3, 0.2, 0.1, 0.4]; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.regions[0]!.box = [0, 0, 1.5, 1]; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.regions[0]!.kind = 'other' as never; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.schema = 'kubus.mask-review-set/2' as never; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.regions = Array.from({ length: 65 }, (_, index) => ({ index, kind: 'masked', box: [0, 0, 0.5, 0.5] })) as never; })).toThrow('mask_review_too_large');
  });

  test('legacy raw artifacts and unknown filenames fail closed and the backend gets the ordered policy and artifacts', () => {
    const manifest = validateReviewManifest(manifestFixture());
    expect(reviewFileRefusal(['review.json', 'thumb/photo_00000.jpg'], manifest)).toBeNull();
    expect(reviewFileRefusal(['review.json', 'crop/photo_00000.0.jpg'], manifest)).toBe('mask_review_legacy_unblurred_files');
    expect(reviewFileRefusal(['review.json', 'thumb/other.jpg'], manifest)).toBe('mask_review_file_unknown');
    expect(reviewFileRefusal(['review.json'], manifest)).toBe('mask_review_file_missing');

    const old = manifestFixture() as Record<string, unknown>;
    delete old.artifactPolicy;
    delete old.artifacts;
    expect(() => validateReviewManifest(old)).toThrow('mask_review_legacy_unblurred_files');
    const rawArtifact = manifestFixture();
    rawArtifact.artifacts = [{ kind: 'original', name: 'photo_00000', relative: 'thumb-original/photo_00000.jpg' }] as never;
    expect(() => validateReviewManifest(rawArtifact)).toThrow('mask_review_legacy_unblurred_files');
    expect(backendReviewManifest(manifest)).toMatchObject({ artifactPolicy: 'blurred-only/1', artifacts: manifest.artifacts });
    expect(backendReviewManifest(manifest).images).toEqual(manifest.images);
  });

  test('a manifest the backend would refuse is not accepted: its image count, a frame or photo that breaks its own rules, an input, dimensions or a worker version', () => {
    const bad = (mutate: (m: ReturnType<typeof manifestFixture>) => void) => { const m = manifestFixture(); mutate(m); return () => validateReviewManifest(m); };
    expect(bad(m => { m.images = []; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.workerVersion = ''; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.workerVersion = undefined as never; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.kind = 'video' as never; })).toThrow('mask_review_manifest_invalid');
    // A photo has no time in a clip; a frame is a `video_` name with its seconds.
    expect(bad(m => { (m.images[0] as Record<string, unknown>).seconds = 3; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.kind = 'frame'; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.input = ''; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.input = 'photos/IMG\n1.jpg'; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.input = 'x'.repeat(241); })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.width = 0; })).toThrow('mask_review_manifest_invalid');
    expect(bad(m => { m.images[0]!.height = 1.5; })).toThrow('mask_review_manifest_invalid');
    const frame = manifestFixture();
    frame.images = [{ name: 'video_00000', input: 'videos/a.mp4', kind: 'frame', seconds: 3.2, width: 1920, height: 1080, regions: [] }] as never;
    frame.artifacts = [{ kind: 'thumb', name: 'video_00000', relative: 'thumb/video_00000.jpg' }];
    expect(() => validateReviewManifest(frame)).not.toThrow();
    frame.images[0] = { ...frame.images[0]!, seconds: 86401 } as never;
    expect(() => validateReviewManifest(frame)).toThrow('mask_review_manifest_invalid');
  });

  test('a manifest with more than 1,200 images is named as such, and the limit itself is accepted', () => {
    expect(manifestHasTooManyImages(manyImagesFixture())).toBe(true);
    expect(manifestHasTooManyImages(manifestFixture())).toBe(false);
    expect(() => validateReviewManifest(manyImagesFixture())).toThrow('mask_review_too_large');
    const atLimit = manyImagesFixture();
    atLimit.images = atLimit.images.slice(0, 1200);
    atLimit.artifacts = atLimit.artifacts.slice(0, 1200);
    expect(manifestHasTooManyImages(atLimit)).toBe(false);
    expect(() => validateReviewManifest(atLimit)).not.toThrow();
  });

  test('a review set is refused for the first limit it breaks: the manifest body, then one file, then the whole set', () => {
    const MiB = 1024 * 1024;
    expect(reviewSizeRefusal(2 * MiB, [MiB, MiB])).toBeNull();
    expect(reviewSizeRefusal(2 * MiB + 1, [])).toBe('manifest');
    expect(reviewSizeRefusal(100, [MiB, MiB + 1])).toBe('image');
    expect(reviewSizeRefusal(100, Array.from({ length: 300 }, () => MiB))).toBeNull();
    expect(reviewSizeRefusal(100, [...Array.from({ length: 300 }, () => MiB), 1])).toBe('set');
    expect(reviewSizeRefusal(100, [])).toBeNull();
  });

  test('a manifest with more than 64 regions in one image is named as too many regions, and any other manifest is not', () => {
    expect(manifestHasTooManyRegions(manyRegionsFixture())).toBe(true);
    expect(manifestHasTooManyRegions(manifestFixture())).toBe(false);
    expect(manifestHasTooManyRegions({ schema: 'nope' })).toBe(false);
    expect(manifestHasTooManyRegions(undefined)).toBe(false);
    // Sixty-four is the limit itself, which is accepted.
    const atLimit = manifestFixture();
    atLimit.images[0]!.regions = Array.from({ length: 64 }, (_, index) => ({ index, kind: 'masked', box: [0, 0, 0.5, 0.5] }));
    expect(manifestHasTooManyRegions(atLimit)).toBe(false);
    expect(() => validateReviewManifest(atLimit)).not.toThrow();
  });

  test('the expected uploads contain only a blurred thumbnail per image', () => {
    const manifest = validateReviewManifest(manifestFixture());
    expect(expectedReviewUploads(manifest)).toEqual([
      { kind: 'thumb', name: 'photo_00000', relative: 'thumb/photo_00000.jpg' },
    ]);
  });
});

describe('mask review: provider codes on a reviewed attempt are reported as they are', () => {
  test('a provider loss that ends a reviewed attempt is reported as no_provider_completed, not as a review failure', async () => {
    const { bridge, api } = makeHarness();
    // Two earlier losses, one provider each: the third loss ends the attempt.
    await fs.mkdir(root(), { recursive: true });
    await fs.writeFile(path.join(root(), 'state.json'), JSON.stringify({
      excludedProviders: ['99999999-9999-4999-8999-999999999991', '99999999-9999-4999-8999-999999999992'],
      providerLosses: [
        { jobId: '77777777-7777-4777-8777-777777777771', providerNodeId: '99999999-9999-4999-8999-999999999991', at: new Date().toISOString() },
        { jobId: '77777777-7777-4777-8777-777777777772', providerNodeId: '99999999-9999-4999-8999-999999999992', at: new Date().toISOString() },
      ],
    }));
    api.getReconstructionComputeJob.mockResolvedValueOnce({ ...job(), state: 'FAILED' });
    await bridge.advance(nodeId, reviewAttempt({ state: 'processing', computeJobId: jobId }));
    expect(failures).toEqual(['no_provider_completed']);
    expect(await readRecord()).not.toHaveProperty('reviewFailure');
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });

  test.each<[string, unknown]>([
    // No commitment at all: the output is not one the requester can import.
    ['provider_output_invalid', undefined],
    // The legacy raw archive with no mobile variant: rejected as outdated.
    ['provider_output_outdated', { payload: { privateOutput: { blobs: [{ role: 'manifest' }, { role: 'spatial_archive' }] } } }],
  ])('a completed provider job whose output the requester does not import is reported as %s, not as a review failure', async (code, providerReceipt) => {
    const { bridge, api } = makeHarness();
    api.getReconstructionComputeJob.mockResolvedValueOnce({ ...job(), state: 'COMPLETED', providerReceipt } as RemoteComputeJob);
    await bridge.advance(nodeId, reviewAttempt({ state: 'importing', computeJobId: jobId }));
    expect(failures).toEqual([code]);
    expect(await readRecord()).not.toHaveProperty('reviewFailure');
    expect(calls.at(-1)).toEqual({ action: 'cleanup', body: { nodeId, state: 'complete' } });
  });
});
