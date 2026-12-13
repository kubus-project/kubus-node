import { Buffer } from 'node:buffer';
import type { KubusApiClient } from '../backend/kubusApiClient.js';
import type { CapabilityRegistry } from '../capabilities/registry.js';
import type { CaptureDraftPayload, CapturePackagePayload, CaptureStore } from '../captures/captureStore.js';
import { assertCaptureNotPilot } from '../captures/captureStore.js';
import type { AppConfig } from '../config/schema.js';
import { createIdentityProof, IDENTITY_PROOF_PROTOCOL_VERSION } from '../identity/identityProof.js';
import type { PermissionUpdateService } from '../setup/permissionUpdate.js';
import type { NodeIdentity } from '../identity/nodeIdentity.js';
import { signRemoteAttach, type NodeAuthorization } from '../identity/remoteAttach.js';
import type { KuboClient } from '../ipfs/kuboClient.js';
import type { JobRuntime, JobType } from '../jobs/jobRuntime.js';
import type { NetworkParticipationGate } from '../participation/networkParticipationGate.js';
import type { RemoteComputeRuntime } from '../compute/remoteComputeRuntime.js';
import { computeAuthorizationRequired } from '../compute/credentialFingerprint.js';
import { withoutFaceReview } from '../spatial/faceReview.js';
import type { LocalStore } from '../state/localStore.js';
import { isValidCidLike, normalizeCid } from '../utils/cid.js';
import { IdempotencyStore } from './idempotencyStore.js';
import {
  BODY_LIMITS,
  jsonResponse,
  type LocalRequest,
  type LocalResponse,
} from './localRequest.js';
import {
  PairingAttemptLimiter,
  pairingAttemptKey,
  localError,
  type LocalScope,
  type PairingService,
} from './pairingService.js';

export interface LocalApiDeps {
  api: KubusApiClient;
  kubo: KuboClient;
  store: LocalStore;
  config: AppConfig;
  capabilities: CapabilityRegistry;
  pairing: PairingService;
  captures: CaptureStore;
  jobs: JobRuntime;
  participationGate: NetworkParticipationGate;
  remoteCompute: RemoteComputeRuntime;
  /** Loaded once at startup; every route reads the same in-memory identity. */
  identity: NodeIdentity;
  /**
   * Shared across transports on purpose: a mutation retried on a different
   * rung must collide with the original attempt, which it cannot do if each
   * transport keeps its own memory of what it has already done.
   */
  idempotency?: IdempotencyStore;
  /** Absent where no persisted config exists to rewrite (tests, ad hoc runs). */
  permissionUpdate?: PermissionUpdateService;
}

