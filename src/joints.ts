// Kinematic joints: kinematics, not physics. The agent declares joints in the tree (`joints`), each
// moving one part about (revolute) or along (prismatic) an axis taken from a face ref; the kernel
// sweeps each joint's range and reports where the moving parts first hit another part.
// Environment-neutral like src/geometry.ts: validation is pure TS (schema.ts calls it), and the sweep
// takes an initialized manifold-3d toplevel and a BuildResult (Worker, browser Web Worker, node).
//
// Angles are degrees, positive by the right-hand rule about the axis direction: a cylinder's +Z
// (bottom to top), a hole's +Z (out of the face it's drilled from), a revolve's +Z, an arc edge's
// extrude +Z, a flat face's outward normal. Values are relative to the pose as modelled (0).

import type { ManifoldToplevel, Mat4 } from "manifold-3d/manifold";
import { type BuildResult, apply, localFaceFrame, mul, zBase } from "./geometry.ts";
import { type Clash, type PartSolids, type Placements, clashes, partSolids } from "./interference.ts";
import {
  type CadDoc, type Feature, type Issue, type Joint, type Vec3,
  ID_RE, arcOf, formatRef, instanceCount, parseRef, planarRoles, profileEdgeIndex, signedArea,
} from "./schema.ts";

export const LIMITS_JOINTS = { joints: 32, revolute: 3600, samples: 24, refine: 6 };

type Add = (path: string, code: Issue["code"], message: string) => void;
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

// ---------- axis surfaces ----------

/** Which kind of axis a face gives: "cylinder" (its axis), "plane" (its normal), or null (no axis). */
export function axisSurface(f: Feature, role: string): "cylinder" | "plane" | null {
  if (planarRoles(f).includes(role)) return "plane";
  if (f.type === "cylinder" && role === "side") return "cylinder";
  if (f.type === "hole" && role === "wall") return "cylinder";
  if (f.type === "extrude") { const i = profileEdgeIndex(f, role); return i >= 0 && f.arcs?.[i] ? "cylinder" : null; }
  if (f.type === "revolve") return profileEdgeIndex(f, role) >= 0 ? "cylinder" : null; // every profile face turns about the revolve axis
  return null;
}

// ---------- validation (called from validate() in schema.ts, on the concrete tree) ----------

/**
 * Checks `doc.joints`. `claim` registers an id in the tree's shared id namespace (duplicates become
 * issues); `features` is every feature in the tree by id.
 */
