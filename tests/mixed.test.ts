
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import { mixedScene } from './mixed-scene.js';
import { parseRaster, plain } from '../src/raster.js';
import { analyzeEvidence, parseMixInput, parseMixDescriptor, resolveMix, suggestMix } from '../src/mixed/spec.js';
import { encodeMixed } from '../src/mixed/schedule.js';
import { decode } from '../src/codec/decode.js';
import { unpack, layerOffsets } from '../src/codec/archive.js';
import { segmentIndex } from '../src/mixed/locate.js';
import { seamReport } from '../src/mixed/report.js';
import { buildSeamGeometries, measureBoundary, measureSeams, seamBoosts, seamAdjacentBlocks, orientationRank } from '../src/mixed/seams.js';
import { buildRegistry } from '../src/mixed/engine.js';
import { inspectMixed } from '../src/mixed/inspect.js';
import { Catalog } from '../src/review/catalog.js';
import { inspect } from '../src/review/inspect.js';

const scene = mixedScene();
const descriptor = resolveMix(scene.raster, scene.input);

function directory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'canopy-mixed-tests-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function patch(width: number, height: number, value: (x: number, y: number) => number, depth = 8) {
  const pixels = Array.from({ length: width * height }, (_, i) => value(i % width, Math.floor(i / width)));
  return parseRaster({ width, height, depth, pixels });
}

test('evidence classifies uniform, axis and diagonal textures from observed gradients', () => {
  const flat = patch(8, 8, () => 100);
  assert.equal(analyzeEvidence(flat, { x: 0, y: 0, width: 8, height: 8 }).orientation, 'uniform');
  const horizontal = patch(8, 8, (_x, y) => (y % 2 ? 200 : 60)); // stripes run along x
  assert.equal(analyzeEvidence(horizontal, { x: 0, y: 0, width: 8, height: 8 }).orientation, 'horizontal');
  const vertical = patch(8, 8, (x) => (x % 2 ? 200 : 60));
  assert.equal(analyzeEvidence(vertical, { x: 0, y: 0, width: 8, height: 8 }).orientation, 'vertical');
  const diagonal = patch(9, 9, (x, y) => (((x - y) % 4 + 4) % 4 < 2 ? 200 : 60));
  assert.equal(analyzeEvidence(diagonal, { x: 0, y: 0, width: 9, height: 9 }).orientation, 'diagonal');
  // Missing cells do not vote in the evidence.
  const withHoles = parseRaster({ width: 4, height: 4, depth: 8,
    pixels: [100, 100, null, 100, 100, 100, null, 100, null, 100, 100, 100, 100, null, 100, 100] });
  const evidence = analyzeEvidence(withHoles, { x: 0, y: 0, width: 4, height: 4 });
  assert.equal(evidence.observed, 12);
  assert.equal(evidence.orientation, 'uniform');
});

test('mix specification requires a covering partition and valid constraints', () => {
  const raster = scene.raster;
  const overlap = parseMixInput({ zones: [
    { id: 'a', x: 0, y: 0, width: 10, height: 10 },
    { id: 'b', x: 5, y: 0, width: 10, height: 10 },
  ] }, raster);
  assert.throws(() => resolveMix(raster, overlap), /重叠/);
  const gap = parseMixInput({ zones: [
    { id: 'a', x: 0, y: 0, width: 10, height: 10 },
  ] }, raster);
  assert.throws(() => resolveMix(raster, gap), /未覆盖/);
  assert.throws(() => parseMixInput({ zones: [
    { id: 'a', x: 0, y: 0, width: raster.width, height: raster.height, direction: 'sideways' },
  ] }, raster), /direction/);
  assert.throws(() => parseMixInput({ zones: [
    { id: 'a', x: 0, y: 0, width: raster.width, height: raster.height },
  ], protect: [{ region: 'missing' }] }, raster), /保护区域不存在/);
  const auto = suggestMix(raster);
  const suggested = resolveMix(raster, auto);
  assert.equal(suggested.zones.length, 2);
  // The strongest row-gradient boundary in the upper composition is the
  // sky/bark horizon at y=20 (profile row 19).
  assert.equal(suggested.zones[0].height, 20);
  assert.equal(suggested.zones[1].y, 20);
  assert.deepEqual(suggested.zones.map(z => [z.x, z.y, z.width, z.height]),
    [[0, 0, raster.width, 20], [0, 20, raster.width, raster.height - 20]]);
});

