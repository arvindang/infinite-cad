// Interference and clearance between parts. Environment-neutral like src/geometry.ts: the caller
// passes an initialized manifold-3d toplevel and the BuildResult bodies (Worker, browser Web Worker, node).
//
// Each body mesh becomes a Manifold again with faceID = a model-wide ref index, so the faces of an
// intersection (A ∩ B is bounded by A's faces inside B and B's faces inside A) name the refs that clash.
// Placements (an optional matrix per part) move parts without rebuilding them: motion sweeps reuse
// one PartSolids and call clashes() once per pose.

import type { Manifold, ManifoldToplevel, Mat4 } from "manifold-3d/manifold";
import type { BodyMesh } from "./geometry.ts";
import { parseRef, type Vec3 } from "./schema.ts";

/** Overlaps at or below this are touching faces and float noise, not clashes. */
export const MIN_CLASH_MM3 = 0.01;
/** Faces of an overlap with less area than this are edges brushing it, not faces in it. */
const MIN_REF_AREA = 1e-4;
const MAX_REFS_PER_PART = 8;

export interface Box3 { min: Vec3; max: Vec3 }
/** Per-part matrix (column-major 4x4, local -> world, like Manifold's Mat4). Parts not listed stay put. */
export type Placements = Record<string, Mat4 | undefined>;

export interface Clash {
  parts: [string, string];
  volume_mm3: number;
  /** Faces of either part that bound the overlap, largest first: part a's, then part b's. */
  refs: string[];
  bbox: Box3;
  /** The overlap solid itself, when asked for (the viewer draws it). */
  mesh?: { positions: Float32Array; triVerts: Uint32Array };
}

interface Solid { m: Manifold; bbox: Box3; body: BodyMesh; offset: number }

