import { createHash } from 'node:crypto';

/** Versioned, local capture record for per-face keep decisions. Q9 gates all production use. */
export const FACE_KEEP_SCHEMA = 'kubus.face-keep/1';
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_DECISIONS = 10000;

export type FaceBox = [number, number, number, number];

export interface FaceKeepDecision {
  decisionId: string;
  imageSha256: string;
  width: number;
  height: number;
  regionId: string;
  box: FaceBox;
  action: 'keep' | 'blur';
  actorRef: string;
  decidedAt: string;
  evidenceRef: string;
}

export interface FaceKeepRecord {
  schema: typeof FACE_KEEP_SCHEMA;
  defaultAction: 'blur';
  enabled: boolean;
  /** Append-only events. Repeated decisions for one region fail closed. */
  decisions: FaceKeepDecision[];
}

export interface FaceKeepTarget {
  imageSha256: string;
  width: number;
  height: number;
  regions: Array<{ regionId: string; box: FaceBox }>;
}

export function newFaceKeepRecord(): FaceKeepRecord {
  return { schema: FACE_KEEP_SCHEMA, defaultAction: 'blur', enabled: false, decisions: [] };
}

/** Stable identity binds a decision to the exact source image, dimensions, and detected box. */
export function faceRegionId(imageSha256: string, width: number, height: number, box: FaceBox): string {
  return createHash('sha256')
    .update(`${imageSha256}:${width}x${height}:${JSON.stringify(box)}`)
    .digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBox(value: unknown): value is FaceBox {
  return Array.isArray(value) && value.length === 4 && value.every((part) => Number.isSafeInteger(part) && part >= 0)
    && value[0]! < value[2]! && value[1]! < value[3]!;
}

function validDecision(value: unknown): value is FaceKeepDecision {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'action,actorRef,box,decidedAt,decisionId,evidenceRef,height,imageSha256,regionId,width') return false;
  if (typeof value.decisionId !== 'string' || !UUID.test(value.decisionId)) return false;
  if (typeof value.imageSha256 !== 'string' || !SHA256.test(value.imageSha256)) return false;
  if (!Number.isSafeInteger(value.width) || Number(value.width) <= 0 || !Number.isSafeInteger(value.height) || Number(value.height) <= 0) return false;
  if (typeof value.regionId !== 'string' || !SHA256.test(value.regionId) || !isBox(value.box)) return false;
  if (value.box[2] > Number(value.width) || value.box[3] > Number(value.height)) return false;
  if (value.regionId !== faceRegionId(value.imageSha256, Number(value.width), Number(value.height), value.box)) return false;
  if (value.action !== 'keep' && value.action !== 'blur') return false;
  if (typeof value.actorRef !== 'string' || !UUID.test(value.actorRef)) return false;
  if (typeof value.decidedAt !== 'string' || Number.isNaN(Date.parse(value.decidedAt)) || new Date(value.decidedAt).toISOString() !== value.decidedAt) return false;
  if (typeof value.evidenceRef !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.evidenceRef)) return false;
  return true;
}

function validRecord(value: unknown): value is FaceKeepRecord {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'decisions,defaultAction,enabled,schema') return false;
  if (value.schema !== FACE_KEEP_SCHEMA || value.defaultAction !== 'blur' || typeof value.enabled !== 'boolean') return false;
  if (!Array.isArray(value.decisions) || value.decisions.length > MAX_DECISIONS || !value.decisions.every(validDecision)) return false;
  const ids = new Set<string>();
  for (const decision of value.decisions) {
    if (ids.has(decision.decisionId)) return false;
    ids.add(decision.decisionId);
  }
  return true;
}

function overlaps(a: FaceBox, b: FaceBox): boolean {
  return Math.max(a[0], b[0]) < Math.min(a[2], b[2]) && Math.max(a[1], b[1]) < Math.min(a[3], b[3]);
}

/**
 * Resolve only fully evidenced, exact-region keep events. Production callers omit `allowKeeps`, so every
 * region remains blurred until Q9 is answered. Any invalid, stale, duplicate, or overlapping event disables
 * all keeps in the record rather than allowing a partial interpretation.
 */
export function keptFaceRegions(raw: unknown, targets: FaceKeepTarget[], options: { allowKeeps?: boolean; now?: number } = {}): Set<string> {
  if (options.allowKeeps !== true || !validRecord(raw) || !raw.enabled) return new Set();
  const now = options.now ?? Date.now();
  const resolved = new Map<string, FaceKeepDecision>();
  for (const decision of raw.decisions) {
    if (Date.parse(decision.decidedAt) > now) return new Set();
    const target = targets.find((item) => item.imageSha256 === decision.imageSha256 && item.width === decision.width && item.height === decision.height);
    const region = target?.regions.find((item) => item.regionId === decision.regionId);
    if (!target || !region || JSON.stringify(region.box) !== JSON.stringify(decision.box)) return new Set();
    const key = `${decision.imageSha256}:${decision.regionId}`;
    if (resolved.has(key)) return new Set();
    resolved.set(key, decision);
  }
  for (const decision of resolved.values()) {
    if (decision.action !== 'keep') continue;
    const target = targets.find((item) => item.imageSha256 === decision.imageSha256)!;
    if (target.regions.some((other) => other.regionId !== decision.regionId && overlaps(other.box, decision.box))) return new Set();
  }
  return new Set([...resolved].filter(([, decision]) => decision.action === 'keep').map(([key]) => key));
}

/** Append an event by returning a new record; the input record and its existing audit entries are never mutated. */
export function appendFaceKeepDecision(record: FaceKeepRecord, decision: FaceKeepDecision): FaceKeepRecord {
  if (!validRecord(record) || !validDecision(decision) || record.decisions.some((item) => item.decisionId === decision.decisionId)) {
    throw new TypeError('face_keep_decision_invalid');
  }
  const next = { ...record, decisions: [...record.decisions, structuredClone(decision)] };
  if (!validRecord(next)) throw new TypeError('face_keep_decision_invalid');
  return next;
}

/** Old and unknown record versions resolve to the safe default without an error or an unblur. */
export function faceKeepForRead(raw: unknown): FaceKeepRecord {
  return validRecord(raw) ? structuredClone(raw) : newFaceKeepRecord();
}
