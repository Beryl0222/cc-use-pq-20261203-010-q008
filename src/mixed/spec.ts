
import { guard, integer, object, tag, type Priority, type Raster, type Rect } from '../raster.js';
import { layout, transform } from '../transform/lifting.js';
import { fillValues } from '../raster.js';

export type Direction = 'uniform' | 'horizontal' | 'vertical' | 'diagonal' | 'standard' | 'auto';
export type ResolvedDirection = Exclude<Direction, 'auto'>;

export const DIRECTIONS: readonly ResolvedDirection[] = ['uniform', 'horizontal', 'vertical', 'diagonal', 'standard'];

export interface ZoneInput {
  id: string;
  x: number; y: number; width: number; height: number;
  direction?: Direction;
  levels?: number;
  block?: number;
}

export interface ProtectConstraint {
  region?: string;
  rect?: Rect;
  minLevels?: number;
  maxBlock?: number;
  source: 'region' | 'rect';
}

export interface MixInput {
  base: { levels: number; block: number };
  zones: ZoneInput[];
  protect?: ProtectConstraint[];
}

export interface Evidence {
  observed: number;
  mean: number;
  rms: number;
  gradientX: number;
  gradientY: number;
  gradientDiagDown: number;
  gradientDiagUp: number;
  orientation: ResolvedDirection;
  confidence: number;
  recommendedLevels: number;
  recommendedBlock: number;
  scaleEnergy: number[];
}

/** Compact evidence saved inside the archive header for later review. */
export interface EvidenceRecord {
  observed: number;
  orientation: ResolvedDirection;
  confidence: number;
  rms: number;
  recommendedLevels: number;
  recommendedBlock: number;
  scaleEnergy: number[];
}

export function evidenceRecord(evidence: Evidence): EvidenceRecord {
  return {
    observed: evidence.observed,
    orientation: evidence.orientation,
    confidence: Number(evidence.confidence.toFixed(3)),
    rms: Number(evidence.rms.toFixed(2)),
    recommendedLevels: evidence.recommendedLevels,
    recommendedBlock: evidence.recommendedBlock,
    scaleEnergy: evidence.scaleEnergy.map(value => Number(value.toFixed(3))),
  };
}

export interface SettingSource {
  direction: 'evidence' | 'operator';
  levels: 'evidence' | 'operator';
  block: 'evidence' | 'operator';
}

export interface MixZone extends Rect {
  id: string;
  direction: ResolvedDirection;
  requestedDirection: Direction;
  levels: number;
  block: number;
  evidence: EvidenceRecord;
  source: SettingSource;
}

export interface MixDescriptor {
  schema: 1;
  base: { levels: number; block: number };
  zones: MixZone[];
  constraints: ProtectConstraint[];
}

function directionOf(value: unknown, fallback: Direction = 'auto'): Direction {
  if (value === undefined) {
    return fallback;
  }
  guard(typeof value === 'string' && (value === 'auto' || DIRECTIONS.includes(value as ResolvedDirection)),
    'direction 必须是 uniform、horizontal、vertical、diagonal、standard 或 auto');
  return value as Direction;
}

function rectOf(raw: unknown, width: number, height: number, name: string): Rect {
  const row = object(raw, name);
  const x = integer(row.x, 0, width - 1, name + '.x');
  const y = integer(row.y, 0, height - 1, name + '.y');
  return { x, y, width: integer(row.width, 1, width - x, name + '.width'),
    height: integer(row.height, 1, height - y, name + '.height') };
}

export function parseMixInput(raw: unknown, raster: Raster): MixInput {
  const row = object(raw, '混合布局');
  const zonesRaw = row.zones;
  guard(Array.isArray(zonesRaw) && zonesRaw.length >= 1 && zonesRaw.length <= 16,
    '混合布局需要一至十六个已知区块');
  const ids = new Set<string>();
  const zones: ZoneInput[] = zonesRaw.map(item => {
    const z = object(item, '布局区块');
    const id = tag(z.id, '区块编号');
    guard(!ids.has(id), '布局区块编号重复');
    ids.add(id);
    const area = rectOf(z, raster.width, raster.height, '区块 ' + id);
    return { id, ...area, direction: directionOf(z.direction),
      levels: z.levels === undefined ? undefined : integer(z.levels, 1, 6, 'levels'),
      block: z.block === undefined ? undefined : integer(z.block, 4, 64, 'block') };
  });
  const baseRow = row.base === undefined ? {} : object(row.base, '默认配置');
  const base = {
    levels: baseRow.levels === undefined ? 3 : integer(baseRow.levels, 1, 6, 'base.levels'),
    block: baseRow.block === undefined ? 16 : integer(baseRow.block, 4, 64, 'base.block'),
  };
  const protectRaw = row.protect ?? [];
  guard(Array.isArray(protectRaw) && protectRaw.length <= 16, '细节保护范围最多十六项');
  const constraints: ProtectConstraint[] = protectRaw.map(entry => {
    const item = object(entry, '细节保护');
    if (item.region !== undefined) {
      const id = tag(item.region, '保护区域编号');
      guard(raster.regions.some(region => region.id === id), '保护区域不存在: ' + id);
      return { region: id, source: 'region',
        minLevels: item.minLevels === undefined ? undefined : integer(item.minLevels, 1, 6, 'minLevels'),
        maxBlock: item.maxBlock === undefined ? undefined : integer(item.maxBlock, 4, 64, 'maxBlock') };
    }
    guard(item.rect !== undefined, '细节保护需要 region 或 rect');
    const area = rectOf(item.rect, raster.width, raster.height, '保护范围');
    return { rect: area, source: 'rect',
      minLevels: item.minLevels === undefined ? undefined : integer(item.minLevels, 1, 6, 'minLevels'),
      maxBlock: item.maxBlock === undefined ? undefined : integer(item.maxBlock, 4, 64, 'maxBlock') };
  });
  return { base, zones, protect: constraints };
}