export interface PartSolids {
  /** Part ids in body order. */
  ids: string[];
  /** Model-wide ref list: faceID -> ref. */
  refs: string[];
  delete(): void;
  /** @internal */
  readonly w: ManifoldToplevel;
  /** @internal */
  readonly byId: Map<string, Solid>;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const rv = (v: ArrayLike<number>) => [r3(v[0]), r3(v[1]), r3(v[2])] as Vec3;

function meshBox(p: ArrayLike<number>): Box3 {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3)
    for (let k = 0; k < 3; k++) {
      const v = p[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  return { min, max };
}
function xform(m: Mat4 | undefined, p: Vec3): Vec3 {
  if (!m) return p;
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}
function placedBox(b: Box3, m?: Mat4): Box3 {
  if (!m) return b;
  const out: Box3 = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
    const q = xform(m, [x, y, z]);
    for (let k = 0; k < 3; k++) { out.min[k] = Math.min(out.min[k], q[k]); out.max[k] = Math.max(out.max[k], q[k]); }
  }
  return out;
}
const boxesOverlap = (a: Box3, b: Box3) => [0, 1, 2].every((k) => a.min[k] < b.max[k] && b.min[k] < a.max[k]);
/** Distance between two boxes (0 when they touch or overlap): a lower bound on any gap between what's inside them. */
function boxGap(a: Box3, b: Box3): number {
  let s = 0;
  for (let k = 0; k < 3; k++) {
    const d = Math.max(0, a.min[k] - b.max[k], b.min[k] - a.max[k]);
    s += d * d;
  }
  return Math.sqrt(s);
}

/** Rebuild Manifolds from the build's body meshes (only the listed parts, if given). Call delete() when done. */
export function partSolids(w: ManifoldToplevel, bodies: BodyMesh[], only?: Iterable<string>): PartSolids {
  const want = only ? new Set(only) : null;
  const refs: string[] = [];
  const byId = new Map<string, Solid>();
  const ids: string[] = [];
  try {
    for (const body of bodies) {
      if (want && !want.has(body.bodyId)) continue;
      const offset = refs.length;
      refs.push(...body.refs);
      const n = body.triRef.length;
      const faceID = new Uint32Array(n);
      for (let t = 0; t < n; t++) faceID[t] = offset + body.triRef[t];
      const mesh = new w.Mesh({ numProp: 3, vertProperties: body.positions, triVerts: body.triVerts, faceID });
      let m = new w.Manifold(mesh);
      if (m.status() !== "NoError") {
        m.delete();
        mesh.merge();
        m = new w.Manifold(mesh);
      }
      byId.set(body.bodyId, { m, bbox: meshBox(body.positions), body, offset });
      ids.push(body.bodyId);
    }
  } catch (e) {
    for (const s of byId.values()) s.m.delete();
    throw e;
  }
  return {
    ids, refs, w, byId,
    delete() {
      for (const s of byId.values()) { try { s.m.delete(); } catch { /* freed */ } }
      byId.clear();
    },
  };
}

export interface ClashOptions {
  placements?: Placements;
  /** Report overlaps larger than this (mm³). Default MIN_CLASH_MM3. */
  minVolume?: number;
  /** Include each overlap's mesh (for drawing). */
  mesh?: boolean;
  /** Only pairs that involve at least one of these parts (e.g. the parts a joint moves). */
  involving?: Iterable<string>;
}

/** Every pair of parts whose solids overlap by more than minVolume, largest first. Pairs whose boxes don't overlap are skipped without a boolean. */
export function clashes(s: PartSolids, opts: ClashOptions = {}): Clash[] {
  const min = opts.minVolume ?? MIN_CLASH_MM3;
  const P = opts.placements ?? {};
  const inv = opts.involving ? new Set(opts.involving) : null;
  const boxes = new Map(s.ids.map((id) => [id, placedBox(s.byId.get(id)!.bbox, P[id])]));
  const placed = new Map<string, Manifold>();
  const garbage: Manifold[] = [];
  const solid = (id: string) => {
    let m = placed.get(id);
    if (!m) {
      const base = s.byId.get(id)!.m;
      m = P[id] ? base.transform(P[id]!) : base;
      if (m !== base) garbage.push(m);
      placed.set(id, m);
    }
    return m;
  };
  const out: Clash[] = [];
  try {
    for (let i = 0; i < s.ids.length; i++)
      for (let j = i + 1; j < s.ids.length; j++) {
        const a = s.ids[i], b = s.ids[j];
        if (inv && !inv.has(a) && !inv.has(b)) continue;
        if (!boxesOverlap(boxes.get(a)!, boxes.get(b)!)) continue;
        const x = solid(a).intersect(solid(b));
        garbage.push(x);
        const volume = x.volume();
        if (!(volume > min)) continue;
        out.push(describe(s, a, b, x, volume, !!opts.mesh));
      }
  } finally {
    for (const g of garbage) { try { g.delete(); } catch { /* freed */ } }
  }
  return out.sort((p, q) => q.volume_mm3 - p.volume_mm3);
}

function describe(s: PartSolids, a: string, b: string, x: Manifold, volume: number, withMesh: boolean): Clash {
  const g = x.getMesh();
  const np = g.numProp, vp = g.vertProperties, tv = g.triVerts;
  const area = new Map<number, number>();
  for (let t = 0; t < g.numTri; t++) {
    const ia = tv[3 * t] * np, ib = tv[3 * t + 1] * np, ic = tv[3 * t + 2] * np;
    const ux = vp[ib] - vp[ia], uy = vp[ib + 1] - vp[ia + 1], uz = vp[ib + 2] - vp[ia + 2];
    const wx = vp[ic] - vp[ia], wy = vp[ic + 1] - vp[ia + 1], wz = vp[ic + 2] - vp[ia + 2];
    const ar = Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) / 2;
    const id = g.faceID[t];
    area.set(id, (area.get(id) ?? 0) + ar);
  }
  const A = s.byId.get(a)!;
  const owner = (id: number) => (id >= A.offset && id < A.offset + A.body.refs.length ? a : b);
  const faces = (part: string) =>
    [...area].filter(([id, ar]) => ar > MIN_REF_AREA && s.refs[id] !== undefined && owner(id) === part)
      .sort((p, q) => q[1] - p[1]).slice(0, MAX_REFS_PER_PART).map(([id]) => s.refs[id]);
  const bb = x.boundingBox();
  const clash: Clash = { parts: [a, b], volume_mm3: r3(volume), refs: [...faces(a), ...faces(b)], bbox: { min: rv(bb.min), max: rv(bb.max) } };
  if (withMesh) {
    const positions = new Float32Array(g.numVert * 3);
    for (let v = 0; v < g.numVert; v++) for (let k = 0; k < 3; k++) positions[v * 3 + k] = vp[v * np + k];
    clash.mesh = { positions, triVerts: new Uint32Array(tv) };
  }
  return clash;
}

