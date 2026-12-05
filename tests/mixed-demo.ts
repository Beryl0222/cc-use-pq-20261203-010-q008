
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { mixedScene } from './mixed-scene.js';
import { plain, crop } from '../src/raster.js';
import { resolveMix } from '../src/mixed/spec.js';
import { encodeMixed } from '../src/mixed/schedule.js';
import { encode, type Encoded } from '../src/codec/schedule.js';
import { decode } from '../src/codec/decode.js';
import { compare } from '../src/review/quality.js';
import { emitPgm } from '../src/review/pgm.js';
import { buildSeamGeometries, measureSeams } from '../src/mixed/seams.js';
import { seamReport } from '../src/mixed/report.js';
import { segmentIndex } from '../src/mixed/locate.js';

/**
 * Acceptance-style comparison for mixed layouts.
 * Builds ONE odd-width frame with texture crossing two layout boundaries,
 * packs it with the mixed layout and with fixed controls at several budgets,
 * decodes full and seam-local reconstructions, writes PGM artifacts and a
 * JSON report, and checks the reversible path and validity accounting.
 */
const outDir = resolve(process.argv[2] ?? 'mixed-demo-out');
mkdirSync(outDir, { recursive: true });

const { raster, input } = mixedScene();
const descriptor = resolveMix(raster, input);
const geometries = buildSeamGeometries(descriptor, raster.regions);
const budgets = [3000, 6000, 10500, 16000];
const artifactBudget = 10500;

function seamTable(recovered: ReturnType<typeof decode>['raster']) {
  const metrics = measureSeams(raster, recovered, geometries);
  const pick = (seamId: string, regionId: string | null) =>
    metrics.find(m => m.seamId === seamId && m.segment.regionId === regionId) ?? null;
  return {
    branchH: pick('seam-sky-bark-right-h', 'branch-h'),
    branchV: pick('seam-bark-left-bark-right-v', 'branch-v'),
    horizontalWhole: pick('seam-sky-bark-right-h', null),
    verticalWhole: pick('seam-bark-left-bark-right-v', null),
  };
}

function rowFor(label: string, encoded: Encoded, extra?: Record<string, unknown>) {
  const decoded = decode(encoded.bytes);
  const comparison = compare(raster, decoded.raster).full.pixels;
  const seams = seamTable(decoded.raster);
  return {
    label,
    bytes: encoded.bytes.length,
    packets: encoded.packetCount,
    lossless: encoded.full,
    fullMeanAbsoluteError: comparison.meanAbsoluteError,
    fullRootMeanSquaredError: comparison.rootMeanSquaredError,
    paired: comparison.paired,
    branchHGradientMAE: seams.branchH?.observable ? seams.branchH.gradientMAE : null,
    branchHPairedEdges: seams.branchH?.pairedEdges ?? 0,
    branchHUnobservedEdges: seams.branchH?.unobservedEdges ?? 0,
    branchVGradientMAE: seams.branchV?.observable ? seams.branchV.gradientMAE : null,
    branchVPairedEdges: seams.branchV?.pairedEdges ?? 0,
    branchVUnobservedEdges: seams.branchV?.unobservedEdges ?? 0,
    horizontalWholeGradientMAE: seams.horizontalWhole?.gradientMAE,
    verticalWholeGradientMAE: seams.verticalWhole?.gradientMAE,
    verticalWholeUnobservedEdges: seams.verticalWhole?.unobservedEdges ?? 0,
    ...extra,
  };
}

const report: Record<string, unknown> = {
  title: 'mixed-layout crossing-texture comparison',
  frame: { width: raster.width, height: raster.height, depth: raster.depth, observed: raster.valid.reduce((a, b) => a + b, 0) },
  layout: descriptor.zones.map(z => ({ id: z.id, rect: { x: z.x, y: z.y, width: z.width, height: z.height },
    direction: z.direction, levels: z.levels, block: z.block, evidence: z.evidence })),
  seams: geometries.map(g => ({ id: g.id, axis: g.axis, at: g.at, start: g.start, end: g.end,
    zones: [g.zoneA, g.zoneB], differentLayout: g.differentLayout,
    segments: g.segments })),
  budgets: {} as Record<string, unknown>,
};

// Reproducible inputs for the CLI.
writeFileSync(resolve(outDir, 'scene.json'), JSON.stringify(plain(raster), null, 2) + '\n');
writeFileSync(resolve(outDir, 'mix.json'), JSON.stringify(input, null, 2) + '\n');

// Full-quality reversible paths.
const fullMixed = encodeMixed(raster, descriptor, 64 * 1024 * 1024, true);
const fullFixedFine = encode(raster, { levels: 5, block: 8 }, 64 * 1024 * 1024);
assert.equal(fullMixed.full, true);
assert.equal(fullFixedFine.full, true);
const restoredMixed = decode(fullMixed.bytes).raster;
for (let i = 0; i < raster.pixels.length; i++) {
  if (raster.valid[i]) {
    assert.equal(restoredMixed.pixels[i], raster.pixels[i], `mixed lossless pixel ${i}`);
  }
}
assert.deepEqual(restoredMixed.valid, raster.valid);
const restoredFixed = decode(fullFixedFine.bytes).raster;
assert.equal(compare(raster, restoredFixed).full.pixels.maxError, 0);

let artifactMixed: Uint8Array | null = null;
let artifactFixed: Uint8Array | null = null;