export function validateJoints(
  doc: CadDoc, add: Add, claim: (id: unknown, path: string) => void,
  features: Map<string, { f: Feature; partId: string }>,
) {
  const joints = doc.joints;
  if (joints == null) return;
  if (!Array.isArray(joints)) { add("joints", "bad_param", 'joints must be an array of {id, type, part, axis, range}'); return; }
  if (joints.length > LIMITS_JOINTS.joints) add("joints", "too_big", `at most ${LIMITS_JOINTS.joints} joints`);
  const parts = new Set((doc.parts ?? []).map((p) => p?.id));
  const movedBy = new Map<string, string>();
  const earlier = new Set<string>();
  joints.forEach((j: Joint, i) => {
    const jp = `joints[${i}]`;
    if (!j || typeof j !== "object" || Array.isArray(j)) { add(jp, "bad_param", "a joint must be {id, type, part, axis, range, follows?, ratio?}"); return; }
    claim(j.id, `${jp}.id`);
    const label = `joint "${j.id}"`;
    if (j.type !== "revolute" && j.type !== "prismatic") add(`${jp}.type`, "bad_param", `${label}: type must be "revolute" (turns about the axis) or "prismatic" (slides along it)`);
    // part
    if (typeof j.part !== "string" || !parts.has(j.part)) add(`${jp}.part`, "unknown_ref", `${label}: part ${JSON.stringify(j.part)} isn't a part in this model${parts.size ? ` (parts: ${[...parts].join(", ")})` : ""}`);
    else if (movedBy.has(j.part)) add(`${jp}.part`, "bad_param", `${label}: part "${j.part}" is already moved by joint "${movedBy.get(j.part)}"; a part has at most one joint (v1 has no chains of parts riding on other parts)`);
    else movedBy.set(j.part, String(j.id));
    // axis
    const r = typeof j.axis === "string" ? parseRef(j.axis) : null;
    const target = r ? features.get(r.id) : undefined;
    if (!r || !r.role) add(`${jp}.axis`, "bad_ref", `${label}: axis must be a face ref like "pin.side" (a round face: its axis) or "base.top" (a flat face: its normal); got ${JSON.stringify(j.axis)}`);
    else if (!target) add(`${jp}.axis`, "unknown_ref", `${label}: axis "${j.axis}": no feature "${r.id}"`);
    else {
      const kind = axisSurface(target.f, r.role);
      const n = instanceCount(target.f.pattern);
      if (kind == null) add(`${jp}.axis`, "bad_ref", `${label}: axis "${j.axis}" has no axis; use a cylinder side, hole wall, revolve face, arc edge or flat face`);
      else if (n > 1 && r.instance == null) add(`${jp}.axis`, "ambiguous_ref", `${label}: "${r.id}" has ${n} instances; use "${r.id}:1.${r.role}" … "${r.id}:${n}.${r.role}"`);
      else if (r.instance != null && r.instance > n) add(`${jp}.axis`, "unknown_ref", `${label}: "${r.id}" has ${n} instance(s), not ${r.instance}`);
    }
    // range
    const rg = j.range;
    if (!Array.isArray(rg) || rg.length !== 2 || !rg.every(isNum)) add(`${jp}.range`, "bad_param", `${label}: range must be [min, max] (${j.type === "prismatic" ? "mm" : "degrees"} from the pose as modelled)`);
    else if (!(rg[0] < rg[1])) add(`${jp}.range`, "bad_param", `${label}: range min must be less than max`);
    else if (j.type === "revolute" && (rg[0] < -LIMITS_JOINTS.revolute || rg[1] > LIMITS_JOINTS.revolute)) add(`${jp}.range`, "bad_param", `${label}: a revolute range stays within [-${LIMITS_JOINTS.revolute}, ${LIMITS_JOINTS.revolute}] degrees`);
    // follows / ratio
    if (j.follows != null) {
      if (typeof j.follows !== "string" || !earlier.has(j.follows)) {
        const self = j.follows === j.id;
        add(`${jp}.follows`, self || joints.some((x) => x?.id === j.follows) ? "forward_ref" : "unknown_ref",
          `${label}: follows ${JSON.stringify(j.follows)} must name a joint listed before this one${self ? " (not itself)" : ""}`);
      }
    }
    if (j.ratio != null) {
      if (!isNum(j.ratio) || j.ratio === 0) add(`${jp}.ratio`, "bad_param", `${label}: ratio must be a non-zero number (value = ratio × the followed joint's value)`);
      else if (j.follows == null) add(`${jp}.ratio`, "bad_param", `${label}: ratio needs follows (the joint it multiplies)`);
    }
    if (typeof j.id === "string" && ID_RE.test(j.id)) earlier.add(j.id);
  });
}

// ---------- axes ----------

export interface JointAxis {
  /** A point on the axis, world mm. */
  origin: Vec3;
  /** Unit direction; positive rotation is right-handed about it, positive slide goes along it. */
  direction: Vec3;
  surface: "cylinder" | "plane";
}

const norm = (a: Vec3): Vec3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Each joint's axis in world coordinates, from the build (null when its feature didn't build). Reads the concrete tree (res.doc). */
export function jointAxes(res: BuildResult): Record<string, JointAxis | null> {
  const out: Record<string, JointAxis | null> = {};
  for (const j of res.doc.joints ?? []) out[j.id] = axisOf(res, j.axis);
  return out;
}

