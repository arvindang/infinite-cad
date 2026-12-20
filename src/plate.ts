// Print plate layout and print facts: every printed part (not `reference`), `print.qty` copies each,
// laid on its `print.down` face, spun by `print.spin`, packed on the bed with gaps, centered on
// x = 0, y = 0. Environment-neutral: the Worker (print facts for the agent), the viewer's Plate view
// and the plate 3MF export all run it on the built meshes.
//
// The down face's outward normal comes from the built mesh (area-weighted over its triangles, so a
// pocket floor or a hole floor points the way the solid does); if the face isn't in the mesh, from the
// analytic face frame when the caller passes `features`. Parts without `print` keep the modelled
// orientation.

import { type BodyMesh, type BuildResult, apply, localFaceFrame, mul } from "./geometry.ts";
import { type CadDoc, type Part, type Vec3, formatRef, instanceCount, parseRef } from "./schema.ts";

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
/** Downward faces steeper than this from vertical need support. */
const OVERHANG_COS = Math.cos(Math.PI / 4);
/** Above the bed by more than this, a downward face is an overhang (mm). */
const BED_EPS = 0.05;

/** What plate and print facts need from a build: the meshes, and (optionally) the feature frames. */
export type PlateBuild = Pick<BuildResult, "bodies"> & Partial<Pick<BuildResult, "features">>;

type M4 = number[];
const I4 = (): M4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const norm = (a: Vec3): Vec3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Rotation about a unit axis by an angle (radians), column-major. */
function axisAngle(u: Vec3, a: number): M4 {
  const c = Math.cos(a), s = Math.sin(a), t = 1 - c, [x, y, z] = u;
  return [
    t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0,
    t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0,
    t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0,
    0, 0, 0, 1,
  ];
}

/** The smallest rotation taking unit vector n to -Z. */
function downRotation(n: Vec3): M4 {
  const d = -n[2]; // n · (0,0,-1)
  if (d > 1 - 1e-9) return I4();
  if (d < -1 + 1e-9) return axisAngle([1, 0, 0], Math.PI);
  const axis = norm([-n[1], n[0], 0]); // n × (0,0,-1)
  return axisAngle(axis, Math.acos(Math.max(-1, Math.min(1, d))));
}

/** The mesh ref a print.down names: pattern instance 1 when it doesn't say. */
function meshRefOf(part: Part, down: string): string | null {
  const r = parseRef(down);
  const f = r && part.features.find((x) => x.id === r.id);
  if (!r || !r.role || !f) return null;
  return formatRef(r.id, instanceCount(f.pattern) > 1 ? (r.instance ?? 1) : undefined, r.role);
}

interface DownFace { normal: Vec3; tris: Set<number> | null }

