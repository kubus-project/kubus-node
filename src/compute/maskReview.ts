import crypto from 'node:crypto';

/**
 * The pure half of the mask review on the requester Node: the manifest the worker writes for review, the uploads the
 * backend expects for it, and the digests both ends agree on. Nothing here touches the disk or the network; the bridge
 * reads files, uploads them and decides what to do with the answers.
 *
 * A region stays blurred or its entire view is excluded. No reveal is offered.
 *
 * - `thumb/<name>.jpg`: each image with all reported regions already blurred. It is the only image artifact in a review set.
 *   The artist receives region positions and counts from the manifest and can report a missed face.
 * - `artifactPolicy` and `artifacts` declare and enumerate that blurred-only set in the posted manifest.
 *   Any legacy folder, unknown entry, or backend request for `original` or
 *   `crop` is refused; the Node never sends those files.
 * - Stage B copies only the already blurred dataset images. The final dataset remains blurred before it can be offered to a provider.
 *
 * Only the final dataset goes to a provider. Stage B can only copy blurred dataset pixels, and the face gate refuses a dataset
 * that has a flagged image or no masking record.
 */

export const MASK_REVIEW_SET_SCHEMA = 'kubus.mask-review-set/1';
export const MASK_REVIEW_ARTIFACT_POLICY = 'blurred-only/1';
export const MASK_REVIEW_APPLY_SCHEMA = 'kubus.mask-review-apply/1';
/**
 * The backend's limits on a review set. It refuses a set over them with a 413 or a 422, and
 * would refuse the same set on every pass, so the Node measures a set against these numbers before it sends anything.
 */
export const MASK_REVIEW_MAX_IMAGES = 1200;
export const MASK_REVIEW_MAX_REGIONS_PER_IMAGE = 64;
export const MASK_REVIEW_MAX_IMAGE_BYTES = 1024 * 1024;
export const MASK_REVIEW_MAX_SET_BYTES = 300 * 1024 * 1024;
export const MASK_REVIEW_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_CHARS = 240;
const MAX_WORKER_VERSION_CHARS = 64;
const MAX_DIMENSION = 100000;
const MAX_SECONDS = 86400;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

const IMAGE_NAME = /^(photo|video)_[0-9]{5}$/;

export type MaskReviewUploadKind = 'thumb';

/** Both masked and flagged regions are filled. Flagged regions also require an artist decision. */
export interface ReviewRegion {
  index: number;
  kind: 'masked' | 'flagged';
  box: [number, number, number, number];
}

export interface ReviewManifestImage {
  name: string;
  input: string;
  kind: string;
  width: number;
  height: number;
  seconds?: number;
  regions: ReviewRegion[];
}

export interface ReviewManifest {
  schema: typeof MASK_REVIEW_SET_SCHEMA;
  artifactPolicy: typeof MASK_REVIEW_ARTIFACT_POLICY;
  artifacts: Array<{ kind: 'thumb'; name: string; relative: string }>;
  /** The worker's version string; no consumer checks it beyond it being present. */
  workerVersion: string;
  /** Stage A's pose groups. Kept on the Node for stage B; the backend drops them before storing. */
  groups?: unknown;
  images: ReviewManifestImage[];
}

/** One file the backend expects for a manifest: its kind, the name the backend knows it by, and where it sits in the review set. */
export interface ReviewUpload {
  kind: MaskReviewUploadKind;
  name: string;
  /** Relative to the review directory, for example `thumb/photo_00000.jpg`. */
  relative: string;
}

/**
 * Throws `mask_review_manifest_invalid` for a malformed manifest, `mask_review_too_large` for the backend's image or region
 * limits, or a typed artifact refusal for anything that could name a path outside the blurred-only set. A worker set that fails
 * here is one the Node will not send.
 */
