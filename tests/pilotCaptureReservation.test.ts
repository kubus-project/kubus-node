import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { CaptureStore, type CaptureRecord } from '../src/captures/captureStore.js';
import { PrivatePayloadTransport } from '../src/compute/privatePayloadTransport.js';
import { JobRuntime } from '../src/jobs/jobRuntime.js';
import { LocalStore } from '../src/state/localStore.js';
import { supersedeSpatialRecord } from '../src/spatial/supersede.js';

const jobId = '11111111-1111-4111-8111-111111111111';
const captureId = 'remote-' + jobId;
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-capture-reservation-'));
  roots.push(root);
  const store = new LocalStore(path.join(root, 'state.json'));
  await store.load();
  const captures = new CaptureStore(root, store);
  const directory = path.join(root, 'remote-input');
  await fs.mkdir(directory);
  const base: CaptureRecord = {
    id: captureId, schema: 'kubus.capture/1', state: 'stored', private: true, kind: 'photos',
    artworkId: 'published-artwork', capturedAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    sizeBytes: 1, fileCount: 1, directory,
  };
  const marked = await captures.registerRemote(base, jobId);
  return { root, store, captures, marked };
}

it('marks provider input before child creation and blocks every ordinary capture path', async () => {
  const f = await fixture();
  expect(f.marked.pilotJobId).toBe(jobId);
  expect(f.store.snapshot().jobs).toEqual({});

  const replay = { ...f.marked };
  delete replay.pilotJobId;
  await expect(f.captures.registerRemote(replay)).rejects.toMatchObject({
    code: 'pilot_capture_reserved', message: expect.stringContaining('reserved'),
  });
  expect(f.captures.get(captureId).pilotJobId).toBe(jobId);

  const gate = { assertUsefulOperation: vi.fn(async () => undefined) };
  const jobs = new JobRuntime({ store: f.store, captureStore: f.captures, kubo: {} as never,
    logger: { warn: vi.fn() } as never, dataRoot: f.root, concurrency: 0,
    participationGate: gate as never, workerAuth: { issue: async () => 'synthetic' } as never });
  const forged = { captureId, artworkId: 'published-artwork', remoteComputeJobId: jobId,
    privateOutputRequesterPublicKey: 'not-an-authority' };
  await expect(jobs.create('spatial.reconstruct', forged)).rejects.toMatchObject({
    statusCode: 409, code: 'pilot_capture_reserved', message: expect.stringContaining('reserved'),
  });
  expect(f.store.snapshot().jobs).toEqual({});

  await expect(f.captures.delete(captureId)).rejects.toMatchObject({ code: 'pilot_capture_reserved' });
  await expect(f.captures.addVideoToCapture(captureId, path.join(f.root, 'missing.mp4'))).rejects.toMatchObject({ code: 'pilot_capture_reserved' });

  const keys = crypto.generateKeyPairSync('x25519');
  const kubo = { addBytes: vi.fn() };
  const transport = new PrivatePayloadTransport({ captures: f.captures, kubo: kubo as never,
    store: f.store, identity: {} as never, dataRoot: f.root, maxInputBytes: 1000 });
  await expect(transport.encryptCapture(captureId, 'provider', keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')))
    .rejects.toMatchObject({ code: 'pilot_capture_reserved', message: expect.stringContaining('reserved') });
  expect(kubo.addBytes).not.toHaveBeenCalled();

  await expect(supersedeSpatialRecord({ store: f.store, kubo: {} as never }, 'old', 'new'))
    .rejects.toMatchObject({ code: 'spatial_record_not_found' });
  await f.store.update(state => {
    state.spatial = {
      old: { id: 'old', state: 'local', createdAt: '2026-01-01T00:00:00Z', manifestCid: 'old-cid',
        manifest: { artworkId: 'published-artwork', captureId, variants: [] } },
      new: { id: 'new', state: 'local', createdAt: '2026-01-02T00:00:00Z', manifestCid: 'new-cid',
        manifest: { artworkId: 'published-artwork', captureId: 'ordinary', variants: [] } },
    } as never;
  });
  await expect(supersedeSpatialRecord({ store: f.store, kubo: {} as never }, 'old', 'new'))
    .rejects.toMatchObject({ code: 'pilot_capture_reserved', message: expect.stringContaining('reserved') });
});

it('a pilot child is linked only by its remote job id, never by its capture id', async () => {
  const { PilotProvider } = await import('../src/compute/pilotProvider.js');
  const f = await fixture();
  const events: string[] = [];
  const child = { id: 'unrelated', state: 'queued', input: { captureId } };
  await f.store.update(state => {
    state.nodeId = 'synthetic-provider';
    state.jobs = { unrelated: child };
    state.pilotProviders = { [jobId]: { id: jobId, nodeId: 'synthetic-provider', inputCid: 'cid', inputHash: 'hash',
      receivedAt: new Date().toISOString(), phase: 'owned' } };
  });
  const runtime = new PilotProvider({
    store: f.store, api: { getProviderComputeJobs: async () => { events.push('lookup'); return { jobs: [{
      id: jobId, providerNodeId: 'synthetic-provider', inputCid: 'cid', inputHash: 'hash', state: 'INPUT_READY',
      acceptedAt: new Date().toISOString(), verification: { sameOwner: true },
      canonicalJobSpec: { processing: { outputMode: 'kubus.private-output/1' } },
    }] }; }, transitionProviderComputeJobOnce: async () => undefined } as never,
    jobs: { authorizePilotJob: (id: string) => { events.push('authorize:' + id); }, ensureJobQuiescent: vi.fn() } as never,
    config: {} as never, logger: { warn: vi.fn() } as never,
  } as never, vi.fn() as never, vi.fn() as never);
  await runtime.tick();
  expect(events).toEqual(['lookup', 'authorize:' + jobId]);
  expect(f.store.snapshot().jobs!.unrelated).toEqual(child);
});

it('a recovered queued pilot child remains idle until a process-local server confirmation', async () => {
  const { PilotProvider } = await import('../src/compute/pilotProvider.js');
  const f = await fixture();
  const events: string[] = [];
  await f.store.update(state => {
    state.nodeId = 'synthetic-provider';
    state.pilotProviders = { [jobId]: { id: jobId, nodeId: 'synthetic-provider', inputCid: 'cid', inputHash: 'hash',
      receivedAt: new Date().toISOString(), phase: 'owned' } };
    state.jobs = { recovered: {
      id: 'recovered', type: 'spatial.reconstruct', capability: 'spatial.reconstruct', state: 'queued', stage: 'queued',
      progress: 0, input: { captureId, remoteComputeJobId: jobId }, createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), logs: [],
    } };
  });
  const jobs = new JobRuntime({ store: f.store, captureStore: f.captures, kubo: {} as never,
    logger: { warn: vi.fn() } as never, dataRoot: f.root, concurrency: 1,
    participationGate: { assertUsefulOperation: vi.fn(async () => undefined) } as never,
    workerAuth: { issue: async () => 'synthetic' } as never });
  await (jobs as unknown as { dispatch(): Promise<void> }).dispatch();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(jobs.get('recovered').state).toBe('queued');
  const pilot = new PilotProvider({
    store: f.store,
    api: {
      getProviderComputeJobs: async () => { events.push('lookup'); return { jobs: [{
        id: jobId, providerNodeId: 'synthetic-provider', inputCid: 'cid', inputHash: 'hash', state: 'INPUT_READY',
        acceptedAt: new Date().toISOString(), verification: { sameOwner: true, requesterEncryptionPublicKey: 'synthetic' },
        canonicalJobSpec: { processing: { outputMode: 'kubus.private-output/1' } },
      }] }; },
      transitionProviderComputeJobOnce: async () => undefined,
    } as never,
    jobs: { authorizePilotJob: (id: string) => { events.push('authorize:' + id); jobs.authorizePilotJob(id); }, ensureJobQuiescent: vi.fn() } as never,
    config: {} as never, logger: { warn: vi.fn() } as never,
  } as never, async () => { throw new Error('unexpected preparation'); }, async () => undefined);
  await pilot.tick();
  expect(events).toEqual(['lookup', 'authorize:' + jobId]);
  for (let i = 0; i < 10 && jobs.get('recovered').state === 'queued'; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  expect(jobs.get('recovered').state).toBe('failed');
  expect(jobs.get('recovered').error?.code).toBe('worker_unavailable');
});
