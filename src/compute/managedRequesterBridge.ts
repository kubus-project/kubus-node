import crypto from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { requesterPass, KubusApiError, type KubusApiClient } from '../backend/kubusApiClient.js';
import type { ComputeCandidate, ManagedReconstruction, RemoteComputeJob } from '../backend/models.js';
import type { CaptureRecord, CaptureStore } from '../captures/captureStore.js';
import type { Logger } from '../logging/logger.js';
import type { WorkerAuthService } from '../spatial/workerAuth.js';
import { longWorkerFetch, workerFailure } from '../spatial/workerClient.js';
import { PRIVATE_OUTPUT_PROTOCOL, SPATIAL_OUTPUT_PROTOCOL, isOutputVerificationFailure, spatialOutputShape, type PrivateOutputCommitment } from './privateOutputTransport.js';
import { verifyProviderCleanupAttestation, type ProviderCleanupPayload } from './providerCleanupAttestation.js';
import type { PrivatePayloadTransport } from './privatePayloadTransport.js';
import type { InputReleaseOutcome, RemoteComputeRuntime } from './remoteComputeRuntime.js';
import { applyDocument, backendReviewManifest, canonicalSha256, expectedReviewUploads, manifestHasTooManyImages, manifestHasTooManyRegions, reviewFileRefusal, reviewSizeRefusal, validateReviewManifest, type ReviewManifest, type ReviewUpload } from './maskReview.js';

/**
 * The Kubus-operated requester Node's side of the browser pilot.
 *
 * The backend binds each attempt to the walletless artist, the artwork and a source revision; this Node only sees
 * file digests and bytes. For each attempt it downloads and verifies the source files, prepares them on its own
 * worker (photos and clips to a masked, posed dataset, with per-input feedback), encrypts that dataset to an
 * eligible provider that supports `kubus.private-output/1` and `kubus.spatial-output/2`, verifies and stages the
 * encrypted result, acknowledges it, and uploads the signed full variant (and the lightweight one, when the provider
 * made it) as the artist's new private candidate. Raw photos and video never leave this
 * Node. Source copies stay until the backend's retention list says they may go (seven days after the last attempt).
 */

/** `faceReview` is how many of the input's images the face masker flagged for a human look (absent when none). */
export type InputFeedback = { fileId: string; usable: boolean; usableViews: number | null; reason: string | null; faceReview?: number };

export type PrepareOutcome =
  | { ok: true; datasetDirectory: string; inputs: InputFeedback[]; sfm: Record<string, unknown> }
  | { ok: false; code: string; inputs: InputFeedback[]; details: Record<string, unknown> };

/**
 * The mask review stage a prepare run is for. `collect` (stage A) makes the review set next to the masked dataset;
 * `apply` (stage B) applies the artist's decisions to the set and makes the dataset that may be sent. Absent for an
 * attempt the backend does not review.
 */
export type ReviewPrepare = { kind: 'collect' } | { kind: 'apply' };

/** The backend's answer to a manifest post: the state it holds, the digest it names the set by, and the files it lacks. */
interface PostedReview { state: string; manifestSha256: string; missing?: Array<{ kind: string; name: string }> }
/** What the backend answers about a review when the sweep asks: `ended` (expired, closed, not found, or the attempt is no longer preparing), or its state and the digest of the set it holds. */
type ReviewAnswer = 'ended' | { state: string; manifestSha256?: string };

export interface ManagedRequesterDeps {
  api: Pick<KubusApiClient, 'claimReconstruction' | 'reconstructionRetention' | 'ackReconstructionRetention' | 'readReconstructionChunk' | 'reconstructionCall' | 'getReconstructionComputeJob' | 'appendReconstructionCandidate' | 'getMaskReview' | 'putMaskReviewImage'>;
  nodeId: () => string | undefined;
  dataRoot: string;
  prepare: (input: { jobId: string; captureDirectory: string; outputDirectory: string; fileIds: Map<string, string>; review: ReviewPrepare }) => Promise<PrepareOutcome>;
  /** Stops a prepare run on the worker and waits until it has quiesced; used for a run an earlier process started and never saw end. */
  cancelPrepare: (jobId: string) => Promise<void>;
  captures: Pick<CaptureStore, 'registerRemote' | 'removeRemote'>;
  transport: Pick<PrivatePayloadTransport, 'encryptCapture'>;
  remote: Pick<RemoteComputeRuntime, 'signedAcknowledgement' | 'stagePrivateOutput' | 'releaseInput' | 'releaseUnusedInput' | 'releaseInputsOwnedBy'>;
  logger: Logger;
  maxProviderAttempts?: number;
  /**
   * How long a provider whose job for an attempt ended without a result is left out of matching for that attempt
   * (`KUBUS_MANAGED_PROVIDER_EXCLUSION_MS`, default ten minutes). Every such loss still counts toward `maxProviderAttempts`.
   */
  providerExclusionMs?: number;
  intervalMs?: number;
  /** How often a long prepare renews the attempt's lease (the contract asks for at least every five minutes). */
  leaseRenewMs?: number;
  /** An unfinished attempt this Node has not advanced for this long can no longer be claimed in practice and is cleaned up. */
  abandonedAfterMs?: number;
}

/** What this Node knows of one provider job's cleanup statement. Only a verified statement is ever recorded as a result. */
export interface ProviderCleanupRecord {
  jobId: string;
  providerNodeId: string;
  finalState: string;
  status: 'awaiting' | 'verified' | 'invalid' | 'unconfirmed';
  attempts: number;
  nextCheckAt?: string;
  since: string;
  lastAnsweredAt?: string;
  /** What verifies the provider's statement later, taken from the job view while the job was this attempt's current one. */
  inputHash?: string;
  providerSigningPublicKey?: string;
  code?: string;
  attestation?: Pick<ProviderCleanupPayload, 'state' | 'items' | 'inputPins' | 'outputPins' | 'reason' | 'completedAt' | 'finalState'> & { verifiedAt: string };
}

/**
 * The encrypted job input made for one provider, kept until a job holds it. Encrypting picks a fresh key and so a fresh
 * CID, and every CID is pinned: a tick that encrypted again after a failed or unanswered `compute-job` call leaked one
 * pin per tick. The descriptor is reused verbatim for the same capture, provider and provider key (the backend answers a
 * repeated request for it with the same job), and released when it is replaced or the attempt ends. The key envelope is
 * wrapped to the provider's key and the file is private to this Node (0600); nothing here is ever logged.
 */
export interface PendingJobInput {
  captureId: string;
  providerNodeId: string;
  providerEncryptionPublicKey: string;
  inputCid: string;
  inputBytes: number;
  inputHash: string;
  inputKeyEnvelope: unknown;
  jobSpec: Record<string, unknown>;
}

/** One provider job of an attempt that ended without a result. Every loss counts toward the attempt's limit; most also exclude the provider for a while. */
export interface ProviderLoss {
  jobId: string;
  providerNodeId: string;
  /** When the loss was recorded; the cooldown runs from here. Absent on a loss carried over from an older record, until the next matching pass stamps it. */
  at?: string;
  /** The provider's result was rejected: it stays excluded for the attempt instead of for the cooldown. */
  permanent?: boolean;
}

interface LocalState {
  claimGeneration?: number;
  /** Distinct providers lost in this attempt. Kept for older records and readers; `providerLosses` is what counts and what excludes. */
  excludedProviders: string[];
  /** Every provider job of this attempt that was lost, once per job. Absent in a record from before the cooldown; `lossesOf` reads both. */
  providerLosses?: ProviderLoss[];
  /** The encrypted input prepared for the provider this attempt is sending to; absent once a job holds it. */
  pendingInput?: PendingJobInput;
  /**
   * What still has to be released, retried until it is: input CIDs no job holds whose pin release failed or is switched
   * off, and `requester-input:` owners whose pin the process may have made before it died.
   */
  unusedInputs?: string[];
  /** Input CIDs jobs were created from. Never needed to send, only to release every pin the attempt owns when it is cleaned up. */
  heldInputs?: string[];
  /** The pin owner chosen for an input that is being encrypted; set before, cleared once the descriptor is stored. */
  encryptingOwner?: string;
  /** The worker job of a prepare run that has not answered yet, so a restarted Node can stop it before it starts another. */
  prepareJobId?: string;
  /** Provider jobs whose decrypted result was staged (or may have been) on this Node. */
  stagedJobs?: string[];
  /** When this Node last advanced the attempt (refreshed at most every five minutes). */
  lastAdvancedAt?: string;
  /** Providers whose result was the legacy raw-archive shape; they are excluded like any other and named in the final failure. */
  outdatedProviders?: string[];
  captureId?: string;
  inputBytes?: number;
  providerCleanups?: Record<string, ProviderCleanupRecord>;
  /** What this requester reported for its own cleanup of the attempt: everything released (`complete`), a pin still held because release is switched off (`pending`), or a step that failed (`failed`). */
  requesterCleanup?: 'complete' | 'pending' | 'failed';
  /** Source deletion is independent of pin release and of the backend receiving the acknowledgement. */
  sourcesPurged?: boolean;
  cleanupSequence?: number;
  cleanupReport?: CleanupReport;
  cleanupPins?: CleanupReport['pins'];
  /**
   * Where the attempt's mask review stands on this Node, so every step resumes after a restart. `collected`: the review set
   * is held here; `uploaded`: every blurred thumbnail the backend lacks is stored, and `ready` is called or about to be (its answer is
   * recorded as `awaiting` only once it arrives, so a restart in that gap still finds `uploaded`, and the sweep asks the backend,
   * see sweep); `awaiting`: `ready` has been answered, so the attempt is parked with the backend while the artist decides (see
   * isParked), or the decisions are being applied (`decisionsSha256` is set from the moment they are applied); `applied`: the
   * backend has been told. `manifestSha256` is this Node's own digest of the manifest it holds, for resume only.
   * `backendManifestSha256` is the digest the backend returned for the set it holds, which every image upload names and which
   * the decided view must name too (a decision is applied only to that set); the two digests are never compared with each other.
   */
  maskReview?: { state: 'collected' | 'uploaded' | 'awaiting' | 'applied'; manifestSha256: string; backendManifestSha256?: string; decisionsSha256?: string };
  /** A review set with unknown or legacy contents is quarantined locally until it can be safely cleaned up. */
  reviewCleanupRequired?: string;
  /**
   * A reviewed attempt that failed on this Node, kept until the backend has accepted the failure report. The review files were
   * removed before the report was sent, so a report the backend refuses is sent again by each pass, and nothing is run again.
   * Cleared when the attempt's work is purged, which follows the accepted report.
   */
  reviewFailure?: { code: string; feedback: Record<string, unknown> };
}

/** A companion must fit this limit and be strictly smaller than the full file. */
export const LIGHTWEIGHT_MAX_BYTES = 20 * 1024 * 1024;
const ATTESTATION_RETRY_BASE_MS = 60_000;
const ATTESTATION_RETRY_MAX_MS = 30 * 60_000;
const ATTESTATION_DAY_MS = 24 * 60 * 60_000;
export const DEFAULT_LEASE_RENEW_MS = 4 * 60_000;
const DEFAULT_ABANDONED_AFTER_MS = 6 * 60 * 60_000;
/**
 * The idle time after which an attempt holding a review set is swept, instead of the six hours above. The backend fails a
 * claim an hour after its lease lapses (STALE_CLAIM_SECONDS), and until then it can hand the attempt back to this Node, so a
 * blurred review set and stage B input must survive a restart inside that hour: a shorter
 * window would run stage A again on a resumed attempt, or leave a decided one with nothing to apply. Two hours covers that hour
 * and the lease it lapsed with. Once the backend has given the attempt up, the sweep asks it about the review (see
 * REVIEW_CHECK_AFTER_MS) and releases the set when it is refused; this window is what holds the set while the backend cannot be
 * asked. This Node stamps an attempt it advances at most every five minutes, and a step that runs for hours renews a heartbeat
 * (see withLease), so one still claimed never looks this idle, however long its pass is. A parked review (see isParked) is not held to
 * this window at all: the artist may take days, and the backend, not the clock, ends it.
 */
const DEFAULT_REVIEW_ABANDONED_AFTER_MS = 2 * 60 * 60_000;
/**
 * How long an unfinished attempt that holds a review may go unadvanced before the sweep asks the backend about the review. A live
 * attempt is advanced every few minutes (the stamp, the heartbeat, and the claim that returns it on every tick), so an attempt this
 * long without one is one the backend is no longer handing to this Node.
 */
const REVIEW_CHECK_AFTER_MS = 15 * 60_000;
/** The least time between two questions to the backend about one attempt's review. */
const REVIEW_CHECK_EVERY_MS = 5 * 60_000;
/**
 * The least time between two questions about a parked review (see isParked). A parked attempt is not renewed or polled through a
 * claim, so this question is the only thing that ends it locally before the backend's review expiry.
 */
const PARKED_REVIEW_CHECK_EVERY_MS = 10 * 60_000;
/**
 * How long an attempt that owns a recorded worker run may go unserved by claim before the backend is asked about it. A live
 * attempt is served within a few passes, so this long unserved, while claim keeps answering, is an attempt the backend no longer hands to
 * this Node. Its run then blocks every other attempt's run until it is ended, which is why it is asked about on this shorter clock.
 */
const RUN_OWNER_UNSERVED_MS = 10 * 60_000;
/** How recent claim's last answer must be for a run owner to be asked about: claim is answering, so this Node is not simply offline. */
const CLAIM_ANSWERING_WITHIN_MS = 2 * 60_000;
/**
 * How many times one pass may post the manifest again after the backend has superseded the set. The third supersession
 * leaves the set to the next tick, so a set that keeps changing under this Node cannot hold a pass for ever.
 */
const MAX_SUPERSESSIONS_PER_PASS = 3;
/**
 * The refusals from a review route that say the attempt is no longer one this Node holds preparing: the backend has failed or
 * cancelled it (its state is no longer preparing), or it no longer has this Node's claim on it. They are not review refusals, so
 * reviewRefusal returns them as they are. Only the not-found one ends a review when it is asked (askReview): a state
 * refusal is no answer about the review itself.
 */
const ENDED_ATTEMPT_REFUSALS = new Set(['SPATIAL_RECONSTRUCTION_STATE_INVALID', 'SPATIAL_RECONSTRUCTION_NOT_FOUND']);
const FENCED = new Set(['SPATIAL_CLAIM_SUPERSEDED', 'SPATIAL_OWNER_ROUTE_INVALID', 'SPATIAL_OWNER_ROUTE_MISMATCH',
  'SPATIAL_PROCESSING_PERMISSION_REQUIRED', 'COMPUTE_LEASE_EXPIRED', 'SPATIAL_RECONSTRUCTION_CANCEL_REQUESTED']);

// All bridge instances sharing an attempt directory serialize publication here.
const mutations = new Map<string, Promise<void>>();

