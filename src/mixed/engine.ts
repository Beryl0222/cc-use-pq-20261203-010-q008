
import { guard, type Raster } from '../raster.js';
import { layout, transform, type Layout } from '../transform/lifting.js';
import { partition, cursors, type Block } from '../transform/blocks.js';
import { fillValues } from '../raster.js';
import type { Archive } from '../codec/archive.js';
import { nextBlock, type BlockState } from '../codec/ledger.js';
import type { Decoded } from '../codec/decode.js';
import type { MixDescriptor, MixZone } from './spec.js';

export interface MixedBlock extends Block {
  zone: number;
  zoneId: string;
}

export interface ZoneRuntime {
  zone: MixZone;
  plan: Layout;
  blocks: MixedBlock[];
  coefficients: Int32Array | null;
}

export interface MixedRegistry {
  descriptor: MixDescriptor;
  zones: ZoneRuntime[];
  /** Global block ids are dense and equal to the array index. */
  blocks: MixedBlock[];
}

export function buildRegistry(descriptor: MixDescriptor): MixedRegistry {
  const zones: ZoneRuntime[] = [];
  const blocks: MixedBlock[] = [];
  descriptor.zones.forEach((zone, zoneIndex) => {
    const plan = layout(zone.width, zone.height, zone.levels);
    const local = partition(plan, zone.block);
    const runtimeBlocks: MixedBlock[] = local.map(block => {
      const id = blocks.length;
      blocks.push({
        ...block,
        id,
        zone: zoneIndex,
        zoneId: zone.id,
        support: {
          x: block.support.x + zone.x,
          y: block.support.y + zone.y,
          width: block.support.width,
          height: block.support.height,
        },
      });
      return blocks[id];
    });
    zones.push({ zone, plan, blocks: runtimeBlocks, coefficients: null });
  });
  return { descriptor, zones, blocks };
}

/**
 * Every zone gets its own reversible lifting plan (direction only changes
 * scheduling emphasis; the full separable backbone stays exactly invertible).
 * Coefficients live in zone-local grids; blocks carry global ids and
 * image-space supports for cross-zone seam evidence.
 */
export function transformMixed(raster: Raster, descriptor: MixDescriptor): MixedRegistry {
  const registry = buildRegistry(descriptor);
  const filled = fillValues(raster);
  for (const runtime of registry.zones) {
    const { zone } = runtime;
    const slice = new Int32Array(zone.width * zone.height);
    for (let y = 0; y < zone.height; y++) {
      const start = (zone.y + y) * raster.width + zone.x;
      slice.set(filled.subarray(start, start + zone.width), y * zone.width);
    }
    runtime.coefficients = transform(slice, runtime.plan);
  }
  return registry;
}

export function readMixedState(archive: Archive, packetLimit: number) {
  const descriptor = archive.header.mix;
  guard(descriptor !== undefined, '归档头没有混合布局描述');
  const registry = buildRegistry(descriptor);
  guard(Number.isSafeInteger(packetLimit) && packetLimit >= 0 && packetLimit <= archive.packets.length,
    '细化层数量越界');
  const state = new Map<number, BlockState>();
  for (let i = 0; i < packetLimit; i++) {
    const packet = archive.packets[i];
    const entry = registry.blocks[packet.block];
    guard(entry !== undefined, '封装存在未知系数块 ' + packet.block);
    state.set(packet.block, nextBlock(state.get(packet.block), packet, entry));
  }
  return { registry, state };
}

export function decodeMixedArchive(archive: Archive, packetLimit: number): Decoded {
  const { registry, state } = readMixedState(archive, packetLimit);
  const descriptor = registry.descriptor;
  const output = new Int32Array(archive.header.width * archive.header.height);
  for (const runtime of registry.zones) {
    const { zone, plan } = runtime;
    const coefficients = new Int32Array(zone.width * zone.height);
    for (const block of runtime.blocks) {
      const item = state.get(block.id);
      if (!item) {
        continue;
      }
      const offsets = cursors(block, zone.width);
      offsets.forEach((offset, i) => {
        coefficients[offset] = item.values[i];
      });
    }
    const restored = transform(coefficients, plan, true);
    for (let y = 0; y < zone.height; y++) {
      const target = (zone.y + y) * archive.header.width + zone.x;
      output.set(restored.subarray(y * zone.width, (y + 1) * zone.width), target);
    }
  }
  const max = (1 << archive.header.depth) - 1;
  let clipped = 0;
  for (let i = 0; i < output.length; i++) {
    if (!archive.mask[i]) {
      output[i] = 0;
    } else if (output[i] < 0 || output[i] > max) {
      clipped++;
      output[i] = Math.max(0, Math.min(max, output[i]));
    }
  }
  const { width, height, depth, regions } = archive.header;
  return {
    raster: { width, height, depth, regions, pixels: output, valid: archive.mask.slice() },
    clipped, packets: packetLimit, blockCount: registry.blocks.length,
    activeBlocks: state.size,
    unfinishedBlocks: [...state.values()].filter(item => item.last > 0).length,
  };
}
