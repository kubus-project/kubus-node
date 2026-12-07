import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Every production capture is blurred by the spatial worker before reconstruction.
 * Photos, video frames, and posed frames all follow that rule. A supplied legacy
 * `kubus-face-masking.json` report is validated as metadata only; it never skips
 * worker masking. Legacy `premasked` and `none` values remain readable in old
 * records, but reprocessing always requests worker blur. Originals remain in
 * the private capture store. The face-keep record defaults to blur and cannot
 * be enabled until the owner decides who may authorize keeping a face.
 */

/** Includes legacy stored values; current processing always requests worker blur. */
export type PhotoMasking = 'premasked' | 'worker' | 'none';
/** Includes the legacy stored value; current processing always requests worker blur. */
export type VideoMasking = 'worker' | 'none';

export const FACE_MASKING_REPORT_NAME = 'kubus-face-masking.json';
export const FACE_MASKING_REPORT_SCHEMA = 'kubus.face-masking/1';
/** SHA-256 of the pinned YuNet weights (`spatial-worker/face_mask.py` `MODEL_SHA256`). */
export const PINNED_WEIGHTS_SHA256 = '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4';
const REPORT_MAX_BYTES = 256 * 1024;
const MAX_REGIONS_PER_IMAGE = 2000;

export interface FaceMaskingSummary {
  detector: string;
  model: string;
  weightsSha256: string;
  /** Does the report name the pinned weights? A report is the operator's statement; the Node cannot re-run it. */
  weightsPinned: boolean;
  /** Legacy report attestation; current import still sends every image through worker masking. */
  attestation: 'operator_report';
  scoreThreshold?: number;
  licence?: string;
  opencv?: string;
  images: number;
  regions: number;
  imagesWithRegions: number;
  /** Regions per image in the capture's own photo order (`photos/00001.jpg` first). */
  regionsPerImage: number[];
  manualAdded: number;
  manualExcluded: number;
  /**
    * Legacy report counts. Current blur-all processing fills flagged detections too; the managed review set carries
    * the blurred regions and counts used to report a missed face.
   */
  needsLook: NeedsLook;
}

/** Which image a flag is on, and what: `image` is the 1-based number in the part's own order (`photos/00001.jpg` is 1). */
export interface NeedsLookItem {
  image: number;
  weakExcluded?: number;
  largeBelowCertain?: number;
  /** The worker's path of the masked copy, relative to the job's output directory (worker-masked parts only). */
  file?: string;
  /** Where in the footage a video frame is. */
  seconds?: number;
}
export interface NeedsLook { images: number; weakExcluded: number; largeBelowCertain: number; items?: NeedsLookItem[]; itemsTruncated?: boolean }
export const NEEDS_LOOK_LIST_LIMIT = 1000;

export interface CaptureFaceMasking {
  photos?: PhotoMasking;
  video?: VideoMasking;
  /** Legacy report summary, if one is read from older capture metadata. It never skips current worker masking. */
  report?: FaceMaskingSummary;
  /** Legacy field read from old records. It never disables current worker masking. */
  optedOut?: boolean;
}

export class FaceMaskingReportError extends Error {
  constructor(readonly code: 'face_masking_report_invalid' | 'face_masking_report_mismatch' | 'face_masking_report_unpinned', message: string) {
    super(message);
    this.name = 'FaceMaskingReportError';
  }
}

export interface MaskingChoice {
  /** Legacy CLI options. They are accepted for compatibility and ignored by current processing. */
  maskFaces?: boolean;
  artworkId?: string;
}

/** Compatibility helper: legacy opt-outs no longer disable masking. */
export function choseNoMasking(choice: MaskingChoice): boolean {
  // The legacy whole-capture opt-out is ignored while the consent policy is unresolved.
  void choice;
  return false;
}

/**
 * Compatibility check for old callers. Effective masking is always `worker`, so current captures return no
 * unmasked parts here.
 */