/** Windows scanners can briefly hold a handle on a just-written directory. */
export async function renamePrepared(from: string, to: string, platform = process.platform): Promise<void> {
  for (let retry = 0; ; retry++) {
    requesterPass.getStore()?.controller.signal.throwIfAborted();
    try { return await fs.rename(from, to); } catch (error) {
      if (platform !== 'win32' || retry >= 4 || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      await new Promise(resolve => setTimeout(resolve, 25 * (retry + 1)));
    }
  }
}
const STAMP_EVERY_MS = 5 * 60_000;
/**
 * The file a step's lease renewals write the time into (see withLease). It is kept apart from the record because the record is
 * written by the step itself while it runs, and the sweep reads it to tell a long step that is alive from one that has died.
 */
const HEARTBEAT = 'heartbeat';
const SWEEP_EVERY_MS = 60_000;
const ACK_BATCH = 100;
/**
 * The reviewed route's failures that no retry can fix: a decision, or a decided set that is not the one this Node posted, or a record
 * that cannot be reconciled with what was sent,
 * a local state that cannot be carried on, a backend that refuses the review's content or lists files it does not know, a
 * review the backend never reports ready, a set the backend refuses for its size (`mask_review_too_large`), and a picture the
 * backend refuses as larger than the worker's limit (`mask_review_unsupported`). The attempt fails, reported under the code that
 * reportedReviewCode gives it (one of REVIEW_REPORTED_CODES, or `mask_review_failed`), and its review files go. The backend's
 * failure route checks the format only, and the app and admin labels name the
 * reported codes.
 * Anything else, a dropped connection or a busy backend, is left to the next pass, as before. A lost review file is not here: the
 * next pass makes the set again.
 */
const REVIEW_TERMINAL_CODES = new Set([
  'mask_review_capture_unreviewed', 'mask_review_decisions_missing', 'mask_review_decisions_mismatch', 'mask_review_not_ready',
  'mask_review_record_mismatch', 'mask_review_refused', 'mask_review_missing_unknown', 'mask_review_state_missing', 'mask_review_state_unexpected',
  'mask_review_too_large', 'mask_review_unsupported', 'mask_review_set_mismatch', 'mask_review_backend_requires_unblurred_files', 'mask_review_file_missing',
]);

const REVIEW_QUARANTINE_CODES = new Set(['mask_review_legacy_unblurred_files', 'mask_review_file_unknown', 'mask_review_manifest_invalid']);
/**
 * The codes a failed mask review is reported under: the only review codes the backend, the app and the admin know. Any other
 * internal reason is reported as `mask_review_failed` (see reportedReviewCode), and the reason goes to this Node's log.
 * `mask_review_too_many_regions` is the worker's name for the region limit; the reviewed route names that `mask_review_too_large`.
 * `mask_review_expired` is the backend's own, so this Node never reports it.
 */
const REVIEW_REPORTED_CODES = new Set([
  'mask_review_failed', 'mask_review_unsupported', 'mask_review_incomplete', 'mask_review_invalid',
  'mask_review_too_many_regions', 'mask_review_too_large', 'face_masking_failed', 'face_review_required',
]);

/**
 * The code a failed mask review is reported under: the reason itself when it is one of REVIEW_REPORTED_CODES, and `mask_review_failed`
 * for every other internal reason (a refused call, a state or a decision that does not match, a record that cannot be reconciled with
 * what was sent, and the like). The caller logs the reason. No failure call carries a free-text field for it: the failure route takes
 * the code and the sanitised feedback counts, so the reason is not sent.
 */
export function reportedReviewCode(reason: string): string {
  return REVIEW_REPORTED_CODES.has(reason) ? reason : 'mask_review_failed';
}
/**
 * The worker's typed codes that the reviewed route reports under another name. The worker keeps its own codes, so the local job
 * path is unchanged. A region count over the backend's 64 in one image is a set too large, and a set over that limit is named the
 * same way when the Node measures it itself (maskReview.ts).
 */
const REVIEW_WORKER_CODE_NAMES = new Map<string, string>([
  ['mask_review_too_many_regions', 'mask_review_too_large'],
]);
/**
 * The worker codes the reviewed route passes on under their own names. Each is one the backend acts on or the app labels: the
 * needs-more-views outcomes (`sfm_failed`, `frames_too_blurry`, `video_too_short` and `no_usable_inputs` leave the attempt asking
 * for more photos or video, not failed), the face masking refusal, and the review's own refusals from stage B.
 */
const REVIEW_PASSED_WORKER_CODES = new Set([
  'no_usable_inputs', 'sfm_failed', 'frames_too_blurry', 'video_too_short',
  'face_masking_failed', 'mask_review_incomplete', 'mask_review_invalid',
]);
/**
 * Every code the reviewed route may send on a failure report: the review codes and the worker codes it passes on under their own
 * names. Each failure call site already names one of these, and reportReviewFailure, the one place a reviewed failure is sent, holds
 * any other code to them: it is sent as `mask_review_failed`, and the code it carried is logged, so a call site that sends an internal
 * reason cannot put it on the wire.
 */
const REVIEW_SENDABLE_CODES = new Set([...REVIEW_REPORTED_CODES, ...REVIEW_PASSED_WORKER_CODES]);
/**
 * The code the reviewed route sends for a worker failure. Any other code, typed or generic (`worker_failed`, `worker_unsupported`),
 * becomes `mask_review_failed`: the code the app labels for a review that did not finish. A code the app and the backend neither
 * label nor act on would reach the artist as a bare reconstruction failure with no reason. That covers the review internals
 * (`mask_review_write_failed`, `review_hold_failed`, `prepared_dataset_invalid`), `face_review_images_unavailable`,
 * `raw_frames_not_removed`, `photos_unreadable`, `video_unreadable`, `output_conversion_failed` and any code added later.
 */
function reviewedRouteCode(code: string): string {
  const named = REVIEW_WORKER_CODE_NAMES.get(code);
  if (named) return named;
  return REVIEW_PASSED_WORKER_CODES.has(code) ? code : 'mask_review_failed';
}
/** The provider worker refused a dataset flagged for a face review; the requester's attempt ends, no other provider is tried. */
const PROVIDER_FACE_REVIEW = 'provider_face_review_required';
export const DEFAULT_PROVIDER_EXCLUSION_MS = 10 * 60_000;
type CleanupOutcome = 'complete' | 'pending' | 'failed';
interface CleanupReport {
  id: string;
  sequence: number;
  state: CleanupOutcome;
  pins: 'removed' | 'pending' | 'unresolved';
  purge: boolean;
}

function pinStatus(outcome: CleanupOutcome): CleanupReport['pins'] {
  return outcome === 'complete' ? 'removed' : outcome === 'pending' ? 'pending' : 'unresolved';
}

function missingOnly(error: unknown): string[] {
  if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  return [];
}
const WORSE: Record<CleanupOutcome, number> = { complete: 0, pending: 1, failed: 2 };
const worse = (a: CleanupOutcome, b: CleanupOutcome): CleanupOutcome => (WORSE[b] > WORSE[a] ? b : a);

const FINISHED_JOB = new Set(['FAILED', 'EXPIRED', 'DECLINED', 'DISPUTED', 'CANCELLED']);
const EXTENSIONS: Record<string, string> = { jpeg: 'jpg', png: 'png', mp4: 'mp4', mov: 'mov' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The code of a provider job's failure, wherever the backend's job view carries it. */
function providerFailureCode(job: RemoteComputeJob): string | undefined {
  const failure = job.failure as { code?: unknown; reason?: unknown; metadata?: { code?: unknown } } | undefined;
  const code = failure?.code ?? failure?.metadata?.code ?? failure?.reason;
  return typeof code === 'string' ? code : undefined;
}

/** The worker's per-input feedback mapped to the backend's file ids; inputs the attempt does not know are left out. */
export function mapInputFeedback(raw: unknown, fileIds: Map<string, string>): InputFeedback[] {
  return (Array.isArray(raw) ? raw : []).flatMap(item => {
    const fileId = fileIds.get(String((item as { input?: unknown }).input));
    if (!fileId) return [];
    const entry = item as { usable?: unknown; usableViews?: unknown; reason?: unknown; faceReview?: unknown };
    return [{ fileId, usable: entry.usable === true, usableViews: Number.isSafeInteger(entry.usableViews) ? entry.usableViews as number : null,
      reason: typeof entry.reason === 'string' && /^[a-z_]{1,60}$/.test(entry.reason) ? entry.reason : null,
      ...(Number.isSafeInteger(entry.faceReview) && (entry.faceReview as number) > 0 ? { faceReview: entry.faceReview as number } : {}) }];
  });
}

/**
 * The typed code of a bridge refusal. The bridge router answers `{ success: false, code }` for every typed error (draft and
 * compute-network errors alike, see spatialReconstructionBridge.js); `errorCode` is what the backend's general error handler
 * writes and is read too, so a refusal that reaches that handler instead is still recognised.
 */
function bridgeCode(error: unknown): string | undefined {
  const details = error instanceof KubusApiError ? error.details as { code?: unknown; errorCode?: unknown } | undefined : undefined;
  const code = details?.code ?? details?.errorCode;
  return typeof code === 'string' ? code : undefined;
}

/** True for a reviewed-route failure no retry can fix (see REVIEW_TERMINAL_CODES). */
function isReviewTerminal(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && REVIEW_TERMINAL_CODES.has(code);
}

/**
 * A refusal from a review route that the same request would get again: any 4xx except the ones that can clear on their own
 * (401 and 403 are authentication, 408 and 429 are timeouts and rate limits). That covers a 413 (a file or the set too large),
 * a 404 (the review is gone), a 409 (a state or digest that does not match) and a 422 (content refused). It is terminal, so
 * the attempt fails with its review files removed instead of every pass repeating the same request. Two refusals are not
 * review refusals and are returned as they are: a cancel (advance answers it) and the ended-attempt refusals (ENDED_ATTEMPT_REFUSALS):
 * the attempt is no longer preparing (`SPATIAL_RECONSTRUCTION_STATE_INVALID`, the backend has failed or cancelled it) or this Node no
 * longer holds it (`SPATIAL_RECONSTRUCTION_NOT_FOUND`, the claim was lost). Neither is a failure of the review, so no failure is
 * reported and nothing is stored as one; whether what is held is released is for the review reads to decide (askReview, and the decision read in applyReview). 5xx and network errors stay retryable.
 *
 * A 413 review image refusal is named `mask_review_too_large`; the current worker writes only blurred thumbnails and this Node
 * checks their byte sizes before sending. If the backend requests a legacy `original` or `crop`, the Node fails with the typed
 * `mask_review_backend_requires_unblurred_files` refusal and sends no pixels. These content refusals are terminal and never retried.
 * A superseded set is a 409 that is not refused here: the uploads answer it by posting the manifest again.
 */
function reviewRefusal(error: unknown): unknown {
  if (!(error instanceof KubusApiError)) return error;
  const clearsOnItsOwn = error.status < 400 || error.status >= 500 || error.status === 401 || error.status === 403 || error.status === 408 || error.status === 429;
  const backendCode = bridgeCode(error);
  if (clearsOnItsOwn || (backendCode && (FENCED.has(backendCode) || ENDED_ATTEMPT_REFUSALS.has(backendCode)))) return error;
  if (error.status === 413) return Object.assign(new Error('mask_review_too_large'), { code: 'mask_review_too_large', backendCode, status: 413 });
  if (backendCode === 'SPATIAL_MASK_REVIEW_IMAGE_OVERSIZE') return Object.assign(new Error('mask_review_unsupported'), { code: 'mask_review_unsupported', backendCode, status: error.status });
  return Object.assign(new Error('mask_review_refused'), { code: 'mask_review_refused', backendCode, status: error.status });
}

/**
 * True once `ready` has been answered for the review set this Node posted: the record says `awaiting` (the artist has the set, and the
 * attempt is parked) or `applied`. The backend's not-found for the review is an end only then. Before that, the set is
 * `collected` (not posted) or `uploaded` (posted, `ready` not yet answered), and the not-found is no end: the set is kept until the
 * attempt's own window, or until the backend answers again.
 */
function reviewReadyAnswered(state: LocalState): boolean {
  return state.maskReview?.state === 'awaiting' || state.maskReview?.state === 'applied';
}

/** True for the backend's answer that a review set was superseded: the upload names a digest the backend no longer holds. */
function isReviewSuperseded(error: unknown): boolean {
  return error instanceof KubusApiError && error.status === 409 && bridgeCode(error) === 'SPATIAL_MASK_REVIEW_SET_SUPERSEDED';
}

/**
 * True when the backend refused a compute job because the requester's daily cap is used up (a 429 whose body carries
 * `COMPUTE_RATE_LIMITED`). Any other 429, such as the pre-auth limiter's, has no such code and stays a plain failure.
 */
export function isRequesterDailyCapRefusal(error: unknown): boolean {
  return error instanceof KubusApiError && error.status === 429 && bridgeCode(error) === 'COMPUTE_RATE_LIMITED';
}

/**
 * True when the backend refused a matching step because a provider job of the attempt has not ended yet (a 409
 * `SPATIAL_RECONSTRUCTION_COMPUTE_ACTIVE`). It answers a compute-job request while the job already bound to the attempt is still
 * running, and a `waiting_for_node` report while that job is. The attempt is not failed by it: it holds its job until the job
 * ends (a provider finishes it, or its expiry does), so the Node waits and the next tick asks again. Any other 409 is not this
 * refusal, and reaches the tick as an error like before.
 */
export function isComputeActiveRefusal(error: unknown): boolean {
  return error instanceof KubusApiError && error.status === 409 && bridgeCode(error) === 'SPATIAL_RECONSTRUCTION_COMPUTE_ACTIVE';
}

/** A capped attempt is retried every tick; the warning is given when it enters the wait and then at most this often. */
export const DAILY_CAP_REMINDER_MS = 30 * 60_000;

async function sha256File(file: string): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) { hash.update(chunk as Buffer); size += (chunk as Buffer).length; }
  return { sha256: hash.digest('hex'), size };
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

async function reviewDirectoryRefusal(directory: string, manifest: ReviewManifest): Promise<string | null> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return 'mask_review_file_unknown';
    if (['original', 'crop', 'thumb-original'].includes(entry.name)) return 'mask_review_legacy_unblurred_files';
    if (entry.name === 'review.json' && entry.isFile()) {
      files.push('review.json');
      continue;
    }
    if (entry.name === 'thumb' && entry.isDirectory()) {
      const thumbnails = await fs.readdir(path.join(directory, 'thumb'), { withFileTypes: true }).catch(() => []);
      for (const thumbnail of thumbnails) {
        if (!thumbnail.isFile() || thumbnail.isSymbolicLink()) return 'mask_review_file_unknown';
        files.push(`thumb/${thumbnail.name}`);
      }
      continue;
    }
    return 'mask_review_file_unknown';
  }
  return reviewFileRefusal(files, manifest);
}

async function inspectReviewDirectory(directory: string): Promise<string | null> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return null;
  if (entries.some(entry => ['original', 'crop', 'thumb-original'].includes(entry.name))) return 'mask_review_legacy_unblurred_files';
  let manifest: ReviewManifest;
  try {
    manifest = validateReviewManifest(JSON.parse(await fs.readFile(path.join(directory, 'review.json'), 'utf8')));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    return typeof code === 'string' && REVIEW_QUARANTINE_CODES.has(code) ? code : 'mask_review_manifest_invalid';
  }
  return reviewDirectoryRefusal(directory, manifest);
}

/**
 * The files of a directory tree, hard-linked into a new tree (a copy where linking is refused). Used to assemble stage B's
 * input from stage A's dataset and the review set without a second copy of either: the links go with the input directory,
 * the originals stay where they are until the attempt's review is removed.
 */
async function linkTree(source: string, target: string): Promise<void> {
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await linkTree(from, to);
    else if (entry.isFile()) await fs.link(from, to).catch(() => fs.copyFile(from, to));
  }
}

/**
 * Sets a mode and reads it back: true when the platform kept it. Windows keeps only the read-only bit, and a bind mount from a
 * Windows path may keep none, so the read-back is what tells the Node whether the mode is the protection or the data directory is.
 */
async function setMode(target: string, mode: number): Promise<boolean> {
  await fs.chmod(target, mode).catch(() => undefined);
  return fs.stat(target).then(stat => (stat.mode & 0o777) === mode, () => false);
}

/**
 * Directories 0700 and files 0600 under a tree, each read back. True when every mode was kept. A tree whose modes are not kept is
 * still used, and the attempt is not refused: the access control of the Node's data directory is the protection there (see
 * warnPrivateModes).
 */
async function restrictTree(directory: string): Promise<boolean> {
  let kept = await setMode(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const inner = await restrictTree(target);
      kept = kept && inner;
    } else if (entry.isFile()) {
      const file = await setMode(target, 0o600);
      kept = kept && file;
    }
  }
  return kept;
}

export class ManagedRequesterBridge {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastRetentionAt = 0;
  private lastSweepAt = 0;
  /** Set once this start has named a directory whose private modes the host did not keep (warnPrivateModes). */
  private privateModesWarned = false;
  /** Per attempt: when the daily-cap warning was last given and how many refusals have followed it quietly. */
  private readonly capWarned = new Map<string, { at: number; quiet: number }>();
  /** Per attempt: when the backend was last asked about a review this Node holds for it (see sweep). */
  private readonly reviewCheckedAt = new Map<string, number>();
  /** When claim last answered, whatever the answer: a run owner is asked about only while claim keeps answering. */
  private claimAnsweredAt = 0;
  /** Per attempt: when this process last finished a pass over it, the claim having returned it. The record's stamp covers a restart. */
  private readonly servedAt = new Map<string, number>();

  constructor(private readonly deps: ManagedRequesterDeps) {}

