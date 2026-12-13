import path from 'node:path';
import type { RemoteComputeJob } from '../backend/models.js';
import { canonicalPinCid, ManagedPins } from '../ipfs/managedPins.js';
import type { LocalJob } from '../jobs/jobRuntime.js';
import { jobIdPattern, removeOwnedWorkDirectory } from '../jobs/ownedWorkDirectory.js';
import { Backoff } from '../scheduler/backoff.js';
import type { LocalState } from '../state/localStore.js';
import { PRIVATE_OUTPUT_PROTOCOL, type PrivateOutputCommitment } from './privateOutputTransport.js';
import { cleanupState, PROVIDER_CLEANUP_SCHEMA, TERMINAL_JOB_STATES,
  type CleanupItemStatus, type ProviderCleanupAttestation, type ProviderCleanupPayload } from './providerCleanupAttestation.js';
import { effectiveComputeProviderSettings, type ComputeProviderSettings } from './providerSettings.js';
import type { RemoteComputeRuntime } from './remoteComputeRuntime.js';

export interface PilotRecord {
  id: string;
  nodeId: string;
  inputCid: string;
  inputHash: string;
  receivedAt: string;
  phase: 'intended' | 'owned' | 'finished' | 'review';
  decryptedInput?: CleanupItemStatus;
  statement?: ProviderCleanupAttestation;
}

function pilot(job: RemoteComputeJob): boolean {
  return job.verification?.sameOwner === true &&
    (job.canonicalJobSpec?.processing as { outputMode?: string })?.outputMode === PRIVATE_OUTPUT_PROTOCOL;
}

const live = ['ACCEPTED', 'INPUT_READY', 'RUNNING'];
const children = (state: LocalState, id: string) => (Object.values(state.jobs ?? {}) as LocalJob[])
  .filter(child => child.input?.remoteComputeJobId === id);

/** Only the poll owns this slot. The ordinary cleanup timer and ordinary failure handler have no pilot records. */
export class PilotProvider {
  private readonly backoff = new Backoff(5000, 60000);
  private retryAt = 0;

  constructor(private readonly deps: ConstructorParameters<typeof RemoteComputeRuntime>[0],
    private readonly prepareWorker: (job: RemoteComputeJob, nodeId: string, owner: string, pilotJobId?: string) => Promise<LocalJob>,
    private readonly sendOutput: (job: RemoteComputeJob, child: LocalJob) => Promise<void>) {}

  private get records() { return this.deps.store.snapshot().pilotProviders ?? {}; }
  private get active() { return Object.values(this.records).find(r => r.phase === 'intended' || r.phase === 'owned'); }
  get busy() { return !!this.active; }
  separate(listed: RemoteComputeJob[]) {
    const records = this.records;
    return { jobs: listed.filter(job => !pilot(job) && !records[job.id]),
      match: listed.find(job => pilot(job) && !records[job.id] && job.state === 'MATCHED') };
  }

  diagnostics() {
    return Object.values(this.records).map(({ id, phase, statement }) => ({
      id, phase, reason: statement?.payload.reason, inputPins: statement?.payload.inputPins, outputPins: statement?.payload.outputPins,
    }));
  }

