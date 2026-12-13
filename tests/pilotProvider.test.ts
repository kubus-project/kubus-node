import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteComputeJob } from '../src/backend/models.js';
import type { PilotProvider, PilotRecord } from '../src/compute/pilotProvider.js';
import { TERMINAL_JOB_STATES, verifyProviderCleanupAttestation, type ProviderCleanupAttestation } from '../src/compute/providerCleanupAttestation.js';
import { RemoteComputeRuntime } from '../src/compute/remoteComputeRuntime.js';
import { ManagedPins, canonicalPinCid } from '../src/ipfs/managedPins.js';
import { JobRuntime } from '../src/jobs/jobRuntime.js';
import { LocalStore, type LocalState } from '../src/state/localStore.js';
import { syntheticCid } from './fixtures/contentIds.js';

const id = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const nodeId = 'synthetic-provider';
const input = canonicalPinCid(syntheticCid('input'));
const output = canonicalPinCid(syntheticCid('sealed'));
const extra = canonicalPinCid(syntheticCid('extra'));
const at = '2026-01-01T00:00:00.000Z';
let now = Date.parse(at) + 600000;
beforeEach(() => { vi.spyOn(Date, 'now').mockImplementation(() => now); });
afterEach(() => { vi.restoreAllMocks(); });

let empty: string;
beforeAll(async () => { empty = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-empty-')); });
afterAll(async () => { await fs.rm(empty, { recursive: true, force: true }); });
const directory = () => fs.mkdtemp(path.join(empty, 'case-'));

function fixture(phase?: PilotRecord['phase'], root = empty) {
  let state = new LocalStore('').snapshot();
  state.nodeId = nodeId;
  const calls: string[] = [];
  const fail = { index: -1 };
  function step(label: string) {
    calls.push(label);
    if (calls.length === fail.index) throw new Error('injected ' + label);
  }
  const store = {
    snapshot: () => structuredClone(state),
    update: async (change: (next: LocalState) => void) => {
      const next = structuredClone(state);
      change(next);
      step('save');
      state = next;
    },
  };
  const job = {
    id, state: 'MATCHED', acceptedAt: null, expiresAt: at, inputCid: input, inputHash: 'a'.repeat(64), inputBytes: 4,
    providerNodeId: nodeId, type: 'spatial.reconstruct', canonicalJobSpec: { processing: { outputMode: 'kubus.private-output/1' } },
    verification: { sameOwner: true, requesterEncryptionPublicKey: 'synthetic' }, outputCids: [],
  } as unknown as RemoteComputeJob;
  const listed = [job];
  const replies: RemoteComputeJob[] = [job];
  const writes: string[] = [];
  const pilotPosts: string[] = [];
  const sent: ProviderCleanupAttestation[] = [];
  let onGate: (() => Promise<void>) | undefined;
  const api = {
    getProviderComputeJobs: async (_node: string, _states: string[], target?: string) => {
      step(target ? 'lookup' : 'list');
      if (target && target !== id) throw new Error('wrong id');
      return { jobs: structuredClone(target ? replies : listed) };
    },
    transitionProviderComputeJob: async (key: string, { state }: { state: string }) => {
      writes.push(key + '/' + state);
      step(state);
    },
    transitionProviderComputeJobOnce: async (key: string, payload: { state: string }) => { pilotPosts.push('transition:' + payload.state); return api.transitionProviderComputeJob(key, payload); },
    submitProviderComputeOutput: async () => { step('submit'); },
    submitProviderComputeOutputOnce: async () => { pilotPosts.push('output'); step('submit'); },
    submitProviderCleanupAttestation: async (_key: string, body: { attestation: ProviderCleanupAttestation }) => {
      sent.push(body.attestation);
      step('deliver');
      return { jobId: id, state: body.attestation.payload.state };
    },
    submitProviderCleanupAttestationOnce: async (key: string, body: { attestation: ProviderCleanupAttestation }) => { pilotPosts.push('cleanup'); return api.submitProviderCleanupAttestation(key, body); },
  };
  const kubo = {
    pinLs: async () => { step('inspect'); return { Keys: {} }; },
    pinAdd: async () => step('pin'),
    pinRm: async (cid: string) => step('remove ' + cid),
    cat: async () => { step('download'); return new Uint8Array(); },
  };
  const config = { localDataPath: root, offerRemoteCompute: true, remoteComputePaused: false, remoteComputeMaxConcurrency: 1,
    remoteComputeMaxQueueDepth: 0, remoteComputeMaxInputBytes: 1024, managedPinReleaseEnabled: true };
  const child = { id: 'child', state: 'completed', input: { remoteComputeJobId: id },
    output: { privateOutput: { manifestCid: output, blobs: [{ cid: output }] } } };
  const deps = {
    api, store, config, kubo, logger: { warn: vi.fn(), info: vi.fn() },
    captures: { registerRemote: async (capture: { id: string }) => store.update(s => { (s.captures ??= {})[capture.id] = capture; }) },
    jobs: {
      ensureJobQuiescent: async () => { step('quiet'); },
      create: async () => { step('create'); await store.update(s => { (s.jobs ??= {}).child = child; }); return child; },
      createPilot: async (_type: string, _input: Record<string, unknown>, _pilotJobId: string) => {
        step('create'); await store.update(s => { (s.jobs ??= {}).child = child; }); return child;
      },
      authorizePilotJob: vi.fn(),
      get: () => child,
    },
    identity: { signPayload: async () => { step('sign output'); return 'receipt'; },
      signProviderCleanup: async () => { step('sign'); return 'signature'; } },
    gate: { assertUsefulOperation: async () => { step('gate'); await onGate?.(); } },
    transport: { decryptToDirectory: async (_data: unknown, _key: unknown, dir: string) => {
      step('decrypt');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'capture.json'), JSON.stringify({ artworkId: 'synthetic', files: [] }));
    } },
  };
  let runtime = new RemoteComputeRuntime(deps as never);
  const poller = () => runtime as unknown as { pilot: PilotProvider; pollProvider(): Promise<number> };
  const record = () => state.pilotProviders?.[id];
  if (phase) {
    if (phase === 'owned') state.jobs = { child };
    state.pilotProviders = { [id]: { id, nodeId, phase, receivedAt: at, inputCid: input, inputHash: job.inputHash } };
  }
  function pin(cid: string, owner: string) {
    (state.managedPins ??= {})[cid] = { cid, ownership: 'created', owners: { [owner]: { createdAt: at } }, state: 'pinned', updatedAt: at };
  }
  return { store, job, child, record, pin, state: () => state, calls, fail, writes, pilotPosts, api, replies, listed, config, sent, kubo,
    manager: new ManagedPins(kubo, store as never, { allowUnpin: true }),
    diagnostics: () => runtime.cleanupDiagnostics(), poll: () => poller().pollProvider(),
    offer: () => poller().pilot.offer(job, runtime.settings()),
    pilotOffer: (settings: Parameters<PilotProvider['offer']>[1]) => poller().pilot.offer(job, settings),
    setGateHook: (hook: () => Promise<void>) => { onGate = hook; },
    tick: () => poller().pilot.tick(),
    restart() { state = JSON.parse(JSON.stringify(state)); runtime = new RemoteComputeRuntime(deps as never); } };
}