test('operator detail-floor constraints upgrade only intersecting zones and direction ranks follow texture', () => {
  const raster = scene.raster;
  const resolved = resolveMix(raster, {
    base: { levels: 2, block: 32 },
    zones: [{ id: 'all', x: 0, y: 0, width: raster.width, height: raster.height,
      direction: 'standard', levels: 2, block: 32 }],
    protect: [{ source: 'rect' as const, rect: { x: 45, y: 37, width: 7, height: 7 },
      minLevels: 5, maxBlock: 8 }],
  });
  assert.equal(resolved.zones[0].levels, 5);
  assert.equal(resolved.zones[0].block, 8);
  assert.equal(resolved.zones[0].source.levels, 'operator');
  assert.equal(resolved.zones[0].source.block, 'operator');
  // A constraint outside the zone does nothing (partition here is the whole frame,
  // so use a two-zone partition to check scoping).
  const two = resolveMix(raster, {
    base: { levels: 3, block: 16 },
    zones: [
      { id: 'left', x: 0, y: 0, width: 48, height: 61, direction: 'horizontal', levels: 3, block: 16 },
      { id: 'right', x: 48, y: 0, width: 49, height: 61, direction: 'diagonal', levels: 3, block: 16 },
    ],
    protect: [{ source: 'rect' as const, rect: { x: 10, y: 10, width: 3, height: 3 }, minLevels: 6 }],
  });
  assert.equal(two.zones[0].levels, 6);
  assert.equal(two.zones[1].levels, 3);
  assert.equal(orientationRank('horizontal', 'LH'), 2.0);
  assert.ok(orientationRank('horizontal', 'LH') > orientationRank('horizontal', 'HL'));
  assert.equal(orientationRank('vertical', 'HL'), 2.0);
  assert.equal(orientationRank('diagonal', 'HH'), 2.2);
  assert.equal(orientationRank('uniform', 'HL'), 0.55);
  assert.equal(orientationRank('standard', 'LH'), 1);
  assert.equal(orientationRank('horizontal', 'LL'), 1);
});

test('a full mixed archive restores every observed pixel exactly on the odd crossing frame', () => {
  const encoded = encodeMixed(scene.raster, descriptor);
  assert.equal(encoded.full, true);
  const decoded = decode(encoded.bytes);
  assert.deepEqual(plain(decoded.raster), plain(scene.raster));
  assert.equal(decoded.clipped, 0);
  assert.equal(decoded.unfinishedBlocks, 0);
  const archive = unpack(encoded.bytes);
  assert.ok(archive.header.mix);
  assert.equal(archive.header.mix.zones.length, 3);
  assert.equal(archive.header.mix.zones.map(z => z.direction).join(','), 'uniform,horizontal,diagonal');
});

test('minimal odd frame with a two-zone vertical split and seam-near missing cells is lossless', () => {
  const raster = parseRaster({ width: 5, height: 3, depth: 8, pixels: [
    10, 20, 30, 40, 50,
    60, null, 80, 90, 100,
    110, 120, 130, null, 150,
  ] });
  const input = { base: { levels: 2, block: 4 }, zones: [
    { id: 'left', x: 0, y: 0, width: 2, height: 3, direction: 'horizontal' as const, levels: 2, block: 4 },
    { id: 'right', x: 2, y: 0, width: 3, height: 3, direction: 'diagonal' as const, levels: 2, block: 4 },
  ] };
  const result = encodeMixed(raster, input);
  assert.equal(result.full, true);
  assert.deepEqual(plain(decode(result.bytes).raster), plain(raster));
});

test('limited mixed budgets are enforced in bytes, deterministic and cuttable at packet bounds', () => {
  const budget = 6000;
  const tracked = encodeMixed(scene.raster, descriptor, budget, true);
  assert.ok(tracked.bytes.length <= budget);
  assert.deepEqual(encodeMixed(scene.raster, descriptor, budget).bytes, tracked.bytes);
  const offsets = layerOffsets(tracked.bytes);
  assert.equal(offsets.length, tracked.packetCount + 1);
  assert.deepEqual(offsets.slice(1), tracked.receipts.map(row => row.end));
  const cut = Math.floor(tracked.packetCount / 2);
  const prefix = tracked.bytes.subarray(0, offsets[cut]);
  assert.deepEqual(decode(prefix).raster, decode(tracked.bytes, cut).raster);
  assert.deepEqual(decode(tracked.bytes).raster.valid, scene.raster.valid);
});

