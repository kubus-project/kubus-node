import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KubusApiError } from '../src/backend/kubusApiClient.js';
import { RemoteComputeRuntime } from '../src/compute/remoteComputeRuntime.js';
import { PRIVATE_OUTPUT_PROTOCOL } from '../src/compute/privateOutputTransport.js';
import { ManagedPins, canonicalPinCid } from '../src/ipfs/managedPins.js';
import { LocalStore } from '../src/state/localStore.js';
import { completedKuboError } from './fixtures/kuboErrors.js';
import { syntheticCid } from './fixtures/contentIds.js';

/**
 * A private-output job is made by a reconstruction attempt only, where the mask review gates it. The generic compute route
 * (`POST /api/compute/jobs`) refuses every such job with 403 COMPUTE_RECONSTRUCTION_ATTEMPT_REQUIRED, so this Node refuses the
 * request itself, before the capture is encrypted or pinned, and the first test pins that. The local caller sees a readable
 * local error with its own code, not the backend's message wrapped in a 500.
 *
 * The rest of the file drives the backend's own refusal with that code, for a job that does not ask for private output. The Node
 * no longer sends such a job, but a refusal with that code is still read the same way, and the encrypted input the submission
 * pinned is still released (or left listed as pending while pin release is switched off), so nothing is forgotten. Every other
 * job, and every other 403, is left as it was.
 */

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const PRIVATE_PROVIDER = { nodeId: 'synthetic-provider', encryptionPublicKey: 'synthetic-key', privateOutputProtocol: PRIVATE_OUTPUT_PROTOCOL };
const cid = syntheticCid('compute-refusal-input');
const refusal = () => new KubusApiError('Kubus API POST /api/compute/jobs failed with HTTP 403', 403, { success: false, code: 'COMPUTE_RECONSTRUCTION_ATTEMPT_REQUIRED' });

interface FixtureOptions { createError?: unknown; pinAddError?: unknown; releaseEnabled?: boolean }

async function fixture(options: FixtureOptions = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-compute-refusal-'));
  roots.push(root);
  const store = new LocalStore(path.join(root, 'state.json'));
  await store.load();
  const pins = new Set<string>();
  const kubo = {
    pinLs: vi.fn(async () => ({ Keys: Object.fromEntries([...pins].map(value => [value, { Type: 'recursive' }])) })),
    pinAdd: vi.fn(async (value: string) => { if (options.pinAddError !== undefined) throw options.pinAddError; pins.add(value); }),
    pinRm: vi.fn(async (value: string) => { pins.delete(value); }),
  };
  const config = { localDataPath: root, managedPinReleaseEnabled: options.releaseEnabled === true };
  const api = {
    createRemoteComputeJob: vi.fn(async (_payload: Record<string, unknown>): Promise<unknown> => {
      if (options.createError !== undefined) throw options.createError;
      return { id: 'synthetic-job', state: 'PENDING' };
    }),
  };
  // Mirrors PrivatePayloadTransport.encryptCapture: the record and the pin are taken under the owner the caller chose, before any job exists.
  const transport = {
    encryptCapture: vi.fn(async (_captureId: string, _providerNodeId: string, _key: string, encryptOptions: { pinOwner?: string } = {}) => {
      const pinOwner = encryptOptions.pinOwner;
      if (!pinOwner) throw new Error('synthetic transport requires the caller to choose the pin owner');
      await store.update(state => { (state.privateComputeCids ??= {})[cid] = { role: 'encrypted_input', createdAt: new Date().toISOString(), pinOwner, submissionState: 'prepared' }; });
      await new ManagedPins(kubo as never, store).acquire(cid, pinOwner);
      return { inputCid: cid, inputBytes: 1, inputHash: 'h', inputKeyEnvelope: {}, jobSpec: {} };
    }),
  };
  const runtime = new RemoteComputeRuntime({
    store, kubo, config, api, transport,
    gate: { assertUsefulOperation: async () => undefined },
    jobs: {}, captures: {}, identity: {}, logger: { warn: vi.fn(), info: vi.fn() },
  } as never);
  return { runtime, api, store, kubo, pins, config, transport };
}

const request = (privateOutput: boolean | undefined) => ({
  authorization: 'Bearer synthetic-user-token', captureId: 'synthetic-capture', provider: PRIVATE_PROVIDER, requirements: {},
  ...(privateOutput === undefined ? {} : { privateOutput }),
});

