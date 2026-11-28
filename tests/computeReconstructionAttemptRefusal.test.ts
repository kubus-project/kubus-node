import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KubusApiError } from '../src/backend/kubusApiClient.js';
import { RemoteComputeRuntime } from '../src/compute/remoteComputeRuntime.js';
import { PRIVATE_OUTPUT_PROTOCOL } from '../src/compute/privateOutputTransport.js';
import { LocalStore } from '../src/state/localStore.js';

/**
 * The generic compute route (`POST /api/compute/jobs`) refuses a private-output job with 403 COMPUTE_RECONSTRUCTION_ATTEMPT_REQUIRED
 * (contract section 8, ruling 21). The local caller must see that as a readable local error with its own code, not as the
 * backend's message wrapped in a 500. Every other job, and every other 403, is left as it was.
 */

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const PRIVATE_PROVIDER = { nodeId: 'synthetic-provider', encryptionPublicKey: 'synthetic-key', privateOutputProtocol: PRIVATE_OUTPUT_PROTOCOL };

async function fixture(createError?: unknown) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-compute-refusal-'));
  roots.push(root);
  const store = new LocalStore(path.join(root, 'state.json'));
  await store.load();
  const api = {
    createRemoteComputeJob: vi.fn(async (_payload: Record<string, unknown>): Promise<unknown> => {
      if (createError !== undefined) throw createError;
      return { id: 'synthetic-job', state: 'PENDING' };
    }),
  };
  const runtime = new RemoteComputeRuntime({
    store, kubo: {}, config: { localDataPath: root }, api,
    transport: { encryptCapture: async () => ({ inputCid: 'synthetic-input', inputBytes: 1, inputHash: 'h', inputKeyEnvelope: {}, jobSpec: {} }) },
    gate: { assertUsefulOperation: async () => undefined },
    jobs: {}, captures: {}, identity: {}, logger: { warn: vi.fn(), info: vi.fn() },
  } as never);
  return { runtime, api, store };
}

const request = (privateOutput: boolean | undefined) => ({
  authorization: 'Bearer synthetic-user-token', captureId: 'synthetic-capture', provider: PRIVATE_PROVIDER, requirements: {},
  ...(privateOutput === undefined ? {} : { privateOutput }),
});

describe('the generic compute route refuses private output', () => {
  it('a private-output job the backend refuses is a readable local error with its own code', async () => {
    const { runtime, api } = await fixture(new KubusApiError('Kubus API POST /api/compute/jobs failed with HTTP 403', 403, { success: false, code: 'COMPUTE_RECONSTRUCTION_ATTEMPT_REQUIRED' }));
    const failure = await runtime.requestJob(request(true) as never).then(() => undefined, (error: unknown) => error) as (Error & { statusCode?: number; code?: string; details?: Record<string, unknown> }) | undefined;
    expect(api.createRemoteComputeJob).toHaveBeenCalledTimes(1);
    expect(api.createRemoteComputeJob.mock.calls[0]![0]).toMatchObject({ jobSpec: { outputMode: PRIVATE_OUTPUT_PROTOCOL } });
    expect(failure?.statusCode).toBe(403);
    expect(failure?.code).toBe('compute_reconstruction_attempt_required');
    expect(failure?.message).toBe('compute_reconstruction_attempt_required');
    expect(failure?.details).toMatchObject({ reason: expect.stringContaining('reconstruction attempt') });
    expect(failure).not.toBeInstanceOf(KubusApiError);
  });

  it('the backend names the code under errorCode too, and that is read the same way', async () => {
    const { runtime } = await fixture(new KubusApiError('refused', 403, { success: false, errorCode: 'COMPUTE_RECONSTRUCTION_ATTEMPT_REQUIRED' }));
    await expect(runtime.requestJob(request(true) as never)).rejects.toMatchObject({ statusCode: 403, code: 'compute_reconstruction_attempt_required' });
  });

  it('any other 403 from the compute route is passed on as it was', async () => {
    const refusal = new KubusApiError('forbidden', 403, { success: false, code: 'SOMETHING_ELSE' });
    const { runtime } = await fixture(refusal);
    await expect(runtime.requestJob(request(true) as never)).rejects.toBe(refusal);
  });

  it('a refusal the backend gives before it creates the job leaves the encrypted input record as it was', async () => {
    const { runtime, store } = await fixture(new KubusApiError('refused', 403, { success: false, code: 'COMPUTE_RECONSTRUCTION_ATTEMPT_REQUIRED' }));
    const before = { role: 'encrypted_input' as const, createdAt: '2026-11-28T00:00:00.000Z', submissionState: 'prepared' as const };
    await store.update(state => { (state.privateComputeCids ??= {})['synthetic-input'] = { ...before }; });
    await expect(runtime.requestJob(request(true) as never)).rejects.toMatchObject({ code: 'compute_reconstruction_attempt_required' });
    expect(store.snapshot().privateComputeCids!['synthetic-input']).toEqual(before);
  });

  it('any other failure of the submission still retains the encrypted input for reconciliation', async () => {
    const { runtime, store } = await fixture(new KubusApiError('upstream lost the response', 500, { success: false }));
    await store.update(state => { (state.privateComputeCids ??= {})['synthetic-input'] = { role: 'encrypted_input', createdAt: '2026-11-28T00:00:00.000Z', submissionState: 'prepared' }; });
    await expect(runtime.requestJob(request(true) as never)).rejects.toThrow('upstream lost the response');
    expect(store.snapshot().privateComputeCids!['synthetic-input']).toMatchObject({ submissionState: 'unconfirmed', submissionReconciliationRequired: true });
  });

  it('a job without private output is not refused by the route and carries no output mode', async () => {
    const { runtime, api } = await fixture();
    await runtime.requestJob(request(undefined) as never);
    expect(api.createRemoteComputeJob).toHaveBeenCalledTimes(1);
    const payload = api.createRemoteComputeJob.mock.calls[0]![0] as { jobSpec: Record<string, unknown> };
    expect(payload.jobSpec).not.toHaveProperty('outputMode');
  });
});