  private async attempt(work: () => Promise<void>) {
    if (Date.now() < this.retryAt) return;
    try {
      await work();
      this.backoff.success();
      this.retryAt = 0;
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 401 || status === 403) throw error;
      this.retryAt = Date.now() + this.backoff.failure();
      this.deps.logger.warn({ code: 'pilot_provider_retry', retryAt: this.retryAt }, 'pilot provider will retry');
    }
  }

  async offer(job: RemoteComputeJob, settings: ComputeProviderSettings) {
    const { store, gate, api } = this.deps;
    const nodeId = store.snapshot().nodeId;
    if (!nodeId || job.providerNodeId !== nodeId || !jobIdPattern.test(job.id) || !pilot(job) ||
        job.state !== 'MATCHED' || this.busy || this.records[job.id] || settings.paused || !settings.enabled ||
        job.inputBytes > settings.maxAcceptedInputBytes) return;
    await this.attempt(async () => {
      await gate.assertUsefulOperation('remote_compute_acceptance');
      const receivedAt = new Date().toISOString();
      await store.update(state => {
        const current = effectiveComputeProviderSettings(this.deps.config, state);
        if (current.paused || !current.enabled) throw new Error('pilot_offers_disabled');
        (state.pilotProviders ??= {})[job.id] = { phase: 'intended', nodeId, receivedAt, id: job.id, inputCid: job.inputCid, inputHash: job.inputHash };
      });
      // Even if the POST reply is lost, only a targeted read can settle the intention.
      await api.transitionProviderComputeJobOnce(job.id, { nodeId, state: 'ACCEPTED', metadata: { acceptedAt: receivedAt } });
    });
  }

  async tick() {
    const record = this.active;
    if (!record) return;
    await this.attempt(async () => {
      const { id, nodeId } = record;
      const { api, store } = this.deps;
      if (nodeId !== store.snapshot().nodeId) throw new Error('pilot_registration_changed');
      const { jobs } = await api.getProviderComputeJobs(nodeId, [], id);
      const job = jobs[0];
      if (jobs.length !== 1 || !job || !pilot(job) || job.id !== id || job.providerNodeId !== nodeId ||
          job.inputCid !== record.inputCid || job.inputHash !== record.inputHash) throw new Error('pilot_job_unconfirmed');
      const final = TERMINAL_JOB_STATES.some(state => state === job.state);
      if (record.phase === 'intended') {
        if (final && job.acceptedAt === null) await store.update(state => { delete state.pilotProviders![id]; });
        else if (live.includes(job.state) || job.state === 'OUTPUT_READY' || (final && Number.isFinite(Date.parse(job.acceptedAt ?? '')))) {
          await store.update(state => { state.pilotProviders![id]!.phase = 'owned'; });
          if (live.includes(job.state)) this.deps.jobs.authorizePilotJob(id);
        }
        return;
      }
      if (final) return this.clean(job, record);
      if (live.includes(job.state)) this.deps.jobs.authorizePilotJob(id);
      if (!live.includes(job.state) || record.decryptedInput || record.statement) return;
      const child = children(store.snapshot(), id)[0];
      if (!child) {
        const key = job.verification?.requesterEncryptionPublicKey;
        if (typeof key !== 'string' || !key) throw new Error('private_output_requester_key_unavailable');
        // The child links back to this job. There is no second save to lose its id.
        if (job.state !== 'RUNNING') await this.prepareWorker(job, nodeId, 'provider-input:' + id, id);
      } else if (child.state === 'failed' || child.state === 'cancelled') {
        if (child.state === 'failed' && child.error?.workerFailed)
          await api.transitionProviderComputeJobOnce(id, { nodeId, state: 'FAILED', metadata: { code: child.error.code } });
      } else if (job.state === 'ACCEPTED') {
        await api.transitionProviderComputeJobOnce(id, { nodeId, state: 'INPUT_READY' });
      } else if (job.state === 'INPUT_READY') {
        await api.transitionProviderComputeJobOnce(id, { nodeId, state: 'RUNNING', metadata: { localJobId: child.id } });
      } else if (child.state === 'completed') await this.sendOutput(job, child);
    });
  }

  private async clean(job: RemoteComputeJob, record: PilotRecord) {
    const { store, jobs, config, api, identity } = this.deps;
    const { id, nodeId, statement } = record;
    if (statement) {
      if (statement.payload.finalState !== job.state) throw new Error('pilot_final_state_changed');
      const answer = await api.submitProviderCleanupAttestationOnce(id, { nodeId, attestation: statement }) as
        { jobId?: string; state?: string } | null;
      if (answer?.jobId !== id || answer.state !== statement.payload.state) throw new Error('pilot_cleanup_unconfirmed');
      await store.update(state => { state.pilotProviders![id]!.phase = answer.state === 'complete' ? 'finished' : 'review'; });
      return;
    }
    const snapshot = store.snapshot();
    if (!record.decryptedInput) {
      const captureId = 'remote-' + id;
      const capture = snapshot.captures?.[captureId] as { directory: string } | undefined;
      const local = children(snapshot, id);
      for (const child of local) await jobs.ensureJobQuiescent(child.id);
      if (capture && path.resolve(capture.directory) !== path.resolve(config.localDataPath, 'private', 'remote-jobs', id, 'capture'))
        throw new Error('provider_capture_path_mismatch');
      const removed = await removeOwnedWorkDirectory(config.localDataPath, 'remote-jobs', id);
      await store.update(state => {
        if (state.captures) delete state.captures[captureId];
        state.pilotProviders![id]!.decryptedInput = removed ? 'deleted' : capture || local.length ? 'unresolved' : 'not_present';
      });
      return;
    }

    // One uncertain pin must not stop another. ManagedPins durably quarantines a lost removal reply.
    const pins = new ManagedPins(this.deps.kubo, store, { allowUnpin: config.managedPinReleaseEnabled === true });
    const owners = ['provider-input:' + id, 'provider-output:' + id];
    let failure: unknown;
    for (const [cid, pin] of Object.entries(snapshot.managedPins ?? {})) {
      if (pin.state === 'releasing' || pin.state === 'release_uncertain') continue;
      for (const owner of owners) {
        if (!pin.owners[owner] && !(pin.state === 'release_pending' && pin.lastReleasedOwner === owner)) continue;
        try { await pins.release(cid, owner); } catch (error) { failure ??= error; }
      }
    }
    if (failure) throw failure;
    const payload = evidence(job, record, store.snapshot());
    const signature = await identity.signProviderCleanup(payload);
    await store.update(state => {
      for (const [cid, saved] of Object.entries(state.privateComputeCids ?? {})) {
        const receipt = state.managedPins?.[cid]?.releaseReceipts?.['provider-output:' + id];
        if (receipt && saved.jobId === id && saved.pinOwner === 'provider-output:' + id) saved.releasedAt = receipt;
      }
      state.pilotProviders![id]!.statement = { payload, signature };
    });
  }
}