function axisOf(res: BuildResult, axis: string): JointAxis | null {
  const r = parseRef(axis);
  const fb = r?.role ? res.features[r.id] : undefined;
  const inst = fb?.instances[(r!.instance ?? 1) - 1];
  if (!r || !fb || !inst || fb.error) return null;
  const f = fb.feature, M = inst.matrix as number[];
  const kind = axisSurface(f, r.role!);
  if (kind === "cylinder") {
    let local: Vec3 = [0, 0, 0];
    if (f.type === "cylinder") local = [0, 0, zBase(f) + f.height / 2];
    else if (f.type === "hole") local = [0, 0, -(inst.holeDepth ?? 0) / 2];
    else if (f.type === "extrude") {
      const i = profileEdgeIndex(f, r.role!);
      const c = arcOf(f.points[i], f.points[(i + 1) % f.points.length], f.arcs![i]!, Math.sign(signedArea(f.points)) || 1).center;
      local = [c[0], c[1], zBase(f) + f.height / 2];
    }
    return { origin: apply(M, local), direction: norm(apply(M, [0, 0, 1], 0)), surface: "cylinder" };
  }
  if (kind === "plane") {
    const lf = localFaceFrame(f, r.role!, inst.holeDepth);
    if (!lf) return null;
    const F = mul(M, lf);
    const flip = fb.op === "subtract" ? -1 : 1;
    const direction = norm(apply(F, [0, 0, flip], 0));
    // Through the face's centroid in the built mesh when it's there (trimmed faces), else its designed center.
    const ref = formatRef(r.id, fb.instances.length > 1 ? (r.instance ?? 1) : undefined, r.role);
    return { origin: meshCentroid(res, fb.partId, ref) ?? apply(F, [0, 0, 0]), direction, surface: "plane" };
  }
  return null;
}

function meshCentroid(res: BuildResult, part: string, ref: string): Vec3 | null {
  const b = res.bodies.find((x) => x.bodyId === part);
  const li = b ? b.refs.indexOf(ref) : -1;
  if (!b || li < 0) return null;
  const P = b.positions, T = b.triVerts;
  let A = 0;
  const c: Vec3 = [0, 0, 0];
  for (let t = 0; t < b.triRef.length; t++) {
    if (b.triRef[t] !== li) continue;
    const ia = T[3 * t] * 3, ib = T[3 * t + 1] * 3, ic = T[3 * t + 2] * 3;
    const ux = P[ib] - P[ia], uy = P[ib + 1] - P[ia + 1], uz = P[ib + 2] - P[ia + 2];
    const vx = P[ic] - P[ia], vy = P[ic + 1] - P[ia + 1], vz = P[ic + 2] - P[ia + 2];
    const a = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    A += a;
    for (let k = 0; k < 3; k++) c[k] += (a * (P[ia + k] + P[ib + k] + P[ic + k])) / 3;
  }
  return A > 1e-12 ? [c[0] / A, c[1] / A, c[2] / A] : null;
}

// ---------- poses ----------

/** Every joint's value for a set of driving values: drivers default to 0, followers are ratio × what they follow. */
export function jointValues(doc: CadDoc, values: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const j of doc.joints ?? []) {
    out[j.id] = j.follows != null ? (j.ratio ?? 1) * (out[j.follows] ?? 0) : isNum(values[j.id]) ? values[j.id] : 0;
  }
  return out;
}

/** Joints driven by `id`, directly or through other followers, in tree order. */
export function followersOf(doc: CadDoc, id: string): string[] {
  const out: string[] = [];
  const family = new Set([id]);
  for (const j of doc.joints ?? []) if (j.follows != null && family.has(j.follows)) { family.add(j.id); out.push(j.id); }
  return out;
}

/** Column-major matrix for one joint at a value: a turn about the axis (degrees) or a slide along it (mm). */
export function jointMatrix(type: Joint["type"], axis: JointAxis, value: number): Mat4 {
  const [x, y, z] = axis.direction;
  if (type === "prismatic") return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x * value, y * value, z * value, 1];
  const a = (value * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), t = 1 - c;
  const R = [
    t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0,
    t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0,
    t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0,
    0, 0, 0, 1,
  ];
  const o = axis.origin, Ro = apply(R, o);
  R[12] = o[0] - Ro[0]; R[13] = o[1] - Ro[1]; R[14] = o[2] - Ro[2];
  return R as Mat4;
}

/**
 * Per-part placements (column-major, model -> world) for driving values by joint id; followers follow.
 * Parts no joint moves, and joints whose axis didn't build, are left out. Pass `axes` to reuse them.
 */
export function jointPose(res: BuildResult, values: Record<string, number>, axes: Record<string, JointAxis | null> = jointAxes(res)): Placements {
  const doc = res.doc;
  const v = jointValues(doc, values);
  const out: Placements = {};
  for (const j of doc.joints ?? []) {
    const ax = axes[j.id];
    if (ax) out[j.part] = jointMatrix(j.type, ax, v[j.id]);
  }
  return out;
}