/** Outward normal of the down face: from its triangles in the mesh, else from the analytic frame. */
function downFace(part: Part, body: BodyMesh, build: PlateBuild): DownFace | null {
  const ref = part.print && meshRefOf(part, part.print.down);
  if (!ref) return null;
  const li = body.refs.indexOf(ref);
  if (li >= 0) {
    const p = body.positions, ix = body.triVerts;
    const sum: Vec3 = [0, 0, 0];
    const tris = new Set<number>();
    for (let t = 0; t < body.triRef.length; t++) {
      if (body.triRef[t] !== li) continue;
      tris.add(t);
      const a = ix[t * 3] * 3, b = ix[t * 3 + 1] * 3, c = ix[t * 3 + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      sum[0] += uy * vz - uz * vy; sum[1] += uz * vx - ux * vz; sum[2] += ux * vy - uy * vx;
    }
    if (Math.hypot(...sum) > 1e-12) return { normal: norm(sum), tris };
  }
  const r = parseRef(part.print!.down)!;
  const fb = build.features?.[r.id];
  const inst = fb?.instances[(r.instance ?? 1) - 1];
  const lf = fb && inst ? localFaceFrame(fb.feature, r.role!, inst.holeDepth) : null;
  if (!fb || !inst || !lf) return null;
  const n = apply(mul(inst.matrix as M4, lf), [0, 0, 1], 0);
  return { normal: norm(fb.op === "subtract" ? [-n[0], -n[1], -n[2]] : n), tris: null };
}

export interface Oriented {
  /** Rotation (no translation) from model to print orientation, spin included. */
  rot: M4;
  min: Vec3;
  max: Vec3;
  /** False when the part has print.down but that face couldn't be found (left as modelled). */
  found: boolean;
  /** The down face's triangles sit on the bed (nothing of the part lies lower). */
  onBed: boolean;
}

/** How a part sits for printing: its down face to -Z, spun, and its bounding box in that frame. */
export function orient(part: Part, body: BodyMesh, build: PlateBuild): Oriented {
  const face = part.print ? downFace(part, body, build) : null;
  let rot = face ? downRotation(face.normal) : I4();
  const spin = part.print?.spin ?? 0;
  if (spin) rot = mul(axisAngle([0, 0, 1], (spin * Math.PI) / 180), rot);
  const p = body.positions;
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const z = new Float64Array(p.length / 3);
  for (let v = 0; v < p.length; v += 3) {
    const q = apply(rot, [p[v], p[v + 1], p[v + 2]]);
    z[v / 3] = q[2];
    for (let k = 0; k < 3; k++) { if (q[k] < min[k]) min[k] = q[k]; if (q[k] > max[k]) max[k] = q[k]; }
  }
  let onBed = true;
  if (face?.tris) {
    const ix = body.triVerts;
    let low = Infinity;
    for (const t of face.tris) for (let k = 0; k < 3; k++) low = Math.min(low, z[ix[t * 3 + k]]);
    onBed = low - min[2] <= BED_EPS;
  }
  return { rot, min, max, found: !part.print || !!face, onBed };
}

export interface PrintFacts {
  /** [x, y, z] mm in print orientation. */
  size: Vec3;
  /** Area of downward faces steeper than 45° that aren't on the bed: what needs support. */
  overhang_area_mm2: number;
  /** The footprint fits the bed. */
  fits: boolean;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Print facts for one part with `print`, or null when it didn't build. */
export function printFacts(part: Part, build: PlateBuild, bed: [number, number] = DEFAULT_BED): PrintFacts | null {
  const body = build.bodies.find((b) => b.bodyId === part.id);
  if (!body || !part.print) return null;
  const o = orient(part, body, build);
  const p = body.positions, ix = body.triVerts, R = o.rot;
  let overhang = 0;
  for (let t = 0; t < ix.length / 3; t++) {
    const a = ix[t * 3] * 3, b = ix[t * 3 + 1] * 3, c = ix[t * 3 + 2] * 3;
    const A = apply(R, [p[a], p[a + 1], p[a + 2]]), B = apply(R, [p[b], p[b + 1], p[b + 2]]), C = apply(R, [p[c], p[c + 1], p[c + 2]]);
    const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2], vx = C[0] - A[0], vy = C[1] - A[1], vz = C[2] - A[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12 || -nz / len <= OVERHANG_COS) continue;
    if ((A[2] + B[2] + C[2]) / 3 - o.min[2] <= BED_EPS) continue;
    overhang += len / 2;
  }
  const size = o.max.map((v, i) => r3(v - o.min[i])) as Vec3;
  return { size, overhang_area_mm2: r1(overhang), fits: size[0] <= bed[0] + 1e-6 && size[1] <= bed[1] + 1e-6 };
}

/**
 * Warnings about print setup, worded like the build warnings: a down face that isn't in the built
 * part or doesn't touch the bed, and (only when some part has `print`) printable parts without one.
 */
export function printWarnings(doc: CadDoc, build: PlateBuild | null): string[] {
  const out: string[] = [];
  const any = doc.parts.some((p) => p.print);
  for (const p of doc.parts) {
    if (p.reference) continue;
    if (!p.print) {
      if (any) out.push(`${p.id}: no print face; it goes on the plate as modelled (set print.down)`);
      continue;
    }
    const body = build?.bodies.find((b) => b.bodyId === p.id);
    if (!body) continue;
    const o = orient(p, body, build!);
    if (!o.found) out.push(`${p.id}: print.down "${p.print.down}" isn't in the built part; it goes on the plate as modelled`);
    else if (!o.onBed) out.push(`${p.id}: print.down "${p.print.down}" doesn't touch the bed; another face sits lower`);
  }
  return out;
}

/** Translation then rotation: the column-major matrix of T(t)·R. */
function placed(R: M4, t: Vec3): M4 {
  const m = [...R];
  m[12] = t[0]; m[13] = t[1]; m[14] = t[2];
  return m;
}

export function plateLayout(doc: CadDoc, res: PlateBuild, bed: [number, number] = DEFAULT_BED): PlateLayout {
  interface Item { part: string; copy: number; qty: number; o: Oriented; w: number; d: number }
  const items: Item[] = [];
  for (const p of doc.parts) {
    if (p.reference) continue;
    const body = res.bodies.find((b) => b.bodyId === p.id);
    if (!body || !body.positions.length) continue;
    const o = orient(p, body, res);
    const qty = p.print?.qty ?? 1;
    for (let copy = 1; copy <= qty; copy++) items.push({ part: p.id, copy, qty, o, w: o.max[0] - o.min[0], d: o.max[1] - o.min[1] });
  }
  // Shelf packing, deepest first: fill a row left to right, then start the next row behind it.
  const order = [...items].sort((a, b) => b.d - a.d || b.w - a.w);
  const placements: PlatePlacement[] = [];
  const overflow: string[] = [];
  const slots: { item: Item; x: number; y: number }[] = [];
  let x = 0, y = 0, shelf = 0;
  for (const it of order) {
    const name = it.qty > 1 ? `${it.part}:${it.copy}` : it.part;
    if (it.w > bed[0] || it.d > bed[1]) { overflow.push(name); continue; }
    if (x > 0 && x + it.w > bed[0]) { y += shelf + PLATE_GAP; x = 0; shelf = 0; }
    if (y + it.d > bed[1]) { overflow.push(name); continue; }
    slots.push({ item: it, x, y });
    x += it.w + PLATE_GAP;
    shelf = Math.max(shelf, it.d);
  }
  // Center what was placed on x = 0, y = 0.
  let maxX = 0, maxY = 0;
  for (const s of slots) { maxX = Math.max(maxX, s.x + s.item.w); maxY = Math.max(maxY, s.y + s.item.d); }
  for (const { item: it, x: sx, y: sy } of slots) {
    const t: Vec3 = [sx - maxX / 2 - it.o.min[0], sy - maxY / 2 - it.o.min[1], -it.o.min[2]];
    placements.push({ part: it.part, copy: it.copy, matrix: placed(it.o.rot, t) });
  }
  // Stable output: tree order, then copy.
  const rank = new Map(doc.parts.map((p, i) => [p.id, i]));
  placements.sort((a, b) => rank.get(a.part)! - rank.get(b.part)! || a.copy - b.copy);
  return { placements, bed, overflow };
}