// For every cell replay the same step with each individual request or save failing once.
const matrix = (['intended', 'owned', 'cleaned', 'signed', 'finished', 'review'] as const).flatMap(phase =>
  ['MATCHED', 'ACCEPTED', 'INPUT_READY', 'RUNNING', 'OUTPUT_READY', 'REQUESTED', 'VERIFYING', 'VERIFIED',
    ...TERMINAL_JOB_STATES, ...TERMINAL_JOB_STATES.map(s => s + '/none'), 'EXPIRED/unknown', 'empty', 'wrong'].flatMap(answer =>
    [false, true].map(restart => ({ phase, answer, restart }))));

it.each(matrix)('$phase × $answer × restart=$restart', async ({ phase, answer, restart }) => {
  const [status, accepted] = answer.split('/') as [string, string?];
  const final = TERMINAL_JOB_STATES.some(s => s === status);
  const local = phase === 'signed' || phase === 'cleaned' ? 'owned' : phase;
  const silent = local === 'review' || local === 'finished';
  const live = ['ACCEPTED', 'INPUT_READY', 'RUNNING', 'OUTPUT_READY'].includes(status);
  const events = silent ? [] : ['lookup'];
  let expected: string | undefined = local;
  if (local === 'intended' && (live || (final && !accepted))) { events.push('save'); expected = 'owned'; }
  if (local === 'intended' && final && accepted === 'none') { events.push('save'); expected = undefined; }
  if (phase === 'owned' && final) events.push('quiet', 'save');
  if (phase === 'cleaned' && final) events.push('sign', 'save');
  if (phase === 'signed' && final) { events.push('deliver', 'save'); expected = 'finished'; }
  if (phase === 'owned' && status === 'ACCEPTED') events.push('INPUT_READY');
  if (phase === 'owned' && status === 'INPUT_READY') events.push('RUNNING');
  if (phase === 'owned' && status === 'RUNNING') events.push('sign output', 'submit');
  for (let index = 0; index <= events.length; ++index) {
    const f = fixture(local);
    f.job.state = status;
    f.job.acceptedAt = accepted === 'none' || status === 'MATCHED' ? null : accepted ? undefined : at;
    if (status === 'empty') f.replies.length = 0;
    if (status === 'wrong') f.job.id = second;
    if (phase === 'cleaned' || phase === 'signed') f.record()!.decryptedInput = 'deleted';
    if (phase === 'signed') f.record()!.statement = { payload: { finalState: status, state: 'complete' }, signature: 'saved' } as ProviderCleanupAttestation;
    if (restart) f.restart();
    f.fail.index = index;
    if (index) {
      const before = structuredClone(f.state());
      await f.tick();
      expect(f.state()).toEqual(before);
      expect(f.calls).toEqual(events.slice(0, index));
      f.calls.length = 0;
      f.fail.index = -1;
      await f.tick();
      expect(f.calls).toEqual([]);
      now += 90000;
      if (restart) f.restart();
    }
    await f.tick();
    expect(f.calls).toEqual(events);
    expect(f.record()?.phase).toBe(expected);
    if (phase === 'signed' && final) expect(f.sent.at(-1)?.signature).toBe('saved');
  }
});

