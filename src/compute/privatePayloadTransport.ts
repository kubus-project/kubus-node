import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { assertCaptureNotPilot, type CaptureStore } from '../captures/captureStore.js';
import type { KuboClient } from '../ipfs/kuboClient.js';
import { localError } from '../localApi/pairingService.js';
import type { LocalStore } from '../state/localStore.js';
import type { ComputeIdentityService } from './computeIdentity.js';
import { ManagedPins, canonicalPinCid } from '../ipfs/managedPins.js';

import { encryptionPublicKey, wrapComputeKey, unwrapComputeKey, type ComputeKeyEnvelope } from './computeKeyEnvelope.js';
export type { ComputeKeyEnvelope } from './computeKeyEnvelope.js';

interface PackedCapture { schema: 'kubus.private-capture/1'; capture: Record<string, unknown>; files: Array<{ path: string; contentBase64: string }> }

async function walkFilePaths(root: string): Promise<string[]> {
  const output: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw localError(400, 'capture_symlink_forbidden');
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile()) {
        const relative = path.relative(root, target).replaceAll('\\', '/');
        if (!relative || relative.startsWith('../')) throw localError(400, 'capture_path_invalid');
        output.push(relative);
      }
    }
  };
  await visit(root);
  return output;
}

const SAFE_PREPARED_FILE = /^(?:capture\.json|dataset\/(?:prepared\.json|transforms\.json|sparse_pc\.ply|images\/(?:photo|video)_\d{5}\.jpg))$/;

function cleanPreparedMaskRecord(value: unknown, filePaths: string[]): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const document = value as Record<string, unknown>;
  if (document.schema !== 'kubus.prepared-dataset/1' || !document.faceMasking || typeof document.faceMasking !== 'object' || Array.isArray(document.faceMasking)) return false;
  const masking = document.faceMasking as Record<string, unknown>;
  const imagePaths = filePaths.filter(file => /^dataset\/images\/(?:photo|video)_\d{5}\.jpg$/.test(file));
  if (!imagePaths.length) return false;
  const requiresPhotos = imagePaths.some(file => file.startsWith('dataset/images/photo_'));
  const requiresVideo = imagePaths.some(file => file.startsWith('dataset/images/video_'));
  for (const [kind, required] of [['photos', requiresPhotos], ['video', requiresVideo]] as const) {
    const rawPart = masking[kind];
    if (rawPart === undefined && !required) continue;
    if (!rawPart || typeof rawPart !== 'object' || Array.isArray(rawPart)) return false;
    const part = rawPart as Record<string, unknown>;
    if (part.ran !== true) return false;
    const look = part.needsLook;
    if (!look || typeof look !== 'object' || Array.isArray(look)) return false;
    const counts = look as Record<string, unknown>;
    for (const key of ['images', 'weakExcluded', 'largeBelowCertain']) {
      const count = counts[key];
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 100000 || count !== 0) return false;
    }
    if (!Array.isArray(counts.items) || counts.items.length !== 0) return false;
    if (counts.itemsTruncated === true) return false;
  }
  return true;
}

/** Whether a key envelope context is `<nodeId>:<cid>` for exactly this provider and input (the CID compared in canonical form). */
function contextNames(context: unknown, expected: { nodeId: string; inputCid: string }): boolean {
  if (typeof context !== 'string' || !expected.nodeId || !expected.inputCid || !context.startsWith(`${expected.nodeId}:`)) return false;
  try { return canonicalPinCid(context.slice(expected.nodeId.length + 1)) === canonicalPinCid(expected.inputCid); } catch { return false; }
}

export class PrivatePayloadTransport {
  constructor(private readonly deps: { captures: CaptureStore; kubo: KuboClient; store: LocalStore; identity: ComputeIdentityService; dataRoot: string; maxInputBytes: number }) {}

