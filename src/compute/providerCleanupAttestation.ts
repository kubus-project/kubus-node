import crypto from 'node:crypto';
import { canonicalPinCid } from '../utils/cid.js';
import stableStringify from 'json-stable-stringify';
import type { RemoteComputeJob } from '../backend/models.js';
import type { LocalState, LocalStore } from '../state/localStore.js';
import { jobIdPattern } from '../jobs/ownedWorkDirectory.js';
import type { Logger } from '../logging/logger.js';

/**
 * The provider's signed statement about what it did with a job's data once the job was over.
 *
 * Trust boundary: this is an authenticated statement by the provider Node, bound to one job and signed with the
 * key the backend pinned when it assigned the job. It is not cryptographic proof that bytes were physically
 * erased: a provider that wanted to keep data could sign `deleted` all the same. It exists so a requester and an
 * operator can see that a well-behaved provider finished, and see when one did not say so.
 */
export const PROVIDER_CLEANUP_SCHEMA = 'kubus.provider-cleanup/1';

export type CleanupItemStatus = 'deleted' | 'not_present' | 'failed' | 'unresolved';
export type OutputPinStatus = 'released' | 'not_present' | 'failed' | 'unresolved';
export const TERMINAL_JOB_STATES = ['COMPLETED', 'FAILED', 'EXPIRED', 'DECLINED', 'CANCELLED', 'DISPUTED'] as const;

export interface ProviderCleanupPayload {
  schema: typeof PROVIDER_CLEANUP_SCHEMA;
  jobId: string;
  providerNodeId: string;
  inputHash: string;
  finalState: string;
  receivedAt: string;
  workerStartedAt: string | null;
  workerFinishedAt: string | null;
  cancelledAt: string | null;
  items: { decryptedInput: CleanupItemStatus; workDirectory: CleanupItemStatus; plaintextOutputs: CleanupItemStatus; sealedOutputs: CleanupItemStatus };
  inputPins?: 'removed' | 'pending' | 'unresolved';
  outputPins: OutputPinStatus;
  state: 'complete' | 'failed';
  reason: string | null;
  completedAt: string;
}

export interface ProviderCleanupAttestation { payload: ProviderCleanupPayload; signature: string }

const ITEM_STATUSES = new Set<string>(['deleted', 'not_present', 'failed', 'unresolved']);
const PIN_STATUSES = new Set<string>(['released', 'not_present', 'failed', 'unresolved']);
const ITEM_KEYS = ['decryptedInput', 'workDirectory', 'plaintextOutputs', 'sealedOutputs'] as const;
const REASON = /^[a-z0-9_:.-]{1,80}$/;

/** The signed bytes: a domain prefix, then the canonical payload. A job receipt is signed over bare JSON, so the two never collide. */
export function cleanupAttestationMessage(payload: ProviderCleanupPayload): Buffer {
  return Buffer.from(`${PROVIDER_CLEANUP_SCHEMA}\n${stableStringify(payload) ?? ''}`, 'utf8');
}

/** Ordinary results have no pilot pin field. Private verification requires it before comparing states. */
export function cleanupState(items: ProviderCleanupPayload['items'], outputPins: OutputPinStatus, inputPins: ProviderCleanupPayload['inputPins']): 'complete' | 'failed' {
  return (inputPins !== undefined && inputPins !== 'removed') || [outputPins, ...Object.values(items)].some(x => x === 'failed' || x === 'unresolved') ? 'failed' : 'complete';
}

function invalid(code: string): Error {
  return Object.assign(new Error(code), { code });
}

const isoOrNull = (value: unknown) => value === null || (typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)));

/**
 * Checks a provider cleanup attestation against the job view and the provider's pinned signing key: schema, the job
 * it names, the provider and input it binds to, the job's terminal state, internal consistency and the signature.
 * The backend runs the same checks; the requester repeats them before it records the statement.
 */
