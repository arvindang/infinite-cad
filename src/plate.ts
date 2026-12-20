// Print plate layout: every printed part (not `reference`), `print.qty` copies each, laid on its
// `print.down` face, spun by `print.spin`, packed on the bed with gaps, centered on x = 0, y = 0.
// Environment-neutral (shared by the viewer's Plate view and the plate 3MF export).
//
// STUB from the shared contract: lays parts out in a row in their modelled orientation. The
// print-orientation work replaces the body; keep the signature.

import type { BuildResult } from "./geometry.ts";
import type { CadDoc } from "./schema.ts";

export interface PlatePlacement {
  part: string;
  /** 1-based copy number (print.qty). */
  copy: number;
  /** Column-major 4x4 taking the part's model coordinates to plate coordinates (bed at z = 0). */
  matrix: number[];
}

export interface PlateLayout {
  placements: PlatePlacement[];
  /** [width, depth] mm of the bed used for packing. */
  bed: [number, number];
  /** Parts (or copies) that didn't fit, as "part" or "part:copy". */
  overflow: string[];
}

export const DEFAULT_BED: [number, number] = [256, 256];
export const PLATE_GAP = 5;

export function plateLayout(doc: CadDoc, res: BuildResult, bed: [number, number] = DEFAULT_BED): PlateLayout {
  const placements: PlatePlacement[] = [];
  let x = 0;
  for (const p of doc.parts) {
    if (p.reference) continue;
    const bb = res.parts[p.id]?.bbox;
    if (!bb) continue;
    for (let copy = 1; copy <= (p.print?.qty ?? 1); copy++) {
      const w = bb.max[0] - bb.min[0];
      const t = [x - bb.min[0], -(bb.min[1] + bb.max[1]) / 2, -bb.min[2]];
      placements.push({ part: p.id, copy, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1] });
      x += w + PLATE_GAP;
    }
  }
  const shift = (x - PLATE_GAP) / 2;
  for (const pl of placements) pl.matrix[12] -= shift;
  return { placements, bed, overflow: [] };
}