test('the persisted layout locates every data segment with absolute offsets and zone ownership', () => {
  const encoded = encodeMixed(scene.raster, descriptor, 12000, true);
  const index = segmentIndex(encoded.bytes);
  const archive = unpack(encoded.bytes);
  assert.equal(index.prefixBytes, archive.prefixBytes);
  assert.equal(index.segments[0].offset, archive.prefixBytes);
  assert.equal(index.segments.length, archive.packets.length);
  let cursor = archive.prefixBytes;
  for (const segment of index.segments) {
    assert.equal(segment.offset, cursor);
    assert.equal(segment.end, cursor + segment.length);
    assert.ok(segment.zoneId === 'sky' || segment.zoneId === 'bark-left' || segment.zoneId === 'bark-right');
    cursor = segment.end;
  }
  assert.equal(cursor, encoded.bytes.length);
  // Every packet block id resolves inside the mixed registry.
  const registry = buildRegistry(archive.header.mix!);
  for (const segment of index.segments) {
    assert.ok(registry.blocks[segment.block]);
    assert.equal(registry.blocks[segment.block].zoneId, segment.zoneId);
  }
  // The descriptor survives a header parse validation round trip.
  const reparsed = parseMixDescriptor(archive.header.mix, scene.raster.width, scene.raster.height);
  assert.equal(reparsed.zones.length, 3);
  assert.equal(reparsed.zones[1].direction, 'horizontal');
});

test('seam geometry, narrow protected segments and both-side block groups are correct', () => {
  const geometries = buildSeamGeometries(descriptor, scene.raster.regions);
  const vertical = geometries.find(g => g.id === 'seam-bark-left-bark-right-v')!;
  assert.ok(vertical);
  assert.equal(vertical.axis, 'vertical');
  assert.equal(vertical.at, 48);
  assert.equal(vertical.zoneA, 'bark-left');
  assert.equal(vertical.zoneB, 'bark-right');
  assert.equal(vertical.differentLayout, true);
  const branch = vertical.segments.find(s => s.regionId === 'branch-v')!;
  assert.ok(branch);
  assert.equal(branch.weight, 10);
  assert.ok(branch.start >= 37 && branch.end <= 44);
  const registry = buildRegistry(descriptor);
  const adjacent = seamAdjacentBlocks(vertical, registry);
  const sides = new Set(adjacent.map(row => row.side));
  assert.deepEqual([...sides].sort(), ['A', 'B']);
  const boosts = seamBoosts(geometries, registry);
  const boosted = adjacent.filter(({ block }) => (boosts.get(block.id) ?? 1) >= 3.7);
  const zones = new Set(boosted.map(({ block }) => block.zoneId));
  assert.deepEqual([...zones].sort(), ['bark-left', 'bark-right']);
});

test('cross-boundary metrics count only common observations and never treat holes as truth', () => {
  const original = parseRaster({ width: 3, height: 2, depth: 8, pixels: [
    0, 100, 200, 0, null, 200,
  ] });
  const recovered = parseRaster({ width: 3, height: 2, depth: 8, pixels: [
    0, 80, 200, 0, 0, 200,
  ] });
  const geometry = { id: 't', axis: 'vertical' as const, at: 1, start: 0, end: 2,
    zoneA: 'a', zoneB: 'b', sideA: 'left' as const, sideB: 'right' as const, differentLayout: true,
    segments: [{ start: 0, end: 2, regionId: null, weight: 1 }] };
  const metrics = measureBoundary(original, recovered, geometry, geometry.segments[0]);
  assert.equal(metrics.pairedEdges, 1);
  assert.equal(metrics.unobservedEdges, 1);
  assert.equal(metrics.gradientMAE, 20);
  assert.equal(metrics.pixelPaired, 2);
  // A segment with no common observation is reported unobservable, not zero-error.
  const allHoles = parseRaster({ width: 2, height: 1, depth: 8, pixels: [null, null] });
  const holeMetrics = measureBoundary(allHoles, allHoles, geometry, { start: 0, end: 1, regionId: null, weight: 1 });
  assert.equal(holeMetrics.pairedEdges, 0);
  assert.equal(holeMetrics.gradientMAE, null);
  assert.equal(holeMetrics.unobservedEdges, 1);
});

test('seam report attributes missing refinements to both sides and accounts for planted holes', () => {
  const encoded = encodeMixed(scene.raster, descriptor, 12000, true);
  const report = seamReport(scene.raster, encoded.bytes);
  assert.equal(report.mode, 'mixed');
  assert.equal(report.packetLimit, encoded.packetCount);
  const vertical = report.seams.find(entry => entry.seam.id === 'seam-bark-left-bark-right-v')!;
  const whole = vertical.metrics.find(m => m.segment.regionId === null)!;
  const branch = vertical.metrics.find(m => m.segment.regionId === 'branch-v')!;
  assert.equal(whole.unobservedEdges, 2); // planted pairs at y=26 and y=54
  assert.equal(whole.observable, true);
  assert.equal(branch.pairedEdges, 7);
  assert.equal(branch.unobservedEdges, 0);
  const sides = new Set(vertical.attribution.map(row => row.side));
  assert.deepEqual([...sides].sort(), ['A', 'B']);
  assert.ok(vertical.attribution.some(row => row.packets > 0 && row.offset !== null));
  assert.ok(vertical.explanation.some(line => line.includes('布局相遇')));
  assert.ok(report.totals.totalUnobservedEdges >= 3);
  // Zero-packet prefix is reviewable and attributes every block as unfinished.
  const empty = seamReport(scene.raster, encoded.bytes, 0);
  assert.equal(empty.packetLimit, 0);
  assert.ok(empty.seams.every(entry => entry.attribution.every(row => row.packets === 0)));
});