  start(): void {
    if (this.timer) return;
    const tick = () => void this.tick().catch(error => this.deps.logger.warn({ code: 'managed_requester_tick_failed', error: String((error as Error)?.message || error) }, 'managed requester tick failed'));
    this.timer = setInterval(tick, this.deps.intervalMs ?? 15_000);
    this.timer.unref();
    tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private root(id: string): string {
    if (!UUID.test(id)) throw new Error('reconstruction_id_invalid');
    return path.join(this.deps.dataRoot, 'private', 'reconstructions', id);
  }

  /** One pass: purge expired copies, then claim (or resume) one attempt and move it as far as it can go. */
  async tick(): Promise<void> {
    if (this.running) return;
    const nodeId = this.deps.nodeId();
    if (!nodeId) return;
    this.running = true;
    try {
      // The retention pass is best-effort, as the attestation scan and the sweep are. A listing the backend fails, or an answer
      // without a `purge` list, is logged and the claim still runs: thrown here, it would end every tick before the claim, so this
      // Node would claim, advance and renew nothing, its leases would lapse, and the backend would fail its active attempts as stale.
      // The clock is read before the pass, as the sweep's is, so a listing that keeps failing is asked again after ten minutes, not on
      // every tick.
      if (Date.now() - this.lastRetentionAt > 10 * 60_000) {
        this.lastRetentionAt = Date.now();
        await this.purgeExpired(nodeId).catch(error => this.deps.logger.warn({ code: 'managed_requester_retention_pass_failed', error: String((error as Error)?.message || error) }, 'retention purge pass failed; the claim still runs and the backend lists the attempts again'));
      }
      await this.collectAttestations(nodeId).catch(error => this.deps.logger.warn({ code: 'managed_requester_attestation_scan_failed', error: String((error as Error)?.message || error) }, 'provider cleanup attestation scan failed'));
      if (Date.now() - this.lastSweepAt > SWEEP_EVERY_MS) {
        this.lastSweepAt = Date.now();
        await this.sweep(nodeId).catch(error => this.deps.logger.warn({ code: 'managed_requester_sweep_failed', error: String((error as Error)?.message || error) }, 'requester cleanup sweep failed'));
      }
      const attempt = await this.deps.api.claimReconstruction(nodeId);
      this.claimAnsweredAt = Date.now();
      if (attempt) {
        try {
          await this.advance(nodeId, attempt);
        } finally {
          this.servedAt.set(attempt.id, Date.now());
        }
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Acknowledge deleted sources and work separately from pins. Unreadable records and failed work
   * removal stay on the retention list. The sweep owns retries for acknowledged pin holds.
   */
  async purgeExpired(nodeId: string): Promise<string[]> {
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.deps.api.reconstructionRetention(nodeId, cursor);
      all.push(...await this.purgePage(nodeId, page));
      if (!page.nextCursor || cursor === page.nextCursor) break;
      cursor = page.nextCursor;
    } while (true);
    return all;
  }

  private async purgePage(nodeId: string, { purge, cleanupSequences }: Awaited<ReturnType<KubusApiClient['reconstructionRetention']>>): Promise<string[]> {
    const reports: CleanupReport[] = [];
    for (const id of purge) {
      if (!UUID.test(id)) continue;
      try {
        const report = await this.purgeAttempt(id, nodeId);
        if (report?.purge) reports.push(report);
        else if (report) await this.deliver(nodeId, [report]);
        else if (cleanupSequences?.[id] !== undefined) {
          // A lost journal has no trustworthy local sequence. Revoke any earlier clearance
          // using the server snapshot and leave the retention offer open for reconciliation.
          await this.deps.api.reconstructionCall(id, 'cleanup', {
            nodeId, sequence: cleanupSequences[id]! + 1, state: 'failed', pins: 'unresolved',
          });
        }
      } catch (error) {
        this.deps.logger.warn({ code: 'managed_requester_purge_failed', reconstructionId: id, error: String((error as Error)?.message || error) }, 'requester attempt could not be purged; it stays for the next pass');
      }
    }
    for (let offset = 0; offset < reports.length; offset += ACK_BATCH) {
      await this.deliver(nodeId, reports.slice(offset, offset + ACK_BATCH))
        .catch(error => this.deps.logger.warn({ code: 'managed_requester_retention_ack_failed', error: String(error) }, 'retention acknowledgement remains queued'));
    }
    return reports.map(report => report.id);
  }

  private async queueCleanup(id: string, state: CleanupOutcome, purge: boolean, pins = pinStatus(state)): Promise<CleanupReport> {
    const current = await this.readState(id);
    if (current.cleanupReport) throw new Error('cleanup_sequence_unconfirmed');
    const sequence = (current.cleanupSequence ?? 0) + 1;
    const report = { id, sequence, state, pins, purge };
    await this.writeState(id, { ...current, cleanupSequence: sequence, cleanupReport: report, cleanupPins: pins,
      requesterCleanup: state, sourcesPurged: purge || current.sourcesPurged });
    return report;
  }

  private async deliver(nodeId: string, reports: CleanupReport[]): Promise<void> {
    const first = reports[0]!;
    if (first.purge) {
      const ids = reports.map(item => item.id);
      const pending = reports.filter(item => item.pins !== 'removed');
      const result = await this.deps.api.ackReconstructionRetention(nodeId, ids, pending.map(item => item.id),
        pending.filter(item => item.state === 'failed').map(item => item.id), reports);
      if (result?.acknowledged !== ids.length || reports.some(item => result.sequences?.[item.id] !== item.sequence)) {
        throw new Error('incomplete_retention_ack');
      }
    } else {
      const { id, state, sequence, pins } = first;
      const receipt = await this.deps.api.reconstructionCall<{ sequence: number }>(id, 'cleanup', { nodeId, state, sequence, pins });
      if (receipt?.sequence !== sequence) throw new Error('cleanup_sequence_unconfirmed');
    }
    for (const report of reports) {
      const current = await this.readState(report.id, true);
      if (current.cleanupReport?.sequence !== report.sequence) continue;
      if (current.sourcesPurged && report.state === 'complete' && report.pins === 'removed') {
        await this.mutate(report.id, () => fs.rm(this.root(report.id), { recursive: true, force: true }));
      } else {
        await this.writeState(report.id, { ...current, cleanupReport: undefined });
      }
    }
  }

  private async purgeAttempt(id: string, nodeId: string): Promise<CleanupReport | undefined> {
    let state: LocalState;
    try { state = await this.readState(id, true); } catch (error) {
      if ((error as { code?: string })?.code !== 'reconstruction_state_unreadable') throw error;
      // What it holds (pins, staged results) cannot be known: it is left for review, neither purged nor acknowledged.
      // Raw source and review files are known and past retention, so they go regardless.
      this.deps.logger.warn({ code: 'reconstruction_state_unreadable', reconstructionId: id }, 'attempt record cannot be read; not purged');
      await this.removeSources(id);
      await this.removeReview(id);
      return undefined;
    }
    if (state.cleanupReport?.purge) return state.cleanupReport;
    if (state.cleanupReport) {
      // Retention is independent of report delivery. Replaying a lost reply must
      // never keep originals past expiry or advance the journal out of order.
      await this.removeSources(id);
      await this.deliver(nodeId, [state.cleanupReport]);
      state = await this.readState(id);
    }
    const outcome = await this.cleanupAttempt(id, state).catch(error => {
      this.deps.logger.warn({ code: 'managed_requester_purge_cleanup_failed', reconstructionId: id, error: String((error as Error)?.message || error) }, 'attempt cleanup failed during purge');
      return 'failed' as CleanupOutcome;
    });
    // Delete raw photos and clips at retention even when release failed.
    await this.removeSources(id);

    if (outcome === 'failed') {
      const current = await this.readState(id, true);
      return this.queueCleanup(id, 'failed', false, current.cleanupPins ?? 'unresolved');
    }
    return this.queueCleanup(id, outcome === 'pin_failed' ? 'failed' : outcome, true);
  }

  /** Deletes the verified raw source copies of an attempt (the `set` directory); the record and everything else stay. */
  private async removeSources(id: string): Promise<void> {
    await this.mutate(id, () => fs.rm(path.join(this.root(id), 'set'), { recursive: true, force: true }));
  }

  /**
   * Stops the prepare run an earlier process started for this attempt, when the record names one, and forgets its id. A run
   * may still be writing into the attempt's work directories, so nothing may remove
   * those directories before this returns. When the worker cannot confirm the run has stopped (see workerCancelPrepare) this
   * throws, the id stays recorded, and the caller leaves the directories alone until a later pass.
   */
  private async stopInheritedRun(id: string): Promise<void> {
    const state = await this.readState(id);
    if (!state.prepareJobId) return;
    await this.mutate(id, () => this.deps.cancelPrepare(state.prepareJobId!));
    const { prepareJobId: _stopped, ...rest } = await this.readState(id);
    await this.writeState(id, rest);
  }

  /**
   * True when another attempt's record names a worker run. The worker is one process, and a run may not start beside a recorded one,
   * so an attempt that needs a run waits while this holds. The wait does nothing else: the attempt is not stopped, failed or reported,
   * and the other run is not stopped from here. The attempts this Node holds are served in turn, and the attempt that owns a recorded
   * run stops it itself when it is served (its own prepare, or its cancel, failure or cleanup). A record that cannot be read names no
   * run, so it does not count.
   */
  private async otherRunRecorded(id: string): Promise<boolean> {
    const base = path.join(this.deps.dataRoot, 'private', 'reconstructions');
    for (const other of await fs.readdir(base).catch(() => [] as string[])) {
      if (!UUID.test(other) || other === id) continue;
      const state = await this.readState(other).catch(() => null);
      if (state?.prepareJobId) return true;
    }
    return false;
  }

  /**
   * Releases what an attempt still holds on this Node, whether or not it can ever be claimed again: every input pin it
   * owns (the retry list, job-held inputs and a stored descriptor), the decrypted provider results staged for it, its
   * prepared capture and its work files. The source copies and the record stay (retention removes them). Reports
   * `pending` when a pin is still held because pin release is switched off, `failed` when a step failed.
   */
  private async cleanupAttempt(id: string, state: LocalState): Promise<CleanupOutcome | 'pin_failed'> {
    let outcome: CleanupOutcome = 'complete';
    const entries = Array.from(new Set([
      ...(state.unusedInputs ?? []), ...(state.heldInputs ?? []),
      ...(state.pendingInput ? [state.pendingInput.inputCid] : []), ...(state.encryptingOwner ? [state.encryptingOwner] : []),
    ]));
    for (const entry of entries) {
      const released = await this.mutate(id, () => this.releaseEntry(entry));
      if (released === 'released') await this.unlist(id, entry);
      else outcome = worse(outcome, released);
    }
    try {
      await this.writeState(id, { ...(await this.readState(id)), cleanupPins: pinStatus(outcome) });
      // Stop an inherited worker before touching its directories.
      await this.stopInheritedRun(id);
      await this.removeStaged(id);
      await this.purgeWork(id, state.captureId);
    } catch (error) {
      this.deps.logger.warn({ code: 'managed_requester_work_purge_failed', error: String((error as Error).message) }, 'requester work files remain for retention');
      return 'failed';
    }
    return outcome === 'failed' ? 'pin_failed' : outcome;
  }

  /**
   * Cleans up attempts that need it without anything claiming them: a finished attempt whose cleanup was reported as
   * pending or failed (retried, and reported again once it changes), and one that was never finished but that this Node
   * has not advanced for hours (for two hours when it holds a review set, see DEFAULT_REVIEW_ABANDONED_AFTER_MS). An attempt
   * holding a review set is released sooner when the backend refuses the review (see reviewEndedOnBackend). The backend fails
   * such an attempt once its lease lapses and never hands it out again, so nothing else would remove its staged plaintext
   * result or release its pins before retention.
   *
   * A parked review (see isParked) is not swept on any window: the artist may take days to decide, and the backend holds the
   * attempt for that long. Only the backend's answer about the review ends it, asked every ten minutes.
   */
  async sweep(nodeId: string): Promise<void> {
    const base = path.join(this.deps.dataRoot, 'private', 'reconstructions');
    const abandonedAfter = this.deps.abandonedAfterMs ?? DEFAULT_ABANDONED_AFTER_MS;
    // The review window never outlasts the general one, so a shortened general window shortens this one too.
    const reviewAbandonedAfter = Math.min(abandonedAfter, DEFAULT_REVIEW_ABANDONED_AFTER_MS);
    const ids = await fs.readdir(base).catch(() => [] as string[]);
    for (const id of ids) {
      if (!UUID.test(id)) continue;
      // One attempt's failure is logged and left for the next sweep. The attempts after it are still swept: a throw that escaped this loop
      // would keep every later attempt's run, review set and staged result on this Node until its own window ended.
      try {
        await this.sweepAttempt(nodeId, id, abandonedAfter, reviewAbandonedAfter);
      } catch (error) {
        this.deps.logger.warn({ code: 'managed_requester_sweep_attempt_failed', reconstructionId: id, error: String((error as Error)?.message || error) }, 'requester cleanup sweep failed for one attempt; the others are still swept');
      }
    }
    // The served times of attempts that are gone are not kept for ever.
    const present = new Set(ids);
    for (const served of Array.from(this.servedAt.keys())) if (!present.has(served)) this.servedAt.delete(served);
  }

  /** One attempt's pass of the sweep (see sweep). Its failure is handled by the caller, so it cannot stop the other attempts. */
  private async sweepAttempt(nodeId: string, id: string, abandonedAfter: number, reviewAbandonedAfter: number): Promise<void> {
    const state = await this.readState(id, true).catch(() => null);
    if (!state) {
      // A record that cannot be read names nothing it holds, but its review files go all the same.
      await this.removeReview(id);
      return;
    }
    if (state.cleanupReport) return this.deliver(nodeId, [state.cleanupReport]);
    if (state.requesterCleanup === 'complete') return;
    const finished = state.requesterCleanup !== undefined;
    if (!finished && this.isParked(state)) {
      if (await this.reviewEndedOnBackend(nodeId, id, state, PARKED_REVIEW_CHECK_EVERY_MS)) await this.sweepRelease(nodeId, id, state);
      return;
    }
    // An attempt that owns a recorded worker run, and that claim has not returned for a while, is asked about (see runOwnerEnded).
    if (!finished && state.prepareJobId !== undefined && await this.runOwnerEnded(nodeId, id, state)) {
      await this.sweepRelease(nodeId, id, state);
      return;
    }
    const idle = await this.idleMs(id, state);
    // The record can say `uploaded` while the backend has already parked the review: `ready` is answered before this Node records
    // `awaiting`, so a restart in that gap finds the set uploaded and the backend awaiting it. Such an attempt is parked, not idle
    // and the backend's answer, not the local write, decides. Once the attempt has gone unadvanced for a while,
    // the backend is asked: an ended review is released here, and a review the backend holds for this same set (its digest is the one
    // the post named) is recorded as awaiting, which parks it. Any other answer leaves the rules below in charge.
    if (!finished && state.maskReview?.state === 'uploaded' && idle > REVIEW_CHECK_AFTER_MS) {
      const answer = await this.askReview(nodeId, id, state, REVIEW_CHECK_EVERY_MS);
      if (answer === 'ended') {
        await this.sweepRelease(nodeId, id, state);
        return;
      }
      const posted = state.maskReview.backendManifestSha256;
      if (answer !== undefined && answer.state !== 'collecting' && posted !== undefined && answer.manifestSha256 === posted) {
        await this.setMaskReviewState(id, 'awaiting');
        return;
      }
    }
    // A review set not yet applied is held only for the shorter review window.
    const holdsReview = await this.holdsUnappliedReview(id, state);
    const abandoned = idle > (holdsReview ? reviewAbandonedAfter : abandonedAfter);
    // The backend fails an attempt whose lease lapsed and never hands it back, so the set this Node holds for it is not left to the
    // window alone: once the attempt has gone unadvanced for a while, the backend is asked about the review, and a refusal releases it.
    const ended = !finished && !abandoned && holdsReview && idle > REVIEW_CHECK_AFTER_MS && await this.reviewEndedOnBackend(nodeId, id, state, REVIEW_CHECK_EVERY_MS);
    if (!finished && !abandoned && !ended) return;
    await this.sweepRelease(nodeId, id, state);
  }

  /**
   * Releases an attempt the sweep found finished, abandoned or ended: its cleanup is run and reported when it changed, and the record
   * goes once retention has acknowledged the attempt and its last pin is released.
   */
  private async sweepRelease(nodeId: string, id: string, state: LocalState): Promise<void> {
    this.reviewCheckedAt.delete(id);
    const result = await this.cleanupAttempt(id, state);
    const outcome = result === 'pin_failed' ? 'failed' : result;
    const pins = (await this.readState(id)).cleanupPins ?? 'unresolved';
    if (outcome === state.requesterCleanup && pins === state.cleanupPins) return;
    await this.deliver(nodeId, [await this.queueCleanup(id, outcome, false, pins)]);
  }

  /**
   * True when the review is parked: `ready` has been answered (the record says `awaiting`) and no decision has been applied here.
   * The attempt is then not claimable (its lease is NULL on the backend), so nothing renews it and the sweep does not
   * time it out; its set stays until the backend says the review has ended.
   */
  private isParked(state: LocalState): boolean {
    return state.maskReview?.state === 'awaiting' && state.maskReview.decisionsSha256 === undefined;
  }

  /**
   * Asks the backend whether the review this Node holds for an attempt has ended (askReview). The question is asked at most once per
   * `every` milliseconds (REVIEW_CHECK_EVERY_MS, or PARKED_REVIEW_CHECK_EVERY_MS for a parked review). Any other answer, a refusal that
   * can clear, an untyped 404, or no answer at all, is not an end: the set is kept and the question is asked again later.
   */
  private async reviewEndedOnBackend(nodeId: string, id: string, state: LocalState, every: number): Promise<boolean> {
    return (await this.askReview(nodeId, id, state, every)) === 'ended';
  }

  /**
   * Asks the backend what it holds for the review of an attempt this Node holds, at most once per `every` milliseconds (the
   * question is shared by every check of the sweep, so one window asks once). The answers that end it are the ones listed for a review,
   * and no others:
   * - `expired` or `closed`, whether or not this Node holds a review for the attempt. `closed` is the backend's answer for an attempt that
   *   has ended or has a cancel requested, with or without a review row. A run that failed before its review was posted has no review
   *   on the backend, so only this answer can end it;
   * - the attempt-level not-found (`SPATIAL_RECONSTRUCTION_NOT_FOUND`): the attempt is unknown to the backend or not claimed by this Node.
   *   It ends an attempt with a review and one without alike;
   * - the review's not-found (`SPATIAL_MASK_REVIEW_NOT_FOUND`), once `ready` has been answered for the set (reviewReadyAnswered). Before
   *   that the set is not yet posted, or posted and not yet with the artist, and the not-found is no end. An attempt without a review
   *   has no set at all, so for it the not-found is never an end.
   * A state refusal (`SPATIAL_RECONSTRUCTION_STATE_INVALID`) is not an end: it says nothing about the review.
   * Otherwise it answers the state and the digest of the set the backend holds.
   *
   * Only the backend's typed answers say anything about the review. An untyped 404 comes from a route this backend does not serve, or
   * from a proxy in front of it, so it is no answer. Undefined when the question was not asked in this window, or when no answer came
   * (a refusal that can clear, an untyped 404, no answer at all): the set is then kept and the question is asked again later.
   */
  private async askReview(nodeId: string, id: string, state: LocalState, every: number): Promise<ReviewAnswer | undefined> {
    const last = this.reviewCheckedAt.get(id);
    if (last !== undefined && Date.now() - last < every) return undefined;
    this.reviewCheckedAt.set(id, Date.now());
    try {
      const view = await this.deps.api.getMaskReview(id, nodeId);
      if (view.state === 'expired' || view.state === 'closed') return 'ended';
      return { state: view.state, manifestSha256: view.manifestSha256 };
    } catch (error) {
      const code = bridgeCode(error);
      if (code === 'SPATIAL_RECONSTRUCTION_NOT_FOUND') return 'ended';
      if (code === 'SPATIAL_MASK_REVIEW_NOT_FOUND' && state.maskReview !== undefined && reviewReadyAnswered(state)) return 'ended';
      return undefined;
    }
  }

  /**
   * Whether an attempt that owns a recorded worker run has ended on the backend. The run blocks every other attempt's run, so
   * the attempt is asked about when claim has not returned it for ten minutes while claim keeps answering (the last answer is recent). The
   * question is askReview's, so the answers that end it are the ones askReview lists, for an attempt with a review and for one without alike.
   * The review's not-found ends a run only once `ready` has been answered for its set, as askReview says. The question is asked at most
   * every ten minutes. The time since the attempt was
   * last served is the later of this process's last pass over it and the record's stamp. The stamp is written at most every five minutes, so
   * after a restart this can ask a little early, which costs one question and never releases a live attempt (an ended answer is the backend's).
   */
  private async runOwnerEnded(nodeId: string, id: string, state: LocalState): Promise<boolean> {
    const now = Date.now();
    if (now - this.claimAnsweredAt > CLAIM_ANSWERING_WITHIN_MS) return false;
    const stamped = state.lastAdvancedAt ? Date.parse(state.lastAdvancedAt) : NaN;
    const lastServed = Math.max(this.servedAt.get(id) ?? 0, Number.isFinite(stamped) ? stamped : 0);
    if (now - lastServed < RUN_OWNER_UNSERVED_MS) return false;
    return (await this.askReview(nodeId, id, state, RUN_OWNER_UNSERVED_MS)) === 'ended';
  }

  /**
   * Whether an attempt may still hold a review set that no decision has applied yet. The record says so once the set is
   * collected. Stage A writes the set into its work directory before the record names it, so a
   * Node that stops inside stage A has only the directory to go by.
   */
  private async holdsUnappliedReview(id: string, state: LocalState): Promise<boolean> {
    if (state.maskReview !== undefined && state.maskReview.state !== 'applied') return true;
    const base = this.root(id);
    if (await exists(path.join(base, 'review'))) return true;
    for (const entry of await fs.readdir(base).catch(() => [] as string[])) {
      if (/^prepare-[0-9]+$/.test(entry) && await exists(path.join(base, entry, 'review'))) return true;
    }
    return false;
  }

  async advance(nodeId: string, attempt: ManagedReconstruction): Promise<void> {
    if (attempt.maskReview?.required !== true) throw new Error('managed_owner_route_invalid');
    const pass = { id: attempt.id, generation: attempt.claimGeneration ?? 1, controller: new AbortController() };
    return requesterPass.run(pass, () => this.advanceClaim(nodeId, attempt));
  }

  private async advanceClaim(nodeId: string, attempt: ManagedReconstruction): Promise<void> {
    let stampOnExit = false;
    try {
      // Only a first claim can initialize the inventory. Losing the first
      // response is indistinguishable from losing a later journal.
      await this.stamp(attempt.id, attempt.claimGeneration ?? 1);
      stampOnExit = true;
      await this.reopen(attempt.id, nodeId);
      // A cancel the artist asked for is carried out first, even when the review reads `closed`: the backend shows `closed` from the
      // moment a cancel is requested, and an attempt released without its `cancelled` report would
      // stay cancel-requested on the backend.
      if (attempt.cancelRequested) return await this.cancel(nodeId, attempt);
      // A review the backend has closed belongs to an attempt that has ended. Nothing is collected,
      // uploaded or applied for it, and nothing is cancelled on the backend either: the attempt is released and the cleanup
      // reported, as for an expired review. Only a preparing attempt holds a review set, so the other states are left alone.
      if (attempt.state === 'preparing' && attempt.maskReview?.state === 'closed') {
        this.deps.logger.warn({ code: 'managed_requester_mask_review_closed', reconstructionId: attempt.id }, 'the backend closed the mask review; the attempt is released, nothing is collected or applied');
        await this.releaseEndedReview(nodeId, attempt);
        return;
      }
      if (attempt.state === 'preparing') {
        const prepared = await this.prepare(nodeId, attempt);
        if (!prepared) return;
        // The backend may have reported a cancel while the worker was busy.
        if (attempt.cancelRequested) return await this.cancel(nodeId, attempt);
        return await this.match(nodeId, attempt);
      }
      if (attempt.state === 'waiting_for_node') return await this.match(nodeId, attempt);
      if (attempt.state === 'processing') return await this.follow(nodeId, attempt);
      if (attempt.state === 'importing') return await this.importCandidate(nodeId, attempt, await this.deps.api.getReconstructionComputeJob(attempt.id, nodeId));
    } catch (error) {
      const localCode = (error as { code?: unknown })?.code;
      const code = bridgeCode(error) ?? (typeof localCode === 'string' ? localCode : '');
      // The artist cancelled between two calls: the next claim carries the request and this pass ends.
      if (requesterPass.getStore()?.controller.signal.aborted || FENCED.has(code)) { stampOnExit = false; return; }
      // Old worker review sets may contain unblurred files. Keep them private for an owner-authorized cleanup, and do not
      // run stage A again, post their manifest, or fail through a cleanup path that would silently remove the files.
      if (REVIEW_QUARANTINE_CODES.has(code)) {
        const state = await this.readState(attempt.id);
        if (!state.reviewCleanupRequired) await this.writeState(attempt.id, { ...state, reviewCleanupRequired: code });
        this.deps.logger.warn({ code, reconstructionId: attempt.id }, 'the review set is quarantined locally; no files are sent and owner-authorized cleanup is required');
        return;
      }
      // The record names what this Node holds for the attempt and cannot be rebuilt: the attempt is reported as failed (a
      // platform failure the operator may retry) instead of failing every claim until the lease lapses. The file stays.
      if ((error as { code?: string })?.code === 'reconstruction_state_unreadable') {
        stampOnExit = false;
        this.deps.logger.warn({ code: 'reconstruction_state_unreadable', reconstructionId: attempt.id }, 'cleanup evidence missing; retain for review');
        await this.deps.api.reconstructionCall(attempt.id, 'failure', { nodeId, code: 'requester_journal_lost' });
        return;
      }
      // A reviewed attempt whose review cannot be carried on fails here, and its review files are removed with the rest of what
      // it holds. Rethrowing would fail every pass until the lease lapsed, with the review data still on
      // this Node. The attempt is reported as failed and no provider is asked for it; a report the backend refuses is sent again
      // by the next pass (see failReviewed).
      if (isReviewTerminal(error)) {
        const captureId = (await this.readState(attempt.id)).captureId;
        // The reason is logged, and the report carries only a code the review names (reportedReviewCode).
        const reason = (error as { code?: string }).code ?? 'mask_review_failed';
        const reported = reportedReviewCode(reason);
        this.deps.logger.warn({ code: 'managed_requester_mask_review_failed', reconstructionId: attempt.id, reason, reported }, 'the mask review cannot be carried on; the attempt fails and its review files are removed');
        await this.failReviewed(nodeId, attempt, reported, [], {}, captureId);
        return;
      }
      throw error;
    } finally {
      // A reviewed pass can run for hours (stage A solves poses). The sweep runs before the next claim, so it must read when this
      // pass ended, not when it began, or a review set made just now would look abandoned. stamp() is throttled, so a short
      // pass that is still in the window writes nothing.
      if (stampOnExit) await this.stamp(attempt.id).catch(() => undefined);
    }
  }

  /** Remembers that this Node is working on the attempt, so one it stops advancing can be told from a live one. */
  private async mutate<T>(id: string, change: () => Promise<T>, claim = false): Promise<T> {
    const key = this.root(id);
    const previous = mutations.get(key) ?? Promise.resolve();
    const task = previous.then(async () => {
      const pass = requesterPass.getStore();
      if (pass) {
        pass.controller.signal.throwIfAborted();
        const state = await this.readState(id, !claim || pass.generation !== 1);
        const generation = state.claimGeneration ?? 0;
        if (pass.id !== id || (claim ? generation > pass.generation : generation !== pass.generation)) {
          const stale = Object.assign(new Error('stale requester generation'), { code: 'SPATIAL_CLAIM_SUPERSEDED' });
          pass.controller.abort(stale);
          throw stale;
        }
        pass.controller.signal.throwIfAborted();
      }
      return change();
    });
    const tail = task.then(() => undefined, () => undefined);
    mutations.set(key, tail);
    try { return await task; } finally { if (mutations.get(key) === tail) mutations.delete(key); }
  }

  private async stamp(id: string, generation?: number): Promise<void> {
    await this.mutate(id, async () => {
      const state = await this.readState(id, generation !== 1);
      if ((!generation || generation === state.claimGeneration) && state.lastAdvancedAt &&
          Date.now() - Date.parse(state.lastAdvancedAt) < STAMP_EVERY_MS) return;
      await this.publishState(id, { ...state, ...(generation ? { claimGeneration: generation } : {}), lastAdvancedAt: new Date().toISOString() });
    }, generation !== undefined);
  }

  /**
   * A claim hands an attempt back only while the backend still has it live, so a cleanup this Node recorded for an earlier end does
   * not describe it any more. The record is reopened: the sweep then treats the attempt as unfinished, and a review set it holds is
   * not kept for ever behind a `complete` that no longer applies.
   */
  private async reopen(id: string, nodeId: string): Promise<void> {
    let state = await this.readState(id);
    if (state.cleanupReport) {
      await this.deliver(nodeId, [state.cleanupReport]);
      state = await this.readState(id);
    }
    if (state.requesterCleanup === undefined) return;
    const { requesterCleanup: _earlier, ...rest } = state;
    await this.writeState(id, rest);
  }

  private async readState(id: string, required = true): Promise<LocalState> {
    let raw: string;
    try { raw = await fs.readFile(path.join(this.root(id), 'state.json'), 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (required) throw Object.assign(new Error('reconstruction_state_unreadable'), { code: 'reconstruction_state_unreadable' });
        return { excludedProviders: [] };
      }
      throw error;
    }
    // A record that cannot be read is never treated as a new attempt: it names the prepared capture and the unused input
    // pin, and starting over would orphan both. The file is left in place for review. Its run id is unknown, so a worker run an
    // earlier process left may write review files again. Keep the unresolved root for inspection.
    try {
      const state = JSON.parse(raw) as LocalState;
      if (!Array.isArray(state.excludedProviders) || (state.cleanupReport && (state.cleanupReport.id !== id ||
          state.cleanupReport.sequence !== state.cleanupSequence))) throw new Error('invalid journal');
      return state;
    } catch {
      throw Object.assign(new Error('reconstruction_state_unreadable'), { code: 'reconstruction_state_unreadable' });
    }
  }

  private async writeState(id: string, state: LocalState): Promise<void> {
    return this.mutate(id, () => this.publishState(id, state));
  }

  private async publishState(id: string, state: LocalState): Promise<void> {
    await fs.mkdir(this.root(id), { recursive: true, mode: 0o700 });
    // Written next to the record and renamed over it, so a crash never leaves half a record behind.
    const target = path.join(this.root(id), 'state.json');
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      await renamePrepared(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Downloads every snapshot file once, verifying size and digest; a resumed attempt keeps verified files. */
  private async download(nodeId: string, attempt: ManagedReconstruction): Promise<{ set: string; fileIds: Map<string, string> }> {
    const set = path.join(this.root(attempt.id), 'set');
    const fileIds = new Map<string, string>();
    for (const file of attempt.files) {
      const folder = file.format === 'mp4' || file.format === 'mov' ? 'videos' : 'photos';
      const relative = `${folder}/${file.id}.${EXTENSIONS[file.format]}`;
      const target = path.join(set, relative);
      fileIds.set(relative, file.id);
      await this.mutate(attempt.id, () => fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }));
      const existing = await sha256File(target).catch(() => null);
      if (existing?.sha256 === file.sha256 && existing.size === file.sizeBytes) continue;
      const partial = `${target}.partial`;
      await this.mutate(attempt.id, () => fs.rm(partial, { force: true }));
      const hash = crypto.createHash('sha256');
      for (let offset = 0; offset < file.sizeBytes; offset += attempt.chunkSizeBytes) {
        const bytes = await this.deps.api.readReconstructionChunk(attempt.id, file.id, offset, nodeId);
        if (bytes.length !== Math.min(attempt.chunkSizeBytes, file.sizeBytes - offset)) throw Object.assign(new Error('source_chunk_size_mismatch'), { code: 'source_chunk_size_mismatch' });
        hash.update(bytes);
        await this.mutate(attempt.id, () => fs.appendFile(partial, bytes, { mode: 0o600 }));
      }
      if (hash.digest('hex') !== file.sha256) {
        await this.mutate(attempt.id, () => fs.rm(partial, { force: true }));
        throw Object.assign(new Error('source_digest_mismatch'), { code: 'source_digest_mismatch' });
      }
      await this.mutate(attempt.id, () => renamePrepared(partial, target));
    }
    return { set, fileIds };
  }

  /**
   * Keeps the attempt's lease while a long step runs. The worker can take over an hour to pose a set, and the backend
   * fails an attempt whose lease lapses, so the step reports progress on an interval for as long as it runs. A report
   * that loses authority stops the worker. Transient errors are logged and retried.
   *
   * Every renewal also writes the heartbeat (see beat). The record cannot carry it: the step writes the record while it
   * runs, and the sweep would otherwise read the pass's start as the last sign of life of a pass that runs for hours.
   */
  private async withLease<T>(nodeId: string, attempt: ManagedReconstruction, stage: string, work: () => Promise<T>, workerId?: string): Promise<T> {
    const controller = requesterPass.getStore()!.controller;
    const { signal } = controller;
    let busy = false;
    let beating: Promise<void> = Promise.resolve();
    let renewing: Promise<unknown> = Promise.resolve();
    const timer = setInterval(() => {
      // Beats queue up in order, and a report that is still waiting for the backend does not hold them back.
      if (signal.aborted) return;
      beating = beating.then(() => this.beat(attempt.id));
      if (busy) return;
      busy = true;
      renewing = this.progress(nodeId, attempt, 'preparing', stage)
        .catch(error => {
          if (FENCED.has(bridgeCode(error) ?? '') || (error instanceof KubusApiError &&
              error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status))) {
            controller.abort(error);
          }
          this.deps.logger.warn({ code: 'managed_requester_lease_renewal_failed', error: String((error as Error)?.message || error) }, 'lease renewal failed');
        })
        .finally(() => { busy = false; });
    }, this.deps.leaseRenewMs ?? DEFAULT_LEASE_RENEW_MS);
    timer.unref();
    // Even a transport that ignores AbortSignal cannot keep the pass alive.
    // Its continuation keeps the aborted context and cannot publish anything.
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
    const running = Promise.resolve().then(() => { signal.throwIfAborted(); return work(); });
    const result = await Promise.race([running, stopped]).then(value => ({ value }), error => ({ error })).finally(async () => {
      signal.removeEventListener('abort', stop);
      clearInterval(timer);
      // A renewal still in flight is finished before the step returns, as a beat is. It reports this step's stage, and a report that
      // reached the backend after the step had moved on would put that stage back (after `ready`, the stage the backend holds is
      // awaiting_mask_review, and a late collecting report would overwrite it). Nothing of this step is sent after it returns.
      await renewing;
      // A beat still being written is finished before the step returns, so nothing writes into the attempt's directory after
      // the caller has started to remove it.
      await beating;
    });
    if (signal.aborted && workerId) await this.deps.cancelPrepare(workerId).catch(() => undefined);
    signal.throwIfAborted();
    if ('error' in result) throw result.error;
    return result.value;
  }

  /**
   * Writes the heartbeat: the time of this renewal. A file of its own, written without reading the record, so it cannot undo a
   * record the step has just written (the worker run's id, for one). A heartbeat that cannot be written leaves the older one.
   */
  private async beat(id: string): Promise<void> {
    try {
      await this.mutate(id, () => fs.writeFile(path.join(this.root(id), HEARTBEAT), new Date().toISOString(), { mode: 0o600 }));
    } catch {
      // The older heartbeat (or none) stands; the next renewal tries again.
    }
  }

  /** The time of the attempt's last heartbeat, or undefined when there is none or it cannot be read. */
  private async heartbeatAt(id: string): Promise<number | undefined> {
    const text = await fs.readFile(path.join(this.root(id), HEARTBEAT), 'utf8').catch(() => '');
    const at = Date.parse(text);
    return Number.isFinite(at) ? at : undefined;
  }

  /**
   * How long this Node has gone without a sign from the attempt: the later of the last stamp and the last heartbeat. Zero when
   * neither has ever been written, so an attempt with no record of its advance is not swept as abandoned.
   */
  private async idleMs(id: string, state: LocalState): Promise<number> {
    const stamps = [state.lastAdvancedAt ? Date.parse(state.lastAdvancedAt) : NaN, (await this.heartbeatAt(id)) ?? NaN].filter(Number.isFinite);
    return stamps.length ? Date.now() - Math.max(...stamps) : 0;
  }

  /**
   * Reports a prepared set that must not be sent, drops what was prepared, and reports the requester cleanup. A reviewed attempt
   * fails through failReviewed instead, which removes the review files before the report.
   */
  private async failPrepared(nodeId: string, attempt: ManagedReconstruction, code: string, inputs: InputFeedback[], details: Record<string, unknown>, captureId?: string): Promise<void> {
    await this.deps.api.reconstructionCall(attempt.id, 'failure', { nodeId, code, feedback: this.feedback(inputs, details) });
    await this.finish(nodeId, attempt, captureId);
  }

  /**
   * Fails a reviewed attempt. The failure is kept in the record first, then the review files
   * are removed and the failure is reported. A report the backend refuses leaves the failure on this Node: the next pass sends
   * the same report again (see prepare) and runs nothing, so a refusal never makes stage A or stage B run again over the same
   * images. Without the record, the files would be removed by a report that never went through, or stage A would run again.
   */
  private async failReviewed(nodeId: string, attempt: ManagedReconstruction, code: string, inputs: InputFeedback[], details: Record<string, unknown>, captureId?: string): Promise<void> {
    const failure = { code, feedback: this.feedback(inputs, details) };
    await this.writeState(attempt.id, { ...(await this.readState(attempt.id)), reviewFailure: failure });
    await this.reportReviewFailure(nodeId, attempt, failure, captureId);
  }

  /**
   * Removes the review files of a reviewed attempt that failed, reports the failure, and releases what the attempt holds. A run
   * the record names is stopped first, as every path that ends an attempt does: the run may still be writing the review set,
   * so nothing is removed until the worker confirms it stopped.
   */
  private async reportReviewFailure(nodeId: string, attempt: ManagedReconstruction, failure: NonNullable<LocalState['reviewFailure']>, captureId?: string): Promise<void> {
    await this.stopInheritedRun(attempt.id);
    await this.removeReview(attempt.id);
    const code = REVIEW_SENDABLE_CODES.has(failure.code) ? failure.code : 'mask_review_failed';
    if (code !== failure.code) {
      this.deps.logger.warn({ code: 'managed_requester_mask_review_code_unsendable', reconstructionId: attempt.id, reason: failure.code }, 'a review failure carried a code the review does not name; it is reported as mask_review_failed');
    }
    await this.deps.api.reconstructionCall(attempt.id, 'failure', { nodeId, code, feedback: failure.feedback });
    await this.finish(nodeId, attempt, captureId);
  }

  /**
   * The face-review gate for a prepared dataset: reads `prepared.json` (the worker's record of what it masked and what the
   * masker flagged for a human look) and answers whether the dataset may leave this Node. A dataset with any flagged image,
   * or whose record is missing, unreadable or does not show that masking ran, is not sent to anyone.
   */
  private async faceGate(datasetDirectory: string): Promise<{ kind: 'clean' } | { kind: 'flagged'; flagged: number } | { kind: 'unverified' }> {
    let record: { faceMasking?: unknown };
    try { record = JSON.parse(await fs.readFile(path.join(datasetDirectory, 'prepared.json'), 'utf8')); } catch { return { kind: 'unverified' }; }
    const masking = record && typeof record === 'object' ? record.faceMasking : undefined;
    if (!masking || typeof masking !== 'object') return { kind: 'unverified' };
    const parts = [(masking as Record<string, unknown>).photos, (masking as Record<string, unknown>).video].filter(part => part && typeof part === 'object') as Array<{ needsLook?: unknown }>;
    if (!parts.length) return { kind: 'unverified' };
    const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
    let flagged = 0;
    for (const part of parts) {
      const look = part.needsLook as { images?: unknown; weakExcluded?: unknown; largeBelowCertain?: unknown; items?: unknown; itemsTruncated?: unknown } | undefined;
      if (!look || typeof look !== 'object') return { kind: 'unverified' };
      flagged += Math.max(count(look.images), count(look.weakExcluded), count(look.largeBelowCertain), Array.isArray(look.items) ? look.items.length : 0, look.itemsTruncated ? 1 : 0);
    }
    return flagged ? { kind: 'flagged', flagged } : { kind: 'clean' };
  }

  /** The files that were uploaded for an attempt, by the relative path they are stored under. */
  private fileIdsOf(attempt: ManagedReconstruction): Map<string, string> {
    return new Map(attempt.files.map(file => [`${file.format === 'mp4' || file.format === 'mov' ? 'videos' : 'photos'}/${file.id}.${EXTENSIONS[file.format]}`, file.id]));
  }

  /** The feedback for a dataset flagged for a face review: each file with flagged images says so (`face_review`), the others stay as they were. */
  private faceReviewInputs(inputs: InputFeedback[]): InputFeedback[] {
    return inputs.map(item => (item.faceReview ? { ...item, usable: false, reason: 'face_review' } : item));
  }

  /** Returns true when a prepared capture is registered and ready to send. */
  private async prepare(nodeId: string, attempt: ManagedReconstruction): Promise<boolean> {
    const state = await this.readState(attempt.id);
    if (state.captureId) {
      // A capture of a reviewed attempt is reported as applied before anything may match it: a restart that finds the
      // capture but not the acknowledgement comes here first.
      await this.recordApplied(nodeId, attempt, state);
      return true;
    }
    if (state.reviewFailure) {
      // A reviewed attempt that failed here: its review files were removed before the failure was reported, and a report the
      // backend refused is sent again. Nothing is run again (see failReviewed).
      await this.reportReviewFailure(nodeId, attempt, state.reviewFailure, state.captureId);
      return false;
    }
    if (state.prepareJobId) {
      // A run an earlier process started and never saw end may still be writing into the work directory: it is stopped
      // (and waited for) before the directory is touched. When the worker cannot be asked, the pass fails and is retried.
      await this.stopInheritedRun(attempt.id);
    }
    return this.prepareReviewed(nodeId, attempt);
  }

  /**
   * Keeps a verified prepared dataset as the attempt's capture: `capture.json` and the dataset, nothing else. `work` is the
   * run's work directory, removed once the dataset has been moved out of it.
   */
  private async storeCapture(attempt: ManagedReconstruction, datasetDirectory: string, work: string, state: LocalState): Promise<void> {
    // The capture that leaves this Node: capture.json and the masked dataset, nothing else.
    const captureDirectory = path.join(this.root(attempt.id), 'capture');
    await this.mutate(attempt.id, async () => {
      await fs.rm(captureDirectory, { recursive: true, force: true });
      await fs.mkdir(captureDirectory, { recursive: true, mode: 0o700 });
      await renamePrepared(datasetDirectory, path.join(captureDirectory, 'dataset'));
      await fs.rm(work, { recursive: true, force: true });
    });
    const files = await this.listFiles(captureDirectory);
    await this.mutate(attempt.id, async () => {
      await fs.writeFile(path.join(captureDirectory, 'capture.json'), JSON.stringify({
        schema: 'kubus.capture/1', artworkId: attempt.artworkId, capturedAt: new Date().toISOString(), files: files.map(file => ({ path: file })),
      }), { mode: 0o600 });
    });
    const captureId = `managed-${attempt.id}`;
    let sizeBytes = 0;
    for (const file of files) sizeBytes += (await fs.stat(path.join(captureDirectory, file))).size;
    const record: CaptureRecord = {
      id: captureId, schema: 'kubus.capture/1', state: 'stored', private: true, artworkId: attempt.artworkId, kind: 'prepared',
      capturedAt: new Date().toISOString(), createdAt: new Date().toISOString(), sizeBytes, fileCount: files.length + 1, directory: captureDirectory,
    } as CaptureRecord;
    await this.mutate(attempt.id, () => this.deps.captures.registerRemote(record));
    await this.writeState(attempt.id, { ...state, captureId, inputBytes: sizeBytes });
  }

  /**
   * The reviewed prepare (`attempt.maskReview.required`). Stage A makes the review set and a masked dataset that the Node
   * keeps; the set goes to the backend and the artist decides; the decisions are applied by stage B, and only its output
   * becomes the capture. Each step records where it got to, so a restart resumes at that step. The backend answers a
   * repeated manifest with the state it already holds, so repeating a step is safe.
   */
  private async prepareReviewed(nodeId: string, attempt: ManagedReconstruction): Promise<boolean> {
    const id = attempt.id;
    let state = await this.readState(id);
    const unsafeOnDisk = await this.reviewRefusalOnDisk(id);
    if (unsafeOnDisk) {
      if (!state.reviewCleanupRequired) await this.writeState(id, { ...state, reviewCleanupRequired: unsafeOnDisk });
      this.deps.logger.warn({ code: unsafeOnDisk, reconstructionId: id }, 'the review set is quarantined locally; no files are sent and owner-authorized cleanup is required');
      return false;
    }
    if (state.reviewCleanupRequired) {
      const { reviewCleanupRequired: _cleared, ...rest } = state;
      state = rest;
      await this.writeState(id, state);
    }
    let manifest = await this.heldManifest(id, state);
    if (!manifest) {
      // Nothing usable is held here, or part of it was lost: stage A runs again, from the backend's verified files. Stage A is a worker
      // run, so it waits while another attempt's run is recorded, before anything is reported (see otherRunRecorded).
      if (await this.otherRunRecorded(id)) return false;
      manifest = await this.collectReviewSet(nodeId, attempt);
      if (!manifest) return false;
      state = await this.readState(id);
    }
    // A cancel that arrived while stage A ran is left to the next pass, which cancels the attempt: nothing is decided,
    // applied or offered for an attempt the artist has cancelled.
    if (attempt.cancelRequested) return false;
    // A review the backend has already decided, applied, expired or closed is answered from its own state, not from the claim's view
    // of it: the decision is applied here, and an ended review is released.
    const reviewState = attempt.maskReview?.state ?? null;
    if (state.maskReview!.state === 'awaiting' && (reviewState === 'decided' || reviewState === 'applied')) {
      return this.applyReview(nodeId, attempt);
    }
    if (state.maskReview!.state === 'awaiting' && (reviewState === 'expired' || reviewState === 'closed')) return this.releaseEndedReview(nodeId, attempt);
    // The first call that puts this set with the backend is made only for an attempt the artist has not cancelled. The flag above was
    // last refreshed by stage A's own reports, so a cancel the backend took after the last of them is asked for here (cancelRequestedNow).
    if (await this.cancelRequestedNow(nodeId, attempt)) return false;
    // The backend refuses a set over its limits with a 413, and would refuse the same set on every pass. The set is
    // measured first, so an oversize one fails here, before anything is sent. It is named `mask_review_too_large`.
    const oversize = await this.reviewOversize(nodeId, id, manifest);
    if (oversize) {
      this.deps.logger.warn({ code: 'managed_requester_mask_review_oversize', reconstructionId: id, limit: oversize }, 'the mask review set is over a backend limit; nothing is sent');
      await this.failReviewed(nodeId, attempt, 'mask_review_too_large', [], {});
      return false;
    }
    return this.offerReview(nodeId, attempt, manifest);
  }

  /**
   * Puts the manifest with the backend and brings the review to `awaiting`, which parks the attempt. The manifest is posted
   * (the backend answers with the state it holds and the digest it names the set by), what it lacks is uploaded, and `ready` is called.
   * The answer to the post decides the rest. A set the backend supersedes while it is uploaded (409 SPATIAL_MASK_REVIEW_SET_SUPERSEDED) is posted again, which is never a failure of the attempt: at most MAX_SUPERSESSIONS_PER_PASS times in one pass; the
   * next tick carries on after that. Returns false when the pass ends without the attempt being decided or applied.
   */
  private async offerReview(nodeId: string, attempt: ManagedReconstruction, manifest: ReviewManifest): Promise<boolean> {
    const id = attempt.id;
    let posted = await this.postManifest(nodeId, attempt, manifest);
    let supersessions = 0;
    for (;;) {
      try {
        if (posted.state === 'collecting') {
          // A cancel that stops the uploads or `ready` leaves the state as it is: the next pass cancels the attempt.
          if (!(await this.withLease(nodeId, attempt, 'collecting_mask_review', () => this.uploadReviewImages(nodeId, attempt, manifest, posted.manifestSha256, posted.missing)))) return false;
          await this.setMaskReviewState(id, 'uploaded');
          // A cancel that arrived during the uploads is seen by the check before `ready` (markReviewReady), as one between two uploads is.
          if (!(await this.markReviewReady(nodeId, attempt, manifest, posted.manifestSha256))) return false;
          await this.setMaskReviewState(id, 'awaiting');
          return false;
        }
        if (posted.state === 'awaiting') {
          // Already with the artist, but this pass holds the claim (the backend hands a parked attempt back only when it was unparked):
          // `ready` is idempotent and parks it again, so the attempt is not left on a lease that lapses.
          if (!(await this.markReviewReady(nodeId, attempt, manifest, posted.manifestSha256))) return false;
          await this.setMaskReviewState(id, 'awaiting');
          return false;
        }
        if (posted.state === 'decided' || posted.state === 'applied') {
          await this.setMaskReviewState(id, 'awaiting');
          return this.applyReview(nodeId, attempt);
        }
        if (posted.state === 'expired' || posted.state === 'closed') return this.releaseEndedReview(nodeId, attempt);
        throw Object.assign(new Error('mask_review_state_unexpected'), { code: 'mask_review_state_unexpected' });
      } catch (error) {
        if (!isReviewSuperseded(error)) throw error;
        supersessions += 1;
        if (supersessions >= MAX_SUPERSESSIONS_PER_PASS) {
          this.deps.logger.warn({ code: 'managed_requester_mask_review_superseded', reconstructionId: id, supersessions }, 'the backend keeps superseding the review set; the next pass posts it again');
          return false;
        }
        this.deps.logger.debug({ code: 'managed_requester_mask_review_superseded', reconstructionId: id, supersessions }, 'the backend superseded the review set; the manifest is posted again');
        posted = await this.postManifest(nodeId, attempt, manifest);
      }
    }
  }

  /**
   * Posts the manifest. The answer names the digest the backend holds the set by, which is kept on this Node (`backendManifestSha256`)
   * and sent with every image. A post is idempotent for the same manifest: the backend answers with the state it holds.
   */
  private async postManifest(nodeId: string, attempt: ManagedReconstruction, manifest: ReviewManifest): Promise<PostedReview> {
    const posted = await this.deps.api.reconstructionCall<{ state: string; missing?: Array<{ kind: string; name: string }>; manifestSha256?: unknown }>(attempt.id, 'mask-review', { nodeId, manifest: backendReviewManifest(manifest) })
      .catch(error => { throw reviewRefusal(error); });
    if (typeof posted?.manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(posted.manifestSha256)) {
      throw Object.assign(new Error('mask_review_state_unexpected'), { code: 'mask_review_state_unexpected' });
    }
    const current = await this.readState(attempt.id);
    if (!current.maskReview) throw Object.assign(new Error('mask_review_state_missing'), { code: 'mask_review_state_missing' });
    await this.writeState(attempt.id, { ...current, maskReview: { ...current.maskReview, backendManifestSha256: posted.manifestSha256 } });
    return { state: posted.state, manifestSha256: posted.manifestSha256, missing: posted.missing };
  }

  /**
   * The first backend limit the review set would break (see reviewSizeRefusal), or null. Measured from this Node's files: the
   * manifest request body as it is sent, and every file the uploads would send. A file that has gone counts as empty here; the
   * upload then finds it missing and the set is made again.
   */
  private async reviewOversize(nodeId: string, id: string, manifest: ReviewManifest): Promise<string | null> {
    const manifestBodyBytes = Buffer.byteLength(JSON.stringify({ nodeId, manifest: backendReviewManifest(manifest) }));
    const fileBytes: number[] = [];
    for (const upload of expectedReviewUploads(manifest)) {
      fileBytes.push(await fs.stat(path.join(this.root(id), 'review', upload.relative)).then(stat => stat.size, () => 0));
    }
    return reviewSizeRefusal(manifestBodyBytes, fileBytes);
  }

  /**
   * The review set this Node still holds, read back as its manifest, or null when anything the reviewed route needs is
   * missing, unreadable, or not the set the recorded collect made (see missingReviewFiles). A lost file makes the set again
   * it never fails the attempt on its own.
   */
  private async heldManifest(id: string, state: LocalState): Promise<ReviewManifest | null> {
    let manifest: ReviewManifest;
    try {
      manifest = validateReviewManifest(JSON.parse(await fs.readFile(path.join(this.root(id), 'review', 'review.json'), 'utf8')));
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (typeof code === 'string' && REVIEW_QUARANTINE_CODES.has(code)) throw error;
      return null;
    }
    const refusal = await reviewDirectoryRefusal(path.join(this.root(id), 'review'), manifest);
    if (refusal && refusal !== 'mask_review_file_missing') {
      throw Object.assign(new Error(refusal), { code: refusal });
    }
    if (refusal) return null;
    if (!state.maskReview) return null;
    if (canonicalSha256(manifest) !== state.maskReview.manifestSha256) return null;
    return (await this.missingReviewFiles(this.root(id), manifest)).length === 0 ? manifest : null;
  }

  private async reviewRefusalOnDisk(id: string): Promise<string | null> {
    const base = this.root(id);
    const candidates = [path.join(base, 'review')];
    for (const entry of await fs.readdir(base).catch(() => [] as string[])) {
      if (/^prepare-[0-9]+$/.test(entry)) candidates.push(path.join(base, entry, 'review'));
    }
    for (const directory of candidates) {
      if (!(await exists(directory))) continue;
      const refusal = await inspectReviewDirectory(directory);
      if (refusal && refusal !== 'mask_review_file_missing') return refusal;
    }
    return null;
  }

  /**
   * The files the reviewed route needs from a review set under `base` that are not there, by their path relative to it: the
    * review file, every blurred file the backend is sent, and stage A's already blurred dataset
   * (its transforms and every image). Stage A's record says whether the worker wrote a point cloud; when it did, stage B
   * copies that file and transforms.json refers to it, so it is needed too. A record that cannot be read is missing.
   */
  private async missingReviewFiles(base: string, manifest: ReviewManifest): Promise<string[]> {
    const dataset = path.join(base, 'stage-a', 'dataset');
    const needed = [
      'review/review.json', 'stage-a/dataset/transforms.json',
      ...expectedReviewUploads(manifest).map(upload => `review/${upload.relative}`),
      ...manifest.images.map(image => `stage-a/dataset/images/${image.name}.jpg`),
    ];
    const missing: string[] = [];
    for (const relative of needed) {
      if (!(await exists(path.join(base, relative)))) missing.push(relative);
    }
    let record: { sfm?: { sparsePointsInitialisation?: unknown } } | undefined;
    try { record = JSON.parse(await fs.readFile(path.join(dataset, 'prepared.json'), 'utf8')); } catch { record = undefined; }
    if (!record || typeof record !== 'object') missing.push('stage-a/dataset/prepared.json');
    else if (record.sfm?.sparsePointsInitialisation === true && !(await exists(path.join(dataset, 'sparse_pc.ply')))) missing.push('stage-a/dataset/sparse_pc.ply');
    return missing;
  }

  /**
   * The backend has ended the review: it expired, or the attempt was closed while the review was open (`closed`). The backend has failed or closed the attempt itself and never hands it out again, so nothing more is
   * done with the review: what this Node holds is released (finish stops a recorded run first) and the cleanup reported, as
   * for any other end of an attempt.
   */
  private async releaseEndedReview(nodeId: string, attempt: ManagedReconstruction): Promise<boolean> {
    const state = await this.readState(attempt.id);
    await this.finish(nodeId, attempt, state.captureId);
    return false;
  }

  /**
   * Stage A of the reviewed prepare: the worker makes the review set and the masked dataset (`collect`). The set moves to
   * `<root>/review/` and the dataset to `<root>/stage-a/dataset/`, and the review is recorded as `collected`. A flagged
   * dataset is not a failure here (the artist decides on those images); a dataset whose masking did not run is, as today. A
   * set the worker wrote without a file its own manifest names is failed here too: a set made again would miss it again,
   * and failing on the pass that reads the missing file would retry stage A on every pass.
   * Returns the set's manifest, or null when the attempt has been failed.
   */
  private async collectReviewSet(nodeId: string, attempt: ManagedReconstruction): Promise<ReviewManifest | null> {
    const id = attempt.id;
    await this.progress(nodeId, attempt, 'preparing', 'downloading_sources');
    const { set, fileIds } = await this.withLease(nodeId, attempt, 'downloading_sources', () => this.download(nodeId, attempt));
    await this.progress(nodeId, attempt, 'preparing', 'solving_poses');
    const work = path.join(this.root(id), `prepare-${attempt.attempt}`);
    await this.mutate(id, async () => {
      await fs.rm(work, { recursive: true, force: true });
      await fs.mkdir(work, { recursive: true, mode: 0o700 });
    });
    const outcome = await this.runPrepare(nodeId, attempt, 'solving_poses', jobId => this.deps.prepare({ jobId, captureDirectory: set, outputDirectory: work, fileIds, review: { kind: 'collect' } }));
    if (!outcome.ok) {
      await this.failReviewed(nodeId, attempt, outcome.code, outcome.inputs, outcome.details);
      return null;
    }
    if ((await this.faceGate(outcome.datasetDirectory)).kind === 'unverified') {
      this.deps.logger.warn({ code: 'managed_requester_face_masking_unverified', reconstructionId: id }, 'prepared dataset is not sent');
      await this.failReviewed(nodeId, attempt, 'face_masking_failed', outcome.inputs, { submittedViews: outcome.sfm.submittedViews, usableViews: outcome.sfm.registeredViews });
      return null;
    }
    const reviewDirectory = path.join(work, 'review');
    let manifest: ReviewManifest;
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(path.join(reviewDirectory, 'review.json'), 'utf8'));
      manifest = validateReviewManifest(raw);
      const body = JSON.stringify({ nodeId, manifest: backendReviewManifest(manifest) });
      if (reviewSizeRefusal(Buffer.byteLength(body), [])) {
        await this.failReviewed(nodeId, attempt, 'mask_review_too_large', outcome.inputs, {});
        return null;
      }
    } catch (error) {
      const typed = (error as { code?: unknown })?.code;
      if (typeof typed === 'string' && REVIEW_QUARANTINE_CODES.has(typed)) throw error;
      // A set over a backend limit that this Node measures (more images than the backend takes, or more regions in one image) is named
      // `mask_review_too_large`. The worker refuses its own region limit before this point, with its own code, which
      // workerPrepare names the same way. Any other set that cannot be read or does not validate is a masking that did not produce
      // its review, so the artist is told that.
      const code = manifestHasTooManyRegions(raw) || manifestHasTooManyImages(raw) ? 'mask_review_too_large' : 'face_masking_failed';
      this.deps.logger.warn({ code: 'managed_requester_review_set_unreadable', reconstructionId: id, reason: code }, 'the worker did not write a readable review set; the attempt ends');
      await this.failReviewed(nodeId, attempt, code, outcome.inputs, { submittedViews: outcome.sfm.submittedViews, usableViews: outcome.sfm.registeredViews });
      return null;
    }
    const fileRefusal = await reviewDirectoryRefusal(reviewDirectory, manifest);
    if (fileRefusal === 'mask_review_legacy_unblurred_files' || fileRefusal === 'mask_review_file_unknown') {
      throw Object.assign(new Error(fileRefusal), { code: fileRefusal });
    }
    if (fileRefusal) {
      this.deps.logger.warn({ code: 'managed_requester_review_set_incomplete', reconstructionId: id }, 'the worker did not write every blurred thumbnail named by its review set; the attempt ends');
      await this.failReviewed(nodeId, attempt, 'face_masking_failed', outcome.inputs, { submittedViews: outcome.sfm.submittedViews, usableViews: outcome.sfm.registeredViews });
      return null;
    }
    const base = this.root(id);
    await this.mutate(id, async () => {
      await fs.rm(path.join(base, 'review'), { recursive: true, force: true });
      await fs.rm(path.join(base, 'stage-a'), { recursive: true, force: true });
      await fs.mkdir(path.join(base, 'stage-a'), { recursive: true, mode: 0o700 });
      await renamePrepared(reviewDirectory, path.join(base, 'review'));
      await renamePrepared(outcome.datasetDirectory, path.join(base, 'stage-a', 'dataset'));
      await fs.rm(work, { recursive: true, force: true });
    });
    for (const tree of ['review', 'stage-a']) {
      if (!(await this.mutate(id, () => restrictTree(path.join(base, tree))))) this.warnPrivateModes(path.join(base, tree));
    }
    const missing = await this.missingReviewFiles(base, manifest);
    if (missing.length) {
      this.deps.logger.warn({ code: 'managed_requester_review_set_incomplete', reconstructionId: id, missing: missing.length }, 'the worker did not write every file its review set names; the attempt ends');
      await this.failReviewed(nodeId, attempt, 'face_masking_failed', outcome.inputs, { submittedViews: outcome.sfm.submittedViews, usableViews: outcome.sfm.registeredViews });
      return null;
    }
    await this.writeState(id, { ...(await this.readState(id)), maskReview: { state: 'collected', manifestSha256: canonicalSha256(manifest) } });
    return manifest;
  }