function verifyPartition(zones: Rect[], width: number, height: number): void {
  const coverage = new Uint8Array(width * height);
  for (const zone of zones) {
    for (let y = zone.y; y < zone.y + zone.height; y++) {
      for (let x = zone.x; x < zone.x + zone.width; x++) {
        const i = y * width + x;
        guard(coverage[i] === 0, '混合布局区块重叠于像素 (' + x + ',' + y + ')');
        coverage[i] = 1;
      }
    }
  }
  for (let i = 0; i < coverage.length; i++) {
    guard(coverage[i] === 1, '混合布局区块未覆盖画幅，缺少像素 ' + (i % width) + ',' + Math.floor(i / width));
  }
}

function regionRect(raster: Raster, id: string): Priority {
  const found = raster.regions.find(region => region.id === id);
  guard(found !== undefined, '重点区域不存在: ' + id);
  return found;
}

export function constraintRect(constraint: ProtectConstraint, raster: Raster): Rect {
  return constraint.source === 'region' && constraint.region !== undefined
    ? regionRect(raster, constraint.region)
    : constraint.rect!;
}

/** Measure directional evidence from observed pixels only; missing samples never vote. */
export function analyzeEvidence(raster: Raster, area: Rect): Evidence {
  const { width } = raster;
  let observed = 0;
  let sum = 0;
  let sumSq = 0;
  let gx = 0; let gy = 0; let gd = 0; let gu = 0;
  let gxPairs = 0; let gyPairs = 0; let gdPairs = 0; let guPairs = 0;
  const has = (x: number, y: number) =>
    x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height &&
    raster.valid[y * width + x] === 1;
  for (let y = area.y; y < area.y + area.height; y++) {
    for (let x = area.x; x < area.x + area.width; x++) {
      const i = y * width + x;
      if (raster.valid[i] === 1) {
        observed++;
        const value = raster.pixels[i];
        sum += value;
        sumSq += value * value;
      }
      if (has(x, y) && has(x + 1, y)) {
        const d = raster.pixels[i + 1] - raster.pixels[i];
        gx += d * d; gxPairs++;
      }
      if (has(x, y) && has(x, y + 1)) {
        const d = raster.pixels[i + width] - raster.pixels[i];
        gy += d * d; gyPairs++;
      }
      if (has(x, y) && has(x + 1, y + 1)) {
        const d = raster.pixels[i + width + 1] - raster.pixels[i];
        gd += d * d; gdPairs++;
      }
      if (has(x, y) && has(x - 1, y + 1)) {
        const d = raster.pixels[i + width - 1] - raster.pixels[i];
        gu += d * d; guPairs++;
      }
    }
  }
  const mean = observed ? sum / observed : 0;
  const variance = observed ? Math.max(0, sumSq / observed - mean * mean) : 0;
  const norm = (energy: number, pairs: number) => pairs ? energy / pairs : 0;
  const gradientX = norm(gx, gxPairs);
  const gradientY = norm(gy, gyPairs);
  const gradientDiagDown = norm(gd, gdPairs);
  const gradientDiagUp = norm(gu, guPairs);
  const gradientTotal = gradientX + gradientY + gradientDiagDown + gradientDiagUp;
  const maxValue = (1 << raster.depth) - 1;
  const rms = Math.sqrt(gradientTotal / 4);
  const uniformThreshold = Math.max(2, maxValue * 0.012);
  let orientation: ResolvedDirection = 'standard';
  let confidence = 0;
  let recommendedLevels = 3;
  let recommendedBlock = 16;
  const scaleEnergy: number[] = [];
  if (observed >= 8 && rms < uniformThreshold && variance < maxValue * maxValue * 0.02) {
    orientation = 'uniform';
    confidence = Math.min(1, (uniformThreshold - rms) / uniformThreshold + 0.4);
    recommendedLevels = 2;
    recommendedBlock = 32;
  } else {
    const axis = [
      { dir: 'horizontal' as ResolvedDirection, score: gradientY },
      { dir: 'vertical' as ResolvedDirection, score: gradientX },
      { dir: 'diagonal' as ResolvedDirection, score: Math.max(gradientDiagDown, gradientDiagUp) },
    ].sort((a, b) => b.score - a.score);
    const best = axis[0];
    const second = axis[1];
    if (best.score > 0) {
      orientation = best.dir;
      confidence = Math.min(1, best.score / (best.score + second.score + 1));
    }
    // Probe the dyadic scale energy on the filled zone so depth follows evidence.
    const filled = fillValues(raster);
    const slice = new Int32Array(area.width * area.height);
    for (let y = 0; y < area.height; y++) {
      slice.set(filled.subarray((area.y + y) * width + area.x,
        (area.y + y) * width + area.x + area.width), y * area.width);
    }
    const probe = transform(slice, layout(area.width, area.height, 6));
    // Direct per-band energy via the band rects in the zone coefficient grid.
    const probePlan = layout(area.width, area.height, 6);
    const perLevel = new Array<number>(7).fill(0);
    for (const band of probePlan.bands) {
      if (band.orientation === 'LL') {
        continue;
      }
      for (let y = band.y; y < band.y + band.height; y++) {
        for (let x = band.x; x < band.x + band.width; x++) {
          const v = probe[y * area.width + x];
          perLevel[band.level] += v * v;
        }
      }
    }
    const totalDetail = perLevel.slice(1).reduce((a, b) => a + b, 0);
    for (let level = 1; level <= 6; level++) {
      scaleEnergy.push(totalDetail ? perLevel[level] / totalDetail : 0);
    }
    const fineShare = scaleEnergy[0] + scaleEnergy[1];
    if (orientation === 'diagonal') {
      recommendedLevels = fineShare > 0.55 ? 5 : 6;
      recommendedBlock = 6;
    } else if (orientation === 'horizontal' || orientation === 'vertical') {
      recommendedLevels = fineShare > 0.6 ? 4 : 5;
      recommendedBlock = fineShare > 0.7 ? 6 : 8;
    } else {
      recommendedLevels = 3;
      recommendedBlock = 12;
    }
  }
  return { observed, mean, rms, gradientX, gradientY, gradientDiagDown, gradientDiagUp,
    orientation, confidence, recommendedLevels, recommendedBlock, scaleEnergy };
}

