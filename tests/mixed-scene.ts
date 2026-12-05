
import { parseRaster, type Raster } from '../src/raster.js';
import type { MixInput } from '../src/mixed/spec.js';

export const MIXED_WIDTH = 97; // odd width: the vertical split at x=48 is asymmetric (48 + 49)
export const MIXED_HEIGHT = 61;
export const HORIZON_Y = 20; // flat night sky above, dense bark below
export const SEAM_X = 48; // horizontal-grain layout meets diagonal-grain layout here

/**
 * Deterministic odd-width camera frame for the mixed-layout comparison.
 *
 *  - top strip:平整夜空 (flat sky -> uniform analysis, shallow scale, big tiles)
 *  - bottom-left: dense horizontal bark striations (horizontal-oriented analysis)
 *  - bottom-right: slanted grain with fine cracks (diagonal-oriented analysis)
 *  - a key branch crosses the horizontal sky/bark boundary near x=66
 *  - a second key branch crosses the vertical two-layout boundary near (48,40)
 *  - missing samples sit next to seams away from the protected narrow segments
 */
export function mixedScene(): { raster: Raster; input: MixInput } {
  const width = MIXED_WIDTH;
  const height = MIXED_HEIGHT;
  const depth = 10;
  const max = (1 << depth) - 1;
  const pixels: (number | null)[] = new Array(width * height).fill(0);
  const noise = (x: number, y: number, salt: number) =>
    ((x * 73856093 ^ y * 19349663 ^ salt * 83492791) >>> 0) % 1000 / 1000;
  const hash2 = (x: number, y: number, salt: number) => {
    let h = (x * 374761393 + y * 668265263 + salt * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let value: number;
      if (y < HORIZON_Y) {
        // Flat, even night sky: faint gradient plus very low grain.
        value = 40 + y * 1.1 + noise(x, y, 1) * 3;
      } else if (x < SEAM_X) {
        // Dense horizontal striations: phase driven mainly by y.
        const stripe = Math.sin(y * 2.1 + Math.sin(x * 0.28) * 0.8) * 38;
        const fine = Math.sin(y * 7.3 + x * 0.31) * 15
          + Math.sin(y * 13.7 + x * 0.13) * 7 + (noise(x, y, 3) - 0.5) * 22;
        value = 200 + stripe + fine;
        if ((x + Math.floor(y * 0.45)) % 6 === 0) {
          value -= 30; // narrow vertical cracks
        }
        // Irregular dark bark pits.
        if (hash2(x, y, 21) > 0.93) {
          value -= 40 * hash2(x, y, 22);
        }
      } else {
        // Slanted grain on the right with stronger high-frequency content.
        const grain = Math.sin((x * 1.05 + y * 2.3) * 0.92) * 42;
        const fine = Math.sin((x * 2.6 - y * 3.4) * 1.6) * 13
          + Math.sin((x * 5.1 + y * 1.7) * 2.1) * 6 + (noise(x, y, 5) - 0.5) * 24;
        value = 192 + grain + fine;
        if ((Math.floor((x * 0.7 + y * 1.3)) % 9) === 0) {
          value -= 26; // slanted cracks
        }
        if (hash2(x, y, 31) > 0.92) {
          value -= 44 * hash2(x, y, 32);
        }
      }
      pixels[y * width + x] = Math.max(0, Math.min(max, Math.round(value)));
    }
  }

  // Render a clean continuous stroke by distance to the segment; a single
  // assignment per pixel keeps the core from being overwritten by overlap.
  const drawBranch = (x0: number, y0: number, x1: number, y1: number, thickness: number, salt: number) => {
    const minX = Math.max(0, Math.floor(Math.min(x0, x1) - thickness - 1));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1) + thickness + 1));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1) - thickness - 1));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1) + thickness + 1));
    const dx = x1 - x0;
    const dy = y1 - y0;
    const lengthSq = dx * dx + dy * dy;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        let t = ((px - x0) * dx + (py - y0) * dy) / lengthSq;
        t = Math.max(0, Math.min(1, t));
        const cx = x0 + t * dx;
        const cy = y0 + t * dy;
        const dist = Math.hypot(px - cx, py - cy);
        if (dist > thickness) {
          continue;
        }
        const i = y * width + x;
        const core = dist < thickness * 0.55;
        pixels[i] = core ? 86 + Math.round(noise(x, y, salt) * 20) : 150 + Math.round(noise(x, y, salt + 1) * 14);
      }
    }
  };
  // Key branch crossing the horizontal horizon near (66,20), rising into sky.
  drawBranch(60, 56, 72, 4, 2.2, 11);
  // Key branch crossing the vertical layout seam near (48,42).
  drawBranch(8, 55, 88, 30, 2.4, 17);

  // Missing observations adjacent to seams but outside protected segments.
  const missing: [number, number][] = [
    [16, HORIZON_Y - 1], [16, HORIZON_Y],
    [SEAM_X - 1, 26], [SEAM_X, 26],
    [SEAM_X - 1, 54], [SEAM_X, 54],
  ];
  for (const [x, y] of missing) {
    pixels[y * width + x] = null;
  }

  const raster = parseRaster({
    width, height, depth, pixels,
    regions: [
      { id: 'branch-h', x: 63, y: 17, width: 7, height: 7, weight: 10 },
      { id: 'branch-v', x: 45, y: 37, width: 7, height: 7, weight: 10 },
      { id: 'sky', x: 0, y: 0, width, height: HORIZON_Y, weight: 3 },
    ],
  });

  const input: MixInput = {
    base: { levels: 4, block: 16 },
    zones: [
      { id: 'sky', x: 0, y: 0, width, height: HORIZON_Y, direction: 'uniform', levels: 2, block: 32 },
      { id: 'bark-left', x: 0, y: HORIZON_Y, width: SEAM_X, height: height - HORIZON_Y,
        direction: 'horizontal', levels: 4, block: 10 },
      { id: 'bark-right', x: SEAM_X, y: HORIZON_Y, width: width - SEAM_X, height: height - HORIZON_Y,
        direction: 'diagonal', levels: 4, block: 10 },
    ],
    protect: [
      // Operator floor on the narrow crossing ranges; both sides of each seam
      // are covered because the rectangles straddle the boundary.
      { region: 'branch-h', source: 'region' as const, minLevels: 3 },
      { region: 'branch-v', source: 'region' as const, minLevels: 5, maxBlock: 10 },
    ],
  };
  return { raster, input };
}

export const headlineSegments = [
  { seamId: 'seam-sky-bark-right-h', regionId: 'branch-h' },
  { seamId: 'seam-bark-left-bark-right-v', regionId: 'branch-v' },
] as const;