  /**
   * Uploads only the blurred thumbnails the backend lacks. If it asks for an original or crop, the current contract cannot
   * be satisfied without sending unblurred pixels, so the attempt fails with a typed refusal.
   */
  private async uploadReviewImages(nodeId: string, attempt: ManagedReconstruction, manifest: ReviewManifest, reviewSet: string, missing?: Array<{ kind: string; name: string }>): Promise<boolean> {
    const refusal = await reviewDirectoryRefusal(path.join(this.root(attempt.id), 'review'), manifest);
    if (refusal) throw Object.assign(new Error(refusal), { code: refusal });
    const expected = expectedReviewUploads(manifest);
    let uploads: ReviewUpload[] = expected;
    if (missing) {
      const byKey = new Map<string, ReviewUpload>(expected.map(upload => [`${upload.kind}/${upload.name}`, upload]));
      uploads = missing.map(item => {
        if (item?.kind === 'original' || item?.kind === 'crop') {
          throw Object.assign(new Error('mask_review_backend_requires_unblurred_files'), { code: 'mask_review_backend_requires_unblurred_files' });
        }
        const upload = byKey.get(`${String(item?.kind)}/${String(item?.name)}`);
        if (!upload) throw Object.assign(new Error('mask_review_missing_unknown'), { code: 'mask_review_missing_unknown' });
        return upload;
      });
    }
    for (const upload of uploads) {
      // A cancel seen between two uploads stops them: the next pass cancels the attempt, and nothing more is offered for it. This reads
      // the flag as the last report left it (at most a renewal interval old), not the backend: a request per image would be one per
      // file of a large set. Nothing is offered by an upload; `ready` asks the backend first (markReviewReady).
      if (attempt.cancelRequested) return false;
      const bytes = await fs.readFile(path.join(this.root(attempt.id), 'review', upload.relative)).catch(() => {
        throw Object.assign(new Error('mask_review_file_missing'), { code: 'mask_review_file_missing' });
      });
      await this.deps.api.putMaskReviewImage(attempt.id, upload.kind, upload.name, bytes, nodeId, reviewSet)
        .catch(error => { throw isReviewSuperseded(error) ? error : reviewRefusal(error); });
    }
    return true;
  }