const SCOPE_BY_ROUTE: Array<[RegExp, LocalScope]> = [
  [/^\/local\/v1\/content\//, 'content:read'],
  [/^\/local\/v1\/captures(?:\/|$)/, 'captures:read'],
  [/^\/local\/v1\/jobs(?:\/|$)/, 'jobs:read'],
  [/^\/local\/v1\/spatial(?:\/|$)/, 'spatial:read'],
  [/^\/local\/v1\/compute(?:\/|$)/, 'jobs:read'],
];

const pairingAttempts = new PairingAttemptLimiter();

/**
 * A job as a paired client sees it. `maskingDetail` (per-image face-masking counts, which images need a look) and the
 * `faceReview` of the record in its output are the operator's, served by the GUI routes, not by the paired-client API.
 * The output of a job whose spatial record was superseded is history too: it carries the retired record's manifest and
 * CIDs, which the 410 of the record route and `purge-superseded` exist to take out of circulation, so it is dropped.
 */
function publicJob<T extends { maskingDetail?: unknown; output?: unknown }>(job: T, spatial?: Record<string, unknown> | null): T {
  let out = job;
  if ('maskingDetail' in out) {
    const { maskingDetail: _private, ...rest } = out;
    out = rest as T;
  }
  if (out.output && typeof out.output === 'object') {
    const id = (out.output as { id?: unknown }).id;
    const record = typeof id === 'string' ? (spatial?.[id] as { state?: unknown } | undefined) : undefined;
    if (record?.state === 'superseded') {
      const { output: _retired, ...rest } = out;
      out = rest as T;
    } else {
      out = { ...out, output: withoutFaceReview(out.output as object) };
    }
  }
  return out;
}

/**
 * The session id bound into every HTTP identity proof.
 *
 * WebRTC binds a real signalling session here. HTTP has none, so this constant
 * takes its place and does the one job that still matters over HTTP: it keeps
 * the two transports' proofs disjoint, so a proof minted for a data channel
 * can never be presented as an HTTP proof or the reverse. Freshness is not its
 * job -- the client's 32-byte nonce carries that.
 *
 * Like the WebRTC session id, it is the node's own value and is never read
 * from the request. A client that could choose what gets signed here could ask
 * for a proof bound to someone else's session.
 */
export const HTTP_IDENTITY_SESSION_ID = 'local-http/v1';

/**
 * Counts admissions, not authentication failures.
 *
 * `PairingAttemptLimiter` is a failure budget: `assertAllowed` advances only the
 * process-wide counter, and a client's own bucket moves only when `failed()` is
 * called. A route with no failure concept — every well-formed challenge is
 * answered — therefore never fills a per-client bucket, so its per-client
 * ceiling would never bind and one caller could consume the entire process-wide
 * allowance and hand every other device a 429.
 *
 * The per-client ceiling is checked *before* the global counter is charged, so
 * a caller that is already over its own limit cannot keep spending the shared
 * allowance it is being refused by.
 */
export class AdmissionLimiter {
  private readonly clients = new Map<string, { windowStartedAt: number; count: number }>();
  private globalWindowStartedAt: number | undefined;
  private globalCount = 0;

  constructor(
    private readonly maxPerClient: number,
    private readonly windowMs: number,
    private readonly maxTrackedKeys: number,
    private readonly maxGlobal: number,
  ) {}

  assertAllowed(client: string, now = Date.now()): void {
    if (this.globalWindowStartedAt === undefined || now - this.globalWindowStartedAt >= this.windowMs) {
      this.globalWindowStartedAt = now;
      this.globalCount = 0;
    }

    const existing = this.clients.get(client);
    const bucket = existing && now - existing.windowStartedAt < this.windowMs
      ? existing
      : { windowStartedAt: now, count: 0 };

    if (bucket.count >= this.maxPerClient) throw localError(429, 'identity_proof_rate_limited');
    if (this.globalCount >= this.maxGlobal) throw localError(429, 'identity_proof_rate_limited');

    if (!this.clients.has(client) && this.clients.size >= this.maxTrackedKeys) {
      const oldest = this.clients.keys().next().value as string | undefined;
      if (oldest) this.clients.delete(oldest);
    }
    bucket.count += 1;
    this.clients.set(client, bucket);
    this.globalCount += 1;
  }
}

/**
 * Rate limit for the unauthenticated proof route, which is a signing oracle.
 *
 * The ceiling is deliberately high: the app proves identity again before every
 * private transfer, so uploading a capture of many files legitimately asks for
 * many proofs in a row. This is here to bound CPU against an unauthenticated
 * flood, not to police normal use.
 */
export const identityProofAttempts = new AdmissionLimiter(600, 60_000, 4096, 3000);
const sharedIdempotency = new IdempotencyStore();

/** Verbs whose effects a retry could duplicate. */
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function routeScope(path: string): LocalScope {
  return SCOPE_BY_ROUTE.find(([pattern]) => pattern.test(path))?.[1] || 'content:read';
}

/**
 * Serves one canonical Node operation, whatever carried it here.
 *
 * Every authorization decision, size bound, and business rule lives in this
 * function precisely once. A transport's job is to produce a `LocalRequest`
 * and render a `LocalResponse`; it gets no say in what an operation means or
 * who is allowed to perform it.
 */
export async function dispatchLocalRequest(
  request: LocalRequest,
  deps: LocalApiDeps,
): Promise<LocalResponse> {
  if (!deps.config.localApiEnabled) throw localError(503, 'local_api_disabled');

  const method = request.method.toUpperCase();
  const path = request.path;
  if (!path.startsWith('/local/v1/')) throw localError(404, 'local_route_not_found');

  if (method === 'POST' && path === '/local/v1/pairing/session') {
    // Do not trust the peer for activation: a public reverse proxy legitimately
    // connects from loopback, and a WebRTC peer has no address at all. Minting
    // a pairing session always requires the separate GUI administrator
    // credential, on every transport.
    if (!deps.config.guiToken || request.credential !== deps.config.guiToken) {
      throw localError(401, 'pairing_activation_required');
    }
    return jsonResponse(201, await deps.pairing.createSession());
  }

  if (method === 'POST' && path === '/local/v1/pairing/exchange') {
    return exchangePairing(request, deps);
  }

  if (method === 'POST' && path === '/local/v1/pairing/remote-attach') {
    if (request.peer.kind !== 'webrtc' || !request.peer.identityHandshakeComplete || !request.peer.sessionId) {
      throw localError(403, 'remote_attach_verified_channel_required');
    }
    const body = await request.body.json(16 * 1024);
    const grant = body.authorization as NodeAuthorization;
    const verifier = body.verifier as string;
    const nodeId = deps.store.snapshot().nodeId;
    if (!nodeId) throw localError(409, 'node_registration_required');
    const signature = signRemoteAttach(grant, verifier, request.peer.sessionId, nodeId, deps.identity);
    const result = await deps.api.consumeNodeAuthorization(nodeId, grant.id, {
      challenge: grant.challenge, signature, verifier,
      sessionId: request.peer.sessionId, deviceId: grant.payload.deviceId,
    });
    if (result.authorized !== true || result.kind !== 'REMOTE_ATTACH' || result.nodeId !== nodeId
      || result.deviceId !== grant.payload.deviceId) throw localError(403, 'remote_attach_not_authorized');
    return jsonResponse(201, await deps.pairing.issueRemoteCredential(grant.id));
  }

  // Before the credential gate on purpose: a caller that has not yet proved
  // which machine it reached must not have to present the credential to find
  // out. See proveIdentity's doc comment for what it does and does not expose.
  if (method === 'POST' && path === '/local/v1/identity/proof') {
    // Socket transports only. A data channel proves identity with a proof bound
    // to its own signalling session, and ChannelServer forwards canonical paths
    // straight to this dispatcher — so without this a peer could relay an HTTP
    // verifier's nonce over a channel and hand back a proof bound to
    // `local-http/v1`, which is precisely the transport separation the session
    // id exists to keep. It is also reachable before the channel's own identity
    // handshake, so the peer need not have proved anything at all.
    //
    // Reported as "not found" rather than "forbidden": on this transport the
    // route genuinely does not exist, and saying so tells a prober nothing.
    if (request.peer.kind === 'webrtc') throw localError(404, 'local_route_not_found');
    return proveIdentity(request, deps);
  }

  const scope = routeScope(path);
  if (!(await deps.pairing.authorize(request.credential, scope))) {
    throw localError(401, 'local_credential_required');
  }

  // A peer that reached a data channel has proved a channel exists, never who
  // is on the far end of it. Holding a valid credential does not change that:
  // a stolen credential is exactly the case this guards. Nothing privileged is
  // served until the identity challenge has been answered.
  if (!request.peer.identityHandshakeComplete) {
    throw localError(403, 'node_identity_proof_required');
  }

  const idempotency = deps.idempotency ?? sharedIdempotency;
  const claim = MUTATING_METHODS.has(method)
    ? idempotency.begin({
        key: request.idempotencyKey,
        credential: request.credential,
        operation: `${method} ${path}`,
      })
    : undefined;

  if (claim?.replay) {
    return jsonResponse(claim.replay.status, claim.replay.value);
  }

  let response: LocalResponse | undefined;
  try {
    response = await route(method, path, request, deps);
    return response;
  } catch (error) {
    claim?.settle(undefined, true);
    throw error;
  } finally {
    if (response) claim?.settle(response, false);
  }
}

/**
 * Proves possession of the node's private key over a caller-supplied nonce.
 *
 * ## Why this route is unauthenticated
 *
 * It is the bootstrap of "prove who you are before I trust you with a
 * credential". A client that has not yet confirmed which machine answered must
 * not send the node credential to find out -- that is precisely the disclosure
 * the check exists to prevent -- so the one request it is willing to make to an
 * unproved address has to work without one.
 *
 * ## Why it discloses nothing new
 *
 * It returns the node id, fingerprint and public key, and nothing else. All
 * three are printed in the pairing QR code an operator holds up to a camera,
 * so they are public by construction. It deliberately does NOT return the
 * label, peer id, endpoint list or version that `/local/v1/info` carries: those
 * describe the deployment rather than the identity, and stay behind the
 * credential.
 *
 * ## Why a signature rather than an echo
 *
 * Returning the identity fields alone would prove nothing. Anyone who has seen
 * the pairing QR -- or any earlier response from this route -- knows all three
 * values and could repeat them. Only the private key distinguishes the real
 * node, so the caller picks a random challenge and requires a signature over
 * it. The message is built by the shared canonical builder, so the bytes signed
 * here are the same ones the data-channel handshake signs.
 *
 * A live relay that forwards a challenge to the real node and returns its
 * answer is not defeated by this, and cannot be without binding the proof to
 * the channel. Over HTTPS the transport already authenticates the host; over
 * cleartext LAN the attacker must already be on the network.
 */
/**
 * Metadata keys that only the Node's own importers may write into a capture: masking and per-face keep records,
 * derivation links, and operator/per-medium capture times. Client-supplied values are discarded.
 */
const NODE_OWNED_METADATA = ['faceMasking', 'faceKeep', 'derivedFromCaptureId', 'capturedBy', 'mediaCapturedAt'] as const;

/** A paired client cannot declare these in uploaded metadata: a claim carried there is discarded. */
export function dropClientProvenanceClaims(payload: { metadata?: unknown }): void {
  const metadata = payload?.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    for (const key of NODE_OWNED_METADATA) delete (metadata as Record<string, unknown>)[key];
  }
}