export function verifyProviderCleanupAttestation(
  job: Pick<RemoteComputeJob, 'id' | 'providerNodeId' | 'inputHash' | 'state' | 'verification' | 'canonicalJobSpec'> & { outputCids?: string[] },
  attestation: unknown,
): ProviderCleanupPayload {
  const value = attestation as Partial<ProviderCleanupAttestation> | null;
  const payload = value?.payload as ProviderCleanupPayload | undefined;
  if (!payload || typeof payload !== 'object' || typeof value?.signature !== 'string') throw invalid('provider_cleanup_attestation_malformed');
  if (payload.schema !== PROVIDER_CLEANUP_SCHEMA) throw invalid('provider_cleanup_schema_invalid');
  if (payload.jobId !== job.id || !jobIdPattern.test(payload.jobId)) throw invalid('provider_cleanup_job_mismatch');
  if (payload.providerNodeId !== job.providerNodeId) throw invalid('provider_cleanup_provider_mismatch');
  if (payload.inputHash !== job.inputHash) throw invalid('provider_cleanup_input_mismatch');
  if (!(TERMINAL_JOB_STATES as readonly string[]).includes(job.state) || payload.finalState !== job.state) throw invalid('provider_cleanup_state_mismatch');
  const items = payload.items as ProviderCleanupPayload['items'] | undefined;
  if (!items || ITEM_KEYS.some(key => !ITEM_STATUSES.has(items[key])) || !PIN_STATUSES.has(payload.outputPins)) throw invalid('provider_cleanup_items_invalid');
  const privateOutput = isManagedJob(job);
  if ((privateOutput && job.outputCids?.length && [payload.outputPins, items.sealedOutputs, items.workDirectory, items.plaintextOutputs].includes('not_present')) ||
      (privateOutput && ((payload.outputPins === 'released') !== (items.sealedOutputs === 'deleted'))) ||
      ((privateOutput || payload.inputPins !== undefined) && !['removed', 'pending', 'unresolved'].includes(payload.inputPins ?? '')) ||
      payload.state !== cleanupState(items, payload.outputPins, payload.inputPins)) throw invalid('provider_cleanup_state_inconsistent');
  if (payload.reason !== null && (typeof payload.reason !== 'string' || !REASON.test(payload.reason))) throw invalid('provider_cleanup_reason_invalid');
  if (typeof payload.receivedAt !== 'string' || !isoOrNull(payload.receivedAt) || typeof payload.completedAt !== 'string' || !isoOrNull(payload.completedAt) ||
      !isoOrNull(payload.workerStartedAt) || !isoOrNull(payload.workerFinishedAt) || !isoOrNull(payload.cancelledAt)) throw invalid('provider_cleanup_time_invalid');
  const key = job.verification?.providerSigningPublicKey;
  if (typeof key !== 'string') throw invalid('provider_cleanup_key_unavailable');
  try {
    const publicKey = crypto.createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
    if (publicKey.asymmetricKeyType !== 'ed25519' ||
        !crypto.verify(null, cleanupAttestationMessage(payload), publicKey, Buffer.from(value.signature, 'base64'))) throw invalid('provider_cleanup_signature_invalid');
  } catch (error) {
    throw (error as { code?: string }).code ? error : invalid('provider_cleanup_signature_invalid');
  }
  return payload;
}

/** What this Node stores for one job's attestation until the backend has accepted it. */
export interface StoredCleanupAttestation extends ProviderCleanupAttestation {
  status: 'pending' | 'accepted' | 'rejected';
  attempts: number;
  nextAttemptAt: string;
  createdAt: string;
  acceptedAt?: string;
  lastError?: string;
  previousRejected?: ProviderCleanupAttestation;
}

type LocalJobView = { id?: string; output?: { privateOutput?: { blobs?: { cid: string }[] } }; input?: { remoteComputeJobId?: string }; startedAt?: string; completedAt?: string };
type ProviderRecordView = { role?: string; localJobId?: string; cleanup?: { inputPins?: ProviderCleanupPayload['inputPins']; plaintext?: string; receivedAt?: string; decryptedInputRemoved?: boolean; requestedAt?: string } };

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 15 * 60_000;
const MAX_JOB_AGE_MS = 30 * 24 * 60 * 60_000;
/** A 4xx other than these is a statement the backend will never accept; retrying it would only repeat the refusal. */
const RETRYABLE_STATUS = new Set([401, 403, 408, 425, 429]);

