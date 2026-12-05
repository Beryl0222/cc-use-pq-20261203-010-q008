
import { guard, intersects, overlap, type Priority, type Raster, type Rect } from '../raster.js';
import type { MixDescriptor, MixZone } from './spec.js';
import type { MixedRegistry, MixedBlock } from './engine.js';

export type SeamAxis = 'vertical' | 'horizontal';

export interface SeamSegment {
  /** Along-seam half-open interval in global pixel coordinates. */
  start: number;
  end: number;
  /** Region that makes this narrow segment protected; null is the whole seam. */
  regionId: string | null;
  weight: number;
}

export interface SeamGeometry {
  id: string;
  axis: SeamAxis;
  /** Fixed coordinate of the boundary line (vertical: x, horizontal: y). */
  at: number;
  /** Along-axis range shared by the two zones. */
  start: number;
  end: number;
  zoneA: string;
  zoneB: string;
  /** Side of A relative to the seam: 'left'/'right' or 'top'/'bottom'. */
  sideA: 'left' | 'right' | 'top' | 'bottom';
  sideB: 'left' | 'right' | 'top' | 'bottom';
  differentLayout: boolean;
  segments: SeamSegment[];
}

export interface BoundaryMetrics {
  pairedEdges: number;
  unobservedEdges: number;
  pixelPaired: number;
  pixelAbsent: number;
  gradientAbsolute: number;
  gradientSquared: number;
  gradientSourceEnergy: number;
  gradientRecoveredEnergy: number;
  magnitudeLoss: number;
  reversed: number;
  pixelAbsolute: number;
  pixelSquared: number;
  gradientMAE: number | null;
  gradientRMSE: number | null;
  gradientMagnitudeRatio: number | null;
  reversedRatio: number | null;
  pixelMAE: number | null;
  pixelRMSE: number | null;
}

export interface SeamMetrics extends BoundaryMetrics {
  seamId: string;
  segment: SeamSegment;
  observable: boolean;
}

function layoutKey(zone: MixZone): string {
  return `${zone.direction}:${zone.levels}:${zone.block}`;
}

function edgePair(original: Raster, recovered: Raster, axis: SeamAxis, at: number, along: number)
  : { a: number; b: number; valid: boolean } {
  const w = original.width;
  if (axis === 'vertical') {
    const a = along * w + (at - 1);
    const b = along * w + at;
    return { a, b, valid: original.valid[a] === 1 && original.valid[b] === 1
      && recovered.valid[a] === 1 && recovered.valid[b] === 1 };
  }
  const a = (at - 1) * w + along;
  const b = at * w + along;
  return { a, b, valid: original.valid[a] === 1 && original.valid[b] === 1
    && recovered.valid[a] === 1 && recovered.valid[b] === 1 };
}

function emptyMetrics(): BoundaryMetrics {
  return { pairedEdges: 0, unobservedEdges: 0, pixelPaired: 0, pixelAbsent: 0,
    gradientAbsolute: 0, gradientSquared: 0, gradientSourceEnergy: 0, gradientRecoveredEnergy: 0,
    magnitudeLoss: 0, reversed: 0, pixelAbsolute: 0, pixelSquared: 0,
    gradientMAE: null, gradientRMSE: null, gradientMagnitudeRatio: null,
    reversedRatio: null, pixelMAE: null, pixelRMSE: null };
}