async function proveIdentity(request: LocalRequest, deps: LocalApiDeps): Promise<LocalResponse> {
  identityProofAttempts.assertAllowed(
    pairingAttemptKey(request.peer.address || request.peer.kind, 'identity-proof'),
  );
  const body = await request.body.json(BODY_LIMITS.json);
  if (String(body.protocolVersion || '') !== IDENTITY_PROOF_PROTOCOL_VERSION) {
    throw localError(400, 'identity_protocol_version_unsupported');
  }
  // base64 or base64url, since the two sides of this protocol historically
  // disagree about which; the length check is what actually matters.
  const nonce = Buffer.from(String(body.nonce || ''), 'base64');
  if (nonce.length !== 32) throw localError(400, 'identity_nonce_invalid');

  const proof = createIdentityProof(deps.identity, {
    protocolVersion: IDENTITY_PROOF_PROTOCOL_VERSION,
    sessionId: HTTP_IDENTITY_SESSION_ID,
    nonce,
    // The same role the data-channel handshake signs, because the verifier is
    // literally the same code path on the app side.
    clientRole: 'client',
  });
  const state = deps.store.snapshot();
  return jsonResponse(200, {
    protocolVersion: IDENTITY_PROOF_PROTOCOL_VERSION,
    sessionId: HTTP_IDENTITY_SESSION_ID,
    nodeId: state.nodeId || `local-${deps.identity.fingerprint}`,
    fingerprint: proof.fingerprint,
    publicKey: proof.publicKeyRaw.toString('base64url'),
    signature: proof.signature.toString('base64'),
  });
}

