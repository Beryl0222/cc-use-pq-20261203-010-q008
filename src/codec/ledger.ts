
import { guard } from '../raster.js';
import { applyPlane } from './planes.js';
import type { Packet } from './archive.js';
import type { Block } from '../transform/blocks.js';

export interface BlockState {
  block: Block;
  values: Int32Array;
  first: number;
  last: number;
  packets: number;
  updates: number;
}

/**
 * Apply one whole bit-plane packet to a coefficient tile. Plane chains must
 * arrive from the highest plane to zero with no gaps, so the ordering guards
 * are shared by the fixed-frame and mixed-layout decoders.
 */
export function nextBlock(state: BlockState | undefined, packet: Packet, block: Block): BlockState {
  const candidate = state ?? {
    block,
    values: new Int32Array(block.width * block.height),
    first: packet.plane,
    last: packet.plane + 1,
    packets: 0,
    updates: 0,
  };
  guard(candidate.last - 1 === packet.plane, '块位平面重复或中断');
  const changed = applyPlane(packet.data, candidate.values, packet.plane);
  guard(candidate.packets !== 0 || changed !== 0, '块的起始位平面必须有有效系数');
  candidate.last = packet.plane;
  candidate.packets++;
  candidate.updates += changed;
  return candidate;
}
