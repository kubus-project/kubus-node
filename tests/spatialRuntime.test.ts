import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CaptureStore } from '../src/captures/captureStore.js';
import { JobRuntime } from '../src/jobs/jobRuntime.js';
import { PINNED_WEIGHTS_SHA256 } from '../src/captures/faceMasking.js';
import { CapabilityRegistry } from '../src/capabilities/registry.js';
import { validateSpatialManifest } from '../src/spatial/models.js';
import { LocalStore } from '../src/state/localStore.js';
import { MIN_VIEWS_FOR_RECONSTRUCTION } from '../src/spatial/nerfstudioAdapter.js';
import { AnalyticsStore } from '../src/analytics/analyticsStore.js';
import { syntheticCid } from './fixtures/contentIds.js';

const dirs: string[] = [];

/** A minimal but adapter-valid kubus.capture/1 file set: enough posed, intrinsics-complete frames to clear the reconstruction floor. */
function validCaptureFiles(): Array<{ path: string; contentBase64: string }> {
  const frames = Array.from({ length: MIN_VIEWS_FOR_RECONSTRUCTION }, (_, index) => ({
    index,
    rgbPath: `rgb/${String(index).padStart(5, '0')}.jpg`,
    poseTranslation: [index * 0.1, 0, 0],
    poseRotation: [0, 0, 0, 1],
    intrinsics: { width: 1920, height: 1080, fx: 1400.5, fy: 1400.5, cx: 960, cy: 540 },
    timestampNanos: 1000 + index,
    depthAvailable: false,
  }));
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  return [
    ...frames.map((f) => ({ path: f.rgbPath, contentBase64: jpgBytes })),
    {
      path: 'frames.json',
      contentBase64: Buffer.from(JSON.stringify({ schema: 'kubus.capture.frames/1', frames })).toString('base64'),
    },
  ];
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);

/** Waits for the job's async dispatch (including its state-file writes) to fully settle, rather than a fixed sleep that can race directory cleanup. */
async function waitForTerminal(jobs: { get: (id: string) => { state: string }; health?: () => { running: number } }, jobId: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!TERMINAL_STATES.has(jobs.get(jobId).state) || (jobs.health?.().running ?? 0) > 0) {
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not reach a terminal state within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // The state flips to terminal inside the same store.update() call that
  // performs the write; give the microtask queue one more turn so that call
  // has fully returned before the test (and its afterEach cleanup) proceeds.
  await new Promise((resolve) => setTimeout(resolve, 5));
}