export function resolveMix(raster: Raster, input: MixInput): MixDescriptor {
  verifyPartition(input.zones, raster.width, raster.height);
  const constraints = input.protect ?? [];
  const zones: MixZone[] = input.zones.map(entry => {
    const evidence = analyzeEvidence(raster, entry);
    const directionRequested = entry.direction ?? 'auto';
    const direction: ResolvedDirection = directionRequested === 'auto' ? evidence.orientation : directionRequested;
    let levels = entry.levels ?? evidence.recommendedLevels;
    let block = entry.block ?? evidence.recommendedBlock;
    const source: SettingSource = {
      direction: directionRequested === 'auto' ? 'evidence' : 'operator',
      levels: entry.levels === undefined ? 'evidence' : 'operator',
      block: entry.block === undefined ? 'evidence' : 'operator',
    };
    for (const constraint of constraints) {
      const area = constraintRect(constraint, raster);
      if (area.x < entry.x + entry.width && entry.x < area.x + area.width &&
          area.y < entry.y + entry.height && entry.y < area.y + area.height) {
        if (constraint.minLevels !== undefined) {
          levels = Math.max(levels, constraint.minLevels);
          source.levels = 'operator';
        }
        if (constraint.maxBlock !== undefined) {
          block = Math.min(block, constraint.maxBlock);
          source.block = 'operator';
        }
      }
    }
    levels = integer(levels, 1, 6, 'resolved levels');
    block = integer(block, 4, 64, 'resolved block');
    return { id: entry.id, x: entry.x, y: entry.y, width: entry.width, height: entry.height,
      direction, requestedDirection: directionRequested, levels, block, evidence: evidenceRecord(evidence), source };
  });
  return { schema: 1, base: { levels: input.base.levels, block: input.base.block }, zones,
    constraints: constraints ?? [] };
}

