
import { integer, guard, type Raster } from '../raster.js';
import { Bytes } from '../codec/bits.js';
import { maxArchiveBytes, maxPackets, prefixMixed, wire } from '../codec/archive.js';
import { encodePlane, maxPlane } from '../codec/planes.js';
import { PriorityQueue } from '../codec/queue.js';
import { summarize, topBit, cursors } from '../transform/blocks.js';
import {
  resolveMix, type MixDescriptor, type MixInput,
} from './spec.js';
import { transformMixed, type MixedBlock } from './engine.js';
import { buildSeamGeometries, orientationRank, seamBoosts, type SeamGeometry } from './seams.js';
import type { Encoded, PacketReceipt } from '../codec/schedule.js';

interface MixedPending {
  block: MixedBlock;
  guide: ReturnType<typeof summarize>;
  values: Int32Array;
  plane: number;
  bytes: Uint8Array;
  gain: number;
  rank: number;
  seamFactor: number;
}

export interface MixedEncoded extends Encoded {
  mix: MixDescriptor;
  seams: SeamGeometry[];
  seamBlocks: number;
}

function makePending(block: MixedBlock, guide: ReturnType<typeof summarize>, values: Int32Array,
                     plane: number, seamFactor: number, orientationFactor: number): MixedPending {
  const encoded = encodePlane(values, plane);
  const bytes = wire({ block: block.id, plane, data: encoded.data });
  const gain = encoded.distortionDrop;
  const rank = (gain || 2 ** (plane - 4)) * guide.multiplier
    * (block.band.orientation === 'LL' ? 4 : 1) * orientationFactor * seamFactor / bytes.length;
  return { block, guide, values, plane, bytes, gain, rank, seamFactor };
}

/**
 * Encode a frame with a resolved or raw mixed layout. The byte stream is the
 * same CWV1 packet framing as the fixed encoder; only the block registry and
 * the ordering gains differ. Seam-adjacent blocks on both sides receive the
 * joint segment evidence factor so a boundary crossing cannot be starved by
 * either zone's local score.
 */
export interface MixedEncodeOptions {
  /** Apply the joint both-sides seam segment boost (default true). */
  seamAware?: boolean;
  /** Apply per-direction band ranking (default true). */
  directionRanking?: boolean;
}

export function encodeMixed(raster: Raster, layout: MixDescriptor | MixInput,
                            budget: number = maxArchiveBytes, record = false,
                            options: MixedEncodeOptions = {}): MixedEncoded {
  const seamAware = options.seamAware !== false;
  const directionRanking = options.directionRanking !== false;
  const descriptor: MixDescriptor = 'schema' in layout && layout.schema === 1
    ? layout
    : resolveMix(raster, layout);
  integer(budget, 1, maxArchiveBytes, 'budget');
  const begin = prefixMixed(raster, descriptor);
  guard(begin.length <= budget, '字节额度无法容纳有效像素和混合布局');
  const registry = transformMixed(raster, descriptor);
  const seams = buildSeamGeometries(descriptor, raster.regions);
  const boosts = seamAware ? seamBoosts(seams, registry) : new Map<number, number>();
  const directionFactor = directionRanking ? orientationRank : () => 1;
  const writer = new Bytes();
  writer.append(begin);
  const queue = new PriorityQueue<MixedPending>();
  let nonzero = 0;
  for (const block of registry.blocks) {
    const runtime = registry.zones[block.zone];
    const coefficients = runtime.coefficients!;
    const guide = summarize(block, runtime.zone.width, coefficients, raster.regions);
    const plane = topBit(guide.peak);
    guard(plane <= maxPlane, '变换系数超出封装支持的位宽');
    if (plane < 0) {
      continue;
    }
    const values = Int32Array.from(cursors(block, runtime.zone.width), i => coefficients[i]);
    nonzero++;
    queue.add(makePending(block, guide, values, plane, boosts.get(block.id) ?? 1,
      directionFactor(runtime.zone.direction, block.band.orientation)));
  }
  let pending = 0;
  let packetCount = 0;
  const touched = new Set<number>();
  const receipts: PacketReceipt[] = [];
  for (let item = queue.next(); item; item = queue.next()) {
    if (writer.length + item.bytes.length > budget || packetCount === maxPackets) {
      pending++;
      continue;
    }
    writer.append(item.bytes);
    packetCount++;
    touched.add(item.block.id);
    if (record) {
      receipts.push({ block: item.block.id, plane: item.plane, end: writer.length,
        bytes: item.bytes.length, gain: item.gain });
    }
    if (item.plane > 0) {
      const zone = registry.zones[item.block.zone].zone;
      queue.add(makePending(item.block, item.guide, item.values, item.plane - 1,
        item.seamFactor, directionFactor(zone.direction, item.block.band.orientation)));
    }
  }
  return {
    bytes: writer.join(), headerBytes: begin.length, packetCount,
    untouched: nonzero - touched.size, pending, full: pending === 0, receipts,
    mix: descriptor, seams, seamBlocks: boosts.size,
  };
}