// The job's state flips to terminal inside patchJob, before that call has
// persisted; the matching analytics event is recorded only after it returns.
// A fixed grace period after the state flip is therefore a race on a slow
// disk, so wait for the condition itself.
async function waitFor(condition: () => boolean, description: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${description} did not happen within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('private spatial runtime', () => {
  it('allows local processing during a backend outage and reports the actual worker failure', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-spatial-')); dirs.push(dir);
    const store = new LocalStore(path.join(dir, 'state.json')); await store.load();
    const captures = new CaptureStore(dir, store);
    const capture = await captures.create({ schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(), metadata: { intrinsics: true }, files: validCaptureFiles() });
    expect(capture.private).toBe(true);
    expect(store.snapshot().desiredCids).toEqual([]);
    const jobs = new JobRuntime({ store, captureStore: captures, kubo: {} as never, logger: { warn: () => undefined } as never, dataRoot: dir, concurrency: 1,
      participationGate: { assertUsefulOperation: async () => { throw Object.assign(new Error('backend offline'), { code: 'NETWORK_PARTICIPATION_REQUIRED' }); } } as never,
      workerAuth: { issue: async () => 'token' } as never,
    });
    await jobs.start();
    const job = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    await waitForTerminal(jobs, job.id);
    expect(jobs.get(job.id).state).toBe('failed');
    expect(jobs.get(job.id).error?.code).toBe('worker_unavailable');
    await expect(jobs.create('spatial.reconstruct', { captureId: capture.id, remoteComputeJobId: 'network-assignment' }))
      .rejects.toMatchObject({ code: 'NETWORK_PARTICIPATION_REQUIRED' });
    expect(jobs.list()).toHaveLength(1);
  });

  it('rejects dispatch against a configured worker the shared registry knows is unreachable, without a raw fetch attempt', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-spatial-')); dirs.push(dir);
    const store = new LocalStore(path.join(dir, 'state.json')); await store.load();
    const captures = new CaptureStore(dir, store);
    const capture = await captures.create({ schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(), metadata: { intrinsics: true }, files: validCaptureFiles() });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/health')) return Promise.reject(new Error('connect ECONNREFUSED'));
      throw new Error(`unexpected fetch to ${url}`);
    });
    const capabilities = new CapabilityRegistry({ id: async () => ({ ID: 'peer' }) } as never, 'http://kubus-spatial-worker:8790');

    const jobs = new JobRuntime({
      store, captureStore: captures, kubo: {} as never, logger: { warn: () => undefined } as never,
      dataRoot: dir, concurrency: 1, workerUrl: 'http://kubus-spatial-worker:8790',
      participationGate: { assertUsefulOperation: async () => undefined } as never,
      workerAuth: { issue: async () => 'token' } as never,
      capabilities,
    });
    await jobs.start();
    const job = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    await waitForTerminal(jobs, job.id);

    expect(jobs.get(job.id).state).toBe('failed');
    expect(jobs.get(job.id).error?.code).toBe('worker_unavailable');
    expect(fetchSpy.mock.calls.every(([input]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url.endsWith('/health');
    })).toBe(true);
  });

  it('dispatches to the worker once the shared registry confirms it is ready, instead of rejecting a stale-unavailable cache', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-spatial-')); dirs.push(dir);
    const store = new LocalStore(path.join(dir, 'state.json')); await store.load();
    const captures = new CaptureStore(dir, store);
    const capture = await captures.create({ schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(), metadata: { intrinsics: true }, files: validCaptureFiles() });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'ready', cleanupProtocol: 1, workerInstanceId: '44444444-4444-4444-8444-444444444444', faceMasking: true, faceMaskingPolicy: 'blur-all/1', faceReviewImages: true, gpu: { available: true, name: 'RTX 3080 Ti' }, capabilities: ['spatial.reconstruct'],
        }), { status: 200 }));
      }
      if (url.endsWith('/v1/jobs/cancel')) {
        const request = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ ...request, cleanupProtocol: 1, quiescent: true }));
      }
      if (url.endsWith('/v1/process')) {
        // A worker attempt was actually made — the eligibility check did not
        // reject this job against a stale cache.
        return Promise.resolve(new Response(JSON.stringify({ error: 'training_backend_unreachable' }), { status: 503 }));
      }
      throw new Error(`unexpected fetch to ${url}`);
    });
    const capabilities = new CapabilityRegistry({ id: async () => ({ ID: 'peer' }) } as never, 'http://kubus-spatial-worker:8790');

    const jobs = new JobRuntime({
      store, captureStore: captures, kubo: {} as never, logger: { warn: () => undefined } as never,
      dataRoot: dir, concurrency: 1, workerUrl: 'http://kubus-spatial-worker:8790',
      participationGate: { assertUsefulOperation: async () => undefined } as never,
      workerAuth: { issue: async () => 'token' } as never,
      capabilities,
    });
    await jobs.start();
    const job = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    await waitForTerminal(jobs, job.id);

    // Failed via the worker's own response, not the pre-flight eligibility gate.
    expect(jobs.get(job.id).state).toBe('failed');
    expect(jobs.get(job.id).error?.code).toBe('worker_unsupported');
  });

  it('completes a local job and records analytics while backend participation is unavailable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-spatial-')); dirs.push(dir);
    const store = new LocalStore(path.join(dir, 'state.json')); await store.load();
    const captures = new CaptureStore(dir, store);
    const capture = await captures.create({ schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(), metadata: { intrinsics: true }, files: validCaptureFiles() });
    const analytics = new AnalyticsStore(path.join(dir, 'analytics.json'));
    await analytics.load();

    let outputDirectory = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ready', cleanupProtocol: 1, workerInstanceId: '44444444-4444-4444-8444-444444444444', faceMasking: true, faceMaskingPolicy: 'blur-all/1', faceReviewImages: true, gpu: { available: true, name: 'RTX 3080 Ti' }, capabilities: ['spatial.reconstruct'] }), { status: 200 });
      }
      if (url.endsWith('/v1/jobs/cancel')) {
        const request = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ ...request, cleanupProtocol: 1, quiescent: true }));
      }
      if (url.endsWith('/v1/process')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        outputDirectory = body.outputDirectory;
        await fs.mkdir(outputDirectory, { recursive: true });
        await fs.writeFile(path.join(outputDirectory, 'result.ply'), Buffer.alloc(1234, 1));
        return new Response(JSON.stringify({
          variants: [{ role: 'spatial_archive', path: 'result.ply', mimeType: 'application/octet-stream', format: 'ply', storageClass: 'cold' }],
          processing: { protocol: 'kubus.spatial-job/1', workerVersion: 'kubus-spatial-worker/1', reconstruction: { engine: 'nerfstudio', method: 'splatfacto', iterations: 1000, outputFormat: 'ply' } },
          provenance: { photos: { usable: 1 }, faceMasking: { photos: { ran: true, images: 1, weightsSha256: PINNED_WEIGHTS_SHA256 } } },
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch to ${url}`);
    });
    const capabilities = new CapabilityRegistry({ id: async () => ({ ID: 'peer' }) } as never, 'http://kubus-spatial-worker:8790');

    const jobs = new JobRuntime({
      store, captureStore: captures,
      kubo: { pinAdd: async () => undefined, pinLs: async () => ({ Keys: {} }), addFileStreamed: async () => ({ Hash: syntheticCid('output') }), addBytes: async () => ({ Hash: syntheticCid('manifest') }) } as never,
      logger: { warn: () => undefined } as never,
      dataRoot: dir, concurrency: 1, workerUrl: 'http://kubus-spatial-worker:8790',
      participationGate: { assertUsefulOperation: async () => { throw new Error('backend offline and participation lease expired'); } } as never,
      workerAuth: { issue: async () => 'token' } as never,
      capabilities,
      analytics,
    });
    await jobs.start();
    const job = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    await waitForTerminal(jobs, job.id);

    expect(jobs.get(job.id).state).toBe('completed');
    await waitFor(() => analytics.query('24h')[0]?.processing.completed === 1, 'completed analytics event');
    const buckets = analytics.query('24h');
    expect(buckets).toHaveLength(1);
    expect(buckets[0]!.processing.started).toBe(1);
    expect(buckets[0]!.processing.completed).toBe(1);
    expect(buckets[0]!.processing.totalInputBytes).toBe(capture.sizeBytes);
    expect(buckets[0]!.processing.totalOutputBytes).toBe(1234);
    expect(buckets[0]!.processing.totalDurationMs).toBeGreaterThanOrEqual(0);
    await analytics.flush();
  });

  it('records cancelled processing analytics and stage for a user-cancelled job', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-spatial-')); dirs.push(dir);
    const store = new LocalStore(path.join(dir, 'state.json')); await store.load();
    const captures = new CaptureStore(dir, store);
    const capture = await captures.create({ schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(), metadata: { intrinsics: true }, files: validCaptureFiles() });
    const analytics = new AnalyticsStore(path.join(dir, 'analytics.json'));
    await analytics.load();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ready', cleanupProtocol: 1, workerInstanceId: '44444444-4444-4444-8444-444444444444', faceMasking: true, faceMaskingPolicy: 'blur-all/1', faceReviewImages: true, gpu: { available: true, name: 'RTX 3080 Ti' }, capabilities: ['spatial.reconstruct'] }), { status: 200 });
      }
      if (url.endsWith('/v1/jobs/cancel')) {
        const request = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ ...request, cleanupProtocol: 1, quiescent: true }));
      }
      if (url.endsWith('/v1/process')) {
        // Never resolves on its own - only the cancellation's abort ends it,
        // simulating a real in-flight training run getting cancelled.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            expect(store.snapshot().jobs?.[job.id]).toMatchObject({ state: 'cancelled' });
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      }
      throw new Error(`unexpected fetch to ${url}`);
    });
    const capabilities = new CapabilityRegistry({ id: async () => ({ ID: 'peer' }) } as never, 'http://kubus-spatial-worker:8790');

    const jobs = new JobRuntime({
      store, captureStore: captures,
      kubo: { pinAdd: async () => undefined, pinLs: async () => ({ Keys: {} }), addFileStreamed: async () => ({ Hash: syntheticCid('output') }), addBytes: async () => ({ Hash: syntheticCid('manifest') }) } as never,
      logger: { warn: () => undefined } as never,
      dataRoot: dir, concurrency: 1, workerUrl: 'http://kubus-spatial-worker:8790',
      participationGate: { assertUsefulOperation: async () => undefined } as never,
      workerAuth: { issue: async () => 'token' } as never,
      capabilities,
      analytics,
    });
    await jobs.start();
    const job = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });

    const deadline = Date.now() + 2000;
    while (jobs.get(job.id).stage !== 'training' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(jobs.get(job.id).stage).toBe('training');

    const cancelled = await jobs.cancel(job.id);
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.stage).toBe('cancelled');
    expect(jobs.health().running).toBe(0);
    await jobs.cancel(job.id);

    const buckets = analytics.query('24h');
    expect(buckets).toHaveLength(1);
    expect(buckets[0]!.processing.started).toBe(1);
    expect(buckets[0]!.processing.cancelled).toBe(1);
    expect(buckets[0]!.processing.completed).toBe(0);
    await analytics.flush();
  });

  it('does not cancel an operation when its terminal state cannot be persisted; retry is safe', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-cancel-persist-')); dirs.push(dir);
    const store = new LocalStore(path.join(dir, 'state.json')); await store.load();
    const captures = new CaptureStore(dir, store);
    const capture = await captures.create({ schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(), metadata: {}, files: validCaptureFiles() });
    const jobs = new JobRuntime({ store, captureStore: captures, kubo: {} as never,
      logger: { warn: () => undefined } as never, dataRoot: dir, concurrency: 0,
      participationGate: { assertUsefulOperation: async () => undefined } as never,
      workerAuth: { issue: async () => 'synthetic' } as never });
    const job = await jobs.create('spatial.reconstruct', { captureId: capture.id });
    const fail = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('synthetic storage failure'));
    await expect(jobs.cancel(job.id)).rejects.toThrow('synthetic storage failure');
    expect(jobs.get(job.id).state).toBe('queued');
    expect(jobs.get(job.id).logs.filter(log => log.message === 'Job cancelled')).toHaveLength(0);
    fail.mockRestore();
    await jobs.cancel(job.id);
    const disk = new LocalStore(path.join(dir, 'state.json')); await disk.load();
    expect(disk.snapshot().jobs?.[job.id]).toMatchObject({ state: 'cancelled' });
    await jobs.cancel(job.id);
    expect(jobs.get(job.id).logs.filter(log => log.message === 'Job cancelled')).toHaveLength(1);
  });

  it('validates the versioned renderer-neutral spatial manifest', () => {
    expect(validateSpatialManifest({ schema: 'kubus.spatial/1', type: 'gaussianSplat', id: 's1', artworkId: 'a1', captureId: 'c1', captureProvenance: { source: 'localCapture', captureId: 'c1' }, capturedAt: '2026-08-10T00:00:00Z', createdAt: '2026-08-10T00:00:00Z', variants: [{ role: 'spatial_mobile', cid: 'cid', sizeBytes: 1, mimeType: 'application/octet-stream', format: 'spz', storageClass: 'warm' }], processing: { protocol: 'kubus.spatial-job/1', workerVersion: 'kubus-spatial-worker/1', reconstruction: { engine: 'nerfstudio', method: 'splatfacto', iterations: 15000, outputFormat: 'spz' } } }).schema).toBe('kubus.spatial/1');
  });
});

describe('reconstruction preconditions', () => {
  /** A JobRuntime with no worker: nothing here should ever reach one. */
  async function runtimeFor(files: Array<{ path: string; contentBase64: string }>, concurrency = 1) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-precondition-')); dirs.push(dir);
    const store = new LocalStore(path.join(dir, 'state.json')); await store.load();
    const captures = new CaptureStore(dir, store);
    const capture = await captures.create({
      schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(),
      metadata: { intrinsics: true }, files,
    });
    const jobs = new JobRuntime({
      store, captureStore: captures, kubo: {} as never, logger: { warn: () => undefined } as never,
      dataRoot: dir, concurrency, workerUrl: 'http://kubus-spatial-worker:8790',
      participationGate: { assertUsefulOperation: async () => undefined } as never,
      workerAuth: { issue: async () => 'token' } as never,
    });
    return { jobs, captures, capture, store };
  }

  it('refuses new processing until a blocked cleanup has been reviewed or retried', async () => {
    const { jobs, capture, store } = await runtimeFor(validCaptureFiles(), 0);
    await store.update(state => { state.jobCleanup = { old: { version: 1, jobId: 'old', type: 'spatial.reconstruct',
      state: 'blocked', workerAttempted: true, updatedAt: new Date().toISOString() } }; });
    await expect(jobs.create('spatial.reconstruct', { captureId: capture.id })).rejects.toMatchObject({ code: 'worker_cleanup_pending' });
    expect(jobs.list()).toHaveLength(0);
    expect(jobs.health()).toMatchObject({ cleanupPending: 1, cleanupBlocked: 1 });
  });

  it('refuses to queue a reconstruction when the capture lost files after it was stored', async () => {
    const { jobs, capture } = await runtimeFor(validCaptureFiles());
    // Exactly the production failure: the manifest still names the frame, the
    // directory no longer holds it.
    await fs.rm(path.join(capture.directory, 'rgb/00000.jpg'), { force: true });

    await expect(jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'capture_package_incomplete' });
    expect(jobs.list()).toHaveLength(0);
  });

  it('refuses to queue a reconstruction for a capture with no frames.json', async () => {
    const { jobs, capture } = await runtimeFor([
      { path: 'rgb/00000.jpg', contentBase64: Buffer.from([0xff, 0xd8]).toString('base64') },
    ]);

    await expect(jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'capture_frames_missing' });
    expect(jobs.list()).toHaveLength(0);
  });

  it('answers a second Process tap with the attempt already in flight', async () => {
    // Nothing is dispatched, so the first attempt stays queued and the race
    // the user actually triggers — two taps before anything finishes — is
    // what is tested.
    const { jobs, capture } = await runtimeFor(validCaptureFiles(), 0);

    const first = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    const second = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });

    expect(jobs.get(first.id).state).toBe('queued');
    expect(second.id).toBe(first.id);
    expect(jobs.list()).toHaveLength(1);
  });

  it('simultaneous Process requests reserve exactly one reconstruction', async () => {
    const { jobs, capture } = await runtimeFor(validCaptureFiles(), 0);

    // Arriving together, not one after the other: every request is past its
    // first await before any has inserted a job.
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' })));

    expect(new Set(results.map((job) => job.id)).size).toBe(1);
    expect(jobs.list()).toHaveLength(1);
  });

  it('refuses simultaneous requests for a broken capture without queuing anything', async () => {
    const { jobs, capture } = await runtimeFor(validCaptureFiles(), 0);
    await fs.rm(path.join(capture.directory, 'rgb/00000.jpg'), { force: true });

    const results = await Promise.allSettled([
      jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' }),
      jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' }),
    ]);

    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(jobs.list()).toHaveLength(0);
  });

  it('does not make requests for unrelated captures wait on each other', async () => {
    const { jobs, captures, capture } = await runtimeFor(validCaptureFiles(), 0);
    const other = await captures.create({
      schema: 'kubus.capture/1', artworkId: 'art-1', capturedAt: new Date().toISOString(),
      metadata: {}, files: validCaptureFiles(),
    });
    // Holds the first capture's inspection open; the second must not queue
    // behind it.
    const inspect = captures.inspect.bind(captures);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(captures, 'inspect').mockImplementation(async (id) => {
      if (id === capture.id) await held;
      return inspect(id);
    });

    const slow = jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    const fast = await jobs.create('spatial.reconstruct', { captureId: other.id, artworkId: 'art-1' });
    expect(fast.input.captureId).toBe(other.id);
    release();
    await slow;
    expect(jobs.list()).toHaveLength(2);
  });

  it('allows a deliberate new attempt once the previous one has ended', async () => {
    const { jobs, capture } = await runtimeFor(validCaptureFiles(), 0);
    const first = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    await jobs.cancel(first.id);

    const second = await jobs.create('spatial.reconstruct', { captureId: capture.id, artworkId: 'art-1' });
    expect(second.id).not.toBe(first.id);
    expect(jobs.get(second.id).state).toBe('queued');
  });
});