// ---------- sweep ----------

export interface JointMotion {
  joint: string;
  type: Joint["type"];
  part: string;
  range: [number, number];
  /** Joints that move with this one (follows chains). */
  followers?: string[];
  /** The whole range is clear. */
  free?: true;
  /** First value (from the modelled pose outward) where a moving part hits another, and what it hits. */
  collides_at?: number;
  with?: [string, string];
  volume_mm3?: number;
  refs?: string[];
  /** A follower driven past its own range, and the driving value where that starts. */
  beyond_range?: { joint: string; at: number };
  /** Why it wasn't checked (axis not built, time budget). */
  unchecked?: string;
}

export interface SweepOptions {
  /** Reuse solids from the build (not deleted here). Otherwise built and freed per call. */
  solids?: PartSolids;
  /** Clashes at the modelled pose: those pairs are ignored (plain interference reports them). Computed when omitted. */
  rest?: Clash[];
  /** Stop checking more joints after this long (ms). Default 4000. */
  budgetMs?: number;
  /** Samples over a range, ends included. Default 24. */
  samples?: number;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/** Values to test from the modelled pose outward: each side nearest-first, as two lists. */
function sides(range: [number, number], n: number): number[][] {
  const [lo, hi] = range;
  const all = Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1));
  if (lo < 0 && hi > 0) return [all.filter((v) => v > 0), all.filter((v) => v < 0).reverse()];
  return lo >= 0 ? [all] : [all.reverse()];
}

/**
 * Sweep each driving joint (followers move with it) through its range, the others at 0, and find
 * the first value where a moved part overlaps another part (beyond any overlap that's there at
 * rest). Coarse samples, then a bisection between the last clear and first hit sample.
 */
export function sweepJoints(w: ManifoldToplevel, res: BuildResult, opts: SweepOptions = {}): JointMotion[] {
  const doc = res.doc;
  const joints = doc.joints ?? [];
  if (!joints.length || res.issues.length) return [];
  const t0 = Date.now();
  const budget = opts.budgetMs ?? 4000;
  const N = Math.max(2, opts.samples ?? LIMITS_JOINTS.samples);
  const axes = jointAxes(res);
  const s = opts.solids ?? partSolids(w, res.bodies);
  const out: JointMotion[] = [];
  try {
    const rest = new Set((opts.rest ?? clashes(s, { involving: joints.map((j) => j.part) })).map((c) => pairKey(c.parts[0], c.parts[1])));
    const byId = new Map(joints.map((j) => [j.id, j]));
    for (const j of joints) {
      if (j.follows != null) continue;
      const followers = followersOf(doc, j.id);
      const m: JointMotion = { joint: j.id, type: j.type, part: j.part, range: [j.range[0], j.range[1]], ...(followers.length ? { followers } : {}) };
      out.push(m);
      const family = [j.id, ...followers];
      const missing = family.find((id) => !axes[id]);
      if (missing) { m.unchecked = `axis "${byId.get(missing)!.axis}" of joint "${missing}" isn't in the built model`; continue; }
      if (Date.now() - t0 > budget) { m.unchecked = "time budget for motion checks ran out"; continue; }
      const moved = new Set(family.map((id) => byId.get(id)!.part));
      if (![...moved].every((p) => s.byId.has(p))) { m.unchecked = "a moving part didn't build"; continue; }
      const hit = (v: number): Clash | null => {
        const P = jointPose(res, { [j.id]: v }, axes);
        const placements: Placements = {};
        for (const p of moved) placements[p] = P[p];
        return clashes(s, { placements, involving: moved }).find((c) => !rest.has(pairKey(c.parts[0], c.parts[1]))) ?? null;
      };
      let best: { at: number; c: Clash } | null = null;
      for (const side of sides(m.range, N)) {
        let clear = m.range[0] <= 0 && m.range[1] >= 0 ? 0 : null;
        for (const v of side) {
          const c = hit(v);
          if (!c) { clear = v; continue; }
          let at = v, found = c;
          if (clear != null) {
            let a = clear, b = v;
            for (let k = 0; k < LIMITS_JOINTS.refine; k++) {
              const mid = (a + b) / 2, cm = hit(mid);
              if (cm) { b = mid; found = cm; } else a = mid;
            }
            at = b;
          }
          if (!best || Math.abs(at) < Math.abs(best.at)) best = { at, c: found };
          break;
        }
      }
      // followers driven past their own range
      for (const id of followers) {
        const f = byId.get(id)!;
        const vals = [m.range[0], m.range[1]].map((v) => jointValues(doc, { [j.id]: v })[id]);
        if (vals.some((v) => v < f.range[0] - 1e-9 || v > f.range[1] + 1e-9)) {
          // where it leaves its range: the driving value nearest 0 that reaches a limit
          const k = jointValues(doc, { [j.id]: 1 })[id];
          const out = (v: number) => k * v < f.range[0] - 1e-9 || k * v > f.range[1] + 1e-9;
          const at = out(0) ? 0 : [f.range[0], f.range[1]].map((lim) => lim / k)
            .filter((x) => x >= m.range[0] && x <= m.range[1] && out(x + Math.sign(x || 1) * 1e-6))
            .sort((a, b) => Math.abs(a) - Math.abs(b))[0];
          m.beyond_range = { joint: id, at: round(j.type, at ?? m.range[0]) };
          break;
        }
      }
      if (!best) { m.free = true; continue; }
      const c = best.c;
      const mover = moved.has(c.parts[0]) ? 0 : 1;
      const w2: [string, string] = mover === 0 ? [c.parts[0], c.parts[1]] : [c.parts[1], c.parts[0]];
      const partOfRef = (r: string) => res.features[parseRef(r)?.id ?? ""]?.partId;
      m.collides_at = round(j.type, best.at);
      m.with = w2;
      m.volume_mm3 = c.volume_mm3;
      m.refs = [...c.refs.filter((r) => partOfRef(r) === w2[0]), ...c.refs.filter((r) => partOfRef(r) !== w2[0])];
    }
  } finally {
    if (!opts.solids) s.delete();
  }
  return out;
}