export interface AttestorDeps {
  store: Pick<LocalStore, 'snapshot' | 'update'>;
  nodeId: () => string | undefined;
  sign: (payload: ProviderCleanupPayload) => Promise<string>;
  submit: (jobId: string, body: { nodeId: string; attestation: ProviderCleanupAttestation }) => Promise<unknown>;
  logger: Pick<Logger, 'warn' | 'info'>;
  now?: () => number;
}

/**
 * Builds, signs, persists and delivers the provider's cleanup attestation. It runs only for a terminal job, after the
 * local cleanup and the sealed output release have been attempted, and reads the outcome from the local journals so a
 * statement can only say what those journals say. A pending statement survives a restart and is retried with backoff.
 */
export class ProviderCleanupAttestor {
  private readonly inFlight = new Map<string, Promise<void>>();
  constructor(private readonly deps: AttestorDeps) {}

  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }

  /** Evaluates the local journals for a terminal job and queues a signed statement; delivery is attempted at once. */
  async attest(job: RemoteComputeJob): Promise<void> {
    if (!(TERMINAL_JOB_STATES as readonly string[]).includes(job.state) || !jobIdPattern.test(job.id)) return;
    const nodeId = this.deps.nodeId();
    if (!nodeId || job.providerNodeId !== nodeId) return;
    const state = this.deps.store.snapshot();
    const record = state.remoteJobs?.[job.id] as ProviderRecordView | undefined;
    // The server explicitly identifies jobs never accepted. An absent local record alone proves nothing.
    if (!record && job.acceptedAt === null && ['DECLINED', 'EXPIRED', 'CANCELLED'].includes(job.state)) return;
    if (record && (record.role !== 'provider' || (!record.cleanup && !isManagedJob(job)))) return;
    if (!record && (Date.now() - Date.parse(job.createdAt || '') > MAX_JOB_AGE_MS || !isManagedJob(job))) return;
    const stored = state.providerCleanupAttestations?.[job.id];
    if (stored?.status === 'pending') return;
    const evaluated = this.evaluate(job, record, state);
    const previous = stored?.payload;
    if (previous && previous.inputPins === evaluated.inputPins && previous.outputPins === evaluated.outputPins &&
        previous.state === evaluated.state && previous.reason === evaluated.reason &&
        ITEM_KEYS.every(key => previous.items[key] === evaluated.items[key])) return;
    const completedAt = Math.max(this.now(), previous ? Date.parse(previous.completedAt) + 1 : 0);
    const payload: ProviderCleanupPayload = {
      schema: PROVIDER_CLEANUP_SCHEMA, jobId: job.id, providerNodeId: nodeId, inputHash: job.inputHash, finalState: job.state,
      receivedAt: evaluated.receivedAt, workerStartedAt: evaluated.workerStartedAt, workerFinishedAt: evaluated.workerFinishedAt,
      cancelledAt: job.state === 'CANCELLED' ? (stored?.payload.cancelledAt ?? new Date(this.now()).toISOString()) : null,
      items: evaluated.items, ...(evaluated.inputPins ? { inputPins: evaluated.inputPins } : {}), outputPins: evaluated.outputPins, state: evaluated.state, reason: evaluated.reason,
      completedAt: new Date(completedAt).toISOString(),
    };
    const signature = await this.deps.sign(payload);
    const nowIso = new Date(this.now()).toISOString();
    await this.deps.store.update(next => {
      if (next.providerCleanupAttestations?.[job.id]?.signature !== stored?.signature) return;
      const previousRejected = stored?.status === 'rejected' ? { payload: stored.payload, signature: stored.signature } : stored?.previousRejected;
      (next.providerCleanupAttestations ??= {})[job.id] = { payload, signature, status: 'pending', attempts: 0,
        nextAttemptAt: nowIso, createdAt: nowIso, previousRejected };
    });
    await this.flush(job.id);
  }

  /** Re-sends every pending statement whose backoff has elapsed. */
  async retryDue(): Promise<void> {
    for (const [jobId, item] of Object.entries(this.deps.store.snapshot().providerCleanupAttestations ?? {})) {
      if (item.status === 'pending' && Date.parse(item.nextAttemptAt) <= this.now()) await this.flush(jobId);
    }
  }

  pendingCount(): number {
    return Object.values(this.deps.store.snapshot().providerCleanupAttestations ?? {}).filter(item => item.status === 'pending').length;
  }

  private flush(jobId: string): Promise<void> {
    const active = this.inFlight.get(jobId);
    if (active) return active;
    const work = this.deliver(jobId).finally(() => this.inFlight.delete(jobId));
    this.inFlight.set(jobId, work);
    return work;
  }

  private async deliver(jobId: string): Promise<void> {
    const nodeId = this.deps.nodeId();
    const item = this.deps.store.snapshot().providerCleanupAttestations?.[jobId];
    if (!nodeId || !item || item.status !== 'pending') return;
    try {
      const receipt = await this.deps.submit(jobId, { nodeId, attestation: { payload: item.payload, signature: item.signature } }) as
        { jobId?: unknown; state?: unknown } | null;
      if (receipt?.jobId !== jobId || receipt.state !== item.payload.state) throw invalid('provider_cleanup_unconfirmed');
      await this.deps.store.update(next => {
        const saved = next.providerCleanupAttestations?.[jobId];
        if (saved) { saved.status = 'accepted'; saved.acceptedAt = new Date(this.now()).toISOString(); saved.lastError = undefined; }
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      const permanent = typeof status === 'number' && status >= 400 && status < 500 && !RETRYABLE_STATUS.has(status);
      const code = String((error as { code?: string; details?: { code?: string } }).details?.code ?? (error as { code?: string }).code ?? status ?? 'submit_failed').slice(0, 60);
      await this.deps.store.update(next => {
        const saved = next.providerCleanupAttestations?.[jobId];
        if (!saved) return;
        saved.attempts += 1;
        saved.lastError = code;
        if (permanent) saved.status = 'rejected';
        else saved.nextAttemptAt = new Date(this.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(saved.attempts - 1, 10))).toISOString();
      });
      this.deps.logger.warn({ code: permanent ? 'provider_cleanup_attestation_rejected' : 'provider_cleanup_attestation_retry', jobId, error: code }, 'provider cleanup attestation not accepted');
    }
  }

  private evaluate(job: RemoteComputeJob, record: ProviderRecordView | undefined, state: LocalState) {
    const jobs = Object.values(state.jobs ?? {}) as LocalJobView[];
    const children = jobs.filter(local => local.input?.remoteComputeJobId === job.id || (record?.localJobId && local.id === record.localJobId));
    const privateOutput = isManagedJob(job);
    const decryptedInput: CleanupItemStatus = !record?.cleanup ? 'unresolved'
      : record.cleanup.plaintext !== 'complete' ? 'failed'
      : !privateOutput ? (record.cleanup.decryptedInputRemoved === false ? 'not_present' : 'deleted')
      : record.cleanup.decryptedInputRemoved === true ? 'deleted'
      : record.cleanup.decryptedInputRemoved === false ? 'not_present' : 'unresolved';
    const expectedChild = Boolean(record?.localJobId || job.startedAt || job.outputCids?.length || job.state === 'COMPLETED');
    const missingChild = !record || (expectedChild && (!children.length ||
      (record.localJobId && !children.some(child => child.id === record.localJobId))));
    let workDirectory: CleanupItemStatus = privateOutput && missingChild ? 'unresolved' : 'not_present';
    // Quiescence is normally proven by the worker that ran the job. A cleaned job whose worker was replaced is
    // inferred instead (the old process is gone), so say so rather than reporting it as an ordinary delete.
    let restartedWorker = false;
    for (const child of children) {
      const journal = child.id ? state.jobCleanup?.[child.id] : undefined;
      const status: CleanupItemStatus = !privateOutput
        ? !journal ? (child.startedAt ? 'failed' : 'not_present')
          : journal.state !== 'complete' ? 'failed' : journal.removed === false ? 'not_present' : 'deleted'
        : !journal ? 'unresolved'
        : journal.state !== 'complete' ? 'failed' : journal.removed === true ? 'deleted'
        : journal.removed === false && !job.outputCids?.length ? 'not_present' : 'unresolved';
      if (journal?.state === 'complete' && journal.reason === 'worker_restarted') restartedWorker = true;
      if (status === 'unresolved' || workDirectory === 'unresolved') workDirectory = 'unresolved';
      else if (status === 'failed' || workDirectory === 'failed') workDirectory = 'failed';
      else if (status === 'deleted') workDirectory = 'deleted';
    }
    // The worker's plaintext outputs are written under the job's own work directory and go with it.
    const plaintextOutputs = workDirectory;
    const owner = 'provider-output:' + job.id;
    const inputOwner = 'provider-input:' + job.id;
    const expected = new Set(privateOutput ? job.outputCids : []);
    let uncertain = privateOutput && !record;
    if (privateOutput) {
      for (const child of children) {
        const commitment = child.output?.privateOutput;
        if (!commitment) continue;
        if (!Array.isArray(commitment.blobs) || !commitment.blobs.length) uncertain = true;
        else for (const blob of commitment.blobs) expected.add(blob?.cid);
      }
      for (const [cid, saved] of Object.entries(state.privateComputeCids ?? {})) {
        if (saved.role !== 'private_output' || saved.jobId !== job.id) continue;
        expected.add(cid);
        if (saved.pinOwner !== owner) uncertain = true;
      }
    }
    const inputs = new Set([job.inputCid]);
    for (const [cid, pin] of Object.entries(state.managedPins ?? {})) {
      if (privateOutput && (pin.owners[owner] || pin.lastReleasedOwner === owner || owner in (pin.releaseReceipts ?? {}))) expected.add(cid);
      if (pin.owners[inputOwner] || pin.lastReleasedOwner === inputOwner || inputOwner in (pin.releaseReceipts ?? {})) inputs.add(cid);
    }
    const missingReceipt = (cid: string, key: string) => {
      try {
        const pin = state.managedPins?.[canonicalPinCid(cid)];
        return !pin?.releaseReceipts?.[key] || Boolean(pin.owners[key]);
      } catch { return true; }
    };
    if ((privateOutput && job.state === 'COMPLETED' && !expected.size) ||
        [...expected].some(cid => missingReceipt(cid, owner))) uncertain = true;
    const outputPins: OutputPinStatus = uncertain ? 'unresolved' : expected.size ? 'released' : 'not_present';
    const sealedOutputs: CleanupItemStatus = uncertain ? 'unresolved' : expected.size ? 'deleted' : 'not_present';
    const items = { decryptedInput, workDirectory, plaintextOutputs, sealedOutputs };
    const failedKey = ITEM_KEYS.find(key => items[key] === 'failed' || items[key] === 'unresolved');
    const savedInput = record?.cleanup?.inputPins ?? 'unresolved';
    const inputPins = !privateOutput ? undefined : savedInput === 'removed' && [...inputs].some(cid => missingReceipt(cid, inputOwner)) ? 'unresolved' : savedInput;
    const resultState = cleanupState(items, outputPins, inputPins);
    const timed = (value?: string) => (value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
    return {
      items, inputPins, outputPins, state: resultState,
      reason: resultState === 'complete' ? (restartedWorker ? 'worker_restarted' : null) : failedKey ? `${failedKey.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)}_not_cleaned` : inputPins !== 'removed' ? 'input_pins_not_released' : 'output_pins_not_released',
      receivedAt: timed(record?.cleanup?.receivedAt) ?? timed(job.createdAt) ?? new Date(this.now()).toISOString(),
      workerStartedAt: timed(children.map(child => child.startedAt).filter(Boolean).sort()[0]),
      workerFinishedAt: timed(children.map(child => child.completedAt).filter(Boolean).sort().at(-1)),
    };
  }
}

function isManagedJob(job: Pick<RemoteComputeJob, 'canonicalJobSpec'>): boolean {
  return (job.canonicalJobSpec?.processing as { outputMode?: unknown } | undefined)?.outputMode === 'kubus.private-output/1';
}