  /**
   * Calls `ready`. A backend that still lacks images refuses with the ones it lacks: they are sent and `ready` is tried
   * again, twice at most; a set still incomplete after that fails the attempt (`mask_review_not_ready`) rather than looping.
   *
   * `ready` is sent with no lease renewal running, and only the uploads of a retry are run under one. A renewal reports the
   * collecting stage, and one that reached the backend beside or after `ready` would put that stage back over the awaiting one
   * the backend sets (see withLease). `ready` is one quick call, so the attempt's lease is not at risk while it is in flight.
   */
  private async markReviewReady(nodeId: string, attempt: ManagedReconstruction, manifest: ReviewManifest, reviewSet: string): Promise<boolean> {
    for (let round = 0; ; round += 1) {
      // `ready` is what offers the set to the artist, so it is not called for an attempt the artist has cancelled since the last
      // report (see cancelRequestedNow). The uploads before a retry are stopped by their own check.
      if (await this.cancelRequestedNow(nodeId, attempt)) return false;
      try {
        await this.deps.api.reconstructionCall(attempt.id, 'mask-review/ready', { nodeId });
        return true;
      } catch (error) {
        const missing = error instanceof KubusApiError ? (error.details as { missing?: unknown } | undefined)?.missing : undefined;
        if (bridgeCode(error) !== 'SPATIAL_MASK_REVIEW_INCOMPLETE' || !Array.isArray(missing)) throw reviewRefusal(error);
        // Still incomplete after the files it named were sent twice: the backend and this Node disagree about the set, which
        // no third try mends. The attempt is failed (a terminal code, see REVIEW_TERMINAL_CODES).
        if (round >= 2) throw Object.assign(new Error('mask_review_not_ready'), { code: 'mask_review_not_ready' });
        const retried = missing as Array<{ kind: string; name: string }>;
        if (!(await this.withLease(nodeId, attempt, 'collecting_mask_review', () => this.uploadReviewImages(nodeId, attempt, manifest, reviewSet, retried)))) return false;
      }
    }
  }