const round = (type: Joint["type"], v: number) => (type === "revolute" ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100);
const unit = (type: Joint["type"], v: number) => (type === "revolute" ? `${v}°` : `${v} mm`);

/** Warning lines for a sweep: one per joint that collides, can't be checked or drives a follower past its range. */
export function motionWarnings(motion: JointMotion[]): string[] {
  const out: string[] = [];
  for (const m of motion) {
    if (m.unchecked) out.push(`joint "${m.joint}": not checked: ${m.unchecked}`);
    if (m.collides_at != null && m.with) {
      out.push(`joint "${m.joint}": ${m.with[0]} hits ${m.with[1]} at ${unit(m.type, m.collides_at)} (${m.volume_mm3} mm³${m.refs?.length ? `, ${m.refs.join(", ")}` : ""})`);
    }
    if (m.beyond_range) out.push(`joint "${m.joint}": drives "${m.beyond_range.joint}" past its range from ${unit(m.type, m.beyond_range.at)}`);
  }
  return out;
}

/** What `resolve` says about a joint: its source, world axis, followers and sweep result. */
export function jointFacts(doc: CadDoc, res: BuildResult | null, motion: JointMotion[], id: string): Record<string, unknown> | null {
  const j = (doc.joints ?? []).find((x) => x.id === id);
  if (!j) return null;
  const ax = res ? jointAxes(res)[id] : undefined;
  const followers = followersOf(doc, id);
  const driver = j.follows != null ? (() => { let d = j; while (d.follows != null) d = doc.joints!.find((x) => x.id === d.follows)!; return d.id; })() : id;
  const m = motion.find((x) => x.joint === driver);
  const { joint: _j, type: _t, part: _p, range: _r, followers: _f, ...sweep } = m ?? ({} as JointMotion);
  return {
    kind: "joint",
    type: j.type,
    part: j.part,
    axis: { ref: j.axis, ...(ax ? { origin: ax.origin.map(r3), direction: ax.direction.map(r3), surface: ax.surface } : ax === null ? { missing: true } : {}) },
    range: j.range,
    units: j.type === "revolute" ? "degrees" : "mm",
    ...(j.follows != null ? { follows: j.follows, ratio: j.ratio ?? 1, driven_by: driver } : {}),
    ...(followers.length ? { followers } : {}),
    ...(m ? { motion: driver === id ? sweep : { ...sweep, of: driver } } : {}),
    source: j,
  };
}