async function exchangePairing(request: LocalRequest, deps: LocalApiDeps): Promise<LocalResponse> {
  const body = await request.body.json(BODY_LIMITS.json);
  const sessionId = String(body.sessionId || '');
  const client = pairingAttemptKey(request.peer.address || request.peer.kind, sessionId);
  pairingAttempts.assertAllowed(client);
  try {
    const result = await deps.pairing.exchange(
      sessionId,
      String(body.secret || ''),
      typeof body.label === 'string' ? body.label : undefined,
    );
    pairingAttempts.succeeded(client);
    return jsonResponse(201, result);
  } catch (error) {
    const code = (error as Error & { code?: string }).code;
    if (
      code &&
      [
        'invalid_pairing_session',
        'pairing_session_replayed',
        'pairing_session_expired',
        'invalid_pairing_secret',
      ].includes(code)
    ) {
      pairingAttempts.failed(client);
      // A remote caller must not learn which credential check failed. The
      // pairing secret itself never reaches logs.
      throw localError(401, 'pairing_exchange_failed');
    }
    // Storage and other operational failures stay observable and do not
    // consume the caller's authentication-failure budget.
    throw error;
  }
}

async function route(
  method: string,
  path: string,
  request: LocalRequest,
  deps: LocalApiDeps,
): Promise<LocalResponse> {
  const { pairing, store, config, capabilities, captures, jobs, participationGate, remoteCompute, kubo, api, identity, permissionUpdate } = deps;
  const credential = request.credential;

  if (method === 'GET' && path === '/local/v1/info') {
    const state = store.snapshot();
    const fingerprint = identity.fingerprint;
    return jsonResponse(200, {
      apiVersion: 'local/v1',
      nodeId: state.nodeId || `local-${fingerprint}`,
      label: config.nodeLabel,
      peerId: state.peerId || null,
      fingerprint,
      publicKey: identity.publicKeyBase64Url,
      identityAlgorithm: 'ed25519',
      endpoints: [
        config.localApiRemoteUrl,
        config.localApiAllowLan ? config.localApiLanUrl : undefined,
      ].filter(Boolean),
      version: state.latestHeartbeat?.agentVersion || null,
    });
  }

  if (method === 'GET' && path === '/local/v1/status') {
    const state = store.snapshot();
    await capabilities.refreshIfStale();
    return jsonResponse(200, {
      status: state.latestStatus?.status || 'offline',
      lastHeartbeat: state.latestHeartbeatAt || null,
      participation: await participationGate.refresh(),
      jobs: jobs.health(),
      captures: captures.list().length,
      computeCleanup: remoteCompute?.cleanupDiagnostics?.() || null,
      computeAuthorization: {
        state: computeAuthorizationRequired(state.computeAuthorization, config.operatorToken)
          ? 'COMPUTE_AUTHORIZATION_REQUIRED' : 'OK',
      },
      worker: capabilities.getWorkerHealth(),
    });
  }

  if (method === 'GET' && path === '/local/v1/participation') {
    return jsonResponse(200, await participationGate.refresh());
  }

  if (method === 'GET' && path === '/local/v1/capabilities') {
    return jsonResponse(200, {
      capabilities: await capabilities.refreshIfStale(),
      worker: capabilities.getWorkerHealth(),
    });
  }

  if (method === 'GET' && path === '/local/v1/network') {
    const state = store.snapshot();
    return jsonResponse(200, {
      peerId: state.peerId || null,
      nodeId: state.nodeId || null,
      publicPinSetCount: state.publicPinSetTotal ?? state.publicPinSet.length,
      verification: state.latestStatus?.archiveContribution?.metadata || null,
    });
  }

  if (method === 'GET' && path === '/local/v1/storage') {
    const state = store.snapshot();
    const repo = await kubo.repoStat().catch(() => ({ RepoSize: 0, StorageMax: 0 }));
    const privateCaptureBytes = captures.list().reduce((sum, item) => sum + item.sizeBytes, 0);
    const publicReplicaBytes = state.desiredCids
      .filter((item) => state.pinnedCids.includes(item.cid))
      .reduce((sum, item) => sum + Number(item.sizeBytes || 0), 0);
    return jsonResponse(200, {
      repoBytes: repo.RepoSize || 0,
      storageMaxBytes: repo.StorageMax || 0,
      publicReplicaBytes,
      privateCaptureBytes,
      maxPinnedBytes: config.maxPinnedBytes,
      maxPinnedCids: config.maxPinnedCids,
    });
  }

  const contentMatch = path.match(/^\/local\/v1\/content\/([^/]+)$/);
  if (method === 'GET' && contentMatch) {
    const cid = decodeURIComponent(contentMatch[1]!);
    if (!isValidCidLike(cid)) throw localError(400, 'cid_invalid');
    const bytes = await kubo.cat(normalizeCid(cid));
    return {
      kind: 'bytes',
      status: 200,
      contentType: 'application/octet-stream',
      body: Buffer.from(bytes),
      cacheControl: 'private, max-age=300',
    };
  }

  if (method === 'POST' && path === '/local/v1/captures') {
    if (!(await pairing.authorize(credential, 'captures:create'))) throw localError(403, 'scope_required');
    // Capture frames are base64 encoded in this transport, so a 50 MiB source
    // package can exceed 50 MiB on the wire. Keep the endpoint bounded while
    // allowing a useful mobile capture session.
    const payload = (await request.body.json(BODY_LIMITS.capturePackage)) as unknown as CapturePackagePayload;
    dropClientProvenanceClaims(payload);
    return jsonResponse(201, await captures.create(payload));
  }

  if (method === 'POST' && path === '/local/v1/captures/drafts') {
    if (!(await pairing.authorize(credential, 'captures:create'))) throw localError(403, 'scope_required');
    const payload = (await request.body.json(BODY_LIMITS.captureDraftMetadata)) as unknown as CaptureDraftPayload;
    dropClientProvenanceClaims(payload);
    return jsonResponse(201, await captures.beginDraft(payload));
  }

  const draftFileMatch = path.match(/^\/local\/v1\/captures\/drafts\/([^/]+)\/files$/);
  if (method === 'PUT' && draftFileMatch) {
    if (!(await pairing.authorize(credential, 'captures:create'))) throw localError(403, 'scope_required');
    const filePath = request.query.get('path');
    if (!filePath) throw localError(400, 'capture_file_path_invalid');
    const mimeType = request.contentType;
    return jsonResponse(
      200,
      await captures.writeDraftFileStream(
        draftFileMatch[1]!,
        filePath,
        request.body.stream(),
        typeof mimeType === 'string' && mimeType !== 'application/octet-stream' ? mimeType : undefined,
        BODY_LIMITS.captureDraftFile,
      ),
    );
  }

  const draftMatch = path.match(/^\/local\/v1\/captures\/drafts\/([^/]+)$/);
  if (method === 'GET' && draftMatch) {
    return jsonResponse(200, await captures.getDraft(draftMatch[1]!));
  }
  if (method === 'DELETE' && draftMatch) {
    if (!(await pairing.authorize(credential, 'captures:create'))) throw localError(403, 'scope_required');
    await captures.discardDraft(draftMatch[1]!);
    return jsonResponse(200, { discarded: true });
  }

  const draftCommitMatch = path.match(/^\/local\/v1\/captures\/drafts\/([^/]+)\/commit$/);
  if (method === 'POST' && draftCommitMatch) {
    if (!(await pairing.authorize(credential, 'captures:create'))) throw localError(403, 'scope_required');
    return jsonResponse(201, await captures.commitDraft(draftCommitMatch[1]!));
  }

  const captureMatch = path.match(/^\/local\/v1\/captures\/([^/]+)$/);
  if (captureMatch && method === 'GET') return jsonResponse(200, captures.get(captureMatch[1]!));
  if (captureMatch && method === 'DELETE') {
    if (!(await pairing.authorize(credential, 'captures:create'))) throw localError(403, 'scope_required');
    await captures.delete(captureMatch[1]!);
    return jsonResponse(200, { deleted: true });
  }

  if (method === 'POST' && path === '/local/v1/jobs') {
    if (!(await pairing.authorize(credential, 'jobs:create'))) throw localError(403, 'scope_required');
    const body = await request.body.json(BODY_LIMITS.json);
    return jsonResponse(
      201,
      publicJob(
        await jobs.create(
          String(body.type || '') as JobType,
          (body.input && typeof body.input === 'object' ? body.input : {}) as Record<string, unknown>,
        ),
        store.snapshot().spatial as Record<string, unknown> | undefined,
      ),
    );
  }

  if (method === 'GET' && path === '/local/v1/jobs') {
    const gate = await participationGate.refresh();
    const spatialRecords = store.snapshot().spatial as Record<string, unknown> | undefined;
    const list = jobs.list().map((job) => {
      const shown = publicJob(job, spatialRecords);
      return gate.leaseEligible || !shown.output ? shown : { ...shown, output: undefined };
    });
    return jsonResponse(200, { jobs: list });
  }

  if (method === 'POST' && path === '/local/v1/jobs/cleanup') {
    if (!(await pairing.authorize(credential, 'jobs:create'))) throw localError(403, 'scope_required');
    await jobs.reconcileCleanup();
    return jsonResponse(200, { jobs: jobs.health() });
  }

  const cancelMatch = path.match(/^\/local\/v1\/jobs\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    if (!(await pairing.authorize(credential, 'jobs:create'))) throw localError(403, 'scope_required');
    // The cancel of a job that already finished returns that job as stored, so it goes through the same filter as the reads.
    return jsonResponse(200, publicJob(await jobs.cancel(cancelMatch[1]!), store.snapshot().spatial as Record<string, unknown> | undefined));
  }

  const jobMatch = path.match(/^\/local\/v1\/jobs\/([^/]+)$/);
  if (method === 'GET' && jobMatch) {
    const job = jobs.get(jobMatch[1]!);
    return jsonResponse(200, publicJob(job, store.snapshot().spatial as Record<string, unknown> | undefined));
  }

  if (method === 'POST' && path === '/local/v1/compute/candidates') {
    const body = await request.body.json(BODY_LIMITS.json);
    return jsonResponse(
      200,
      await remoteCompute.candidates(String(body.backendAuthorization || ''), {
        type: typeof body.type === 'string' ? body.type : 'spatial.reconstruct',
        minimumVramBytes: Number(body.minimumVramBytes || 0),
        inputBytes: Number(body.inputBytes || 0),
      }),
    );
  }

  if (method === 'POST' && path === '/local/v1/compute/cleanup') {
    if (!(await pairing.authorize(credential, 'compute:manage'))) throw localError(403, 'scope_required');
    return jsonResponse(200, await remoteCompute.reconcileProviderCleanup());
  }

  if (method === 'GET' && path === '/local/v1/compute/settings') {
    return jsonResponse(200, remoteCompute.settings());
  }

  if (method === 'PUT' && path === '/local/v1/compute/settings') {
    if (!(await pairing.authorize(credential, 'compute:manage'))) throw localError(403, 'scope_required');
    return jsonResponse(200, await remoteCompute.updateSettings(await request.body.json(BODY_LIMITS.json)));
  }

  // Explicit permission rotation. Requires the same compute:manage scope as any
  // other change to how this Node participates in compute, so a read-only
  // pairing cannot start one.
  if (path === '/local/v1/compute/permission-update' && (method === 'POST' || method === 'GET')) {
    if (!permissionUpdate) throw localError(503, 'permission_update_unavailable');
    // Both verbs require compute:manage: the read advances the exchange and
    // writes the replacement credential, so it is not a read in the sense a
    // narrower scope would imply.
    if (!(await pairing.authorize(credential, 'compute:manage'))) throw localError(403, 'scope_required');
    if (method === 'POST') return jsonResponse(202, await permissionUpdate.begin());
    return jsonResponse(200, await permissionUpdate.refresh());
  }

  if (method === 'POST' && path === '/local/v1/compute/jobs') {
    if (!(await pairing.authorize(credential, 'jobs:create'))) throw localError(403, 'scope_required');
    const body = await request.body.json(BODY_LIMITS.json);
    return jsonResponse(
      201,
      await remoteCompute.requestJob({
        authorization: String(body.backendAuthorization || ''),
        captureId: String(body.captureId || ''),
        provider: (body.provider && typeof body.provider === 'object' ? body.provider : {}) as never,
        requirements: (body.requirements && typeof body.requirements === 'object' ? body.requirements : {}) as Record<string, unknown>,
        type: typeof body.type === 'string' ? body.type : undefined,
        privateOutput: body.privateOutput === true,
      }),
    );
  }

  const remoteStatusMatch = path.match(/^\/local\/v1\/compute\/jobs\/([^/]+)\/status$/);
  if (method === 'POST' && remoteStatusMatch) {
    const body = await request.body.json(BODY_LIMITS.json);
    return jsonResponse(
      200,
      await remoteCompute.getRequesterJob(remoteStatusMatch[1]!, String(body.backendAuthorization || '')),
    );
  }

  const remoteRetrieveMatch = path.match(/^\/local\/v1\/compute\/jobs\/([^/]+)\/retrieve$/);
  if (method === 'POST' && remoteRetrieveMatch) {
    const body = await request.body.json(BODY_LIMITS.json);
    return jsonResponse(
      200,
      await remoteCompute.retrieveRequesterOutput(remoteRetrieveMatch[1]!, String(body.backendAuthorization || '')),
    );
  }

  const remoteAcknowledgeMatch = path.match(/^\/local\/v1\/compute\/jobs\/([^/]+)\/acknowledge$/);
  if (method === 'POST' && remoteAcknowledgeMatch) {
    const body = await request.body.json(BODY_LIMITS.json);
    return jsonResponse(
      200,
      await remoteCompute.acknowledgeRequesterOutput(
        remoteAcknowledgeMatch[1]!,
        String(body.backendAuthorization || ''),
        body.accepted === true,
        typeof body.reason === 'string' ? body.reason : undefined,
      ),
    );
  }

  const remoteCancelMatch = path.match(/^\/local\/v1\/compute\/jobs\/([^/]+)\/cancel$/);
  if (method === 'POST' && remoteCancelMatch) {
    const body = await request.body.json(BODY_LIMITS.json);
    return jsonResponse(
      200,
      await remoteCompute.cancelRequesterJob(remoteCancelMatch[1]!, String(body.backendAuthorization || '')),
    );
  }

  const publishMatch = path.match(/^\/local\/v1\/spatial\/([^/]+)\/publish$/);
  if (method === 'POST' && publishMatch) {
    if (!(await pairing.authorize(credential, 'spatial:publish-request'))) throw localError(403, 'scope_required');
    const spatialId = publishMatch[1]!;
    const spatial = store.snapshot().spatial?.[spatialId] as Record<string, unknown> | undefined;
    if (!spatial) throw localError(404, 'spatial_not_found');
    const captureId = (spatial.manifest as { captureId?: string } | undefined)?.captureId;
    if (captureId) assertCaptureNotPilot(store.snapshot().captures?.[captureId] as { pilotJobId?: string } | undefined ?? {});
    // Only a record that is local (or already requested) can be offered to the backend. A superseded record
    // (for example one reconstructed from images that showed people) must never be revived by this route.
    if (spatial.state !== 'local' && spatial.state !== 'publication_requested') throw localError(409, 'spatial_not_publishable', { message: `A record in state ${String(spatial.state)} cannot be published` });
    const body = await request.body.json(BODY_LIMITS.json);
    const authorization = typeof body.backendAuthorization === 'string' ? body.backendAuthorization : '';
    if (!authorization.startsWith('Bearer ')) throw localError(400, 'backend_authorization_required');
    // Face masking can leave images for a human to look at (see `faceReview` on the record). Publishing to IPFS is
    // irreversible, so the record is not offered until the operator has looked at every listed image in the Node's
    // own GUI (Spatial, the record, Face review): the Node checks that each was shown before it records the
    // acknowledgement. There is no flag a paired client can send instead.
    const review = spatial.faceReview as { pending?: number; acknowledged?: unknown } | undefined;
    if (review && typeof review.pending === 'number' && review.pending > 0 && !review.acknowledged) {
      throw localError(409, 'spatial_face_review_pending', {
        message: `Face masking left ${review.pending} image(s) for a human to look at. The operator looks at them in the Node's GUI (Spatial, open the record, Face review) and confirms; then publish again`,
        pending: review.pending,
      });
    }
    // Claimed inside one state update, so a supersede cannot slip in between the check above and the backend call
    // (`supersedeSpatialRecord` refuses a record with a publication in flight, checked in its own update).
    await store.update((state) => {
      const current = state.spatial?.[spatialId] as Record<string, unknown> | undefined;
      if (!current || (current.state !== 'local' && current.state !== 'publication_requested')) throw localError(409, 'spatial_not_publishable', { message: `A record in state ${String(current?.state)} cannot be published` });
      if (captureId) assertCaptureNotPilot(state.captures?.[captureId] as { pilotJobId?: string } | undefined ?? {});
      current.publishInFlightAt = new Date().toISOString();
    });
    let result: Awaited<ReturnType<typeof api.publishExistingSpatial>>;
    try {
      // The backend gets the record without the Node's private review state.
      result = await api.publishExistingSpatial(
        { spatial: withoutFaceReview(spatial), artworkId: body.artworkId, markerId: body.markerId },
        authorization,
      );
    } catch (error) {
      await store.update((state) => {
        const current = state.spatial?.[spatialId] as Record<string, unknown> | undefined;
        if (current) delete current.publishInFlightAt;
      }).catch(() => undefined);
      throw error;
    }
    await store.update((state) => {
      const current = state.spatial?.[spatialId] as Record<string, unknown> | undefined;
      if (!current) return;
      delete current.publishInFlightAt;
      // The backend accepted the request: that is kept even on a record that was retired meanwhile (the claim above
      // makes that impossible from this code, but never hide a live publication), and `superseded` stays terminal.
      current.publication = result;
      if (current.state !== 'superseded') current.state = 'publication_requested';
    });
    return jsonResponse(202, result);
  }

  const spatialMatch = path.match(/^\/local\/v1\/spatial\/([^/]+)$/);
  if (method === 'GET' && spatialMatch) {
    const value = store.snapshot().spatial?.[spatialMatch[1]!] as { state?: string } | undefined;
    if (!value) throw localError(404, 'spatial_not_found');
    // A superseded record (for example one reconstructed from unmasked images) is history: its manifest and CIDs
    // are not handed to a paired client, in line with the 410 of the GUI content route.
    if (value.state === 'superseded') throw localError(410, 'spatial_record_superseded', { message: 'This record was replaced by a newer one and is no longer served' });
    // The Node's private review state (which images were flagged, who acknowledged) stays with the operator.
    return jsonResponse(200, withoutFaceReview(value));
  }

  throw localError(404, 'local_route_not_found');
}