/** One-shot: rebuild, find clashes, free. For repeated poses keep a PartSolids and call clashes(). */
export function interference(w: ManifoldToplevel, bodies: BodyMesh[], opts: ClashOptions = {}): Clash[] {
  if (bodies.length < 2) return [];
  const s = partSolids(w, bodies);
  try {
    return clashes(s, opts);
  } finally {
    s.delete();
  }
}

/** Short warning line for a clash, e.g. `parts "lid" and "base" overlap 0.42 mm³ (lid.bottom, base.top)`. */
export const clashWarning = (c: Clash) =>
  `parts "${c.parts[0]}" and "${c.parts[1]}" overlap ${c.volume_mm3} mm³${c.refs.length ? ` (${c.refs.join(", ")})` : ""}`;

// ---------- clearance ----------

/** Does body ref `r` (e.g. "mount-holes:2.wall") fall under link ref `q` (part, feature, feature:n, feature.role, feature:n.role)? */
export function refCovers(q: string, r: string, partId: string): boolean {
  if (q === partId) return true;
  const a = parseRef(q), b = parseRef(r);
  if (!a || !b || a.id !== b.id) return false;
  if (a.instance != null && a.instance !== (b.instance ?? 1)) return false;
  return !a.role || a.role === b.role;
}

/**
 * Smallest distance (mm) between part a and part b, or between the faces of each that fall under
 * refsA / refsB (any ref form; a part id means the whole part). 0 when they touch or overlap.
 * An exact triangle-to-triangle distance over a BVH of each side; whole parts whose surfaces don't
 * meet but whose boxes nest get one boolean to tell "inside" (0) from "clear".
 * Returns null if a part isn't in `s` or no face matches.
 */
export function minGap(s: PartSolids, a: string, b: string, refsA?: string[], refsB?: string[], placements: Placements = {}): number | null {
  const A = s.byId.get(a), B = s.byId.get(b);
  if (!A || !B) return null;
  const ta = triangles(A.body, a, refsA, placements[a]), tb = triangles(B.body, b, refsB, placements[b]);
  if (!ta.length || !tb.length) return null;
  const gap = meshGap(ta, tb);
  const whole = (refs: string[] | undefined, id: string) => !refs?.length || refs.includes(id);
  if (gap > 0 && whole(refsA, a) && whole(refsB, b)) {
    const ba = placedBox(A.bbox, placements[a]), bb = placedBox(B.bbox, placements[b]);
    const inside = (x: Box3, y: Box3) => [0, 1, 2].every((k) => x.min[k] >= y.min[k] && x.max[k] <= y.max[k]);
    if (inside(ba, bb) || inside(bb, ba)) {
      const garbage: Manifold[] = [];
      const place = (m: Manifold, id: string) => (placements[id] ? (garbage.push(m.transform(placements[id]!)), garbage[garbage.length - 1]) : m);
      try {
        const x = place(A.m, a).intersect(place(B.m, b));
        garbage.push(x);
        if (x.volume() > MIN_CLASH_MM3) return 0;
      } finally {
        for (const g of garbage) g.delete();
      }
    }
  }
  return r3(gap);
}

type Tri = { p: [Vec3, Vec3, Vec3]; box: Box3; c: Vec3 };

function triangles(body: BodyMesh, part: string, refs: string[] | undefined, m?: Mat4): Tri[] {
  const keep = body.refs.map((r) => !refs?.length || refs.some((q) => refCovers(q, r, part)));
  const P = body.positions, T = body.triVerts, out: Tri[] = [];
  for (let t = 0; t < body.triRef.length; t++) {
    if (!keep[body.triRef[t]]) continue;
    const p = [0, 1, 2].map((k) => xform(m, [P[3 * T[3 * t + k]], P[3 * T[3 * t + k] + 1], P[3 * T[3 * t + k] + 2]])) as [Vec3, Vec3, Vec3];
    const box: Box3 = { min: [0, 1, 2].map((k) => Math.min(p[0][k], p[1][k], p[2][k])) as Vec3, max: [0, 1, 2].map((k) => Math.max(p[0][k], p[1][k], p[2][k])) as Vec3 };
    out.push({ p, box, c: [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2] });
  }
  return out;
}

type Node = { box: Box3; tris?: Tri[]; kids?: [Node, Node] };
const LEAF = 8;