  /**
   * Stage B: the decisions are fetched, their digest is checked over the canonical JSON as received, and the worker applies
   * them to the review set (`reviewed_set`). Its output must pass the face gate and must carry the same digest in its record;
   * only then is it kept as the capture, the review files are removed, and the backend is told the decisions are applied.
   * Returns false when the attempt has been failed, cancelled or released as ended, when the backend has not decided after all, or when another attempt's
   * worker run is recorded (the attempt is then served again, see otherRunRecorded).
   */
  private async applyReview(nodeId: string, attempt: ManagedReconstruction): Promise<boolean> {
    const id = attempt.id;
    // Stage B is a worker run, so it waits while another attempt's run is recorded. The check comes before the decisions are read,
    // so a waiting pass makes no call for the attempt at all.
    if (await this.otherRunRecorded(id)) return false;
    // The read is a GET of the review route, and the answers that end a review are the same on every read of that route. The review's
    // not-found ends it once `ready` has been answered, which holds here: this is only entered with the set `awaiting` (prepareReviewed
    // and offerReview both record that first). The attempt-level not-found ends it too, since the attempt is no longer this Node's.
    // `closed` and `expired` end it as well. Each end releases the set as an ended review is released (releaseEndedReview). Nothing is
    // failed or applied for it: the review the artist decided on has gone, so a claim that hands the attempt back collects a set again.
    // A refusal here is not what these answers say. Any other answer, an untyped 404 (a route this backend does not serve, or a proxy in
    // front of it) included, is no answer: it is thrown as it is, nothing is stored or reported, and the next pass reads the decision again.
    const view = await this.deps.api.getMaskReview(id, nodeId).catch(error => {
      const reason = bridgeCode(error);
      if (reason === 'SPATIAL_MASK_REVIEW_NOT_FOUND' || reason === 'SPATIAL_RECONSTRUCTION_NOT_FOUND') return null;
      throw error;
    });
    if (view === null) {
      this.deps.logger.warn({ code: 'managed_requester_mask_review_ended', reconstructionId: id }, 'the backend no longer holds the review this attempt was decided on; the set is released');
      return this.releaseEndedReview(nodeId, attempt);
    }
    if (view.state === 'expired' || view.state === 'closed') {
      // A cancel the artist asked for is carried out first, as advance() does: a release without the cancelled report would leave the
      // attempt cancel-requested on the backend. The next pass carries the cancel out, so nothing is released here.
      if (await this.cancelRequestedNow(nodeId, attempt)) return false;
      return this.releaseEndedReview(nodeId, attempt);
    }
    if (view.state !== 'decided' && view.state !== 'applied') return false;
    const images = view.decisions && typeof view.decisions === 'object' ? (view.decisions as { images?: unknown }).images : undefined;
    if (!view.decisions || typeof view.decisionsSha256 !== 'string' || !images || typeof images !== 'object' || Array.isArray(images)) {
      throw Object.assign(new Error('mask_review_decisions_missing'), { code: 'mask_review_decisions_missing' });
    }
    // The digest is over the decisions exactly as received: a copy that differs in any content is never applied. An excluded image
    // arrives as `{ exclude: true }` alone, and that is what is hashed and forwarded; the worker reads
    // `exclude` first, so the shorter form needs no regions to be applied.
    if (canonicalSha256(view.decisions) !== view.decisionsSha256) {
      throw Object.assign(new Error('mask_review_decisions_mismatch'), { code: 'mask_review_decisions_mismatch' });
    }
    const decisionsSha256 = view.decisionsSha256;
    const current = await this.readState(id);
    if (!current.maskReview) throw Object.assign(new Error('mask_review_state_missing'), { code: 'mask_review_state_missing' });
    // Decisions are made on one review set, and only that set may take them: their region indexes and boxes describe the set they
    // were made on. The backend names the set by the digest it returned when this Node posted it, and the decided view must name the same
    // one. The check fails closed: a view that names no digest, or another one, is refused before anything is stored or started.
    const posted = current.maskReview.backendManifestSha256;
    if (typeof posted !== 'string' || view.manifestSha256 !== posted) {
      throw Object.assign(new Error('mask_review_set_mismatch'), { code: 'mask_review_set_mismatch' });
    }
    await this.writeState(id, { ...current, maskReview: { ...current.maskReview, state: 'awaiting', decisionsSha256 } });
    const base = this.root(id);
    // Stage B's input is assembled fresh every time from links to stage A's dataset and the review set.
    const input = path.join(base, 'stage-b');
    await this.mutate(id, async () => {
      await fs.rm(input, { recursive: true, force: true });
      await fs.mkdir(input, { recursive: true, mode: 0o700 });
      await linkTree(path.join(base, 'stage-a', 'dataset'), path.join(input, 'dataset'));
      await linkTree(path.join(base, 'review'), path.join(input, 'review'));
      await fs.writeFile(path.join(input, 'apply.json'), JSON.stringify(applyDocument(decisionsSha256, images as Record<string, unknown>)), { mode: 0o600 });
    });
    const work = path.join(base, `apply-${attempt.attempt}`);
    await this.mutate(id, async () => {
      await fs.rm(work, { recursive: true, force: true });
      await fs.mkdir(work, { recursive: true, mode: 0o700 });
    });
    const outcome = await this.runPrepare(nodeId, attempt, 'applying_mask_review', jobId => this.deps.prepare({ jobId, captureDirectory: input, outputDirectory: work, fileIds: this.fileIdsOf(attempt), review: { kind: 'apply' } }));
    // A cancel that arrived while stage B ran is left to the next pass, which cancels the attempt and removes this run's output
    // with the rest: nothing is kept, reported as applied or failed for an attempt the artist has cancelled. Stage A checks alike.
    // Stage B is the longest step, and the flag can be a renewal interval old by now, so the backend is asked before the first of
    // those effects (the failure reports below, the capture, `applied`).
    if (await this.cancelRequestedNow(nodeId, attempt)) return false;
    if (!outcome.ok) {
      await this.failReviewed(nodeId, attempt, outcome.code, outcome.inputs, outcome.details);
      return false;
    }
    const gate = await this.faceGate(outcome.datasetDirectory);
    if (gate.kind !== 'clean') {
      this.deps.logger.warn({ code: gate.kind === 'flagged' ? 'managed_requester_face_review_required' : 'managed_requester_face_masking_unverified', reconstructionId: id }, 'prepared dataset is not sent');
      const details = { submittedViews: outcome.sfm.submittedViews, usableViews: outcome.sfm.registeredViews };
      await this.failReviewed(nodeId, attempt, gate.kind === 'flagged' ? 'face_review_required' : 'face_masking_failed', gate.kind === 'flagged' ? this.faceReviewInputs(outcome.inputs) : outcome.inputs, details);
      return false;
    }
    // The worker's record must name these decisions, or nothing is kept from this run. A run that cannot be trusted is a
    // failure, not a retry: another stage B run would be hours of work for the same answer.
    const record = await this.maskReviewRecord(outcome.datasetDirectory);
    if (!record || record.decisionsSha256 !== decisionsSha256) {
      this.deps.logger.warn({ code: 'managed_requester_mask_review_record_mismatch', reconstructionId: id }, 'the worker did not record the decisions it was given; the dataset is not kept');
      await this.failReviewed(nodeId, attempt, 'face_masking_failed', outcome.inputs, { submittedViews: outcome.sfm.submittedViews, usableViews: outcome.sfm.registeredViews });
      return false;
    }
    await this.storeCapture(attempt, outcome.datasetDirectory, work, await this.readState(id));
    await this.removeReview(id);
    await this.recordApplied(nodeId, attempt, await this.readState(id));
    await this.progress(nodeId, attempt, 'preparing', 'prepared', this.feedback(outcome.inputs, { usableViews: outcome.sfm.registeredViews, submittedViews: outcome.sfm.submittedViews }));
    return true;
  }

  /**
   * Tells the backend the decisions are applied, once the capture exists and the review files are gone. The summary is the
   * worker's own record of what it applied, read from the stored dataset; the backend keeps it under `summary.worker`. A
   * restart that finds the capture without the acknowledgement comes here first, and nothing is sent twice (the backend is
   * idempotent on the digest).
   */
  private async recordApplied(nodeId: string, attempt: ManagedReconstruction, state: LocalState): Promise<void> {
    const review = state.maskReview;
    if (!review?.decisionsSha256) throw Object.assign(new Error('mask_review_state_missing'), { code: 'mask_review_state_missing' });
    if (review.state === 'applied') return;
    await this.removeReview(attempt.id);
    const record = await this.maskReviewRecord(path.join(this.root(attempt.id), 'capture', 'dataset'));
    if (!record || record.decisionsSha256 !== review.decisionsSha256) throw Object.assign(new Error('mask_review_record_mismatch'), { code: 'mask_review_record_mismatch' });
    await this.deps.api.reconstructionCall(attempt.id, 'mask-review/applied', { nodeId, decisionsSha256: review.decisionsSha256, summary: record })
      .catch(error => { throw reviewRefusal(error); });
    const current = await this.readState(attempt.id);
    await this.writeState(attempt.id, { ...current, maskReview: { ...(current.maskReview ?? review), state: 'applied' } });
  }

