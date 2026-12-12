import crypto from 'node:crypto';
import { KubusApiClient } from '../src/backend/kubusApiClient.js';
import { BearerAuthProvider } from '../src/backend/operatorAuth.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import stableStringify from 'json-stable-stringify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteComputeJob } from '../src/backend/models.js';
import { ComputeIdentityService } from '../src/compute/computeIdentity.js';
import {
  PROVIDER_CLEANUP_SCHEMA, ProviderCleanupAttestor, cleanupAttestationMessage, verifyProviderCleanupAttestation,
  type ProviderCleanupPayload,
} from '../src/compute/providerCleanupAttestation.js';
import { RemoteComputeRuntime } from '../src/compute/remoteComputeRuntime.js';
import { LocalStore } from '../src/state/localStore.js';
import { canonicalPinCid } from '../src/utils/cid.js';
import { syntheticCid } from './fixtures/contentIds.js';

const jobId = '8a1d0c61-2e5d-4a3f-9d52-3f1f0f0a0b01';
const localId = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
const providerNodeId = '66666666-6666-4666-8666-666666666666';
const inputHash = 'a'.repeat(64);
const roots: string[] = [];
let store: LocalStore;
let identity: ComputeIdentityService;
let signingKey: string;
let clock: number;

beforeEach(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kubus-attestation-'));
  roots.push(root);
  store = new LocalStore(path.join(root, 'state.json'));
  await store.load();
  await store.update(state => { state.nodeId = providerNodeId; });
  identity = new ComputeIdentityService(store);
  signingKey = (await identity.publicIdentity()).signingPublicKey;
  clock = Date.parse('2026-11-27T10:00:00.000Z');
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

function job(state = 'COMPLETED', extra: Record<string, unknown> = {}): RemoteComputeJob {
  return {
    id: jobId, providerNodeId, type: 'spatial.reconstruct', protocolVersion: 'kubus.compute/1', jobSpecVersion: 'kubus.spatial-job/1', requirements: {},
    inputCid: syntheticCid('input'), inputBytes: 10, inputHash, inputKeyEnvelope: {}, canonicalJobSpec: { processing: { outputMode: 'kubus.private-output/1' } },
    jobSpecHash: 'b'.repeat(64), state, createdAt: '2026-11-27T09:00:00.000Z', expiresAt: '', outputCids: [], verification: { providerSigningPublicKey: signingKey },
    ...extra,
  } as RemoteComputeJob;
}

/** The local journals of a provider that took the job, ran it, cleaned up and released its sealed outputs. */
async function tidyProvider(overrides: { sealedReleased?: boolean; plaintext?: 'complete' | 'blocked'; workJournal?: 'complete' | 'blocked'; journalReason?: string; workRemoved?: boolean } = {}) {
  const cid = canonicalPinCid(syntheticCid('sealed-1'));
  await store.update(state => {
    state.remoteJobs = { [jobId]: { backendJobId: jobId, role: 'provider', state: 'OUTPUT_READY', updatedAt: '', localJobId: localId,
      cleanup: { version: 1, inputCid: 'bafyinput', expiresAt: '2030-01-01T00:00:00.000Z', requested: true, plaintext: overrides.plaintext ?? 'complete',
        inputPins: 'removed', inputPinReleasePending: false, receivedAt: '2026-11-27T09:01:00.000Z', decryptedInputRemoved: true } } };
    state.jobs = { [localId]: { id: localId, input: { remoteComputeJobId: jobId }, state: 'completed', startedAt: '2026-11-27T09:02:00.000Z', completedAt: '2026-11-27T09:30:00.000Z' } };
    state.jobCleanup = { [localId]: { version: 1, jobId: localId, type: 'spatial.reconstruct', state: overrides.workJournal ?? 'complete', workerAttempted: true, removed: overrides.workRemoved ?? true, updatedAt: '', ...(overrides.journalReason ? { reason: overrides.journalReason } : {}) } };
    state.privateComputeCids = { [cid]: { jobId, role: 'private_output', createdAt: '', pinOwner: `provider-output:${jobId}`, ...(overrides.sealedReleased === false ? {} : { releasedAt: '2026-11-27T09:40:00.000Z' }) } };
    state.managedPins = { [cid]: { cid, ownership: 'created', owners: {}, state: overrides.sealedReleased === false ? 'release_pending' : 'released',
      releaseReceipts: { [`provider-output:${jobId}`]: overrides.sealedReleased === false ? null : '2026-11-27T09:40:00.000Z' }, updatedAt: '' } };
    const input = canonicalPinCid(syntheticCid('input'));
    state.managedPins[input] = { cid: input, ownership: 'created', owners: {}, state: 'released',
      releaseReceipts: { [`provider-input:${jobId}`]: new Date(clock).toISOString() }, updatedAt: '' };
  });
}

function attestor(submit: ReturnType<typeof vi.fn>) {
  return new ProviderCleanupAttestor({
    store, nodeId: () => store.snapshot().nodeId, now: () => clock,
    logger: { warn: vi.fn(), info: vi.fn() },
    sign: payload => identity.signProviderCleanup(payload), submit: submit as never,
  });
}

async function signedFor(payload: ProviderCleanupPayload) {
  return { payload, signature: await identity.signProviderCleanup(payload) };
}

function payloadFor(overrides: Partial<ProviderCleanupPayload> = {}): ProviderCleanupPayload {
  return {
    schema: PROVIDER_CLEANUP_SCHEMA, jobId, providerNodeId, inputHash, finalState: 'COMPLETED', receivedAt: '2026-11-27T09:01:00.000Z',
    workerStartedAt: null, workerFinishedAt: null, cancelledAt: null,
    inputPins: 'removed', items: { decryptedInput: 'deleted', workDirectory: 'deleted', plaintextOutputs: 'deleted', sealedOutputs: 'deleted' }, outputPins: 'released',
    state: 'complete', reason: null, completedAt: '2026-11-27T10:00:00.000Z', ...overrides,
  };
}

describe('provider cleanup attestation signature', () => {
  it('is signed over a domain-prefixed canonical payload that verifies against the pinned provider key', async () => {
    const attestation = await signedFor(payloadFor());
    expect(cleanupAttestationMessage(attestation.payload).toString('utf8').startsWith(`${PROVIDER_CLEANUP_SCHEMA}\n`)).toBe(true);
    expect(verifyProviderCleanupAttestation(job(), attestation)).toEqual(attestation.payload);
  });

  it('a job receipt signature cannot stand for an attestation, nor the reverse (domain separation)', async () => {
    const payload = payloadFor();
    const receiptStyle = await identity.signPayload(payload as unknown as Record<string, unknown>);
    expect(() => verifyProviderCleanupAttestation(job(), { payload, signature: receiptStyle })).toThrow('provider_cleanup_signature_invalid');
    const cleanupSignature = await identity.signProviderCleanup(payload);
    const publicKey = crypto.createPublicKey({ key: Buffer.from(signingKey, 'base64'), format: 'der', type: 'spki' });
    expect(crypto.verify(null, Buffer.from(stableStringify(payload) ?? ''), publicKey, Buffer.from(cleanupSignature, 'base64'))).toBe(false);
  });

  it('rejects a statement for another job, provider, input or state, a tampered item, an inconsistent state and a foreign key', async () => {
    const good = await signedFor(payloadFor());
    const cases: Array<[string, RemoteComputeJob | unknown, string]> = [
      ['job', job('COMPLETED', { id: '8a1d0c61-2e5d-4a3f-9d52-3f1f0f0a0b02' }), 'provider_cleanup_job_mismatch'],
      ['provider', job('COMPLETED', { providerNodeId: '77777777-7777-4777-8777-777777777777' }), 'provider_cleanup_provider_mismatch'],
      ['input', job('COMPLETED', { inputHash: 'c'.repeat(64) }), 'provider_cleanup_input_mismatch'],
      ['state', job('FAILED'), 'provider_cleanup_state_mismatch'],
      ['not terminal', job('RUNNING'), 'provider_cleanup_state_mismatch'],
      ['no key', job('COMPLETED', { verification: {} }), 'provider_cleanup_key_unavailable'],
    ];
    for (const [label, view, code] of cases) {
      expect(() => verifyProviderCleanupAttestation(view as RemoteComputeJob, good), label).toThrow(code);
    }
    const tampered = { payload: { ...good.payload, items: { ...good.payload.items, decryptedInput: 'not_present' } }, signature: good.signature };
    expect(() => verifyProviderCleanupAttestation(job(), tampered)).toThrow('provider_cleanup_signature_invalid');
    const lying = await signedFor(payloadFor({ items: { ...payloadFor().items, workDirectory: 'failed' }, state: 'complete' }));
    expect(() => verifyProviderCleanupAttestation(job(), lying)).toThrow('provider_cleanup_state_inconsistent');
    const other = crypto.generateKeyPairSync('ed25519');
    const foreign = { payload: good.payload, signature: crypto.sign(null, cleanupAttestationMessage(good.payload), other.privateKey).toString('base64') };
    expect(() => verifyProviderCleanupAttestation(job(), foreign)).toThrow('provider_cleanup_signature_invalid');
    expect(() => verifyProviderCleanupAttestation(job(), { payload: { ...good.payload, schema: 'kubus.provider-cleanup/2' }, signature: good.signature })).toThrow('provider_cleanup_schema_invalid');
    expect(() => verifyProviderCleanupAttestation(job(), null)).toThrow('provider_cleanup_attestation_malformed');
  });
});

describe('provider cleanup attestor', () => {
  it('builds a complete statement from the journals once the job is terminal, signs it and has it accepted', async () => {
    await tidyProvider();
    const submit = vi.fn(async (_id: string, _body: unknown) => ({ jobId, state: 'complete' }));
    await attestor(submit).attest(job('COMPLETED'));
    expect(submit).toHaveBeenCalledTimes(1);
    const [id, body] = submit.mock.calls[0] as unknown as [string, { nodeId: string; attestation: { payload: ProviderCleanupPayload; signature: string } }];
    expect(id).toBe(jobId);
    expect(body.nodeId).toBe(providerNodeId);
    expect(body.attestation.payload).toMatchObject({
      schema: PROVIDER_CLEANUP_SCHEMA, jobId, providerNodeId, inputHash, finalState: 'COMPLETED', state: 'complete', reason: null, outputPins: 'released',
      items: { decryptedInput: 'deleted', workDirectory: 'deleted', plaintextOutputs: 'deleted', sealedOutputs: 'deleted' },
      receivedAt: '2026-11-27T09:01:00.000Z', workerStartedAt: '2026-11-27T09:02:00.000Z', workerFinishedAt: '2026-11-27T09:30:00.000Z', cancelledAt: null,
    });
    expect(verifyProviderCleanupAttestation(job('COMPLETED'), body.attestation).state).toBe('complete');
    expect(store.snapshot().providerCleanupAttestations?.[jobId]).toMatchObject({ status: 'accepted' });
    // Nothing is re-sent for a job whose complete statement was accepted.
    await attestor(submit).attest(job('COMPLETED'));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('never attests a job that is not terminal, so nothing is claimed while the sealed output must still be available', async () => {
    await tidyProvider();
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    for (const state of ['MATCHED', 'ACCEPTED', 'INPUT_READY', 'RUNNING', 'OUTPUT_READY']) await attestor(submit).attest(job(state));
    expect(submit).not.toHaveBeenCalled();
    expect(store.snapshot().providerCleanupAttestations).toBeUndefined();
  });
  it('a partial input journal cannot attest deletion without the recorded outcome', async () => {
    await tidyProvider();
    await store.update(state => {
      Reflect.deleteProperty((state.remoteJobs![jobId] as { cleanup: object }).cleanup, 'decryptedInputRemoved');
    });
    const submit = vi.fn();
    await attestor(submit).attest(job('COMPLETED'));
    expect(submit.mock.calls[0]![1].attestation.payload).toMatchObject({
      state: 'failed', items: { decryptedInput: 'unresolved' },
    });
  });
  it('does not claim work deletion when outputs exist and the journal recorded no deletion', async () => {
    await tidyProvider({ workRemoved: false });
    const submit = vi.fn();
    await attestor(submit).attest(job('COMPLETED', { outputCids: [syntheticCid('sealed-1')] }));
    expect(submit.mock.calls[0]![1].attestation.payload).toMatchObject({
      state: 'failed', items: { workDirectory: 'unresolved', plaintextOutputs: 'unresolved' },
    });
  });
  it('missing expected child or output receipts are unresolved after a partial restore', async () => {
    await tidyProvider();
    const submit = vi.fn().mockResolvedValue({ jobId, state: 'failed' });
    const view = job('COMPLETED', { outputCids: [syntheticCid('sealed-1'), syntheticCid('sealed-2')] });
    await store.update(state => { state.jobs = {}; });
    await attestor(submit).attest(view);
    expect(submit.mock.calls[0]![1].attestation.payload).toMatchObject({ state: 'failed', outputPins: 'unresolved',
      items: { workDirectory: 'unresolved', sealedOutputs: 'unresolved' } });
    await tidyProvider();
    await attestor(submit).attest(view);
    expect(submit.mock.calls[1]![1].attestation.payload).toMatchObject({ state: 'failed', outputPins: 'unresolved',
      items: { workDirectory: 'deleted' } });
  });

  it.each(['child', 'owner', 'both', 'input'])('reconciles %s evidence before submission even after losing the private ledger', async source => {
    await tidyProvider();
    await store.update(state => {
      state.privateComputeCids = {};
      const cid = canonicalPinCid(syntheticCid('sealed-1'));
      delete state.managedPins![cid];
      if (source === 'child' || source === 'both') Object.assign(state.jobs![localId]!, { output: { privateOutput: { blobs: [{ cid }] } } });
      if (source !== 'child') state.managedPins![cid] = { cid, ownership: 'created', state: 'pinned', updatedAt: '',
        owners: { [`provider-${source === 'input' ? 'input' : 'output'}:${jobId}`]: { createdAt: '' } } };
    });
    const submit = vi.fn();
    await attestor(submit).attest(job('FAILED'));
    expect(submit.mock.calls[0]![1].attestation.payload).toMatchObject({ state: 'failed',
      ...(source === 'input' ? { inputPins: 'unresolved' } : { outputPins: 'unresolved' }) });
  });

  it.each(['', 'garbage', '{}', '{"jobId":"other","state":"complete"}', JSON.stringify({ jobId, state: 'failed' })])(
    'keeps the identical signature through restart after a 2xx non-receipt %s', async response => {
      await tidyProvider();
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(response))
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { jobId, state: 'complete' } })));
      const api = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('synthetic'), retries: 0 });
      const send = vi.fn(api.submitProviderCleanupAttestation.bind(api));
      await attestor(send).attest(job());
      store = new LocalStore(path.join(roots[0]!, 'state.json'));
      await store.load();
      expect(store.snapshot().providerCleanupAttestations![jobId]!.status).toBe('pending');
      clock += 6000;
      await attestor(send).retryDue();
      expect(fetch.mock.calls[1]![1]!.body).toEqual(fetch.mock.calls[0]![1]!.body);
      expect(store.snapshot().providerCleanupAttestations![jobId]!.status).toBe('accepted');
    });

  it('replaces rejected legacy evidence with a fresh signature and a strictly later time', async () => {
    await tidyProvider();
    const old = await signedFor(payloadFor());
    Reflect.deleteProperty(old.payload, 'inputPins');
    await store.update(state => {
      state.providerCleanupAttestations = { [jobId]: { ...old, status: 'pending', attempts: 0,
        createdAt: old.payload.completedAt, nextAttemptAt: old.payload.completedAt } };
    });
    const submit = vi.fn().mockRejectedValueOnce(Object.assign(new Error('old'), { status: 422 })).mockResolvedValue({});
    await attestor(submit).retryDue();
    await attestor(submit).attest(job());
    const next = submit.mock.calls[1]![1].attestation;
    expect(verifyProviderCleanupAttestation(job(), next).inputPins).toBe('removed');
    expect(Date.parse(next.payload.completedAt)).toBeGreaterThan(clock);
    expect(store.snapshot().providerCleanupAttestations![jobId]!.previousRejected?.signature).toBe(old.signature);
  });


  it('states a failure as failed with a reason, and replaces it only with a better statement', async () => {
    await tidyProvider({ sealedReleased: false });
    const submit = vi.fn(async (_id: string, body: unknown) => ({ jobId, state: (body as { attestation: { payload: ProviderCleanupPayload } }).attestation.payload.state }));
    const instance = attestor(submit);
    await instance.attest(job('COMPLETED'));
    expect(submit.mock.calls[0]![1]).toMatchObject({ attestation: { payload: { state: 'failed', outputPins: 'unresolved', items: { sealedOutputs: 'unresolved', decryptedInput: 'deleted' }, reason: 'sealed_outputs_not_cleaned' } } });
    // Still failing on the next poll: the same failure is not sent again.
    await instance.attest(job('COMPLETED'));
    expect(submit).toHaveBeenCalledTimes(1);
    // The operator enabled pin release and the retry succeeded: a complete statement supersedes it.
    await tidyProvider({ sealedReleased: true });
    clock += 60_000;
    await instance.attest(job('COMPLETED'));
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]![1]).toMatchObject({ attestation: { payload: { state: 'complete', outputPins: 'released' } } });
    await instance.attest(job('COMPLETED'));
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('a job cleaned after its worker was replaced is attested complete with the worker_restarted reason, not as a plain delete', async () => {
    await tidyProvider({ journalReason: 'worker_restarted' });
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    await attestor(submit).attest(job('COMPLETED'));
    const body = submit.mock.calls[0]![1] as { attestation: { payload: ProviderCleanupPayload; signature: string } };
    expect(body.attestation.payload).toMatchObject({ state: 'complete', reason: 'worker_restarted', items: { workDirectory: 'deleted', plaintextOutputs: 'deleted' } });
    expect(verifyProviderCleanupAttestation(job('COMPLETED'), body.attestation).reason).toBe('worker_restarted');
  });

  it('worker_restarted is attested even when the work directory was already gone (nothing removed)', async () => {
    await tidyProvider({ journalReason: 'worker_restarted', workRemoved: false });
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    await attestor(submit).attest(job('COMPLETED'));
    const body = submit.mock.calls[0]![1] as { attestation: { payload: ProviderCleanupPayload; signature: string } };
    expect(body.attestation.payload).toMatchObject({ state: 'complete', reason: 'worker_restarted', items: { workDirectory: 'not_present' } });
  });

  it('plaintext that is still blocked or a work directory still being cleaned is stated as failed, never as deleted', async () => {
    await tidyProvider({ plaintext: 'blocked', workJournal: 'blocked' });
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    await attestor(submit).attest(job('FAILED'));
    expect(submit.mock.calls[0]![1]).toMatchObject({ attestation: { payload: { finalState: 'FAILED', state: 'failed', items: { decryptedInput: 'failed', workDirectory: 'failed', plaintextOutputs: 'failed' } } } });
  });

  it.each(['pending', 'unresolved'])('signs %s input pins even if no outputs exist', async inputPins => {
    await tidyProvider();
    await store.update(state => {
      state.privateComputeCids = {};
      delete state.managedPins![canonicalPinCid(syntheticCid('sealed-1'))];
      Object.assign((state.remoteJobs![jobId] as { cleanup: object }).cleanup, { inputPins, inputPinReleasePending: true });
    });
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    await attestor(submit).attest(job('FAILED'));
    expect(submit.mock.calls[0]![1]).toMatchObject({ attestation: { payload: { state: 'failed', inputPins, outputPins: 'not_present' } } });
  });

  it('does not turn a never accepted timeout into an outstanding provider hold', async () => {
    const submit = vi.fn(async () => ({}));
    await attestor(submit).attest(job('EXPIRED', { acceptedAt: null }));
    expect(submit).not.toHaveBeenCalled();
  });

  it('absence of a journal does not prove pin removal', async () => {
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    await attestor(submit).attest(job('DECLINED'));
    expect(submit.mock.calls[0]![1]).toMatchObject({ attestation: { payload: { state: 'failed', inputPins: 'unresolved', outputPins: 'unresolved',
      items: { decryptedInput: 'unresolved', workDirectory: 'unresolved', plaintextOutputs: 'unresolved', sealedOutputs: 'unresolved' } } } });
  });

  it('records a cancelled job with the time it was cancelled, kept stable across retries', async () => {
    await tidyProvider();
    const submit = vi.fn(async (_id: string, _body: unknown) => { throw Object.assign(new Error('offline'), { status: 503 }); });
    const instance = attestor(submit);
    await instance.attest(job('CANCELLED'));
    const first = store.snapshot().providerCleanupAttestations![jobId]!.payload.cancelledAt;
    expect(first).toBe('2026-11-27T10:00:00.000Z');
    clock += 3_600_000;
    await instance.retryDue();
    expect(store.snapshot().providerCleanupAttestations![jobId]!.payload.cancelledAt).toBe(first);
  });

  it('keeps an unaccepted statement, retries it with growing backoff, survives a restart and stops once it is accepted', async () => {
    await tidyProvider();
    const submit = vi.fn(async (_id: string, _body: unknown) => { throw Object.assign(new Error('backend down'), { status: 503 }); });
    await attestor(submit).attest(job('COMPLETED'));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(store.snapshot().providerCleanupAttestations![jobId]).toMatchObject({ status: 'pending', attempts: 1, lastError: '503' });
    // Not due yet.
    await attestor(submit).retryDue();
    expect(submit).toHaveBeenCalledTimes(1);
    // A new process (new attestor over the same persisted store) retries after the backoff.
    clock += 6_000;
    await attestor(submit).retryDue();
    expect(submit).toHaveBeenCalledTimes(2);
    const second = Date.parse(store.snapshot().providerCleanupAttestations![jobId]!.nextAttemptAt) - clock;
    expect(second).toBeGreaterThanOrEqual(10_000);
    submit.mockResolvedValueOnce({ jobId, state: 'complete' } as never);
    clock += 60_000;
    await attestor(submit).retryDue();
    expect(store.snapshot().providerCleanupAttestations![jobId]).toMatchObject({ status: 'accepted' });
    clock += 3_600_000;
    await attestor(submit).retryDue();
    expect(submit).toHaveBeenCalledTimes(3);
    // The statement sent on every retry is the one signed at the time, byte for byte.
    expect(submit.mock.calls[0]![1]).toEqual(submit.mock.calls[2]![1]);
  });

  it('a statement the backend refuses for good is not retried forever', async () => {
    await tidyProvider();
    const submit = vi.fn(async (_id: string, _body: unknown) => { throw Object.assign(new Error('bad'), { status: 422, details: { code: 'COMPUTE_CLEANUP_INVALID' } }); });
    const instance = attestor(submit);
    await instance.attest(job('COMPLETED'));
    expect(store.snapshot().providerCleanupAttestations![jobId]).toMatchObject({ status: 'rejected', lastError: 'COMPUTE_CLEANUP_INVALID' });
    clock += 86_400_000;
    await instance.retryDue();
    await instance.attest(job('COMPLETED'));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('another provider\'s job view is never attested', async () => {
    await tidyProvider();
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    await attestor(submit).attest(job('COMPLETED', { providerNodeId: '77777777-7777-4777-8777-777777777777' }));
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('provider runtime: sealed outputs and the attestation follow the job, not the output', () => {
  function runtime(pinRm: ReturnType<typeof vi.fn>, submit: ReturnType<typeof vi.fn>, jobs: RemoteComputeJob[] = []) {
    const ensureJobQuiescent = vi.fn(async () => undefined);
    const transition = vi.fn();
    const list = vi.fn(async () => ({ jobs }));
    const instance = new RemoteComputeRuntime({
      api: { getProviderComputeJobs: list, submitProviderCleanupAttestation: submit, transitionProviderComputeJob: transition } as never,
      kubo: { pinRm, pinLs: vi.fn(async () => ({ Keys: {} })), pinAdd: vi.fn() } as never,
      store, config: { localDataPath: roots[0], managedPinReleaseEnabled: true, offerRemoteCompute: true } as never, captures: {} as never,
      jobs: { ensureJobQuiescent } as never, gate: {} as never, identity, transport: {} as never,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });
    return Object.assign(instance, { list, transition }) as unknown as {
      list: typeof list; transition: typeof transition; hasProviderWork(): boolean; pollProvider(): Promise<number>;
      updateSettings(value: { paused: boolean }): Promise<unknown>; handleProviderJob(job: RemoteComputeJob): Promise<void>;
    };
  }

  async function sealedJournal() {
    const cid = canonicalPinCid(syntheticCid('sealed-1'));
    await store.update(state => {
      state.remoteJobs = { [jobId]: { backendJobId: jobId, role: 'provider', state: 'OUTPUT_READY', updatedAt: '', cleanup: { version: 1, inputCid: 'bafyinput',
        expiresAt: '2030-01-01T00:00:00.000Z', requested: true, plaintext: 'complete', inputPinReleasePending: false, receivedAt: '2026-11-27T09:01:00.000Z' } } };
      state.privateComputeCids = { [cid]: { jobId, role: 'private_output', createdAt: '', pinOwner: `provider-output:${jobId}` } };
      state.managedPins = { [cid]: { cid, ownership: 'created', owners: { [`provider-output:${jobId}`]: { createdAt: '' } }, state: 'pinned', updatedAt: '' } };
    });
    return cid;
  }

  it.each(['COMPLETED', 'DISPUTED', 'FAILED', 'DECLINED', 'CANCELLED', 'EXPIRED'])(
    'H/I: %s releases the second pin after losing the first response, never transitions and sleeps', async state => {
      const first = await sealedJournal();
      const second = canonicalPinCid(syntheticCid('sealed-2'));
      await store.update(data => {
        data.privateComputeCids![second] = { ...data.privateComputeCids![first]! };
        data.managedPins![second] = { ...data.managedPins![first]!, cid: second };
      });
      const remove = vi.fn().mockRejectedValueOnce(Object.assign(new Error('lost'), { outcomeUncertain: true }))
        .mockResolvedValueOnce(undefined);
      const submit = vi.fn(async (_id: string, _body: unknown) => ({ jobId, state: 'failed' }));
      const provider = runtime(remove, submit, [job(state, { outputCids: [first, second] })]);
      await provider.updateSettings({ paused: true });
      expect(provider.hasProviderWork()).toBe(true);
      await provider.pollProvider();
      expect(remove.mock.calls).toEqual([[first], [second]]);
      expect(provider.transition).not.toHaveBeenCalled();
      expect(store.snapshot().managedPins![first]!.state).toBe('release_uncertain');
      expect(store.snapshot().privateComputeCids![first]!.releasedAt).toBeUndefined();
      expect(store.snapshot().privateComputeCids![second]!.releasedAt).toBeTruthy();
      expect(submit.mock.calls[0]![1]).toMatchObject({ attestation: { payload: { state: 'failed', outputPins: 'unresolved' } } });
      expect(provider.hasProviderWork()).toBe(false);
      await provider.pollProvider();
      expect(provider.list).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(2);
    });

  it('H/I: a later second receipt does not wake the same unresolved first pin forever', async () => {
    const first = await sealedJournal();
    const remove = vi.fn().mockRejectedValueOnce(new Error('unanswered')).mockResolvedValueOnce(undefined);
    const submit = vi.fn(async () => ({ jobId, state: 'failed' }));
    const provider = runtime(remove, submit, [job('COMPLETED')]);
    await provider.updateSettings({ paused: true });
    await provider.pollProvider();
    expect(provider.hasProviderWork()).toBe(false);
    const second = canonicalPinCid(syntheticCid('sealed-later'));
    const owner = 'provider-output:' + jobId;
    await store.update(data => {
      data.privateComputeCids![second] = { jobId, role: 'private_output', createdAt: '', pinOwner: owner };
      data.managedPins![second] = { cid: second, ownership: 'created', owners: { [owner]: { createdAt: '' } }, state: 'pinned', updatedAt: '' };
    });
    expect(provider.hasProviderWork()).toBe(true);
    await provider.pollProvider();
    expect(remove.mock.calls).toEqual([[first], [second]]);
    expect(provider.hasProviderWork()).toBe(false);
    expect(provider.transition).not.toHaveBeenCalled();
  });

  it('G/H: the paused provider waits for a decision, then wakes for missing evidence', async () => {
    await sealedJournal();
    const provider = runtime(vi.fn(), vi.fn(), [job('OUTPUT_READY')]);
    await provider.updateSettings({ paused: true });
    await provider.pollProvider();
    expect(provider.hasProviderWork()).toBe(true);
    await store.update(data => { Object.assign(data.remoteJobs![jobId]!, { state: 'COMPLETED' }); });
    expect(provider.hasProviderWork()).toBe(true);
  });

  it('polls an owned OUTPUT_READY job through terminal cleanup after a paused restart', async () => {
    await sealedJournal();
    const remove = vi.fn();
    const submit = vi.fn();
    await runtime(remove, submit, [job('OUTPUT_READY')]).updateSettings({ paused: true });
    const restarted = runtime(remove, submit, [job('COMPLETED')]);
    await restarted.pollProvider();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('keeps the sealed output pinned and says nothing while the result waits for the requester, then releases and attests once COMPLETED', async () => {
    const cid = await sealedJournal();
    const pinRm = vi.fn(async () => undefined);
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    const provider = runtime(pinRm, submit);
    await provider.handleProviderJob(job('OUTPUT_READY'));
    await provider.handleProviderJob(job('OUTPUT_READY'));
    expect(pinRm).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(store.snapshot().managedPins?.[cid]?.state).toBe('pinned');
    expect(store.snapshot().privateComputeCids?.[cid]?.releasedAt).toBeUndefined();

    await provider.handleProviderJob(job('COMPLETED'));
    expect(pinRm).toHaveBeenCalledWith(cid);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![1]).toMatchObject({ nodeId: providerNodeId, attestation: { payload: { finalState: 'COMPLETED', outputPins: 'released', items: { sealedOutputs: 'deleted' } } } });
  });

  it('a failed unpin on a terminal job is attested as failed and still surfaces as a failure to retry', async () => {
    await sealedJournal();
    const pinRm = vi.fn(async () => { throw Object.assign(new Error('rpc offline'), { kuboResponseComplete: true }); });
    const submit = vi.fn(async (_id: string, _body: unknown) => ({}));
    await expect(runtime(pinRm, submit).handleProviderJob(job('FAILED'))).rejects.toThrow('rpc offline');
    expect(submit.mock.calls[0]![1]).toMatchObject({ attestation: { payload: { finalState: 'FAILED', state: 'failed', outputPins: 'unresolved' } } });
  });
});