  /**
   * Encrypts a verified, blur-all prepared dataset for one provider and pins the ciphertext. Raw capture packages,
   * including posed-frame packages, cannot leave this Node. `options.pinOwner` lets the caller choose the pin's owner
   * (it must be a `requester-input:` owner), so a caller that records the owner first can find and release the pin if the
   * process dies before it learns the CID.
   */
  async encryptCapture(captureId: string, providerNodeId: string, providerPublicKey: string, options: { pinOwner?: string } = {}): Promise<{ inputCid: string; inputBytes: number; inputHash: string; inputKeyEnvelope: ComputeKeyEnvelope; jobSpec: Record<string, unknown> }> {
    if (options.pinOwner !== undefined && !/^requester-input:[0-9a-f-]{36}$/i.test(options.pinOwner)) throw localError(400, 'requester_input_owner_invalid');
    let providerEncryptionKey: crypto.KeyObject;
    try {
      providerEncryptionKey = encryptionPublicKey(providerPublicKey);
    } catch { throw localError(400, 'compute_provider_key_invalid'); }
    const capture = this.deps.captures.get(captureId);
    assertCaptureNotPilot(capture);
    if (capture.kind !== 'prepared') throw localError(422, 'remote_compute_media_capture_unsupported');
    const filePaths = await walkFilePaths(capture.directory);
    if (!filePaths.includes('capture.json') || !filePaths.includes('dataset/prepared.json') ||
        !filePaths.includes('dataset/transforms.json') || !filePaths.some(file => /^dataset\/images\/(?:photo|video)_\d{5}\.jpg$/.test(file)) ||
        filePaths.some(file => !SAFE_PREPARED_FILE.test(file))) {
      throw localError(422, 'remote_compute_prepared_dataset_invalid');
    }
    let preparedRecord: unknown;
    try { preparedRecord = JSON.parse(await fs.readFile(path.join(capture.directory, 'dataset', 'prepared.json'), 'utf8')); }
    catch { throw localError(422, 'remote_compute_prepared_dataset_unverified'); }
    if (!cleanPreparedMaskRecord(preparedRecord, filePaths)) throw localError(422, 'remote_compute_prepared_dataset_unverified');
    const files = await Promise.all(filePaths.map(async relative => ({
      path: relative,
      bytes: await fs.readFile(path.join(capture.directory, relative)),
    })));
    const rawBytes = files.reduce((sum, item) => sum + item.bytes.byteLength, 0);
    if (rawBytes > this.deps.maxInputBytes) throw localError(413, 'remote_compute_input_too_large');
    const packed: PackedCapture = { schema: 'kubus.private-capture/1', capture: { ...capture, directory: undefined }, files: files.map((file) => ({ path: file.path, contentBase64: file.bytes.toString('base64') })) };
    const compressed = gzipSync(Buffer.from(JSON.stringify(packed)), { level: 9 });
    const dataKey = crypto.randomBytes(32);
    const payloadIv = crypto.randomBytes(12);
    const payloadCipher = crypto.createCipheriv('aes-256-gcm', dataKey, payloadIv);
    payloadCipher.setAAD(Buffer.from('kubus.private-capture/1'));
    const ciphertext = Buffer.concat([payloadCipher.update(compressed), payloadCipher.final()]);
    const header = { schema: 'kubus.encrypted-payload/1', algorithm: 'AES-256-GCM', compression: 'gzip', iv: payloadIv.toString('base64'), authTag: payloadCipher.getAuthTag().toString('base64'), plaintextHash: crypto.createHash('sha256').update(compressed).digest('hex') };
    const encrypted = Buffer.concat([Buffer.from('KUBUSENC1\n'), Buffer.from(JSON.stringify(header)), Buffer.from('\n'), ciphertext]);
    if (encrypted.byteLength > this.deps.maxInputBytes) throw localError(413, 'remote_compute_input_too_large');
    const added = await this.deps.kubo.addBytes(encrypted, `${captureId}.kubusenc`, { pin: false });
    if (!added.Hash) throw localError(502, 'encrypted_input_cid_missing');
    const pinOwner = options.pinOwner ?? `requester-input:${crypto.randomUUID()}`;
    await this.deps.store.update((state) => { (state.privateComputeCids ??= {})[added.Hash!] = { role: 'encrypted_input', createdAt: new Date().toISOString(), pinOwner, submissionState: 'prepared' }; });
    await new ManagedPins(this.deps.kubo, this.deps.store).acquire(added.Hash, pinOwner);
    const context = `${providerNodeId}:${added.Hash}`;
    const envelope = wrapComputeKey(dataKey, providerEncryptionKey, context);
    const inputHash = crypto.createHash('sha256').update(encrypted).digest('hex');
    return { inputCid: added.Hash, inputBytes: encrypted.byteLength, inputHash, inputKeyEnvelope: envelope, jobSpec: { captureSchema: 'kubus.capture/1', encryptedPayloadSchema: 'kubus.encrypted-payload/1', sourceBytes: rawBytes, fileCount: files.length } };
  }