function evidence(job: RemoteComputeJob, record: PilotRecord, state: LocalState): ProviderCleanupPayload {
  const local = children(state, job.id);
  const input = 'provider-input:' + job.id;
  const output = 'provider-output:' + job.id;
  const inputs = new Set([job.inputCid]);
  const outputs = new Set(job.outputCids);
  let uncertain = false;
  for (const child of local) {
    const commitment = child.output?.privateOutput as PrivateOutputCommitment | undefined;
    if (!commitment) continue;
    if (!Array.isArray(commitment.blobs) || !commitment.blobs.length) uncertain = true;
    else for (const blob of commitment.blobs) outputs.add(blob?.cid);
  }
  for (const [cid, saved] of Object.entries(state.privateComputeCids ?? {})) {
    if (saved.role !== 'private_output' || saved.jobId !== job.id) continue;
    outputs.add(cid);
    if (saved.pinOwner !== output) uncertain = true;
  }
  for (const [cid, pin] of Object.entries(state.managedPins ?? {})) {
    const known = (key: string) => pin.owners[key] || pin.lastReleasedOwner === key || key in (pin.releaseReceipts ?? {});
    if (known(input)) inputs.add(cid);
    if (known(output)) outputs.add(cid);
  }
  function status(cid: string, owner: string) {
    try {
      const pin = state.managedPins?.[canonicalPinCid(cid)];
      if (pin?.releaseReceipts?.[owner] && !pin.owners[owner]) return 'removed';
      if (pin?.state === 'release_pending' && pin.releaseReceipts?.[owner] === null) return 'pending';
    } catch { /* malformed commitment */ }
    return 'unresolved';
  }
  const inputStates = [...inputs].map(cid => status(cid, input));
  const inputPins = inputStates.includes('unresolved') ? 'unresolved' : inputStates.includes('pending') ? 'pending' : 'removed';
  uncertain ||= (!outputs.size && job.state === 'COMPLETED') || [...outputs].some(cid => status(cid, output) !== 'removed');
  const outputPins = uncertain ? 'unresolved' : outputs.size ? 'released' : 'not_present';
  const work = local.map(child => state.jobCleanup?.[child.id]);
  const workDirectory = (!work.length && (job.startedAt || outputs.size || job.state === 'COMPLETED')) ||
    work.some(entry => entry?.state !== 'complete' || entry.removed === undefined || (!entry.removed && outputs.size))
    ? 'unresolved' : work.some(entry => entry?.removed) ? 'deleted' : 'not_present';
  const items: ProviderCleanupPayload['items'] = { decryptedInput: record.decryptedInput ?? 'unresolved', workDirectory,
    plaintextOutputs: workDirectory, sealedOutputs: uncertain ? 'unresolved' : outputs.size ? 'deleted' : 'not_present' };
  const result = cleanupState(items, outputPins, inputPins);
  const now = new Date().toISOString();
  return {
    schema: PROVIDER_CLEANUP_SCHEMA, jobId: job.id, providerNodeId: record.nodeId, inputHash: record.inputHash,
    receivedAt: record.receivedAt, finalState: job.state, cancelledAt: job.state === 'CANCELLED' ? now : null,
    workerStartedAt: local.map(child => child.startedAt).filter(Boolean).sort()[0] ?? null,
    workerFinishedAt: local.map(child => child.completedAt).filter(Boolean).sort().at(-1) ?? null,
    items, inputPins, outputPins, state: result, completedAt: now,
    reason: result === 'failed' ? 'provider_cleanup_incomplete' : work.some(entry => entry?.reason === 'worker_restarted') ? 'worker_restarted' : null,
  };
}
