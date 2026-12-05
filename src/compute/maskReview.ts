import crypto from 'node:crypto';

/**
 * The pure half of the mask review on the requester Node: the manifest the worker writes for review, the uploads the
 * backend expects for it, and the digests both ends agree on. Nothing here touches the disk or the network; the bridge
 * reads files, uploads them and decides what to do with the answers.
 *
 * The review is the owner's rule that a face stays blurred unless the person whose face it is has given permission (or
 * the mark sits on the artwork). What leaves this Node for the review, and what never does:
 *
 * - `thumb/<name>.jpg`: every image with every region blurred, flagged ones included (the artist's "Blurred" view). It leaves the Node.
 * - `thumb-original/<name>.jpg`: an UNMASKED copy, reduced to 320 px on the long side at quality 70, of each image with at least one
 *   region, so the artist can see what a mask covers. It leaves the Node, to the backend, which refuses a larger one, and a body over
 *   96 KiB. The worker holds its body to that limit by encoding again at quality 60, 50 and then 40, and fails stage A rather than
 *   send a picture over it (docs/DISTRIBUTED_COMPUTE.md, step 6). Among the review uploads it is the only unmasked picture of a whole
 *   image. The final dataset is the other whole-image path: it goes to a provider only after the artist's decisions, and its images
 *   are unmasked everywhere except the faces still blurred.
 * - `crop/<name>.<index>.jpg`: an UNMASKED crop of one region plus a margin, 256 px on the long side at most at quality 80, and a body
 *   of 64 KiB at most (the same step-down as thumb-original). It leaves the Node.
 * - `original/<name>.jpg`: the UNMASKED copy of every image at the dataset's pixel size, which stage B rebuilds masked images from.
 *   It is never uploaded and never leaves this Node.
 *
 * Only the final dataset goes to a provider. Stage B writes an unmasked pixel there only where the artist's decision shows
 * it, and the face gate refuses a dataset that has a flagged image or no masking record.
 */

export const MASK_REVIEW_SET_SCHEMA = 'kubus.mask-review-set/1';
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

export type MaskReviewUploadKind = 'thumb' | 'original' | 'crop';

/** One region the masker filled (`masked`) or flagged without filling (`flagged`), as fractions of the upright image. */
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
  /** The worker's version string (`kubus-spatial-worker/15`); no consumer checks it beyond it being present. */
  workerVersion: string;
  /** Stage A's pose groups. Kept on the Node for stage B; the backend drops them before storing. */
  groups?: unknown;
  images: ReviewManifestImage[];
}

/** One file the backend expects for a manifest: its kind, the name the backend knows it by, and where it sits in the review set. */
export interface ReviewUpload {
  kind: MaskReviewUploadKind;
  name: string;
  /** Relative to the review directory, for example `thumb/photo_00000.jpg` or `crop/photo_00003.0.jpg`. */
  relative: string;
}

/**
 * Throws `mask_review_manifest_invalid` for anything the backend would refuse (its checks are the limits above and the backend's
 * manifest normaliser) or that could name a path outside the set. A worker set that fails here is one the Node will not send.
 */
export function validateReviewManifest(raw: unknown): ReviewManifest {
  const fail = (): never => { throw Object.assign(new Error('mask_review_manifest_invalid'), { code: 'mask_review_manifest_invalid' }); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  const manifest = raw as Partial<ReviewManifest>;
  if (manifest.schema !== MASK_REVIEW_SET_SCHEMA || !Array.isArray(manifest.images)) fail();
  if (typeof manifest.workerVersion !== 'string' || manifest.workerVersion.length < 1 || manifest.workerVersion.length > MAX_WORKER_VERSION_CHARS) fail();
  const images = manifest.images as ReviewManifestImage[];
  if (images.length < 1 || images.length > MASK_REVIEW_MAX_IMAGES) fail();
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
    if (!Array.isArray(image.regions) || image.regions.length > MASK_REVIEW_MAX_REGIONS_PER_IMAGE) fail();
    image.regions.forEach((region, position) => {
      if (!region || typeof region !== 'object' || region.index !== position) fail();
      if (region.kind !== 'masked' && region.kind !== 'flagged') fail();
      const box = region.box;
      if (!Array.isArray(box) || box.length !== 4 || !box.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) fail();
      if (!(box[0] < box[2]) || !(box[1] < box[3])) fail();
    });
  }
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
 * Every file the backend expects for a manifest: a thumbnail for each image, the unmasked original of each image with
 * at least one region, and a crop for each region. Order is the manifest's, so a listing is stable.
 */
export function expectedReviewUploads(manifest: ReviewManifest): ReviewUpload[] {
  const uploads: ReviewUpload[] = [];
  for (const image of manifest.images) {
    uploads.push({ kind: 'thumb', name: image.name, relative: `thumb/${image.name}.jpg` });
    if (image.regions.length > 0) uploads.push({ kind: 'original', name: image.name, relative: `thumb-original/${image.name}.jpg` });
    for (const region of image.regions) {
      const name = `${image.name}.${region.index}`;
      uploads.push({ kind: 'crop', name, relative: `crop/${name}.jpg` });
    }
  }
  return uploads;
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