  /** The worker's `maskReview` record from a prepared dataset's `prepared.json`, or null when it is missing or unreadable. */
  private async maskReviewRecord(datasetDirectory: string): Promise<Record<string, unknown> & { decisionsSha256?: unknown } | null> {
    try {
      const record = JSON.parse(await fs.readFile(path.join(datasetDirectory, 'prepared.json'), 'utf8')) as { maskReview?: unknown };
      const value = record.maskReview;
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  /**
   * Removes what the reviewed prepare keeps on this Node until the review ends: the blurred review set, the stage A dataset,
   * the stage B input and any work directory. The capture and the record stay.
   */
  private async removeReview(id: string): Promise<void> {
    const base = this.root(id);
    await this.mutate(id, async () => {
      for (const entry of ['review', 'stage-a', 'stage-b']) await fs.rm(path.join(base, entry), { recursive: true, force: true });
      for (const entry of await fs.readdir(base).catch(() => [] as string[])) {
        if (/^(apply|prepare)-[0-9]+$/.test(entry)) await fs.rm(path.join(base, entry), { recursive: true, force: true });
      }
    });
  }

  /**
   * Names, once per start, a review tree whose private modes this host did not keep. The review set and stage A's dataset are then
   * protected by the access control of the data directory alone, which the pilot accepts, so the attempt goes on.
   */
  private warnPrivateModes(directory: string): void {
    if (this.privateModesWarned) return;
    this.privateModesWarned = true;
    this.deps.logger.warn({ code: 'managed_requester_private_modes_not_kept', directory }, 'this host does not keep the private modes of a mask review set (directories 0700, files 0600); the access control of the data directory is the protection');
  }

  /** Records the review's state on this Node. */
  private async setMaskReviewState(id: string, state: 'uploaded' | 'awaiting'): Promise<void> {
    const current = await this.readState(id);
    if (!current.maskReview) throw Object.assign(new Error('mask_review_state_missing'), { code: 'mask_review_state_missing' });
    await this.writeState(id, { ...current, maskReview: { ...current.maskReview, state } });
  }

  /**
   * One worker prepare run, under its own job id: the id is recorded before the run starts (so a restarted Node can stop it)
   * and forgotten once the run has answered. The lease is renewed for the whole run. The caller has checked that no other
   * attempt's run is recorded (see otherRunRecorded), so nothing here stops one.
   */
  private async runPrepare(nodeId: string, attempt: ManagedReconstruction, stage: string, run: (jobId: string) => Promise<PrepareOutcome>): Promise<PrepareOutcome> {
    const jobId = crypto.randomUUID();
    await this.writeState(attempt.id, { ...(await this.readState(attempt.id)), prepareJobId: jobId });
    const outcome = await this.withLease(nodeId, attempt, stage, () => run(jobId), jobId);
    const { prepareJobId: _answered, ...answered } = await this.readState(attempt.id);
    await this.writeState(attempt.id, answered);
    return outcome;
  }

  private async listFiles(root: string, prefix = ''): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) out.push(...await this.listFiles(root, relative));
      else if (entry.isFile()) out.push(relative);
    }
    return out.sort();
  }

  private feedback(inputs: InputFeedback[], details: Record<string, unknown>): Record<string, unknown> {
    const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? value : undefined);
    return {
      submittedViews: count(details.submittedViews), usableViews: count(details.registeredViews ?? details.usableViews),
      requiredViews: count(details.requiredViews), inputs: inputs.map(item => ({ fileId: item.fileId, usable: item.usable, usableViews: item.usableViews ?? undefined, reason: item.reason ?? undefined })),
    };
  }

  private async progress(nodeId: string, attempt: ManagedReconstruction, state: 'preparing' | 'waiting_for_node' | 'processing', stage: string | null, feedback?: Record<string, unknown>): Promise<ManagedReconstruction> {
    const updated = await this.deps.api.reconstructionCall<ManagedReconstruction>(attempt.id, 'progress', { nodeId, state, stage, ...(feedback ? { feedback } : {}) });
    attempt.state = updated.state;
    attempt.cancelRequested = updated.cancelRequested;
    return updated;
  }

  /**
   * Whether the artist has cancelled the attempt, as the backend holds it now. The flag an attempt carries is refreshed only by a
   * report to the backend, and a long step reports on each lease renewal (every four minutes), so the flag can be a renewal interval
   * old: a cancel the backend took after the last report is not in it. The steps that first put the review with the backend, offer it
   * to the artist (`ready`) or keep a capture for the attempt ask first. The report names no stage, so the stage the backend holds at
   * that moment (`awaiting_mask_review` or `applying_mask_review`) is left as it is. The backend does not refuse a report for a
   * cancelled attempt; it answers with the flag, and that is all this reads.
   */
  private async cancelRequestedNow(nodeId: string, attempt: ManagedReconstruction): Promise<boolean> {
    if (attempt.cancelRequested) return true;
    const updated = await this.deps.api.reconstructionCall<ManagedReconstruction>(attempt.id, 'progress', { nodeId, state: 'preparing' });
    attempt.cancelRequested = updated.cancelRequested;
    return attempt.cancelRequested;
  }

  /** Picks an eligible provider and sends it the encrypted dataset, or reports Waiting for a node. */
  private async match(nodeId: string, attempt: ManagedReconstruction): Promise<void> {
    const state = await this.readState(attempt.id);
    if (!state.captureId) {
      // Local copies were lost (disk replaced): prepare again from the backend's verified files. A prepare is a worker run, so this
      // waits while another attempt's run is recorded, before anything is reported (see otherRunRecorded).
      if (await this.otherRunRecorded(attempt.id)) return;
      await this.progress(nodeId, attempt, 'preparing', null);
      if (!(await this.prepare(nodeId, attempt))) return;
      return this.match(nodeId, attempt);
    }
    // A reviewed attempt is matched only once its decisions are applied here, which records the capture as applied. A
    // capture without that record was kept before the review was required: it may not be sent, and it is not re-prepared
    // (the backend is already past preparing), so the attempt fails.
    if (state.maskReview?.state !== 'applied') {
      throw Object.assign(new Error('mask_review_capture_unreviewed'), { code: 'mask_review_capture_unreviewed' });
    }
    // A prepared capture kept from before the gate existed (or one that changed on disk) is checked again before any
    // provider is asked for: the dataset in the capture is what would be encrypted.
    const gate = await this.faceGate(path.join(this.root(attempt.id), 'capture', 'dataset'));
    if (gate.kind !== 'clean') {
      this.deps.logger.warn({ code: gate.kind === 'flagged' ? 'managed_requester_face_review_required' : 'managed_requester_face_masking_unverified', reconstructionId: attempt.id }, 'prepared dataset is not sent');
      const inputs = await this.storedInputs(attempt);
      await this.failPrepared(nodeId, attempt, gate.kind === 'flagged' ? 'face_review_required' : 'face_masking_failed', gate.kind === 'flagged' ? this.faceReviewInputs(inputs) : inputs, {}, state.captureId);
      return;
    }
    const route = attempt.ownerRoute;
    if (!route || route.artworkId !== attempt.artworkId || route.requesterNodeId !== nodeId ||
        !UUID.test(route.providerNodeId) || route.providerNodeId === nodeId) {
      throw new Error('managed_owner_route_invalid');
    }
    if (state.outdatedProviders?.includes(route.providerNodeId) ||
        this.lossesOf(state).some(loss => loss.providerNodeId === route.providerNodeId && loss.permanent)) {
      return this.endRejected(nodeId, attempt, state, route.providerNodeId);
    }
    const excludeNodeIds = await this.excludedNow(attempt.id, state);
    const nodes = await this.deps.api.reconstructionCall<ComputeCandidate[]>(attempt.id, 'providers', {
      nodeId, inputBytes: state.inputBytes, excludeNodeIds,
    });
    // Only a provider whose worker writes the full and lightweight variants (`kubus.spatial-output/2`) is eligible;
    // one that does not report it is a legacy provider and would return the raw training file.
    const provider = (Array.isArray(nodes) ? nodes : []).find(node =>
      node.nodeId === route.providerNodeId && !excludeNodeIds.includes(node.nodeId) &&
      node.privateOutputProtocol === PRIVATE_OUTPUT_PROTOCOL && node.spatialOutputProtocol === SPATIAL_OUTPUT_PROTOCOL);
    if (!provider) {
      // Also renews the lease while no eligible provider has capacity. The backend refuses this report while a job bound to the
      // attempt has not ended (isComputeActiveRefusal): that is the same wait as the compute-job refusal below, not a failure.
      await this.progress(nodeId, attempt, 'waiting_for_node', 'waiting_for_node').catch(error => {
        if (!isComputeActiveRefusal(error)) throw error;
        this.noteComputeActive(attempt.id);
      });
      return;
    }
    const encrypted = await this.inputFor(nodeId, attempt.id, state, provider);
    // Recovery can return a descriptor held by an earlier job. Never replay it across routes.
    if (encrypted.providerNodeId !== route.providerNodeId) throw new Error('managed_owner_route_invalid');
    try {
      await this.deps.api.reconstructionCall(attempt.id, 'compute-job', {
        nodeId, providerNodeId: encrypted.providerNodeId, type: 'spatial.reconstruct',
        requirements: { qualityTier: 'standard', iterationTier: 'standard' },
        inputCid: encrypted.inputCid, inputBytes: encrypted.inputBytes, inputHash: encrypted.inputHash, inputKeyEnvelope: encrypted.inputKeyEnvelope,
        jobSpec: { ...encrypted.jobSpec, outputMode: PRIVATE_OUTPUT_PROTOCOL, inputMode: 'prepared' },
        expiresInSeconds: 86400,
      });
    } catch (error) {
      // The cap is a wait, not a failure: the backend already shows the attempt as waiting and renewed its lease, the
      // prepared input stays for the next try, and the next tick asks again.
      if (isRequesterDailyCapRefusal(error)) {
        this.noteDailyCap(attempt.id);
        return;
      }
      // A job of the attempt that has not ended holds the attempt (isComputeActiveRefusal): the same wait, and the same
      // treatment of the prepared input, which no job holds. Rethrowing here would fail the tick on every pass until that job ends.
      if (isComputeActiveRefusal(error)) {
        this.noteComputeActive(attempt.id);
        return;
      }
      throw error;
    }
    this.capWarned.delete(attempt.id);
    // The job holds the input now (and releases it with the job); it is no longer an unused one.
    await this.clearPendingInput(attempt.id, encrypted.inputCid);
    attempt.state = 'processing';
  }

  /**
   * Records a pass that waits for a provider job of the attempt to end. It is debug only, unlike the daily cap: waiting for a
   * running job is the expected state, so an operator has nothing to act on, and a warning on every pass would read as the
   * attempt failing.
   */
  private noteComputeActive(reconstructionId: string): void {
    this.deps.logger.debug({ code: 'managed_requester_compute_active', reconstructionId, status: 409, backendCode: 'SPATIAL_RECONSTRUCTION_COMPUTE_ACTIVE' }, 'a provider job of this attempt has not ended; the attempt waits for it');
  }

  /** Names the daily cap once per entry into the wait (and as a reminder), and keeps the repeats at debug level. */
  private noteDailyCap(reconstructionId: string): void {
    const now = Date.now();
    for (const [id, seen] of this.capWarned) if (now - seen.at > 24 * 60 * 60_000) this.capWarned.delete(id);
    const seen = this.capWarned.get(reconstructionId);
    if (seen && now - seen.at < DAILY_CAP_REMINDER_MS) {
      seen.quiet += 1;
      this.deps.logger.debug({ code: 'managed_requester_daily_cap_reached', reconstructionId }, 'requester daily compute-job cap still reached');
      return;
    }
    this.capWarned.set(reconstructionId, { at: now, quiet: 0 });
    this.deps.logger.warn({
      code: 'managed_requester_daily_cap_reached', reconstructionId, status: 429, backendCode: 'COMPUTE_RATE_LIMITED',
      ...(seen ? { quietRefusals: seen.quiet } : {}),
    }, 'requester daily compute-job cap reached (COMPUTE_REQUESTER_DAILY_JOB_CAP on the backend); the attempt waits and retries, a new job is created after 00:00 UTC, when the daily count restarts, or once COMPUTE_REQUESTER_DAILY_JOB_CAP is raised');
  }

  /** The per-input feedback the worker recorded in the stored dataset's `prepared.json`, mapped to the backend's file ids. */
  private async storedInputs(attempt: ManagedReconstruction): Promise<InputFeedback[]> {
    try {
      const record = JSON.parse(await fs.readFile(path.join(this.root(attempt.id), 'capture', 'dataset', 'prepared.json'), 'utf8')) as { inputs?: unknown };
      return mapInputFeedback(record.inputs, this.fileIdsOf(attempt));
    } catch { return []; }
  }

  /**
   * The encrypted input for this provider: the stored one when it was made for the same capture, provider and provider
   * key, otherwise a new one, after the stored one (made for something else) has been released. A stored input is only
   * "never sent" when the backend has no job holding it: a request whose answer was lost still created the job, so
   * before releasing, the attempt's job is asked for. When one holds the stored input it is returned as it is (its
   * `providerNodeId` is the job's provider) and the repeated request binds the same job to the attempt.
   */
  private async inputFor(nodeId: string, id: string, state: LocalState, provider: ComputeCandidate): Promise<PendingJobInput> {
    // A pin owner chosen for an encryption that never stored its descriptor (the process died, or the transport failed):
    // whatever was pinned under it is released like any unused input.
    await this.listInterruptedOwner(id);
    await this.retryUnusedInputs(id);
    const stored = state.pendingInput;
    if (stored && stored.captureId === state.captureId && stored.providerNodeId === provider.nodeId && stored.providerEncryptionPublicKey === provider.encryptionPublicKey) return stored;
    if (stored) {
      if (await this.jobHoldingInput(nodeId, id, stored)) return stored;
      // Moved to the retry list before the release is tried, so a failing release neither blocks matching nor loses the pin.
      const current = await this.readState(id);
      await this.writeState(id, { ...current, pendingInput: undefined, unusedInputs: Array.from(new Set([...(current.unusedInputs ?? []), stored.inputCid])) });
      await this.releaseListed(id, stored.inputCid);
    }
    // The pin's owner is recorded before the ciphertext is made, so a crash between pinning and storing the descriptor
    // cannot leave a pin nothing names: the next pass releases it by owner.
    const pinOwner = `requester-input:${crypto.randomUUID()}`;
    await this.writeState(id, { ...(await this.readState(id)), encryptingOwner: pinOwner });
    const made = await this.mutate(id, () => this.deps.transport.encryptCapture(state.captureId!, provider.nodeId, provider.encryptionPublicKey, { pinOwner }));
    const input: PendingJobInput = {
      captureId: state.captureId!, providerNodeId: provider.nodeId, providerEncryptionPublicKey: provider.encryptionPublicKey,
      inputCid: made.inputCid, inputBytes: made.inputBytes, inputHash: made.inputHash, inputKeyEnvelope: made.inputKeyEnvelope, jobSpec: made.jobSpec,
    };
    // Written before the request that uses it, so a failed or unanswered request (or a restart) finds it again.
    await this.writeState(id, { ...(await this.readState(id)), pendingInput: input, encryptingOwner: undefined });
    return input;
  }

  private async jobHoldingInput(nodeId: string, id: string, input: PendingJobInput): Promise<RemoteComputeJob | null> {
    try {
      const job = await this.deps.api.getReconstructionComputeJob(id, nodeId, undefined, input.inputHash);
      if (!job || job.inputHash !== input.inputHash || job.inputCid !== input.inputCid ||
          job.providerNodeId !== input.providerNodeId) throw new Error('managed_input_binding_invalid');
      return job;
    } catch (error) {
      if (error instanceof KubusApiError && error.status === 404 &&
          bridgeCode(error) === 'SPATIAL_RECONSTRUCTION_COMPUTE_MISSING') return null;
      throw error;
    }
  }

  /**
   * Releases one listed entry: an input CID, or a `requester-input:` owner (whatever was pinned under it). `released`
   * when it is gone, `pending` when a pin is still held because pin release is switched off, `failed` when it threw.
   */
  private async releaseEntry(entry: string): Promise<'released' | 'pending' | 'failed'> {
    try {
      const outcome: InputReleaseOutcome | void = entry.startsWith('requester-input:') ? await this.deps.remote.releaseInputsOwnedBy(entry) : await this.deps.remote.releaseUnusedInput(entry);
      if (outcome?.released) return 'released';
      return outcome?.reason === 'pin_release_activation_required' ? 'pending' : 'failed';
    } catch (error) {
      this.deps.logger.warn({ code: 'managed_requester_input_release_failed', error: String((error as { code?: string }).code || (error as Error).message) }, 'unused encrypted input release requires retry');
      return 'failed';
    }
  }

  private async unlist(id: string, entry: string): Promise<void> {
    const state = await this.readState(id).catch(() => null);
    if (!state?.unusedInputs?.includes(entry)) return;
    await this.writeState(id, { ...state, unusedInputs: state.unusedInputs.filter(item => item !== entry) });
  }

  /** Moves the pin owner of an interrupted encryption to the retry list, so whatever was pinned under it is released. */
  private async listInterruptedOwner(id: string): Promise<void> {
    const current = await this.readState(id);
    if (!current.encryptingOwner) return;
    await this.writeState(id, { ...current, encryptingOwner: undefined, unusedInputs: Array.from(new Set([...(current.unusedInputs ?? []), current.encryptingOwner])) });
  }

  /** Puts an entry on the retry list (every pass and the sweep try it again until it is released). */
  private async list(id: string, entry: string): Promise<void> {
    const state = await this.readState(id);
    if (state.unusedInputs?.includes(entry)) return;
    await this.writeState(id, { ...state, unusedInputs: [...(state.unusedInputs ?? []), entry] });
  }

  /** Releases one listed entry; one that is not released stays listed for the next try. */
  private async releaseListed(id: string, entry: string): Promise<'released' | 'pending' | 'failed'> {
    const released = await this.mutate(id, () => this.releaseEntry(entry));
    if (released === 'released') await this.unlist(id, entry);
    return released;
  }

  /** Tries every listed entry again. `failed` when any threw, else `pending` when any is still held, else `released`. */
  private async retryUnusedInputs(id: string): Promise<'released' | 'pending' | 'failed'> {
    let result: 'released' | 'pending' | 'failed' = 'released';
    for (const entry of (await this.readState(id)).unusedInputs ?? []) {
      const released = await this.releaseListed(id, entry);
      if (released === 'failed') result = 'failed';
      else if (released === 'pending' && result !== 'failed') result = 'pending';
    }
    return result;
  }

  /** Remembers that a job holds the stored input from now on (it is released with the job, or when the attempt is cleaned up). */
  private async clearPendingInput(id: string, onlyCid: string | undefined): Promise<void> {
    if (typeof onlyCid !== 'string' || !onlyCid) return;
    const state = await this.readState(id);
    if (!state.pendingInput || state.pendingInput.inputCid !== onlyCid) return;
    await this.writeState(id, { ...state, pendingInput: undefined, heldInputs: Array.from(new Set([...(state.heldInputs ?? []), onlyCid])) });
  }

  /** Records that a provider job's result is, or may be, staged here, so cleaning the attempt up finds and removes it. */
  private async noteStaged(id: string, jobId: string): Promise<void> {
    const state = await this.readState(id);
    if (state.stagedJobs?.includes(jobId)) return;
    await this.writeState(id, { ...state, stagedJobs: [...(state.stagedJobs ?? []), jobId] });
  }

  /** Removes the decrypted provider results staged for an attempt's jobs. */
  private async removeStaged(id: string): Promise<void> {
    const state = await this.readState(id);
    for (const jobId of new Set([...Object.keys(state.providerCleanups ?? {}), ...(state.stagedJobs ?? [])])) {
      if (!UUID.test(jobId)) continue;
      const parent = path.join(this.deps.dataRoot, 'private', 'remote-results');
      const staging = new RegExp(`^${jobId}-[a-zA-Z0-9]{6}$`);
      for (const name of await fs.readdir(parent).catch(missingOnly)) {
        if (name !== jobId && !staging.test(name)) continue;
        const target = path.join(parent, name);
        const info = await fs.lstat(target);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid_result_directory');
        await this.mutate(id, () => fs.rm(target, { recursive: true, force: true }));
      }

    }
  }

  /**
   * The providers left out of matching right now: one whose result was rejected or came in the legacy shape stays out for
   * the attempt; one that was merely lost (it never accepted, failed, expired, or was cancelled) is out only until the
   * cooldown has run, so a single healthy provider that restarted can be matched again. A loss carried over from an
   * older record has no time yet: its cooldown starts the first time it is seen here, and that is saved.
   */
  private async excludedNow(id: string, state: LocalState): Promise<string[]> {
    const losses = this.lossesOf(state);
    if (losses.some(loss => !loss.at && !loss.permanent && !(state.outdatedProviders ?? []).includes(loss.providerNodeId))) {
      const stamped = new Date().toISOString();
      for (const loss of losses) loss.at ??= stamped;
      await this.writeState(id, { ...state, providerLosses: losses });
    }
    const window = this.deps.providerExclusionMs ?? DEFAULT_PROVIDER_EXCLUSION_MS;
    const now = Date.now();
    const outdated = state.outdatedProviders ?? [];
    return Array.from(new Set(losses
      .filter(loss => loss.permanent || outdated.includes(loss.providerNodeId) || !loss.at || now - Date.parse(loss.at) < window)
      .map(loss => loss.providerNodeId)));
  }

  /** The attempt's lost provider jobs: the recorded ones, plus any provider an older record excluded that has none. */
  private lossesOf(state: LocalState): ProviderLoss[] {
    const losses = (state.providerLosses ?? []).map(loss => ({ ...loss }));
    for (const providerNodeId of state.excludedProviders ?? []) {
      if (!losses.some(loss => loss.providerNodeId === providerNodeId)) losses.push({ jobId: `legacy:${providerNodeId}`, providerNodeId });
    }
    return losses;
  }

  /** Follows the provider's job; a lost or failed provider returns the attempt to matching with that node excluded. */
  private async follow(nodeId: string, attempt: ManagedReconstruction): Promise<void> {
    const job = await this.deps.api.getReconstructionComputeJob(attempt.id, nodeId);
    // A request whose answer was lost still created the job: its input is the job's now, whatever the state recorded.
    await this.clearPendingInput(attempt.id, job.inputCid);
    if (job.state === 'COMPLETED') return this.importCandidate(nodeId, attempt, job);
    if (job.state === 'OUTPUT_READY') {
      let accepted = true;
      let reason: string | undefined;
      try {
        await this.noteStaged(attempt.id, job.id);
        await this.mutate(attempt.id, () => this.deps.remote.stagePrivateOutput(job));
        // The commitment is signed and verified by the staging above; only now is its shape read.
        const shape = this.outputShape(job);
        if (shape.kind === 'legacy') { accepted = false; reason = 'provider_output_outdated'; }
        else if (shape.kind === 'invalid') { accepted = false; reason = 'output_verification_failed'; }
      } catch (error) {
        // Only a result that is wrong is disputed (a dispute ends the provider's job for good, and its sealed outputs go
        // with it). A fetch that timed out or a full disk or a Kubo that is down says nothing about the result: that is
        // retried on a later pass without acknowledging anything.
        if (!isOutputVerificationFailure(error)) throw error;
        accepted = false;
        reason = 'output_verification_failed';
        this.deps.logger.warn({ code: 'managed_requester_output_rejected', jobId: job.id, error: String((error as { code?: string }).code || (error as Error).message) }, 'provider output failed verification');
      }
      if (reason === 'provider_output_outdated') {
        this.deps.logger.warn({ code: 'managed_requester_output_outdated', jobId: job.id, providerNodeId: job.providerNodeId }, 'provider returned the legacy raw output and is excluded');
        const state = await this.readState(attempt.id);
        await this.writeState(attempt.id, { ...state, outdatedProviders: Array.from(new Set([...(state.outdatedProviders ?? []), job.providerNodeId])) });
      }
      const receipt = await this.deps.remote.signedAcknowledgement(job, accepted, reason);
      const updated = await this.deps.api.reconstructionCall<RemoteComputeJob>(attempt.id, 'compute-job/acknowledge', { nodeId, accepted, receipt });
      if (updated.state === 'COMPLETED') return this.importCandidate(nodeId, attempt, updated);
      return this.providerLost(nodeId, attempt, updated);
    }
    if (FINISHED_JOB.has(job.state)) {
      // The provider's worker refused the dataset for a face review: the dataset must not go to anyone else either.
      if (providerFailureCode(job) === PROVIDER_FACE_REVIEW) {
        // The requester passed its own gate on this dataset before sending it, so a refusal it cannot confirm says something
        // about the provider, not the artist's files: that provider is lost like any other. Only a flagged (or no longer
        // verifiable) local record ends the attempt.
        const gate = await this.faceGate(path.join(this.root(attempt.id), 'capture', 'dataset'));
        if (gate.kind === 'clean') {
          this.deps.logger.warn({ code: 'managed_requester_provider_face_review_unconfirmed', jobId: job.id, providerNodeId: job.providerNodeId }, 'a provider reported a face review that the local dataset does not show; it is treated as lost');
          return this.providerLost(nodeId, attempt, job);
        }
        return this.faceReviewRefused(nodeId, attempt, job, gate.kind === 'flagged');
      }
      return this.providerLost(nodeId, attempt, job);
    }
    await this.progress(nodeId, attempt, 'processing', job.state === 'RUNNING' ? 'training' : 'provider_accepting');
  }

  /** A provider refused a dataset the requester's own check also flags (or can no longer verify): terminal. No provider is excluded and none is tried next. */
  private async faceReviewRefused(nodeId: string, attempt: ManagedReconstruction, job: RemoteComputeJob, flagged: boolean): Promise<void> {
    this.deps.logger.warn({ code: 'managed_requester_provider_face_review_required', jobId: job.id, providerNodeId: job.providerNodeId }, 'a provider refused the dataset for a face review; the attempt ends');
    await this.trackProviderJob(attempt.id, job);
    // A flagged local record names the files to look at; one that cannot be read any more has nothing to say about them.
    const feedback = flagged ? this.feedback(this.faceReviewInputs(await this.storedInputs(attempt)), {}) : undefined;
    await this.deps.api.reconstructionCall(attempt.id, 'failure', { nodeId, code: 'face_review_required', ...(feedback ? { feedback } : {}) });
    const state = await this.readState(attempt.id);
    await this.finish(nodeId, attempt, state.captureId, job);
  }

  private async endRejected(nodeId: string, attempt: ManagedReconstruction, state: LocalState, provider: string): Promise<void> {
    const code = state.outdatedProviders?.includes(provider) ? 'provider_output_outdated' : 'provider_output_invalid';
    await this.deps.api.reconstructionCall(attempt.id, 'failure', { nodeId, code });
    await this.finish(nodeId, attempt, state.captureId);
  }

  private async providerLost(nodeId: string, attempt: ManagedReconstruction, job: RemoteComputeJob): Promise<void> {
    const released = await this.mutate(attempt.id, () => this.deps.remote.releaseInput(job).catch(() => ({ released: false })));
    // Pin release switched off: the pin stays, so it is listed and retried instead of being forgotten.
    if (!released?.released) await this.list(attempt.id, job.inputCid);
    const state = await this.readState(attempt.id);
    // One entry per job, so a pass repeated after a crash does not count the same loss twice.
    const losses = this.lossesOf(state);
    if (!losses.some(loss => loss.jobId === job.id && loss.providerNodeId === job.providerNodeId)) {
      losses.push({ jobId: job.id, providerNodeId: job.providerNodeId, at: new Date().toISOString(), ...(job.state === 'DISPUTED' ? { permanent: true } : {}) });
    }
    const excludedProviders = Array.from(new Set(losses.map(loss => loss.providerNodeId)));
    await this.writeState(attempt.id, { ...state, excludedProviders, providerLosses: losses });
    await this.trackProviderJob(attempt.id, job);
    if (job.state === 'DISPUTED') return this.endRejected(nodeId, attempt, state, job.providerNodeId);
    if (losses.length >= (this.deps.maxProviderAttempts ?? 3)) {
      // Every provider that was tried returned the legacy output: say that, not a generic loss.
      const outdated = state.outdatedProviders ?? [];
      const code = losses.every(loss => outdated.includes(loss.providerNodeId)) ? 'provider_output_outdated' : 'no_provider_completed';
      await this.deps.api.reconstructionCall(attempt.id, 'failure', { nodeId, code });
      await this.finish(nodeId, attempt, state.captureId);
      return;
    }
    await this.progress(nodeId, attempt, 'waiting_for_node', 'provider_lost');
  }

  /** The shape of the signed commitment the provider sealed (call only after the commitment has been verified). */
  private outputShape(job: RemoteComputeJob) {
    const commitment = (job.providerReceipt?.payload as { privateOutput?: Pick<PrivateOutputCommitment, 'blobs'> } | undefined)?.privateOutput;
    return commitment && Array.isArray(commitment.blobs) ? spatialOutputShape(commitment) : { kind: 'invalid' as const };
  }

  /**
   * Uploads the provider-signed full variant, and the lightweight one when there is one, as the artist's new private
   * candidate. Each file resumes at the server's own `receivedBytes`. Local files and the provider's input are released,
   * and requester cleanup is reported, after a terminal import answer.
   */
  private async importCandidate(nodeId: string, attempt: ManagedReconstruction, job: RemoteComputeJob): Promise<void> {
    try {
      await this.importStaged(nodeId, attempt, job);
    } catch (error) {
      const { code, path: file } = error as NodeJS.ErrnoException;
      if (code !== 'provider_output_missing' && !(code === 'ENOENT' && file &&
          path.dirname(file) === path.join(this.deps.dataRoot, 'private', 'remote-results', job.id))) throw error;
      await this.failImport(nodeId, attempt, job, 'provider_output_missing');
    }
  }

  private async importStaged(nodeId: string, attempt: ManagedReconstruction, job: RemoteComputeJob): Promise<void> {
    await this.noteStaged(attempt.id, job.id);
    const staged = await this.mutate(attempt.id, () => this.deps.remote.stagePrivateOutput(job));
    const shape = this.outputShape(job);
    // Never import what this requester did not acknowledge as accepted, nor a raw archive from a legacy provider.
    if (shape.kind === 'legacy') return this.failImport(nodeId, attempt, job, 'provider_output_outdated');
    if (shape.kind !== 'v2') return this.failImport(nodeId, attempt, job, 'provider_output_invalid');
    const binding = (staged.record as { binding?: unknown } | undefined)?.binding;
    const receipt = job.requesterReceipt as { payload?: { accepted?: unknown; jobId?: unknown; privateOutputBinding?: unknown } } | undefined;
    if (job.state !== 'COMPLETED' || receipt?.payload?.accepted !== true || receipt.payload.jobId !== job.id ||
        typeof binding !== 'string' || receipt.payload.privateOutputBinding !== binding) {
      this.deps.logger.warn({ code: 'managed_requester_completed_unacknowledged', jobId: job.id }, 'a completed job is not backed by this requester\'s acknowledgement of the staged output');
      return this.failImport(nodeId, attempt, job, 'provider_output_unverified');
    }
    const fullFile = path.join(staged.directory, 'spatial_mobile');
    const measure = async (file: string, role: string) => {
      const measured = await sha256File(file);
      const commitment = (job.providerReceipt!.payload as { privateOutput: PrivateOutputCommitment }).privateOutput;
      const blob = commitment.blobs.find(item => item.role === role);
      if (blob?.plaintextSha256 !== measured.sha256 || blob.plaintextBytes !== measured.size) {
        throw Object.assign(new Error('provider_output_missing'), { code: 'provider_output_missing' });
      }
      return measured;
    };
    const full = await measure(fullFile, 'spatial_mobile');
    let lightFile: string | undefined;
    let light: { sha256: string; size: number } | undefined;
    if (shape.lightweight) {
      lightFile = path.join(staged.directory, 'spatial_preview');
      light = await measure(lightFile, 'spatial_preview');
      if (light.size > LIGHTWEIGHT_MAX_BYTES) return this.failImport(nodeId, attempt, job, 'provider_output_invalid');
      if (light.size >= full.size) { lightFile = undefined; light = undefined; }
    }
    const created = await this.deps.api.reconstructionCall<{ reconstruction?: ManagedReconstruction; candidate: { receivedBytes?: number; state: string; lightweight?: { receivedBytes?: number; state: string } | null } }>(attempt.id, 'candidate', {
      nodeId, fileName: 'reconstruction.ply', format: 'ply', sizeBytes: full.size, sha256: full.sha256,
      ...(light ? { lightweight: { fileName: 'reconstruction-light.ply', format: 'ply', sizeBytes: light.size, sha256: light.sha256 } } : {}),
    });
    let reconstruction = created.reconstruction;
    reconstruction = await this.upload(nodeId, attempt, fullFile, full.size, created.candidate, undefined) ?? reconstruction;
    if (lightFile && light && reconstruction?.state === 'importing') {
      reconstruction = await this.upload(nodeId, attempt, lightFile, light.size, created.candidate.lightweight ?? { state: 'uploading', receivedBytes: 0 }, 'lightweight') ?? reconstruction;
    }
    if (reconstruction?.state === 'failed') {
      this.deps.logger.warn({ code: reconstruction.problemCode, jobId: job.id }, 'candidate import ended');
    } else if (reconstruction?.state !== 'ready') {
      // Not ready yet (a file is incomplete or the server has not finished): nothing is released; the next pass resumes.
      throw Object.assign(new Error('candidate_not_ready'), { code: 'candidate_not_ready' });
    }
    await this.trackProviderJob(attempt.id, job);
    const state = await this.readState(attempt.id);
    await this.finish(nodeId, attempt, state.captureId, job);
  }

  /** Sends one file's missing bytes, each next offset being the one the server reports. Returns the last reconstruction view. */
  private async upload(nodeId: string, attempt: ManagedReconstruction, file: string, size: number, start: { receivedBytes?: number; state: string }, variant: 'lightweight' | undefined): Promise<ManagedReconstruction | undefined> {
    let received = Number.isSafeInteger(start.receivedBytes) ? start.receivedBytes as number : 0;
    let finished = start.state === 'ready';
    let last: ManagedReconstruction | undefined;
    const handle = await fs.open(file, 'r');
    try {
      while (!finished && received < size) {
        const length = Math.min(attempt.chunkSizeBytes, size - received);
        const buffer = Buffer.alloc(length);
        if ((await handle.read(buffer, 0, length, received)).bytesRead !== length) {
          throw Object.assign(new Error('provider_output_missing'), { code: 'provider_output_missing' });
        }
        const result = await this.deps.api.appendReconstructionCandidate(attempt.id, received, buffer, nodeId, variant);
        last = result.reconstruction;
        if (last.state === 'failed' || last.state === 'ready') return last;
        // The backend answers every chunk with the full draft at the top level and the companion under `lightweight`.
        const progress = variant === 'lightweight' ? result.candidate?.lightweight : result.candidate;
        if (!progress) throw Object.assign(new Error('candidate_progress_unreadable'), { code: 'candidate_progress_unreadable' });
        const next = progress.receivedBytes;
        // The server's count decides where the next chunk starts; a count that did not advance would loop forever.
        if (!Number.isSafeInteger(next) || (next as number) <= received || (next as number) > size) {
          throw Object.assign(new Error('candidate_progress_unreadable'), { code: 'candidate_progress_unreadable' });
        }
        received = next as number;
        finished = progress.state === 'ready';
      }
    } finally { await handle.close(); }
    return last;
  }

  /** A result that cannot be imported ends the attempt as a provider failure; requester cleanup is still reported. */
  private async failImport(nodeId: string, attempt: ManagedReconstruction, job: RemoteComputeJob, code: string): Promise<void> {
    await this.trackProviderJob(attempt.id, job);
    await this.deps.api.reconstructionCall(attempt.id, 'failure', { nodeId, code });
    const state = await this.readState(attempt.id);
    await this.finish(nodeId, attempt, state.captureId, job);
  }

  private async cancel(nodeId: string, attempt: ManagedReconstruction): Promise<void> {
    // A run an earlier process started may still be writing into this attempt's work directories. It is stopped first: a run that
    // cannot be confirmed stopped fails this pass, so nothing is removed or reported while it may still write.
    await this.stopInheritedRun(attempt.id);
    let job: RemoteComputeJob | undefined;
    // A request whose answer was lost may have created a job the attempt does not name yet: it is cancelled like any other.
    const pending = (await this.readState(attempt.id)).pendingInput;
    const held = pending && await this.jobHoldingInput(nodeId, attempt.id, pending);
    if (attempt.computeJobId || held) {
      job = await this.deps.api.reconstructionCall<RemoteComputeJob>(attempt.id, 'compute-job/cancel', { nodeId });
      await this.trackProviderJob(attempt.id, job);
    }
    if (pending) {
      if (held) await this.clearPendingInput(attempt.id, pending.inputCid);
      else {
        const current = await this.readState(attempt.id);
        await this.writeState(attempt.id, { ...current, pendingInput: undefined,
          unusedInputs: Array.from(new Set([...(current.unusedInputs ?? []), pending.inputCid])) });
      }
    }
    const state = await this.readState(attempt.id);
    await this.deps.api.reconstructionCall(attempt.id, 'cancelled', { nodeId });
    await this.finish(nodeId, attempt, state.captureId, job);
  }

  /**
   * The attempt is over, whichever way it ended. A worker run the record names is stopped first (see stopInheritedRun). Releases
   * what this requester holds (the provider job's input pin, an input no job holds, the prepared capture, every work file but the
   * source copies and the attempt's own record, the review set and its stage directories among them), then reports
   * the outcome of that cleanup (the staged provider result included): `complete` only when every pin was released,
   * `pending` while a pin is held because pin release is switched off, `failed` when a step failed. A pin that is not
   * released is listed and retried by later passes and the sweep. Reported on every terminal path: ready, failed, needs
   * more views and cancelled.
   */
  private async finish(nodeId: string, attempt: ManagedReconstruction, captureId: string | undefined, job?: RemoteComputeJob): Promise<void> {
    const id = attempt.id;

    this.reviewCheckedAt.delete(id);
    let outcome: CleanupOutcome = 'complete';
    try {
      // An input prepared for a provider but never held by a job has no job to release it: release it here.
      // A job the backend created from it (the answer was lost) owns it and releases it with the job, not here.
      const unused = (await this.readState(id)).pendingInput;
      if (unused) {
        if (await this.jobHoldingInput(nodeId, id, unused)) await this.clearPendingInput(id, unused.inputCid);
        else {
          const current = await this.readState(id);
          await this.writeState(id, { ...current, pendingInput: undefined, unusedInputs: Array.from(new Set([...(current.unusedInputs ?? []), unused.inputCid])) });
        }
      }
      await this.listInterruptedOwner(id);
      const retried = await this.retryUnusedInputs(id);
      if (retried === 'failed') throw new Error('unused_input_release_failed');
      if (retried === 'pending') outcome = 'pending';
    } catch (error) {
      outcome = 'failed';
      this.deps.logger.warn({ code: 'managed_requester_input_release_failed', error: String((error as Error).message) }, 'unused encrypted input release requires retry');
    }
    if (job) {
      try {
        const released = await this.mutate(id, () => this.deps.remote.releaseInput(job));
        if (!released?.released) {
          outcome = worse(outcome, released?.reason === 'pin_release_activation_required' ? 'pending' : 'failed');
          await this.list(id, job.inputCid);
        }
      } catch (error) {
        outcome = 'failed';
        await this.list(id, job.inputCid).catch(() => undefined);
        this.deps.logger.warn({ code: 'managed_requester_input_release_failed', error: String((error as Error).message) }, 'encrypted input release requires retry');
      }
    }
    const pins = pinStatus(outcome);
    try {
      // A run the record names may still be writing into the work directories: it is
      // stopped first. When it cannot be confirmed stopped nothing is removed, and the cleanup is reported failed, as cleanupAttempt does.
      await this.stopInheritedRun(id);
      // The provider's decrypted result, staged here to verify and import it, goes with the rest.
      await this.removeStaged(id);
      await this.purgeWork(id, captureId);
    } catch (error) {
      outcome = 'failed';
      this.deps.logger.warn({ code: 'managed_requester_work_purge_failed', error: String((error as Error).message) }, 'requester work files remain for retention');
    }
    const report = await this.queueCleanup(id, outcome, false, pins);
    await this.deliver(nodeId, [report])
      .catch(error => this.deps.logger.warn({ code: 'managed_requester_cleanup_report_failed', error: String((error as Error).message) }, 'requester cleanup could not be reported'));
  }

  /**
   * Remembers that a provider job ended and looks for the provider's cleanup statement. The statement arrives after the
   * job is terminal, usually after this attempt has finished, so what is not there yet is looked for again later.
   */
  private async trackProviderJob(id: string, job: RemoteComputeJob): Promise<void> {
    const state = await this.readState(id);
    const records = { ...(state.providerCleanups ?? {}) };
    records[job.id] ??= {
      jobId: job.id, providerNodeId: job.providerNodeId, finalState: job.state, status: 'awaiting', attempts: 0, since: new Date().toISOString(),
      ...(typeof job.inputHash === 'string' ? { inputHash: job.inputHash } : {}),
      ...(typeof job.verification?.providerSigningPublicKey === 'string' ? { providerSigningPublicKey: job.verification.providerSigningPublicKey } : {}),
    };
    await this.writeState(id, { ...state, providerCleanups: records });
    await this.recordAttestation(id, job);
  }

  /** Verifies the statement on a terminal job view against the provider's pinned key and records it; never trusts an unverified one. */
  private async recordAttestation(id: string, job: RemoteComputeJob, answered = true): Promise<void> {
    const state = await this.readState(id);
    const current = state.providerCleanups?.[job.id];
    if (!current) return;
    const replaceable = current.status === 'verified';
    const attestation = job.providerCleanup?.attestation;
    const daily = new Date(Date.now() + ATTESTATION_DAY_MS).toISOString();
    let next: ProviderCleanupRecord = { ...current, finalState: job.state, nextCheckAt: daily,
      ...(answered ? { lastAnsweredAt: new Date().toISOString() } : {}) };
    let changed = false;
    if (attestation) {
      try {
        const payload = verifyProviderCleanupAttestation(job, attestation);
        // A replacement never goes back in time, and the same statement again is nothing new.
        const stale = replaceable && Date.parse(payload.completedAt) <= Date.parse(current.attestation!.completedAt);
        if (!stale) {
          changed = true;
          next = { ...next, status: 'verified', code: undefined, nextCheckAt: payload.state === 'failed' ? new Date(Date.now() + ATTESTATION_RETRY_BASE_MS).toISOString() : daily, attestation: { state: payload.state, items: payload.items, inputPins: payload.inputPins, outputPins: payload.outputPins, reason: payload.reason, completedAt: payload.completedAt, finalState: payload.finalState, verifiedAt: new Date().toISOString() } };
        }
      } catch (error) {
        const code = String((error as { code?: string }).code || 'provider_cleanup_attestation_invalid');
        this.deps.logger.warn({ code, jobId: job.id }, 'provider cleanup attestation did not verify');
        // A replacement that does not verify leaves the statement that did verify in place.
        if (!replaceable) { changed = true; next = { ...next, status: 'invalid', code }; }
      }
    }
    if (!changed && current.status === 'awaiting') {
      const attempts = current.attempts + 1;
      if (Date.now() - Date.parse(current.since) > 2 * ATTESTATION_DAY_MS) next = { ...next, attempts, status: 'unconfirmed' };
      else next = { ...next, attempts, nextCheckAt: new Date(Date.now() + Math.min(ATTESTATION_RETRY_MAX_MS, ATTESTATION_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 6))).toISOString() };
    }
    if (answered && (changed || current.status !== 'awaiting')) {
      this.deps.logger.info({ jobId: job.id, status: next.status, lastAnsweredAt: next.lastAnsweredAt }, 'provider cleanup answer');
    }
    await this.writeState(id, { ...state, providerCleanups: { ...state.providerCleanups, [job.id]: next } });
  }

  /** Looks again for provider statements that had not arrived when an attempt finished, or that may still be replaced. */
  async collectAttestations(nodeId: string): Promise<void> {
    const base = path.join(this.deps.dataRoot, 'private', 'reconstructions');
    for (const id of await fs.readdir(base).catch(() => [] as string[])) {
      if (!UUID.test(id)) continue;
      // An attempt record that cannot be read is skipped (and left for review), not allowed to stop the other attempts' scan.
      const state = await this.readState(id).catch(() => ({ excludedProviders: [] }) as LocalState);
      try {
        for (const record of Object.values(state.providerCleanups ?? {})) {
          if (record.nextCheckAt && Date.parse(record.nextCheckAt) > Date.now()) continue;
          // Asked for by job id: an earlier, excluded provider job is no longer the attempt's current one.
          const fetched = await this.deps.api.getReconstructionComputeJob(id, nodeId, record.jobId).catch(() => null);
          const view = fetched && fetched.id === record.jobId ? fetched : null;
          // A backend that answers with the current job (it does not read the job id) cannot give an earlier job's statement:
          // the record says so instead of looking merely late, and nothing is verified from the other job.
          if (!view && fetched) await this.markViewUnavailable(id, record.jobId);
          // Verified against what was pinned while the job was current, never against a view of a different job.
          const verification = { ...(view?.verification ?? {}), ...(record.providerSigningPublicKey ? { providerSigningPublicKey: record.providerSigningPublicKey } : {}) };
          await this.recordAttestation(id, {
            ...(view ?? {}), id: record.jobId, providerNodeId: record.providerNodeId, state: record.finalState,
            ...(record.inputHash ? { inputHash: record.inputHash } : {}), verification,
          } as RemoteComputeJob, Boolean(view));
        }
      } catch (error) {
        // One attempt's statements that cannot be recorded are logged and left for the next scan: they must not stop the other attempts' scan.
        this.deps.logger.warn({ code: 'managed_requester_attestation_failed', reconstructionId: id, error: String((error as Error)?.message || error) }, 'provider cleanup attestation could not be recorded for one attempt; the others are still scanned');
      }
    }
  }

  /** Notes on an awaiting record that the backend could not return that job, so an incomplete record explains itself. */
  private async markViewUnavailable(id: string, jobId: string): Promise<void> {
    const state = await this.readState(id);
    const current = state.providerCleanups?.[jobId];
    if (!current || current.status !== 'awaiting' || current.code === 'provider_job_view_unavailable') return;
    await this.writeState(id, { ...state, providerCleanups: { ...state.providerCleanups, [jobId]: { ...current, code: 'provider_job_view_unavailable' } } });
  }

  /**
   * Removes everything but the verified source copies, which retention removes later. That includes the mask review's set and
   * the stage A and B directories, whatever state the review was in.
   */
  private async purgeWork(id: string, captureId?: string): Promise<void> {
    await this.mutate(id, async () => {
      if (captureId) await this.deps.captures.removeRemote(captureId).catch(missingOnly);
      const root = this.root(id);
      for (const entry of await fs.readdir(root).catch(missingOnly)) {
        if (entry !== 'set' && entry !== 'state.json') await fs.rm(path.join(root, entry), { recursive: true, force: true });
      }
    });
    // The attempt's record stays (provider statements, cleanup outcome) but no longer names a prepared capture or a review.
    const kept = await this.readState(id);
    if (kept.captureId || kept.inputBytes !== undefined || kept.maskReview || kept.reviewFailure) {
      const { captureId: _captureId, inputBytes: _inputBytes, maskReview: _maskReview, reviewFailure: _reviewFailure, ...rest } = kept;
      await this.writeState(id, rest);
    }
  }
}