it.each([false, true])('R5.1 offer and preparation, including failed second save, every operation fails once, restart=%s', async restart => {
  const trace = ['gate', 'save', 'ACCEPTED', 'lookup', 'save', 'lookup', 'inspect', 'save', 'pin', 'save',
    'download', 'decrypt', 'save', 'create', 'save'];
  for (let index = 0; index <= trace.length; ++index) {
    const f = fixture(undefined, await directory());
    f.fail.index = index;
    for (let pass = 0; pass < 7 && !f.state().jobs?.child; ++pass) {
      if (restart) f.restart();
      if (!f.record()) await f.offer();
      else {
        expect(f.writes).toEqual([id + '/ACCEPTED']);
        f.job.state = 'ACCEPTED';
        await f.tick();
      }
      if (f.calls.length === 5 && index === 5) expect(f.record()).toMatchObject({ phase: 'intended' });
      now += 90000;
    }
    expect(f.calls.slice(0, index || trace.length)).toEqual(trace.slice(0, index || trace.length));
    expect(f.state().jobs?.child).toEqual(f.child);
    expect(f.writes).toEqual([id + '/ACCEPTED']);
    expect(f.record()?.phase).toBe('owned');
  }
});

it('R6.1 and R6.5 retry cancellation through failed saves and isolate failures in either direction', async () => {
  const root = await directory();
  const f = fixture('owned', root);
  const dir = path.join(root, 'private', 'remote-jobs', id, 'capture');
  await fs.mkdir(dir, { recursive: true });
  f.job.state = 'CANCELLED';
  for (const fail of [2, 3, 4]) {
    f.calls.length = 0;
    f.fail.index = fail;
    f.restart();
    await f.poll();
    expect(f.calls.slice(0, 2)).toEqual(['lookup', 'quiet']);
    expect(f.calls).toContain('list');
    expect(await fs.stat(dir).then(() => true, () => false)).toBe(fail === 2);
    if (fail < 4) expect(f.record()?.decryptedInput).toBeUndefined();
  }
  expect(f.record()?.decryptedInput).toBe('unresolved');
});

it('R6.2 settles before allocating the free slot, and only the marked private offer owns the pilot slot', async () => {
  const f = fixture('intended', await directory());
  f.job.state = 'CANCELLED';
  f.listed.unshift({ ...f.job, id: second, state: 'MATCHED', verification: {} });
  await f.poll();
  expect(f.writes[0]).toBe(second + '/ACCEPTED');
  expect(f.record()).toBeUndefined();
  expect(f.state().remoteJobs?.[id]).toBeUndefined();
  const full = fixture();
  full.listed.push({ ...full.job, id: second }, { ...full.job, id: 'public', canonicalJobSpec: {} });
  await full.poll();
  expect(full.writes).toEqual([id + '/ACCEPTED', 'public/DECLINED']);
  expect(full.state().remoteJobs?.[id]).toBeUndefined();
  full.job.state = 'ACCEPTED';
  full.job.verification!.requesterEncryptionPublicKey = '';
  await full.tick();
  await full.tick();
  expect(full.calls).not.toContain('download');
});

