import crypto from 'node:crypto';

/**
 * The pure half of the mask review on the requester Node: the manifest the worker writes for review, the uploads the
 * backend expects for it, and the digests both ends agree on. Nothing here touches the disk or the network; the bridge
 * reads files, uploads them and decides what to do with the answers.
 *
 * The review is the owner's rule that a face stays blurred unless the person whose face it is has given permission (or
 * the mark sits on the artwork). Only the worker's masked copies and the crops of the marked regions go to the backend;
 * the unmasked originals stay on this Node until the artist has decided and the decisions are applied here.
 */

export const MASK_REVIEW_SET_SCHEMA = 'kubus.mask-review-set/1';
export const MASK_REVIEW_APPLY_SCHEMA = 'kubus.mask-review-apply/1';
/** The backend caps a manifest at this many images and this many regions per image (section 3.1 of the 0.8.9 contract). */
export const MASK_REVIEW_MAX_REGIONS_PER_IMAGE = 64;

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
  /** The worker's version string (`kubus-spatial-worker/14`); no consumer checks it beyond it being present. */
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

/** Throws `mask_review_manifest_invalid` for anything the backend would refuse or that could name a path outside the set. */
export function validateReviewManifest(raw: unknown): ReviewManifest {
  const fail = (): never => { throw Object.assign(new Error('mask_review_manifest_invalid'), { code: 'mask_review_manifest_invalid' }); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  const manifest = raw as Partial<ReviewManifest>;
  if (manifest.schema !== MASK_REVIEW_SET_SCHEMA || !Array.isArray(manifest.images)) fail();
  const seen = new Set<string>();
  for (const image of manifest.images as ReviewManifestImage[]) {
    if (!image || typeof image !== 'object' || typeof image.name !== 'string' || !IMAGE_NAME.test(image.name) || seen.has(image.name)) fail();
    seen.add(image.name);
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

/**
 * True when a parsed manifest has an image with more regions than the backend takes: the worker's own limit (contract 1.1,
 * `mask_review_too_many_regions`), told apart from the other reasons a manifest is invalid so the artist is given the right cause.
 */
export function manifestHasTooManyRegions(raw: unknown): boolean {
  const images = raw && typeof raw === 'object' ? (raw as { images?: unknown }).images : undefined;
  return Array.isArray(images) && images.some(image => {
    const regions = image && typeof image === 'object' ? (image as { regions?: unknown }).regions : undefined;
    return Array.isArray(regions) && regions.length > MASK_REVIEW_MAX_REGIONS_PER_IMAGE;
  });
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