/** Measure crossing gradients and seam-column pixels; missing samples never vote. */
export function measureBoundary(original: Raster, recovered: Raster, geometry: SeamGeometry,
                                segment: SeamSegment): BoundaryMetrics {
  const m = emptyMetrics();
  for (let along = segment.start; along < segment.end; along++) {
    const pair = edgePair(original, recovered, geometry.axis, geometry.at, along);
    if (!pair.valid) {
      m.unobservedEdges++;
      continue;
    }
    m.pairedEdges++;
    const sourceGradient = original.pixels[pair.b] - original.pixels[pair.a];
    const recoveredGradient = recovered.pixels[pair.b] - recovered.pixels[pair.a];
    const gradientError = recoveredGradient - sourceGradient;
    m.gradientAbsolute += Math.abs(gradientError);
    m.gradientSquared += gradientError * gradientError;
    m.gradientSourceEnergy += sourceGradient * sourceGradient;
    m.gradientRecoveredEnergy += recoveredGradient * recoveredGradient;
    m.magnitudeLoss += Math.abs(Math.abs(recoveredGradient) - Math.abs(sourceGradient));
    if (sourceGradient * recoveredGradient < 0 && sourceGradient !== 0) {
      m.reversed++;
    }
    for (const index of [pair.a, pair.b]) {
      if (original.valid[index] === 1 && recovered.valid[index] === 1) {
        m.pixelPaired++;
        const delta = recovered.pixels[index] - original.pixels[index];
        m.pixelAbsolute += Math.abs(delta);
        m.pixelSquared += delta * delta;
      } else {
        m.pixelAbsent++;
      }
    }
  }
  m.gradientMAE = m.pairedEdges ? m.gradientAbsolute / m.pairedEdges : null;
  m.gradientRMSE = m.pairedEdges ? Math.sqrt(m.gradientSquared / m.pairedEdges) : null;
  m.gradientMagnitudeRatio = m.gradientSourceEnergy
    ? Math.sqrt(m.gradientRecoveredEnergy / m.gradientSourceEnergy) : null;
  m.reversedRatio = m.pairedEdges ? m.reversed / m.pairedEdges : null;
  m.pixelMAE = m.pixelPaired ? m.pixelAbsolute / m.pixelPaired : null;
  m.pixelRMSE = m.pixelPaired ? Math.sqrt(m.pixelSquared / m.pixelPaired) : null;
  return m;
}

export function measureSeams(original: Raster, recovered: Raster, geometries: SeamGeometry[]): SeamMetrics[] {
  return geometries.flatMap(geometry => geometry.segments.map(segment => {
    const metrics = measureBoundary(original, recovered, geometry, segment);
    return { seamId: geometry.id, segment, observable: metrics.pairedEdges > 0, ...metrics };
  }));
}

function corridor(geometry: Pick<SeamGeometry, 'axis' | 'at'>, segment: SeamSegment): Rect {
  if (geometry.axis === 'vertical') {
    return { x: geometry.at - 1, y: segment.start, width: 2, height: segment.end - segment.start };
  }
  return { x: segment.start, y: geometry.at - 1, width: segment.end - segment.start, height: 2 };
}

function segmentsFor(geometry: Omit<SeamGeometry, 'segments'>, regions: Priority[]): SeamSegment[] {
  const segments: SeamSegment[] = [{ start: geometry.start, end: geometry.end, regionId: null, weight: 1 }];
  for (const region of regions) {
    const band = corridor(geometry, { start: geometry.start, end: geometry.end, regionId: null, weight: 1 });
    const hit = overlap(region, band);
    if (!hit) {
      continue;
    }
    const segment: SeamSegment = geometry.axis === 'vertical'
      ? { start: hit.y, end: hit.y + hit.height, regionId: region.id, weight: region.weight }
      : { start: hit.x, end: hit.x + hit.width, regionId: region.id, weight: region.weight };
    if (segment.end > segment.start) {
      segments.push(segment);
    }
  }
  return segments;
}

/** Derive every shared edge between partition zones and the narrow protected segments on it. */
export function buildSeamGeometries(descriptor: MixDescriptor, regions: Priority[] = []): SeamGeometry[] {
  const zones = descriptor.zones;
  const result: SeamGeometry[] = [];
  for (let i = 0; i < zones.length; i++) {
    for (let j = i + 1; j < zones.length; j++) {
      const a = zones[i];
      const b = zones[j];
      const vertical = a.x + a.width === b.x || b.x + b.width === a.x;
      const horizontal = a.y + a.height === b.y || b.y + b.height === a.y;
      if (vertical) {
        const left = a.x < b.x ? a : b;
        const right = a.x < b.x ? b : a;
        const start = Math.max(a.y, b.y);
        const end = Math.min(a.y + a.height, b.y + b.height);
        if (end <= start) {
          continue;
        }
        const base: Omit<SeamGeometry, 'segments'> = {
          id: `seam-${left.id}-${right.id}-v`, axis: 'vertical', at: left.x + left.width,
          start, end, zoneA: left.id, zoneB: right.id, sideA: 'left', sideB: 'right',
          differentLayout: layoutKey(left) !== layoutKey(right),
        };
        result.push({ ...base, segments: segmentsFor(base, regions) });
      } else if (horizontal) {
        const top = a.y < b.y ? a : b;
        const bottom = a.y < b.y ? b : a;
        const start = Math.max(a.x, b.x);
        const end = Math.min(a.x + a.width, b.x + b.width);
        if (end <= start) {
          continue;
        }
        const base: Omit<SeamGeometry, 'segments'> = {
          id: `seam-${top.id}-${bottom.id}-h`, axis: 'horizontal', at: top.y + top.height,
          start, end, zoneA: top.id, zoneB: bottom.id, sideA: 'top', sideB: 'bottom',
          differentLayout: layoutKey(top) !== layoutKey(bottom),
        };
        result.push({ ...base, segments: segmentsFor(base, regions) });
      }
    }
  }
  return result;
}

