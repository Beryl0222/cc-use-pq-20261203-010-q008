
import { guard, intersects, rect, type Rect } from '../raster.js';
import { unpack } from '../codec/archive.js';
import { readMixedState } from './engine.js';
import { buildSeamGeometries } from './seams.js';

export function inspectMixed(bytes: Uint8Array, area?: Rect) {
  const archive = unpack(bytes);
  const descriptor = archive.header.mix;
  guard(descriptor !== undefined, '不是混合布局归档');
  const { registry, state } = readMixedState(archive, archive.packets.length);
  const areaBox = area ? rect(area, archive.header.width, archive.header.height) : undefined;
  const zoneReports = registry.zones.map(runtime => {
    const seen = runtime.blocks.filter(block => state.has(block.id));
    const bands = new Map<string, { orientation: string; level: number; blocks: number; covered: number; packetCount: number;
      first: number | null; last: number | null }>();
    for (const block of runtime.blocks) {
      const key = `${block.band.orientation}@${block.band.level}`;
      const row = bands.get(key) ?? { orientation: block.band.orientation, level: block.band.level,
        blocks: 0, covered: 0, packetCount: 0, first: null, last: null };
      row.blocks++;
      const entry = state.get(block.id);
      if (entry) {
        row.covered++;
        row.packetCount += entry.packets;
        row.first = row.first === null ? entry.first : Math.max(row.first, entry.first);
        row.last = row.last === null ? entry.last : Math.min(row.last, entry.last);
      }
      bands.set(key, row);
    }
    return {
      id: runtime.zone.id, rect: { x: runtime.zone.x, y: runtime.zone.y, width: runtime.zone.width, height: runtime.zone.height },
      direction: runtime.zone.direction, levels: runtime.zone.levels, block: runtime.zone.block,
      source: runtime.zone.source,
      evidence: { orientation: runtime.zone.evidence.orientation, confidence: runtime.zone.evidence.confidence,
        rms: runtime.zone.evidence.rms, observed: runtime.zone.evidence.observed },
      blockCount: runtime.blocks.length, coveredBlocks: seen.length,
      packetCount: seen.reduce((total, block) => total + state.get(block.id)!.packets, 0),
      bands: [...bands.values()],
    };
  });
  const seams = buildSeamGeometries(descriptor, archive.header.regions).map(seam => ({
    id: seam.id, axis: seam.axis, at: seam.at, start: seam.start, end: seam.end,
    zones: [seam.zoneA, seam.zoneB], differentLayout: seam.differentLayout,
    segments: seam.segments,
  }));
  const local = areaBox ? registry.blocks.filter(block => intersects(block.support, areaBox)).map(block => {
    const entry = state.get(block.id);
    return { id: block.id, zone: block.zoneId, band: block.band.orientation, level: block.band.level,
      support: block.support, coefficients: block.width * block.height,
      knownPlanes: entry?.packets ?? 0, highest: entry?.first ?? null, lowest: entry?.last ?? null };
  }) : undefined;
  return {
    mode: 'mixed' as const,
    header: archive.header,
    bytes: archive.length,
    headerBytes: archive.prefixBytes,
    observed: archive.mask.reduce((count, n) => count + n, 0),
    packetCount: archive.packets.length,
    zoneCount: registry.zones.length,
    blockCount: registry.blocks.length,
    zones: zoneReports,
    bands: zoneReports.flatMap(zone => zone.bands.map(band => ({
      zoneId: zone.id, band: band.orientation, level: band.level,
      blocks: band.blocks, covered: band.covered, packetCount: band.packetCount,
      range: band.first === null ? null : { first: band.first, last: band.last },
    }))),
    seams,
    area: areaBox,
    local,
  };
}