it('R6.3 lost output reply, OUTPUT_READY and a failed cleanup save cannot invalidate submission', async () => {
  const f = fixture('owned');
  f.job.state = 'RUNNING';
  f.fail.index = 3;
  await f.tick();
  f.restart();
  f.job.state = 'OUTPUT_READY';
  await f.tick();
  expect(f.calls).toEqual(['lookup', 'sign output', 'submit', 'lookup']);
  f.job.state = 'COMPLETED';
  f.fail.index = 7;
  await f.tick();
  expect(f.writes).toEqual([]);
});

it('R6.6 and R5.2 delayed acceptance behind a post-deadline MATCHED survives disabled and paused restarts', async () => {
  const f = fixture();
  f.fail.index = 3;
  await f.offer();
  f.config.offerRemoteCompute = false;
  f.restart();
  await f.poll();
  f.config.offerRemoteCompute = true;
  f.config.remoteComputePaused = true;
  f.restart();
  await f.poll();
  expect(f.calls).toEqual(['gate', 'save', 'ACCEPTED', 'lookup', 'lookup']);
  expect(f.record()?.phase).toBe('intended');
  f.job.state = 'EXPIRED';
  f.job.acceptedAt = at;
  for (let i = 0; i < 4; i++) await f.poll();
  expect(f.sent[0]?.payload.finalState).toBe('EXPIRED');
  expect(f.record()?.phase).toBe('review');
  expect(f.writes).toEqual([id + '/ACCEPTED']);
});

it.each(['ACCEPTED', 'INPUT_READY', 'RUNNING', 'OUTPUT_READY', 'EXPIRED', 'transport', 'save'])(
  'R6.4 past lease waits for the server and only worker refusal can fail live work (%s)', async failure => {
  const root = await directory();
  const f = fixture('owned', root);
  f.job.state = ['transport', 'save'].includes(failure) ? 'RUNNING' : failure;
  f.state().jobs = { [second]: { id: second, type: f.job.type, state: 'running', logs: [],
    input: { captureId: 'remote-' + id, remoteComputeJobId: id, mode: 'photos' } } };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (String(url).endsWith('/v1/process')) {
      if (failure === 'transport') throw new Error('lost');
      return Response.json({ detail: 'worker_error' }, { status: 422 });
    }
    return Response.json({ workerInstanceId: id, cleanupProtocol: 1, inputModes: ['photos'], jobId: second, quiescent: true });
  });
  const jobs = new JobRuntime({ store: f.store, dataRoot: root, workerUrl: 'http://worker.invalid',
    workerAuth: { issue: async () => 'synthetic' }, participationGate: { assertUsefulOperation: async () => undefined },
    captureStore: { get: () => ({ directory: root }) }, logger: { warn: vi.fn() } } as never);
  if (failure === 'save') f.fail.index = 2;
  await (jobs as unknown as { run(key: string, controller: AbortController): Promise<void> }).run(second, new AbortController());
  expect(jobs.get(second).state).toBe('failed');
  f.restart();
  f.calls.length = 0;
  const refused = ['ACCEPTED', 'INPUT_READY', 'RUNNING'].includes(failure);
  f.fail.index = refused ? 2 : -1;
  await f.tick();
  if (refused) {
    await f.tick();
    expect(f.calls).toEqual(['lookup', 'FAILED']);
  }
  now += 90000;
  f.job.state = 'EXPIRED';
  await f.tick();
  expect(f.writes).toEqual(refused ? [id + '/FAILED'] : []);
  expect(f.calls).toContain('quiet');
});

function cleanup() {
  const f = fixture('owned');
  f.job.state = 'COMPLETED';
  f.job.outputCids = [output];
  f.record()!.decryptedInput = 'deleted';
  f.state().jobCleanup = { child: { version: 1, jobId: 'child', type: f.job.type, workerAttempted: true, updatedAt: at, state: 'complete', removed: true } };
  f.pin(input, 'provider-input:' + id);
  f.pin(output, 'provider-output:' + id);
  return f;
}