function bvh(tris: Tri[]): Node {
  const box: Box3 = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const t of tris) for (let k = 0; k < 3; k++) { box.min[k] = Math.min(box.min[k], t.box.min[k]); box.max[k] = Math.max(box.max[k], t.box.max[k]); }
  if (tris.length <= LEAF) return { box, tris };
  const ext = [0, 1, 2].map((k) => box.max[k] - box.min[k]);
  const axis = ext[0] >= ext[1] && ext[0] >= ext[2] ? 0 : ext[1] >= ext[2] ? 1 : 2;
  tris.sort((x, y) => x.c[axis] - y.c[axis]);
  const mid = tris.length >> 1;
  return { box, kids: [bvh(tris.slice(0, mid)), bvh(tris.slice(mid))] };
}

/** Exact minimum distance between two triangle soups: dual BVH descent, nearest pairs first, pruned by the best so far. */
export function meshGap(ta: Tri[], tb: Tri[]): number {
  let best = Infinity;
  const visit = (x: Node, y: Node) => {
    if (best === 0 || boxGap(x.box, y.box) >= best) return;
    if (x.tris && y.tris) {
      for (const p of x.tris)
        for (const q of y.tris) {
          if (boxGap(p.box, q.box) >= best) continue;
          best = Math.min(best, triTri(p.p, q.p));
          if (best === 0) return;
        }
      return;
    }
    const size = (n: Node) => (n.box.max[0] - n.box.min[0]) + (n.box.max[1] - n.box.min[1]) + (n.box.max[2] - n.box.min[2]);
    const pairs: [Node, Node][] = !y.kids || (x.kids && size(x) >= size(y)) ? x.kids!.map((k) => [k, y] as [Node, Node]) : y.kids.map((k) => [x, k] as [Node, Node]);
    pairs.sort((p, q) => boxGap(p[0].box, p[1].box) - boxGap(q[0].box, q[1].box));
    for (const [p, q] of pairs) visit(p, q);
  };
  visit(bvh(ta), bvh(tb));
  return best;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

function triTri(a: [Vec3, Vec3, Vec3], b: [Vec3, Vec3, Vec3]): number {
  for (let i = 0; i < 3; i++) {
    if (segHitsTri(a[i], a[(i + 1) % 3], b) || segHitsTri(b[i], b[(i + 1) % 3], a)) return 0;
  }
  let d = Infinity;
  for (let i = 0; i < 3; i++) {
    d = Math.min(d, dist(a[i], closestOnTri(a[i], b)), dist(b[i], closestOnTri(b[i], a)));
    for (let j = 0; j < 3; j++) d = Math.min(d, segSeg(a[i], a[(i + 1) % 3], b[j], b[(j + 1) % 3]));
  }
  return d;
}

/** Closest point on triangle abc to p (Ericson, Real-Time Collision Detection 5.1.5). */
function closestOnTri(p: Vec3, [a, b, c]: [Vec3, Vec3, Vec3]): Vec3 {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]]; }
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]]; }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])];
  }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  return [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
}

/** Distance between segments p1q1 and p2q2 (Ericson 5.1.9). */
function segSeg(p1: Vec3, q1: Vec3, p2: Vec3, q2: Vec3): number {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s: number, t: number;
  if (a <= 1e-12 && e <= 1e-12) return dist(p1, p2);
  if (a <= 1e-12) { s = 0; t = clamp01(f / e); }
  else {
    const c = dot(d1, r);
    if (e <= 1e-12) { t = 0; s = clamp01(-c / a); }
    else {
      const b = dot(d1, d2), den = a * e - b * b;
      s = den > 1e-12 ? clamp01((b * f - c * e) / den) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = clamp01(-c / a); }
      else if (t > 1) { t = 1; s = clamp01((b - c) / a); }
    }
  }
  return dist([p1[0] + d1[0] * s, p1[1] + d1[1] * s, p1[2] + d1[2] * s], [p2[0] + d2[0] * t, p2[1] + d2[1] * t, p2[2] + d2[2] * t]);
}

/** Does segment pq cross triangle abc (Möller–Trumbore, both directions)? */
function segHitsTri(p: Vec3, q: Vec3, [a, b, c]: [Vec3, Vec3, Vec3]): boolean {
  const d = sub(q, p), e1 = sub(b, a), e2 = sub(c, a);
  const h = cross(d, e2), det = dot(e1, h);
  if (Math.abs(det) < 1e-12) return false;
  const f = 1 / det, s = sub(p, a), u = f * dot(s, h);
  if (u < 0 || u > 1) return false;
  const qq = cross(s, e1), v = f * dot(d, qq);
  if (v < 0 || u + v > 1) return false;
  const t = f * dot(e2, qq);
  return t >= 0 && t <= 1;
}