  /**
   * Decrypts a job input into `outputDirectory`. `expected` is the provider's own node id and the job's input CID: the
   * key envelope's context must name exactly them (`<nodeId>:<cid>`), so an envelope wrapped for another provider or for
   * another input is refused before anything is unwrapped.
   */
  async decryptToDirectory(encrypted: Uint8Array, envelope: ComputeKeyEnvelope, outputDirectory: string, expectedHash: string, expected: { nodeId: string; inputCid: string }): Promise<void> {
    if (!contextNames(envelope?.context, expected)) throw localError(422, 'encrypted_payload_context_mismatch');
    const bytes = Buffer.from(encrypted);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== expectedHash) throw localError(422, 'encrypted_payload_hash_mismatch');
    const first = bytes.indexOf(10); const second = bytes.indexOf(10, first + 1);
    if (first < 0 || second < 0 || bytes.subarray(0, first).toString() !== 'KUBUSENC1') throw localError(422, 'encrypted_payload_invalid');
    const header = JSON.parse(bytes.subarray(first + 1, second).toString()) as { schema?: string; iv?: string; authTag?: string; plaintextHash?: string };
    if (header.schema !== 'kubus.encrypted-payload/1') throw localError(422, 'encrypted_payload_schema_invalid');
    const dataKey = unwrapComputeKey(envelope, await this.deps.identity.encryptionPrivateKey(), envelope.context);
    const decipher = crypto.createDecipheriv('aes-256-gcm', dataKey, Buffer.from(header.iv || '', 'base64'));
    decipher.setAAD(Buffer.from('kubus.private-capture/1')); decipher.setAuthTag(Buffer.from(header.authTag || '', 'base64'));
    const compressed = Buffer.concat([decipher.update(bytes.subarray(second + 1)), decipher.final()]);
    if (crypto.createHash('sha256').update(compressed).digest('hex') !== header.plaintextHash) throw localError(422, 'encrypted_payload_plaintext_hash_mismatch');
    const packed = JSON.parse(gunzipSync(compressed).toString()) as PackedCapture;
    if (packed.schema !== 'kubus.private-capture/1' || !Array.isArray(packed.files) || packed.files.length > 5000) throw localError(422, 'private_capture_package_invalid');
    await fs.mkdir(outputDirectory, { recursive: true, mode: 0o700 });
    let total = 0;
    try {
      for (const file of packed.files) {
        const relative = file.path.replaceAll('\\', '/').replace(/^\/+/, '');
        if (!relative || relative.includes('..') || path.isAbsolute(relative)) throw localError(422, 'private_capture_path_invalid');
        const content = Buffer.from(file.contentBase64, 'base64'); total += content.byteLength;
        if (total > this.deps.maxInputBytes) throw localError(413, 'private_capture_expansion_limit');
        const target = path.resolve(outputDirectory, relative);
        if (!target.startsWith(`${path.resolve(outputDirectory)}${path.sep}`)) throw localError(422, 'private_capture_path_invalid');
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); await fs.writeFile(target, content, { mode: 0o600 });
      }
    } catch (error) { await fs.rm(outputDirectory, { recursive: true, force: true }); throw error; }
  }
}