const fail = (code = 'mask_review_manifest_invalid'): never => { throw Object.assign(new Error(code), { code }); };
export function validateReviewManifest(raw: unknown): ReviewManifest {

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  const manifest = raw as Partial<ReviewManifest>;
  if (manifest.schema !== MASK_REVIEW_SET_SCHEMA || !Array.isArray(manifest.images)) fail();
  if (manifest.artifactPolicy !== MASK_REVIEW_ARTIFACT_POLICY || !Array.isArray(manifest.artifacts)) fail('mask_review_legacy_unblurred_files');
  if (typeof manifest.workerVersion !== 'string' || manifest.workerVersion.length < 1 || manifest.workerVersion.length > MAX_WORKER_VERSION_CHARS) fail();
  const images = manifest.images as ReviewManifestImage[];
  if (images.length < 1) fail();
  if (images.length > MASK_REVIEW_MAX_IMAGES) fail('mask_review_too_large');
  const seen = new Set<string>();
  for (const image of images) {
    if (!image || typeof image !== 'object' || typeof image.name !== 'string' || !IMAGE_NAME.test(image.name) || seen.has(image.name)) fail();
    seen.add(image.name);
    // A frame is a clip's frame: it is named `video_` and carries its time in the clip. A photo is named `photo_` and has no time.
    if (image.kind === 'frame') {
      if (!image.name.startsWith('video_') || typeof image.seconds !== 'number' || !Number.isFinite(image.seconds) || image.seconds < 0 || image.seconds > MAX_SECONDS) fail();
    } else if (image.kind === 'photo') {
      if (!image.name.startsWith('photo_') || (image.seconds !== undefined && image.seconds !== null)) fail();
    } else {
      fail();
    }
    if (typeof image.input !== 'string' || image.input.length < 1 || image.input.length > MAX_INPUT_CHARS || CONTROL_CHARACTER.test(image.input)) fail();
    if (!isDimension(image.width) || !isDimension(image.height)) fail();
    if (!Array.isArray(image.regions)) fail();
    if (image.regions.length > MASK_REVIEW_MAX_REGIONS_PER_IMAGE) fail('mask_review_too_large');
    image.regions.forEach((region, position) => {
      if (!region || typeof region !== 'object' || region.index !== position) fail();
      if (region.kind !== 'masked' && region.kind !== 'flagged') fail();
      const box = region.box;
      if (!Array.isArray(box) || box.length !== 4 || !box.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) fail();
      if (!(box[0] < box[2]) || !(box[1] < box[3])) fail();
    });
  }
  const artifacts = manifest.artifacts as unknown[];
  if (artifacts.length !== images.length) fail('mask_review_file_unknown');
  artifacts.forEach((artifact, index) => {
    const image = images[index]!;
    const entry = artifact && typeof artifact === 'object' ? artifact as Record<string, unknown> : undefined;
    if (!entry || entry.kind !== 'thumb' || entry.name !== image.name || entry.relative !== `thumb/${image.name}.jpg`) {
      fail(entry && (entry.kind === 'original' || entry.kind === 'crop' || entry.kind === 'thumb-original') ? 'mask_review_legacy_unblurred_files' : 'mask_review_file_unknown');
    }
  });
  return manifest as ReviewManifest;
}

function isDimension(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_DIMENSION;
}

/**
 * True when a parsed manifest has an image with more regions than the backend takes (64). That is a set too large. The worker refuses such a set first, with `mask_review_too_many_regions`, and the reviewed route names that code the
 * same way. This check is told apart from the other reasons a manifest is invalid so the artist is given the right cause.
 */
export function manifestHasTooManyRegions(raw: unknown): boolean {
  const images = raw && typeof raw === 'object' ? (raw as { images?: unknown }).images : undefined;
  return Array.isArray(images) && images.some(image => {
    const regions = image && typeof image === 'object' ? (image as { regions?: unknown }).regions : undefined;
    return Array.isArray(regions) && regions.length > MASK_REVIEW_MAX_REGIONS_PER_IMAGE;
  });
}