describe('the generic compute route refuses private output', () => {
  it('a private-output job is refused before anything is encrypted, pinned or sent to the backend', async () => {
    const { runtime, api, transport, kubo, pins } = await fixture();
    const failure = await runtime.requestJob(request(true) as never).then(() => undefined, (error: unknown) => error) as (Error & { statusCode?: number; code?: string; details?: Record<string, unknown> }) | undefined;
    expect(failure?.statusCode).toBe(403);
    expect(failure?.code).toBe('compute_reconstruction_attempt_required');
    expect(failure?.message).toBe('compute_reconstruction_attempt_required');
    expect(failure?.details).toMatchObject({ reason: expect.stringContaining('reconstruction attempt') });
    expect(failure).not.toBeInstanceOf(KubusApiError);
    expect(transport.encryptCapture).not.toHaveBeenCalled();
    expect(kubo.pinAdd).not.toHaveBeenCalled();
    expect(pins.size).toBe(0);
    expect(api.createRemoteComputeJob).not.toHaveBeenCalled();
  });

  it('the backend names the code under errorCode too, and that is read the same way', async () => {
    const { runtime } = await fixture({ createError: new KubusApiError('refused', 403, { success: false, errorCode: 'COMPUTE_RECONSTRUCTION_ATTEMPT_REQUIRED' }) });
    await expect(runtime.requestJob(request(undefined) as never)).rejects.toMatchObject({ statusCode: 403, code: 'compute_reconstruction_attempt_required' });
  });

  it('any other 403 from the compute route is passed on as it was', async () => {
    const other = new KubusApiError('forbidden', 403, { success: false, code: 'SOMETHING_ELSE' });
    const { runtime } = await fixture({ createError: other });
    await expect(runtime.requestJob(request(undefined) as never)).rejects.toBe(other);
  });

  it('a refusal releases the encrypted input the submission pinned, once pin release is on', async () => {
    const { runtime, api, store, kubo, pins } = await fixture({ createError: refusal(), releaseEnabled: true });
    await expect(runtime.requestJob(request(undefined) as never)).rejects.toMatchObject({ code: 'compute_reconstruction_attempt_required' });
    expect(api.createRemoteComputeJob).toHaveBeenCalledTimes(1);
    expect(kubo.pinRm).toHaveBeenCalledWith(canonicalPinCid(cid));
    expect(pins.size).toBe(0);
    expect(store.snapshot().privateComputeCids![cid]!.releasedAt).toBeDefined();
    expect(store.snapshot().managedPins![canonicalPinCid(cid)]!.state).toBe('released');
    expect(runtime.cleanupDiagnostics()).toMatchObject({ managedInputUnpinsPending: 0, requesterSubmissionsUnconfirmed: 0 });
  });

  it('with pin release switched off, the refused input stays listed as a pending release and is counted, then released by the reconcile pass', async () => {
    const { runtime, kubo, pins, store, config } = await fixture({ createError: refusal() });
    await expect(runtime.requestJob(request(undefined) as never)).rejects.toMatchObject({ code: 'compute_reconstruction_attempt_required' });
    expect(kubo.pinRm).not.toHaveBeenCalled();
    expect(pins.has(canonicalPinCid(cid))).toBe(true);
    const managed = store.snapshot().managedPins![canonicalPinCid(cid)]!;
    expect(managed.state).toBe('release_pending');
    expect(Object.keys(managed.owners)).toHaveLength(0);
    expect(runtime.cleanupDiagnostics().managedInputUnpinsPending).toBe(1);
    config.managedPinReleaseEnabled = true;
    await runtime.reconcileProviderCleanup();
    expect(kubo.pinRm).toHaveBeenCalledWith(canonicalPinCid(cid));
    expect(pins.size).toBe(0);
    expect(runtime.cleanupDiagnostics().managedInputUnpinsPending).toBe(0);
  });

  it('a refusal whose pin release fails still reports the refusal, and the failed release stays listed for the retry', async () => {
    const { runtime, kubo, store, config } = await fixture({ createError: refusal(), releaseEnabled: true });
    kubo.pinRm.mockRejectedValueOnce(completedKuboError('synthetic pin RPC offline'));
    await expect(runtime.requestJob(request(undefined) as never)).rejects.toMatchObject({ code: 'compute_reconstruction_attempt_required' });
    expect(store.snapshot().managedPins![canonicalPinCid(cid)]!.state).toBe('release_pending');
    expect(runtime.cleanupDiagnostics().managedInputUnpinsPending).toBe(1);
    await runtime.reconcileProviderCleanup();
    expect(config.managedPinReleaseEnabled).toBe(true);
    expect(runtime.cleanupDiagnostics().managedInputUnpinsPending).toBe(0);
  });

  it('a submission that fails while its input is being pinned leaves no pin unlisted', async () => {
    const { runtime, api, kubo, store } = await fixture({ pinAddError: new Error('synthetic pin add failure') });
    await expect(runtime.requestJob(request(undefined) as never)).rejects.toThrow('synthetic pin add failure');
    expect(api.createRemoteComputeJob).not.toHaveBeenCalled();
    expect(kubo.pinRm).not.toHaveBeenCalled();
    expect(store.snapshot().managedPins![canonicalPinCid(cid)]!.state).toBe('release_pending');
    expect(runtime.cleanupDiagnostics().managedInputUnpinsPending).toBe(1);
  });

  it('any other failure of the submission still retains the encrypted input for reconciliation', async () => {
    const { runtime, kubo, pins, store } = await fixture({ createError: new KubusApiError('upstream lost the response', 500, { success: false }), releaseEnabled: true });
    await expect(runtime.requestJob(request(undefined) as never)).rejects.toThrow('upstream lost the response');
    expect(store.snapshot().privateComputeCids![cid]).toMatchObject({ submissionState: 'unconfirmed', submissionReconciliationRequired: true });
    expect(kubo.pinRm).not.toHaveBeenCalled();
    expect(pins.has(canonicalPinCid(cid))).toBe(true);
    expect(runtime.cleanupDiagnostics().requesterSubmissionsUnconfirmed).toBe(1);
  });

  it('a job without private output is not refused by the route and carries no output mode', async () => {
    const { runtime, api } = await fixture();
    await runtime.requestJob(request(undefined) as never);
    expect(api.createRemoteComputeJob).toHaveBeenCalledTimes(1);
    const payload = api.createRemoteComputeJob.mock.calls[0]![0] as { jobSpec: Record<string, unknown> };
    expect(payload.jobSpec).not.toHaveProperty('outputMode');
  });
});