test('joint seam evidence keeps the crossing texture better than the same layouts ranked locally', () => {
  // At this quota the seam-aware ordering completes the boundary block chains
  // just before the budget cliff; local-only ranking leaves both seam sides
  // starved, which the cross-boundary gradient metric catches.
  const budget = 10500;
  const aware = encodeMixed(scene.raster, descriptor, budget, true, {});
  const local = encodeMixed(scene.raster, descriptor, budget, true,
    { seamAware: false, directionRanking: false });
  const geometries = buildSeamGeometries(descriptor, scene.raster.regions);
  const score = (bytes: Uint8Array) => {
    const recovered = decode(bytes).raster;
    const metrics = measureSeams(scene.raster, recovered, geometries);
    return metrics.find(m => m.seamId === 'seam-bark-left-bark-right-v' && m.segment.regionId === null)!;
  };
  const awareMetric = score(aware.bytes);
  const localMetric = score(local.bytes);
  assert.ok(awareMetric.gradientMAE! < 5, `seam-aware seam MAE should be small, got ${awareMetric.gradientMAE}`);
  assert.ok(awareMetric.gradientMAE! < localMetric.gradientMAE! * 0.1,
    `seam-aware ${awareMetric.gradientMAE} should beat local-only ${localMetric.gradientMAE} decisively`);
});

test('mixed archives survive the catalog and remain locatable through inspect', t => {
  const dir = directory(t);
  const encoded = encodeMixed(scene.raster, descriptor, 8000);
  const catalog = new Catalog(dir);
  const entry = catalog.add('mixed-frame', '混合布局', encoded.bytes, new Date('2026-12-05T00:00:00Z'));
  const reread = new Catalog(dir);
  const loaded = reread.get('mixed-frame');
  assert.equal(Buffer.compare(loaded.bytes, encoded.bytes), 0);
  assert.deepEqual(reread.audit(), { entries: 1, unique: 1, bytes: encoded.bytes.length });
  const info = inspect(loaded.bytes) as ReturnType<typeof inspectMixed>;
  assert.equal(info.mode, 'mixed');
  assert.equal(info.packetCount, encoded.packetCount);
  assert.equal(entry.packets, encoded.packetCount);
});

test('CLI packs a mix file, reports seams and lists segment locations end to end', t => {
  const dir = directory(t);
  const imagePath = join(dir, 'scene.json');
  const mixPath = join(dir, 'mix.json');
  const archivePath = join(dir, 'frame.cwv');
  writeFileSync(imagePath, JSON.stringify(plain(scene.raster)));
  writeFileSync(mixPath, JSON.stringify(scene.input));
  const invoke = (...args: string[]) => spawnSync(process.execPath, ['dist/src/cli.js', ...args],
    { encoding: 'utf-8' });
  const packed = invoke('pack', '--image', imagePath, '--mix', mixPath, '--out', archivePath, '--budget', '10500');
  assert.equal(packed.status, 0, packed.stderr);
  const packReport = JSON.parse(packed.stdout);
  assert.equal(packReport.mode, 'mixed');
  assert.ok(packReport.packets > 100);
  assert.ok(packReport.bytes <= 10500);
  assert.equal(packReport.lossless, false);
  const seam = invoke('seam', '--image', imagePath, '--archive', archivePath);
  assert.equal(seam.status, 0, seam.stderr);
  const seamJson = JSON.parse(seam.stdout);
  assert.equal(seamJson.mode, 'mixed');
  assert.ok(seamJson.seams.length >= 3);
  const segments = invoke('segments', '--archive', archivePath);
  assert.equal(segments.status, 0, segments.stderr);
  const segmentJson = JSON.parse(segments.stdout);
  assert.equal(segmentJson.count, packReport.packets);
  assert.equal(segmentJson.segments.at(-1).end, segmentJson.totalBytes);
  const decodedPath = join(dir, 'decoded.json');
  const decoded = invoke('decode', '--archive', archivePath, '--out', decodedPath);
  assert.equal(decoded.status, 0, decoded.stderr);
  assert.ok(readFileSync(decodedPath).length > 0);
  const plan = invoke('mix-plan', '--image', imagePath);
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(JSON.parse(plan.stdout).descriptor.zones.length, 2);
});