/**
 * Joint seam evidence: every coefficient block on EITHER side whose analysis
 * support reaches a seam segment receives a boost derived from that segment's
 * protection weight. Narrow key segments only boost the blocks touching that
 * narrow interval, never the whole frame.
 */
export function seamBoosts(geometries: SeamGeometry[], registry: MixedRegistry): Map<number, number> {
  const boosts = new Map<number, number>();
  const consider = (block: MixedBlock, factor: number) => {
    const current = boosts.get(block.id) ?? 1;
    if (factor > current) {
      boosts.set(block.id, factor);
    }
  };
  for (const geometry of geometries) {
    const pair = new Set([geometry.zoneA, geometry.zoneB]);
    for (const segment of geometry.segments) {
      const area = corridor(geometry, segment);
      const factor = 1 + Math.min(segment.weight, 8) * 0.35;
      for (const block of registry.blocks) {
        if (!pair.has(block.zoneId)) {
          continue;
        }
        if (intersects(block.support, area)) {
          consider(block, factor);
        }
      }
    }
  }
  return boosts;
}

/** Blocks on both sides that can refine a given seam (used by the review report). */
export function seamAdjacentBlocks(geometry: SeamGeometry, registry: MixedRegistry):
  { side: 'A' | 'B'; block: MixedBlock }[] {
  const whole = corridor(geometry, geometry.segments[0] ?? {
    start: geometry.start, end: geometry.end, regionId: null, weight: 1,
  });
  const out: { side: 'A' | 'B'; block: MixedBlock }[] = [];
  for (const block of registry.blocks) {
    if (block.zoneId !== geometry.zoneA && block.zoneId !== geometry.zoneB) {
      continue;
    }
    if (intersects(block.support, whole)) {
      out.push({ side: block.zoneId === geometry.zoneA ? 'A' : 'B', block });
    }
  }
  return out;
}

export function orientationRank(direction: MixZone['direction'], orientation: string): number {
  if (orientation === 'LL') {
    return 1;
  }
  switch (direction) {
    case 'uniform':
      return 0.55;
    case 'horizontal': // stripes run along x: energy lands in the y-high bands
      return orientation === 'LH' ? 2.0 : orientation === 'HH' ? 1.3 : 0.75;
    case 'vertical':
      return orientation === 'HL' ? 2.0 : orientation === 'HH' ? 1.3 : 0.75;
    case 'diagonal':
      return orientation === 'HH' ? 2.2 : 1.1;
    case 'standard':
    default:
      return 1;
  }
}

/** Mean absolute error inside one zone over common observations. */
export function zoneError(original: Raster, recovered: Raster, zone: MixZone): {
  paired: number; meanAbsoluteError: number | null; maxError: number | null;
} {
  let paired = 0;
  let absolute = 0;
  let peak = 0;
  for (let y = zone.y; y < zone.y + zone.height; y++) {
    for (let x = zone.x; x < zone.x + zone.width; x++) {
      const i = y * original.width + x;
      if (original.valid[i] !== 1 || recovered.valid[i] !== 1) {
        continue;
      }
      paired++;
      const delta = Math.abs(recovered.pixels[i] - original.pixels[i]);
      absolute += delta;
      peak = Math.max(peak, delta);
    }
  }
  guard(original.width === recovered.width && original.height === recovered.height, '比较图像规格不一致');
  return { paired, meanAbsoluteError: paired ? absolute / paired : null, maxError: paired ? peak : null };
}