it('R8.5 uses single-attempt calls for pilot acceptance, output and cleanup decisions', async () => {
  const accepted = fixture();
  await accepted.offer();
  expect(accepted.pilotPosts).toEqual(['transition:ACCEPTED']);

  const output = fixture('owned');
  output.job.state = 'RUNNING';
  await output.tick();
  expect(output.pilotPosts).toEqual(['output']);

  const finished = cleanup();
  await finished.tick();
  await finished.tick();
  await finished.tick();
  expect(finished.pilotPosts).toEqual(['cleanup']);
});

it.each([false, true])('R5.3 every pin request and save fails once, each independent, restart=%s', async restart => {
  const pins = [input, output, extra];
  const trace = ['lookup', ...pins.flatMap(cid => ['save', 'save', 'remove ' + cid, 'save']), 'sign', 'save'];
  for (let index = 0; index <= trace.length; ++index) {
    const f = cleanup();
    f.pin(extra, 'provider-output:' + id);
    f.job.outputCids.push(extra);
    f.fail.index = index;
    for (let pass = 0; pass < 4; ++pass) {
      if (restart) f.restart();
      await f.tick();
      now += 90000;
    }
    const uncertain = [4, 5, 8, 9, 12, 13].includes(index);
    expect(f.calls.slice(0, index || trace.length)).toEqual(trace.slice(0, index || trace.length));
    expect(f.calls.filter(c => c.startsWith('remove')).sort()).toEqual(pins.map(cid => 'remove ' + cid).sort());
    expect(f.writes).toEqual([]);
    expect(f.sent[0]?.payload.state).toBe(uncertain ? 'failed' : 'complete');
    expect(f.diagnostics().pilot?.[0]?.phase).toBe(uncertain ? 'review' : 'finished');
    const before = f.calls.length;
    f.restart();
    f.config.remoteComputePaused = true;
    await f.poll();
    expect(f.calls).toHaveLength(before);
  }
});

it.each(['child', 'server', 'ledger', 'managed'])('missing %s receipt stays unresolved and a wrong reply replays the saved statement', async source => {
  const f = cleanup();
  if (source === 'child') f.child.output.privateOutput.blobs.push({ cid: extra });
  if (source === 'server') f.job.outputCids.push(extra);
  if (source === 'ledger') f.state().privateComputeCids![extra] = { jobId: id, role: 'private_output', pinOwner: 'provider-output:' + id, createdAt: at };
  if (source === 'managed') {
    f.pin(extra, 'provider-output:' + id);
    f.state().managedPins![extra]!.state = 'release_uncertain';
  }
  await f.tick();
  const statement = f.record()?.statement;
  expect(statement?.payload.outputPins).toBe('unresolved');
  const forged = { ...statement, payload: { ...statement?.payload, state: 'complete' } };
  expect(() => verifyProviderCleanupAttestation(f.job, forged)).toThrow('provider_cleanup_state_inconsistent');
  vi.spyOn(f.api, 'submitProviderCleanupAttestation').mockResolvedValueOnce({ jobId: second, state: 'failed' })
    .mockResolvedValueOnce({ jobId: id, state: 'complete' });
  for (let i = 0; i < 3; i++) { f.restart(); await f.tick(); }
  expect(f.sent).toEqual([statement]);
  expect(f.record()?.phase).toBe('review');
});

it('release disabled holds for review and ordinary reconciliation never removes the pilot pins', async () => {
  const f = cleanup();
  f.config.managedPinReleaseEnabled = false;
  f.restart();
  await f.tick();
  await f.tick();
  expect(f.record()?.statement?.payload.inputPins).toBe('pending');
  await f.manager.reconcile();
  await f.manager.reconcile({ ownerPrefix: 'provider-input:' });
  expect(f.calls.some(c => c.startsWith('remove'))).toBe(false);
});

it('R8.1 retries a master release_pending record once, while uncertain evidence stays quarantined', async () => {
  const f = fixture();
  f.state().managedPins = { [input]: { cid: input, ownership: 'created', owners: {}, state: 'release_pending',
    updatedAt: at, lastReleasedOwner: 'spatial:legacy' } };
  await expect(f.manager.release(input, 'spatial:legacy')).resolves.toMatchObject({ pinRemoved: true });
  await expect(f.manager.release(input, 'spatial:legacy')).resolves.toMatchObject({ pinRemoved: true });
  expect(f.calls.filter(call => call === 'remove ' + input)).toHaveLength(1);
  f.state().managedPins![extra] = { cid: extra, ownership: 'created', owners: {}, state: 'release_uncertain',
    updatedAt: at, lastReleasedOwner: 'spatial:legacy' };
  await expect(f.manager.release(extra, 'spatial:legacy')).rejects.toThrow('requires_review');
  expect(f.calls.filter(call => call === 'remove ' + extra)).toHaveLength(0);
});