export function unmaskedForJobArtwork(
  capture: { artworkId?: string; kind?: string; faceMasking?: CaptureFaceMasking },
  mode: string,
  jobArtworkId: string | undefined,
): Array<'photos' | 'video'> {
  if (!jobArtworkId || capture.artworkId) return [];
  const masking = effectiveMasking(capture);
  // Old opt-out markers are ignored; effectiveMasking always resolves to worker.
  const out: Array<'photos' | 'video'> = [];
  if (mode !== 'video' && masking.photos === 'none') out.push('photos');
  if ((mode === 'video' || mode === 'mixed') && masking.video === 'none') out.push('video');
  return out;
}

/** Whether the worker must blur this capture. The unresolved consent gate keeps this true for every input. */
export function resolveMasking(choice: MaskingChoice): boolean {
  // Fail closed for private captures, old clients, and explicit legacy opt-outs alike.
  void choice;
  return true;
}

/** The masking a stored capture needs, including records from versions that predate the keep schema. */
export function effectiveMasking(capture: { artworkId?: string; kind?: string; faceMasking?: CaptureFaceMasking }): CaptureFaceMasking {
  // Legacy records may contain `none`, be missing this field, or name an
  // unsupported version. Reprocessing any of them still requests worker blur.
  void capture;
  return { photos: 'worker', video: 'worker' };
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads `<directory>/kubus-face-masking.json` when it exists and checks it against
 * the photos about to be imported (`photoHashes`: SHA-256 of each file). Returns
 * undefined when there is no report; throws when there is one that does not fit or that names other than the pinned weights.
 */
export async function readPremaskedReport(directory: string, photoHashes: string[]): Promise<FaceMaskingSummary | undefined> {
  const file = path.join(directory, FACE_MASKING_REPORT_NAME);
  let raw: Buffer;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new FaceMaskingReportError('face_masking_report_invalid', 'The face-masking report is not a regular file');
    if (stat.size > REPORT_MAX_BYTES) throw new FaceMaskingReportError('face_masking_report_invalid', 'The face-masking report is too large');
    raw = await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let report: unknown;
  try { report = JSON.parse(raw.toString('utf8')); } catch { throw new FaceMaskingReportError('face_masking_report_invalid', 'The face-masking report is not valid JSON'); }
  const summary = summariseReport(report, photoHashes);
  // A report is the operator's statement; one that names any other detector weights than the pinned ones describes
  // a run this Node cannot vouch for at all, so it is refused rather than recorded as masked.
  if (!summary.weightsPinned) {
    throw new FaceMaskingReportError('face_masking_report_unpinned', 'The face-masking report names detector weights other than the pinned ones; mask the photos again with face_mask.py from the worker image, or import without a report and let the worker mask them');
  }
  return summary;
}

export function summariseReport(report: unknown, photoHashes: string[]): FaceMaskingSummary {
  if (!isRecord(report) || report.schema !== FACE_MASKING_REPORT_SCHEMA) throw new FaceMaskingReportError('face_masking_report_invalid', 'The face-masking report has an unknown schema');
  const detector = report.detector;
  if (!isRecord(detector) || typeof detector.name !== 'string' || typeof detector.model !== 'string' || typeof detector.weightsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(detector.weightsSha256)) {
    throw new FaceMaskingReportError('face_masking_report_invalid', 'The face-masking report names no detector with a pinned weights checksum');
  }
  if (!Array.isArray(report.images)) throw new FaceMaskingReportError('face_masking_report_invalid', 'The face-masking report lists no images');
  // Each imported file must be one the report lists, once per occurrence (identical files may repeat).
  type Entry = { regions: number; manualAdded: number; manualExcluded: number; weakExcluded: number; largeBelowCertain: number };
  const pool = new Map<string, Entry[]>();
  for (const item of report.images) {
    if (!isRecord(item) || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) {
      throw new FaceMaskingReportError('face_masking_report_invalid', 'A face-masking report entry has no SHA-256');
    }
    const regions = item.regions;
    if (typeof regions !== 'number' || !Number.isInteger(regions) || regions < 0 || regions > MAX_REGIONS_PER_IMAGE) {
      throw new FaceMaskingReportError('face_masking_report_invalid', 'A face-masking report entry has an invalid region count');
    }
    const count = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_REGIONS_PER_IMAGE ? value : 0);
    const list = pool.get(item.sha256) ?? [];
    const look = isRecord(item.needsLook) ? item.needsLook : {};
    list.push({ regions, manualAdded: count(item.manualAdded), manualExcluded: count(item.manualExcluded), weakExcluded: count(look.weakExcluded), largeBelowCertain: count(look.largeBelowCertain) });
    pool.set(item.sha256, list);
  }
  if (report.images.length !== photoHashes.length) {
    throw new FaceMaskingReportError('face_masking_report_mismatch', `The face-masking report covers ${report.images.length} images; the directory holds ${photoHashes.length} photos`);
  }
  const regionsPerImage: number[] = [];
  let manualAdded = 0;
  let manualExcluded = 0;
  const needsLook: NeedsLook = { images: 0, weakExcluded: 0, largeBelowCertain: 0 };
  const items: NeedsLookItem[] = [];
  for (const [position, hash] of photoHashes.entries()) {
    const entry = pool.get(hash)?.shift();
    if (!entry) throw new FaceMaskingReportError('face_masking_report_mismatch', 'A photo is not covered by the face-masking report (it was changed after masking, or never masked)');
    regionsPerImage.push(entry.regions);
    manualAdded += entry.manualAdded;
    manualExcluded += entry.manualExcluded;
    needsLook.weakExcluded += entry.weakExcluded;
    needsLook.largeBelowCertain += entry.largeBelowCertain;
    if (entry.weakExcluded || entry.largeBelowCertain) {
      needsLook.images += 1;
      items.push({ image: position + 1, ...(entry.weakExcluded ? { weakExcluded: entry.weakExcluded } : {}), ...(entry.largeBelowCertain ? { largeBelowCertain: entry.largeBelowCertain } : {}) });
    }
  }
  needsLook.items = items.slice(0, NEEDS_LOOK_LIST_LIMIT);
  if (items.length > NEEDS_LOOK_LIST_LIMIT) needsLook.itemsTruncated = true;
  const clip = (value: unknown, limit = 120) => (typeof value === 'string' ? value.slice(0, limit) : undefined);
  const threshold = typeof detector.scoreThreshold === 'number' && Number.isFinite(detector.scoreThreshold) ? detector.scoreThreshold : undefined;
  return {
    detector: clip(detector.name)!,
    model: clip(detector.model)!,
    weightsSha256: detector.weightsSha256,
    weightsPinned: detector.weightsSha256 === PINNED_WEIGHTS_SHA256,
    attestation: 'operator_report',
    ...(threshold !== undefined ? { scoreThreshold: threshold } : {}),
    ...(clip(detector.licence, 40) ? { licence: clip(detector.licence, 40)! } : {}),
    ...(clip(detector.opencv, 40) ? { opencv: clip(detector.opencv, 40)! } : {}),
    images: regionsPerImage.length,
    regions: regionsPerImage.reduce((sum, value) => sum + value, 0),
    imagesWithRegions: regionsPerImage.filter((value) => value > 0).length,
    regionsPerImage,
    manualAdded,
    manualExcluded,
    needsLook,
  };
}

export async function sha256OfFile(file: string): Promise<string> {
  return sha256(await fs.readFile(file));
}

/** Compact, public-safe summary for `processing.faceMasking` (no per-image counts). */
export function publicMaskingSummary(masking: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!masking || masking.ran !== true) {
    if (!masking) return undefined;
    return { ran: false, ...(typeof masking.reason === 'string' ? { reason: masking.reason.slice(0, 60) } : {}) };
  }
  const pick = (part: unknown) => {
    if (!isRecord(part)) return undefined;
    const out: Record<string, unknown> = {};
    for (const key of ['source', 'attestation', 'detector', 'model', 'weightsSha256', 'weightsPinned', 'scoreThreshold', 'images', 'regions', 'imagesWithRegions']) {
      if (part[key] !== undefined) out[key] = part[key];
    }
    return out;
  };
  const out: Record<string, unknown> = { ran: true };
  const photos = pick(masking.photos);
  const video = pick(masking.video);
  if (photos) out.photos = photos;
  if (video) out.video = video;
  return out;
}