export function parseMixDescriptor(raw: unknown, width: number, height: number): MixDescriptor {
  const row = object(raw, '混合布局头');
  guard(row.schema === 1, '混合布局版本不受支持');
  const baseRow = object(row.base ?? {}, '混合默认配置');
  const base = { levels: integer(baseRow.levels ?? 3, 1, 6, 'base.levels'),
    block: integer(baseRow.block ?? 16, 4, 64, 'base.block') };
  const zonesRaw = row.zones;
  guard(Array.isArray(zonesRaw) && zonesRaw.length >= 1 && zonesRaw.length <= 16, '混合布局区块数量错误');
  const ids = new Set<string>();
  const zones: MixZone[] = zonesRaw.map(item => {
    const z = object(item, '布局区块');
    const id = tag(z.id, '区块编号');
    guard(!ids.has(id), '布局区块编号重复');
    ids.add(id);
    const area = rectOf(z, width, height, '区块 ' + id);
    const direction = directionOf(z.direction, 'standard');
    guard(direction !== 'auto', '持久化布局必须给出已决定方向');
    const levels = integer(z.levels, 1, 6, 'levels');
    const block = integer(z.block, 4, 64, 'block');
    const evidenceRaw = object(z.evidence ?? {}, '区块证据');
    const evidence: EvidenceRecord = {
      observed: integer(evidenceRaw.observed ?? 0, 0, width * height, 'evidence.observed'),
      orientation: (DIRECTIONS.includes(evidenceRaw.orientation as ResolvedDirection)
        ? evidenceRaw.orientation : direction) as ResolvedDirection,
      confidence: Number(evidenceRaw.confidence ?? 0),
      rms: Number(evidenceRaw.rms ?? 0),
      recommendedLevels: integer(evidenceRaw.recommendedLevels ?? levels, 1, 6, 'evidence.recommendedLevels'),
      recommendedBlock: integer(evidenceRaw.recommendedBlock ?? block, 4, 64, 'evidence.recommendedBlock'),
      scaleEnergy: Array.isArray(evidenceRaw.scaleEnergy)
        ? evidenceRaw.scaleEnergy.map((n: unknown) => Number(n)) : [0, 0, 0, 0, 0, 0],
    };
    guard([evidence.confidence, evidence.rms].every(Number.isFinite), '区块证据数值无效');
    const sourceRaw = object(z.source ?? {}, '区块设置来源');
    const source: SettingSource = {
      direction: sourceRaw.direction === 'operator' ? 'operator' : 'evidence',
      levels: sourceRaw.levels === 'operator' ? 'operator' : 'evidence',
      block: sourceRaw.block === 'operator' ? 'operator' : 'evidence',
    };
    return { id, ...area, direction, requestedDirection: direction, levels, block, evidence, source };
  });
  verifyPartition(zones, width, height);
  const constraintsRaw = Array.isArray(row.constraints) ? row.constraints : [];
  const constraints: ProtectConstraint[] = constraintsRaw.map((entry: unknown) => {
    const item = object(entry, '保护约束');
    if (item.region !== undefined) {
      return { region: tag(item.region, '保护区域编号'), source: 'region',
        minLevels: item.minLevels === undefined ? undefined : integer(item.minLevels, 1, 6, 'minLevels'),
        maxBlock: item.maxBlock === undefined ? undefined : integer(item.maxBlock, 4, 64, 'maxBlock') };
    }
    return { rect: rectOf(item.rect, width, height, '保护范围'), source: 'rect',
      minLevels: item.minLevels === undefined ? undefined : integer(item.minLevels, 1, 6, 'minLevels'),
      maxBlock: item.maxBlock === undefined ? undefined : integer(item.maxBlock, 4, 64, 'maxBlock') };
  });
  return { schema: 1, base, zones, constraints };
}

/** Evidence-only suggestion: one horizontal camera split (smooth sky above, texture below). */
export function suggestMix(raster: Raster): MixInput {
  const { width, height } = raster;
  const profileRows = new Array<number>(height).fill(0);
  for (let y = 0; y + 1 < height; y++) {
    let energy = 0;
    let pairs = 0;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (raster.valid[i] === 1 && raster.valid[i + width] === 1) {
        const d = raster.pixels[i + width] - raster.pixels[i];
        energy += d * d;
        pairs++;
      }
    }
    profileRows[y] = pairs ? energy / pairs : 0;
  }
  let split = Math.floor(height / 2);
  let best = -1;
  for (let y = Math.floor(height * 0.25); y < Math.ceil(height * 0.75) && y + 1 < height; y++) {
    if (profileRows[y] > best) {
      best = profileRows[y];
      split = y + 1;
    }
  }
  return {
    base: { levels: 3, block: 16 },
    zones: [
      { id: 'sky', x: 0, y: 0, width, height: split, direction: 'auto' },
      { id: 'bark', x: 0, y: split, width, height: height - split, direction: 'auto' },
    ],
  };
}