for (const budget of budgets) {
  const mixed = encodeMixed(raster, descriptor, budget, true, {});
  const mixedPlain = encodeMixed(raster, descriptor, budget, true, { seamAware: false, directionRanking: false });
  const fixedMiddle = encode(raster, { levels: 4, block: 16 }, budget, true);
  const fixedFine = encode(raster, { levels: 5, block: 8 }, budget, true);
  assert.ok(mixed.bytes.length <= budget);
  assert.ok(mixedPlain.bytes.length <= budget);
  assert.ok(fixedMiddle.bytes.length <= budget);
  assert.ok(fixedFine.bytes.length <= budget);
  assert.deepEqual(decode(mixed.bytes).raster.valid, raster.valid);
  (report.budgets as Record<string, unknown>)[String(budget)] = {
    mixedSeamAware: rowFor('mixed-seam-aware', mixed),
    mixedLocalRankingOnly: rowFor('mixed-local-ranking-only', mixedPlain),
    fixedMiddle: rowFor('fixed-level4-block16', fixedMiddle),
    fixedFine: rowFor('fixed-level5-block8', fixedFine),
  };
  if (budget === artifactBudget) {
    artifactMixed = mixed.bytes;
    artifactFixed = fixedFine.bytes;
    writeFileSync(resolve(outDir, 'mixed-budget.cwv'), mixed.bytes);
    writeFileSync(resolve(outDir, 'fixed-fine-budget.cwv'), fixedFine.bytes);
    writeFileSync(resolve(outDir, 'seam-report.json'),
      JSON.stringify(seamReport(raster, mixed.bytes), null, 2) + '\n');
    writeFileSync(resolve(outDir, 'segments.json'),
      JSON.stringify(segmentIndex(mixed.bytes).segments.map(s => ({ ...s })), null, 2) + '\n');
  }
}

// Artifacts: full reconstructions and seam-local crops at the chosen quota.
assert.ok(artifactMixed && artifactFixed);
const mixedAtBudget = decode(artifactMixed).raster;
const fixedAtBudget = decode(artifactFixed).raster;
writeFileSync(resolve(outDir, 'original-full.pgm'), emitPgm(raster, 'image'));
writeFileSync(resolve(outDir, 'mixed-full.pgm'), emitPgm(mixedAtBudget, 'image'));
writeFileSync(resolve(outDir, 'fixed-fine-full.pgm'), emitPgm(fixedAtBudget, 'image'));
const crops: Record<string, { rect: { x: number; y: number; width: number; height: number } }> = {
  'seam-v-branch': { rect: { x: 40, y: 33, width: 17, height: 19 } },
  'seam-h-branch': { rect: { x: 58, y: 13, width: 20, height: 15 } },
};
for (const [name, area] of Object.entries(crops)) {
  writeFileSync(resolve(outDir, `original-${name}.pgm`), emitPgm(crop(raster, area.rect), 'image'));
  writeFileSync(resolve(outDir, `mixed-${name}.pgm`), emitPgm(crop(mixedAtBudget, area.rect), 'image'));
  writeFileSync(resolve(outDir, `fixed-${name}.pgm`), emitPgm(crop(fixedAtBudget, area.rect), 'image'));
  writeFileSync(resolve(outDir, `mixed-${name}-mask.pgm`), emitPgm(crop(mixedAtBudget, area.rect), 'mask'));
}

writeFileSync(resolve(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');

// Console summary table.
const table = (report.budgets as Record<string, Record<string, ReturnType<typeof rowFor>>>);
console.log('mixed-layout comparison  (odd frame ' + raster.width + 'x' + raster.height + ')');
console.log(`full lossless bytes: mixed=${fullMixed.bytes.length} (${fullMixed.packetCount} segments), `
  + `fixed-fine=${fullFixedFine.bytes.length} (${fullFixedFine.packetCount})`);
for (const [budget, rows] of Object.entries(table)) {
  console.log(`\nbudget ${budget}:`);
  for (const [label, row] of Object.entries(rows)) {
    console.log(`  ${label.padEnd(26)} bytes=${String(row.bytes).padStart(5)} pk=${String(row.packets).padStart(3)} `
      + `MAE=${(row.fullMeanAbsoluteError ?? 0).toFixed(2).padStart(6)} `
      + `branchH=${(row.branchHGradientMAE ?? NaN).toFixed(2).padStart(6)} (${row.branchHPairedEdges}p/${row.branchHUnobservedEdges}miss) `
      + `branchV=${(row.branchVGradientMAE ?? NaN).toFixed(2).padStart(6)} (${row.branchVPairedEdges}p/${row.branchVUnobservedEdges}miss) `
      + `wholeV=${(row.verticalWholeGradientMAE ?? NaN).toFixed(2)}`);
  }
}
console.log('\nartifacts and report written to', outDir);
console.log('  scene.json mix.json report.json seam-report.json segments.json *.pgm *.cwv');

// Gate: the seam report must account for the planted missing seam samples and
// the joint both-side schedule must not worsen the vertical crossing relative
// to the same layouts ranked without seam evidence at the artifact budget.
const artifactRows = table[String(artifactBudget)];
const awareV = artifactRows['mixedSeamAware'].verticalWholeGradientMAE!;
const plainV = artifactRows['mixedLocalRankingOnly'].verticalWholeGradientMAE!;
console.log(`\ngate@${artifactBudget}: seam-aware whole-vertical gradient MAE=${awareV.toFixed(3)} vs local-only=${plainV.toFixed(3)}`);
assert.ok(artifactRows['mixedSeamAware'].verticalWholeUnobservedEdges >= 2, 'missing seam samples excluded from truth');
assert.ok(awareV < plainV, 'joint seam evidence must preserve the crossing texture better than local-only ranking');
console.log('gate passed: joint seam evidence does not lose the crossing texture');
console.log('MIXED DEMO OK');