/**
 * The prepare stage on this Node's own worker: `source_set` mode, faces always masked (the attempt is bound to an
 * artwork), stopping before training. Typed failures carry per-input feedback, mapped back to the backend's file ids.
 */
export function workerPrepare(deps: { workerUrl: string; workerAuth: WorkerAuthService }): ManagedRequesterDeps['prepare'] {
  return async ({ jobId, captureDirectory, outputDirectory, fileIds, review }) => {
    const signal = requesterPass.getStore()?.controller.signal;
    const health = await (await fetch(`${deps.workerUrl}/health`, { signal })).json() as { status?: string; inputModes?: unknown; workerInstanceId?: string; faceMasking?: unknown; maskReview?: unknown };
    if (health.status !== 'ready' || !Array.isArray(health.inputModes) || !health.inputModes.includes('source_set') || health.faceMasking !== true || !health.workerInstanceId) {
      throw Object.assign(new Error('The requester worker cannot prepare source sets; rebuild the worker image'), { code: 'worker_source_set_unsupported' });
    }
    // A reviewed attempt needs both stages of the review on the worker; without them nothing is sent and the attempt fails.
    if (typeof health.maskReview !== 'number' || health.maskReview < 1 || !health.inputModes.includes('reviewed_set')) {
      return { ok: false, code: 'mask_review_unsupported', inputs: [], details: {} };
    }
    const type = 'spatial.reconstruct';
    const maskFaces = { photos: true, video: true };
    const input = review.kind === 'collect' ? { mode: 'source_set', maskFaces, maskReview: 'collect' }
      : { mode: 'reviewed_set', maskFaces };
    const response = await longWorkerFetch(`${deps.workerUrl}/v1/process`, {
      signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Kubus-Worker-Authorization': await deps.workerAuth.issue(jobId, type, { purpose: 'process', captureDirectory, outputDirectory, input }) },
      body: JSON.stringify({ jobId, type, workerInstanceId: health.workerInstanceId, captureDirectory, outputDirectory, input }),
    });
    const body = await response.json().catch(() => ({})) as { prepared?: { path?: string; inputs?: unknown; sfm?: Record<string, unknown> }; detail?: { code?: string; details?: Record<string, unknown> } };
    const mapInputs = (raw: unknown): InputFeedback[] => mapInputFeedback(raw, fileIds);
    if (!response.ok) {
      const typed = body.detail && typeof body.detail === 'object' ? body.detail : undefined;
      const code = typeof typed?.code === 'string' && /^[a-z_]{1,60}$/.test(typed.code) ? typed.code : workerFailure(body, response.status).code;
      const reported = reviewedRouteCode(code);
      return { ok: false, code: reported, inputs: mapInputs(typed?.details?.inputs), details: typed?.details ?? {} };
    }
    const relative = String(body.prepared?.path || '');
    if (relative !== 'dataset') throw Object.assign(new Error('prepared_dataset_missing'), { code: 'prepared_dataset_missing' });
    return { ok: true, datasetDirectory: path.join(outputDirectory, relative), inputs: mapInputs(body.prepared?.inputs), sfm: body.prepared?.sfm ?? {} };
  };
}

/**
 * Stops a prepare run on the requester's own worker and waits for it to quiesce: the cancel endpoint answers only once
 * the worker's process is gone (it leaves a tombstone for that job id, which is why every run has a fresh one). Throws
 * when the worker cannot be reached or does not confirm, so the caller leaves the run's work directory alone.
 */
export function workerCancelPrepare(deps: { workerUrl: string; workerAuth: WorkerAuthService }): ManagedRequesterDeps['cancelPrepare'] {
  return async jobId => {
    const health = await (await fetch(`${deps.workerUrl}/health`, { signal: AbortSignal.timeout(20_000) })).json() as { workerInstanceId?: string };
    if (!health.workerInstanceId) throw Object.assign(new Error('worker_identity_unavailable'), { code: 'worker_identity_unavailable' });
    const type = 'spatial.reconstruct';
    const response = await fetch(`${deps.workerUrl}/v1/jobs/cancel`, {
      method: 'POST', signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', 'X-Kubus-Worker-Authorization': await deps.workerAuth.issue(jobId, type, { purpose: 'cancel' }) },
      body: JSON.stringify({ jobId, type, workerInstanceId: health.workerInstanceId }),
    });
    const receipt = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || receipt.jobId !== jobId || receipt.cleanupProtocol !== 1 || receipt.quiescent !== true || receipt.workerInstanceId !== health.workerInstanceId) {
      throw Object.assign(new Error('worker_quiescence_unverified'), { code: 'worker_quiescence_unverified' });
    }
  };
}