/** True when a parsed manifest lists more images than the backend takes. */
export function manifestHasTooManyImages(raw: unknown): boolean {
  const images = raw && typeof raw === 'object' ? (raw as { images?: unknown }).images : undefined;
  return Array.isArray(images) && images.length > MASK_REVIEW_MAX_IMAGES;
}

/**
 * The only image file the blurred-only review permits: one thumbnail for each image, in manifest order.
 */
export function expectedReviewUploads(manifest: ReviewManifest): ReviewUpload[] {
  return manifest.artifacts.map(artifact => ({ ...artifact }));
}

/** Both the wire-size check and the POST use the complete, validated covered-only set. */
export function backendReviewManifest(manifest: ReviewManifest): ReviewManifest {
  const { schema, workerVersion, artifactPolicy, artifacts, images } = validateReviewManifest(manifest);
  const id = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}';
  const photo = new RegExp(`^photos/${id}[.](jpg|png)$`);
  const frame = new RegExp(`^videos/${id}[.](mp4|mov)$`);
  return {
    schema, workerVersion, artifactPolicy,
    artifacts: artifacts.map(({ kind, name, relative }) => ({ kind, name, relative })),
    images: images.map(({ name, input, kind, width, height, seconds, regions }) => {
      if (!(kind === 'frame' ? frame : photo).test(input)) fail();
      return { name, input, kind, width, height, ...(kind === 'frame' ? { seconds } : {}),
        regions: regions.map(({ index, kind, box }) => ({ index, kind, box })) };
    }),
  };
}

/** Validate both the manifest's own artifact list and every entry found on disk. */
export function reviewFileRefusal(files: string[], manifest: ReviewManifest): 'mask_review_legacy_unblurred_files' | 'mask_review_file_unknown' | 'mask_review_file_missing' | null {
  const normalized = files.map(file => file.replaceAll('\\', '/'));
  if (normalized.some(file => /^(?:original|crop|thumb-original)(?:\/|$)/.test(file))) return 'mask_review_legacy_unblurred_files';
  const expected = new Set(['review.json', ...manifest.artifacts.map(artifact => artifact.relative)]);
  if (normalized.some(file => !expected.has(file) || (file !== 'review.json' && !/^thumb\/(?:photo|video)_\d{5}\.jpg$/.test(file)))) {
    return 'mask_review_file_unknown';
  }
  if (normalized.length !== expected.size || expected.size !== new Set(normalized).size) return 'mask_review_file_missing';
  return null;
}

/** The first limit a review set would break, or null: the manifest request body, then any one file, then the whole set. */
export function reviewSizeRefusal(manifestBodyBytes: number, fileBytes: number[]): 'manifest' | 'image' | 'set' | null {
  if (manifestBodyBytes > MASK_REVIEW_MAX_MANIFEST_BYTES) return 'manifest';
  if (fileBytes.some(bytes => bytes > MASK_REVIEW_MAX_IMAGE_BYTES)) return 'image';
  if (fileBytes.reduce((sum, bytes) => sum + bytes, 0) > MASK_REVIEW_MAX_SET_BYTES) return 'set';
  return null;
}

/**
 * Canonical JSON as the backend hashes it: object keys sorted at every level, no whitespace. Arrays keep their order.
 * Numbers and strings use JSON's own encoding, so a value that round-trips through JSON hashes the same on both ends.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>).sort()
    .filter(key => (value as Record<string, unknown>)[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

/** SHA-256 (lower-case hex) over the canonical JSON of a value. */
export function canonicalSha256(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * The `apply.json` the worker reads for stage B, built from the decisions the backend returned. The decisions are hashed
 * as received (the reduced form: `exclude`, and `mask` or `show` per region, never a reason or a note), and the worker
 * checks the same digest against its own record.
 */
export function applyDocument(decisionsSha256: string, images: Record<string, unknown>): Record<string, unknown> {
  return { schema: MASK_REVIEW_APPLY_SCHEMA, decisionsSha256, images };
}
