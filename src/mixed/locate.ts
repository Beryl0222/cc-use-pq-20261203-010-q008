
import { unpack, wire, type Archive } from '../codec/archive.js';
import { layout } from '../transform/lifting.js';
import { partition } from '../transform/blocks.js';
import { buildRegistry } from './engine.js';

export interface SegmentLocation {
  index: number;
  /** Absolute byte offset of the framed segment in the archive file. */
  offset: number;
  /** Total framed length including length and CRC words. */
  length: number;
  end: number;
  block: number;
  plane: number;
  zoneId: string | null;
  orientation: string | null;
  level: number | null;
}

export interface SegmentIndex {
  prefixBytes: number;
  totalBytes: number;
  segments: SegmentLocation[];
}

function fixedBlockInfo(archive: Archive): Map<number, { orientation: string; level: number }> {
  const plan = layout(archive.header.width, archive.header.height, archive.header.levels);
  const blocks = partition(plan, archive.header.block);
  return new Map(blocks.map(block => [block.id, { orientation: block.band.orientation, level: block.band.level }]));
}

/** Locate every stored data segment with its absolute file range and layout owner. */
export function segmentIndex(bytes: Uint8Array): SegmentIndex {
  const archive = unpack(bytes);
  const mixed = archive.header.mix ? buildRegistry(archive.header.mix) : null;
  const fixed = mixed ? null : fixedBlockInfo(archive);
  const segments: SegmentLocation[] = [];
  let offset = archive.prefixBytes;
  archive.packets.forEach((packet, index) => {
    const framedLength = wire(packet).length;
    const mixedBlock = mixed?.blocks[packet.block];
    const fixedInfo = fixed?.get(packet.block);
    segments.push({
      index, offset, length: framedLength, end: offset + framedLength,
      block: packet.block, plane: packet.plane,
      zoneId: mixedBlock?.zoneId ?? null,
      orientation: mixedBlock?.band.orientation ?? fixedInfo?.orientation ?? null,
      level: mixedBlock?.band.level ?? fixedInfo?.level ?? null,
    });
    offset += framedLength;
  });
  return { prefixBytes: archive.prefixBytes, totalBytes: bytes.length, segments };
}
