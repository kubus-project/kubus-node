import { describe, expect, it, vi, afterEach } from 'vitest';
import { requesterPass, KubusApiClient, KubusApiError } from '../src/backend/kubusApiClient.js';
import { BearerAuthProvider } from '../src/backend/operatorAuth.js';

afterEach(() => vi.restoreAllMocks());

describe('KubusApiClient', () => {
  it.each([null, {}, { requesterNodeId: 'requester', artworkId: 'work' }])('refuses an unbound claim %j', async ownerRoute => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: true, data: {
      id: 'attempt', artworkId: 'work', claimGeneration: 1, maskReview: { required: true }, ownerRoute,
    } })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('synthetic'), retries: 0 });
    await expect(client.claimReconstruction('requester')).rejects.toThrow('managed_owner_route_invalid');
  });

  it('sends the latest generation on JSON and binary calls for the claimed attempt only', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, data: { id: 'attempt', artworkId: 'work', claimGeneration: 7,
        maskReview: { required: true }, ownerRoute: { artworkId: 'work', requesterNodeId: 'requester', providerNodeId: 'provider' } } })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('synthetic'), retries: 0 });
    await client.claimReconstruction('requester');
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get('X-Kubus-Requester-Protocol')).toBe('3');
    await client.readReconstructionChunk('attempt', 'file', 0, 'requester');
    await client.reconstructionCall('attempt', 'progress', {});
    await client.reconstructionCall('other', 'cleanup', {});
    await requesterPass.run({ id: 'attempt', generation: 6, controller: new AbortController() },
      () => client.reconstructionCall('attempt', 'progress', {}));
    expect(fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get('X-Kubus-Claim-Generation')))
      .toEqual([null, '7', '7', null, '6']);
  });
  it('constructs bearer requests and unwraps data', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: true, data: { ok: true } })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('secret'), retries: 0 });
    await expect(client.getCurrentNode()).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith('http://api.test/api/availability/nodes/current', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer secret' }),
    }));
  });

  it('scopes an interrupted acceptance lookup to the provider and one job', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: true, data: { jobs: [] } })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('synthetic'), retries: 0 });
    await client.getProviderComputeJobs('provider', [], 'job-id');
    expect(new URL(String(fetch.mock.calls[0]![0])).searchParams.get('jobId')).toBe('job-id');
  });

  it('posts a provider cleanup attestation to the cleanup route of its job with the node id', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: true, data: { accepted: true } })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('secret'), retries: 0 });
    const body = { nodeId: 'node-1', attestation: { payload: { jobId: 'job-1' }, signature: 'sig' } };
    await client.submitProviderCleanupAttestation('job-1', body);
    expect(fetchMock).toHaveBeenCalledWith('http://api.test/api/compute/provider/jobs/job-1/cleanup', expect.objectContaining({
      method: 'POST', body: JSON.stringify(body), headers: expect.objectContaining({ Authorization: 'Bearer secret' }),
    }));
  });

  it('sends a candidate chunk for the full file by default and for the lightweight with variant=lightweight', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ success: true, data: { reconstruction: {}, candidate: { state: 'uploading', receivedBytes: 3 } } })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('secret'), retries: 0 });
    await client.appendReconstructionCandidate('rec-1', 0, Buffer.from('abc'), 'node-1');
    await client.appendReconstructionCandidate('rec-1', 7, Buffer.from('abc'), 'node-1', 'lightweight');
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'http://api.test/api/spatial/reconstruction-bridge/rec-1/candidate/chunks/0?nodeId=node-1',
      'http://api.test/api/spatial/reconstruction-bridge/rec-1/candidate/chunks/7?nodeId=node-1&variant=lightweight',
    ]);
  });

  it('acknowledges purged reconstruction copies with the node id and the attempt ids', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: true, data: { acknowledged: 2 } })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('secret'), retries: 0 });
    await expect(client.ackReconstructionRetention('node-1', ['rec-1', 'rec-2'], ['rec-2'])).resolves.toEqual({ acknowledged: 2 });
    expect(fetchMock).toHaveBeenCalledWith('http://api.test/api/spatial/reconstruction-bridge/retention/ack', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ nodeId: 'node-1', ids: ['rec-1', 'rec-2'], pendingPinIds: ['rec-2'], failedPinIds: [] }), headers: expect.objectContaining({ Authorization: 'Bearer secret' }),
    }));
  });

  it('does not retry validation failures', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: false, error: 'bad' }), { status: 400 }));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('secret'), retries: 2 });
    await expect(client.getCurrentNode()).rejects.toBeInstanceOf(KubusApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a pilot provider decision after an ambiguous server failure', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 }));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('synthetic'), retries: 2 });
    await expect(client.transitionProviderComputeJobOnce('synthetic-job', { nodeId: 'synthetic-node', state: 'ACCEPTED' }))
      .rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches the public pin set separately from rewardable cids', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      success: true,
      data: {
        count: 1,
        records: [{ id: 'cid-1', cid: 'bafymanifest', role: 'manifest', isRewardable: false }],
      },
    })));
    const client = new KubusApiClient({ baseUrl: 'http://api.test', auth: new BearerAuthProvider('secret'), retries: 0 });

    await expect(client.getPublicPinSet({ limit: 25, entityType: 'artwork' })).resolves.toMatchObject({
      count: 1,
      records: [{ cid: 'bafymanifest', role: 'manifest' }],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://api.test/api/availability/public-pin-set?limit=25&entityType=artwork',
      expect.objectContaining({ method: 'GET' }),
    );
  });
});
