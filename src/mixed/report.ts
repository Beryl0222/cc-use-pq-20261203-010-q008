
import { guard, type Raster } from '../raster.js';
import { unpack } from '../codec/archive.js';
import { decode } from '../codec/decode.js';
import { readMixedState, buildRegistry } from './engine.js';
import { segmentIndex } from './locate.js';
import {
  buildSeamGeometries, measureSeams, seamAdjacentBlocks, zoneError,
  type SeamGeometry, type SeamMetrics,
} from './seams.js';
import type { BlockState } from '../codec/ledger.js';

export interface SeamAttributionRow {
  block: number;
  zoneId: string;
  side: 'A' | 'B';
  orientation: string;
  level: number;
  packets: number;
  highestPlane: number | null;
  lowestPlane: number | null;
  /** Planes still missing below the lowest delivered plane. */
  missingPlanes: number | null;
  deliveredBytes: number;
  offset: number | null;
}

export interface SeamReportEntry {
  seam: SeamGeometry;
  metrics: SeamMetrics[];
  zoneErrors: { zoneId: string; direction: string; levels: number; block: number;
    paired: number; meanAbsoluteError: number | null; maxError: number | null }[];
  attribution: SeamAttributionRow[];
  explanation: string[];
}

export interface SeamReport {
  packets: number;
  packetLimit: number;
  bytes: number;
  mode: 'mixed';
  seams: SeamReportEntry[];
  totals: {
    observableSegments: number;
    unobservableSegments: number;
    weightedGradientMAE: number | null;
    totalPairedEdges: number;
    totalUnobservedEdges: number;
  };
}

interface Spent { bytes: number; offset: number }

function attributionRows(geometry: SeamGeometry, registry: ReturnType<typeof buildRegistry>,
                        state: Map<number, BlockState>, spentByBlock: Map<number, Spent>): SeamAttributionRow[] {
  return seamAdjacentBlocks(geometry, registry).map(({ side, block }) => {
    const entry = state.get(block.id);
    const spent = spentByBlock.get(block.id);
    return {
      block: block.id, zoneId: block.zoneId, side,
      orientation: block.band.orientation, level: block.band.level,
      packets: entry?.packets ?? 0,
      highestPlane: entry?.first ?? null,
      lowestPlane: entry?.last ?? null,
      missingPlanes: entry ? entry.last : null,
      deliveredBytes: spent?.bytes ?? 0,
      offset: spent?.offset ?? null,
    };
  }).sort((a, b) => a.block - b.block);
}

function spentByBlock(bytes: Uint8Array, packetLimit: number): Map<number, Spent> {
  const result = new Map<number, Spent>();
  for (const location of segmentIndex(bytes).segments) {
    if (location.index >= packetLimit) {
      break;
    }
    const prior = result.get(location.block) ?? { bytes: 0, offset: location.offset };
    prior.bytes += location.length;
    result.set(location.block, prior);
  }
  return result;
}

/**
 * Explain seam reconstruction under the selected prefix: which geometric seam
 * is the meeting of which two layout choices, which narrow protected segment
 * is involved, and which refinement planes on both sides are still missing.
 * Boundary pixels without an original observation are excluded from every
 * error total.
 */
export function seamReport(image: Raster, bytes: Uint8Array, packetLimit?: number): SeamReport {
  const archive = unpack(bytes);
  guard(archive.header.mix !== undefined, 'seam 报告仅适用于混合布局归档');
  const limit = packetLimit ?? archive.packets.length;
  guard(Number.isSafeInteger(limit) && limit >= 0 && limit <= archive.packets.length, '细化层数量越界');
  const recovered = decode(bytes, limit).raster;
  const { registry, state } = readMixedState(archive, limit);
  const spent = spentByBlock(bytes, limit);
  const geometries = buildSeamGeometries(archive.header.mix, archive.header.regions);
  const metrics = measureSeams(image, recovered, geometries);
  const metricBySeam = new Map<string, SeamMetrics[]>();
  for (const metric of metrics) {
    const list = metricBySeam.get(metric.seamId) ?? [];
    list.push(metric);
    metricBySeam.set(metric.seamId, list);
  }
  const entries: SeamReportEntry[] = geometries.map(geometry => {
    const seamMetrics = metricBySeam.get(geometry.id) ?? [];
    const zoneErrors = [geometry.zoneA, geometry.zoneB].map(zoneId => {
      const zone = registry.descriptor.zones.find(z => z.id === zoneId)!;
      const error = zoneError(image, recovered, zone);
      return { zoneId, direction: zone.direction, levels: zone.levels, block: zone.block, ...error };
    });
    const attribution = attributionRows(geometry, registry, state, spent);
    const explanation: string[] = [];
    const choiceA = registry.descriptor.zones.find(z => z.id === geometry.zoneA)!;
    const choiceB = registry.descriptor.zones.find(z => z.id === geometry.zoneB)!;
    explanation.push(`接缝 ${geometry.id} 是区块 ${geometry.zoneA}(${choiceA.direction},L${choiceA.levels},B${choiceA.block}) 与 ${geometry.zoneB}(${choiceB.direction},L${choiceB.levels},B${choiceB.block}) 的布局相遇处`);
    for (const metric of seamMetrics) {
      const where = metric.segment.regionId ? `重点段 ${metric.segment.regionId}（权 ${metric.segment.weight}）` : '整条接缝';
      if (!metric.observable) {
        explanation.push(`${where}：${metric.unobservedEdges} 个跨边界像素对缺少共同有效观测，不计入误差`);
        continue;
      }
      explanation.push(`${where}：跨边界梯度 MAE=${metric.gradientMAE?.toFixed(3)}，方向反转 ${metric.reversed}/${metric.pairedEdges}，缺测对 ${metric.unobservedEdges}`);
      const starved = attribution.filter(row => row.packets === 0 || (row.lowestPlane !== null && row.lowestPlane > 0));
      if (starved.length) {
        const bothSides = new Set(starved.map(row => row.side)).size === 2;
        explanation.push(`两侧仍有未完成细化的块：${starved.map(row => `${row.zoneId}#${row.block}(${row.orientation}${row.level},停在平面${row.lowestPlane ?? '无'})`).join('、')}${bothSides ? '；两侧证据均未补齐' : ''}`);
      }
    }
    return { seam: geometry, metrics: seamMetrics, zoneErrors, attribution, explanation };
  });
  let paired = 0;
  let unobserved = 0;
  let weighted = 0;
  let weightSum = 0;
  let observable = 0;
  let unobservable = 0;
  for (const metric of metrics) {
    paired += metric.pairedEdges;
    unobserved += metric.unobservedEdges;
    if (metric.observable && metric.gradientMAE !== null) {
      observable++;
      weighted += metric.gradientMAE * metric.segment.weight;
      weightSum += metric.segment.weight;
    } else {
      unobservable++;
    }
  }
  return {
    packets: archive.packets.length, packetLimit: limit, bytes: bytes.length, mode: 'mixed',
    seams: entries,
    totals: {
      observableSegments: observable, unobservableSegments: unobservable,
      weightedGradientMAE: weightSum ? weighted / weightSum : null,
      totalPairedEdges: paired, totalUnobservedEdges: unobserved,
    },
  };
}