it.each(['paused', 'disabled'] as const)('R8.4 rechecks %s inside the saved acceptance intention', async setting => {
  const f = fixture();
  const stale = { enabled: true, paused: false, maxConcurrency: 1, maxQueueDepth: 0,
    maxAcceptedInputBytes: 1024, minimumFreeVramBytes: 0 };
  f.setGateHook(() => f.store.update(state => {
    state.computeProviderSettings = { ...stale, enabled: setting === 'paused', paused: setting === 'paused' };
  }).then(() => undefined));

  await f.pilotOffer(stale);

  expect(f.record()).toBeUndefined();
  expect(f.writes).toEqual([]);
  expect(f.calls).toEqual(['gate', 'save']);
});

it('R8.6 sends a denied pilot lookup through the provider authorization stop while paused', async () => {
  const f = fixture('owned');
  f.config.remoteComputePaused = true;
  vi.spyOn(f.api, 'getProviderComputeJobs').mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));

  await f.poll();

  expect(f.state().computeAuthorization).toMatchObject({ state: 'AUTHORIZATION_REQUIRED', status: 403, surface: 'provider_jobs' });
  expect(f.calls).not.toContain('list');
});

it('R8.7 does not add a pilot input pin after its first ownership inspection fails', async () => {
  const f = fixture();
  f.job.state = 'ACCEPTED';
  f.state().jobs = {};
  f.state().pilotProviders = { [id]: { id, nodeId, phase: 'owned', receivedAt: at, inputCid: input, inputHash: f.job.inputHash } };
  f.fail.index = 2;

  await f.tick();

  expect(f.calls).toEqual(['lookup', 'inspect']);
  expect(f.state().managedPins?.[input]).toBeUndefined();
  now += 60000;
  f.fail.index = -1;

  await f.tick();

  const inspect = f.calls.indexOf('inspect', 2);
  const pin = f.calls.indexOf('pin', 2);
  expect(inspect).toBeGreaterThan(1);
  expect(pin).toBeGreaterThan(inspect);
});

it('R8.2 removes the capture reservation with the readable input', async () => {
  const root = await directory();
  const f = fixture('owned', root);
  f.job.state = 'COMPLETED';
  const captureDirectory = path.join(root, 'private', 'remote-jobs', id, 'capture');
  await fs.mkdir(captureDirectory, { recursive: true });
  await fs.writeFile(path.join(captureDirectory, 'capture.json'), '{}');
  f.state().captures = { ['remote-' + id]: { id: 'remote-' + id, directory: captureDirectory, pilotJobId: id } };

  await f.tick();

  expect(f.state().captures?.['remote-' + id]).toBeUndefined();
  expect(f.record()?.decryptedInput).toBe('deleted');
});

it.each([true, false])('racing reconciliations share receipts and remove once across restart, timeout=%s', async timeout => {
  const file = path.join(await directory(), 'state.json');
  const store = new LocalStore(file);
  await store.load();
  const kubo = { pinLs: async () => ({ Keys: {} }), pinAdd: async () => undefined,
    pinRm: vi.fn(async () => { if (timeout) throw new Error('timeout'); }) };
  const held = new ManagedPins(kubo, store);
  const owners = ['provider-input:one', 'requester-input:two'];
  for (const owner of owners) await held.acquire(input, owner);
  for (const owner of owners) await held.release(input, owner);
  const manager = new ManagedPins(kubo, store, { allowUnpin: true });
  await Promise.allSettled([manager.reconcile(), manager.reconcile()]);
  const restored = new LocalStore(file);
  await restored.load();
  const restarted = new ManagedPins(kubo, restored, { allowUnpin: true });
  await restarted.reconcile();
  for (const owner of owners) {
    if (timeout) await expect(restarted.release(input, owner)).rejects.toThrow('requires_review');
    else expect((await restarted.release(input, owner)).pinRemoved).toBe(true);
  }
  expect(kubo.pinRm).toHaveBeenCalledTimes(1);
});
