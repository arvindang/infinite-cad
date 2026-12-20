// Geometry in the Worker isolate: builds cached per <model>:<version>, facts for refs, comment anchors.
// Worker only (manifold WASM); the Durable Object never builds.

import type { FactsSnapshot } from "./collab.ts";
import { ToolError } from "./model-file.ts";
import { type CadDoc, parseRef, rolesOf } from "./schema.ts";
import { findFeature, refProblem } from "./tree.ts";
import { type BuildResult, build } from "./geometry.ts";
import { paramsOf } from "./params.ts";
import { type FactIndex, dependencies, drivenParams, indexFacts, resolve as resolveRef, snapshotFacts, sourceSnapshot } from "./facts.ts";
import { loadManifold } from "./manifold-worker.ts";
import { type Clash, clashWarning, interference, minGap, partSolids } from "./interference.ts";
import { type JointMotion, motionWarnings, sweepJoints } from "./joints.ts";

export interface Built {
  res: BuildResult;
  facts: FactIndex;
  /** Parts that overlap: computed on first use (clashesOf), then kept with the build. */
  clashes?: Clash[];
  /** Each driving joint swept through its range: computed on first use (motionOf), then kept with the build. */
  motion?: JointMotion[];
}

/** Versions are immutable, so a build is cached by <model>:<version> with no invalidation. */
const builds = new Map<string, Built>();
const BUILD_CACHE = 16;

/** Build a version's geometry, or null if the kernel can't run here (resolve then answers from the source alone). */
export async function buildFor(modelId: string, version: number, doc: CadDoc): Promise<Built | null> {
  const key = `${modelId}:${version}`;
  const hit = builds.get(key);
  if (hit) {
    builds.delete(key);
    builds.set(key, hit);
    return hit;
  }
  try {
    const w = await loadManifold();
    const res = build(w, doc);
    const out: Built = { res, facts: indexFacts(res) };
    builds.set(key, out);
    while (builds.size > BUILD_CACHE) builds.delete(builds.keys().next().value!);
    return out;
  } catch (e) {
    console.error("geometry unavailable", e);
    return null;
  }
}

/**
 * Pairs of parts that overlap (reference parts included), once per version: the booleans cost about as
 * much as the build, so only the calls that report them (saves, get_model) pay, and only once.
 */
export async function clashesOf(b: Built | null): Promise<Clash[]> {
  if (!b) return [];
  if (!b.clashes) {
    try {
      b.clashes = interference(await loadManifold(), b.res.bodies);
    } catch (e) {
      console.error("interference check failed", e);
      b.clashes = [];
    }
  }
  return b.clashes;
}

/**
 * Joint sweeps, once per version (like clashesOf): every driving joint through its range, ignoring
 * pairs that already overlap at rest. Empty without joints or a kernel.
 */
export async function motionOf(b: Built | null): Promise<JointMotion[]> {
  if (!b || !b.res.doc.joints?.length) return [];
  if (!b.motion) {
    const rest = await clashesOf(b);
    try {
      b.motion = sweepJoints(await loadManifold(), b.res, { rest });
    } catch (e) {
      console.error("motion check failed", e);
      b.motion = [];
    }
  }
  return b.motion;
}

/** Build issues, kernel errors, one line per clash and one per joint that collides. */
export const buildWarnings = (b: Built | null, clashes: Clash[] = [], motion: JointMotion[] = []) =>
  b
    ? [
        ...b.res.issues.map((i) => `${i.path}: ${i.message}`),
        ...b.res.errors.map((e) => `${e.featureId}: ${e.message}`),
        ...clashes.map(clashWarning),
        ...motionWarnings(motion),
      ]
    : [];

/** `motion` for a tool result, or nothing when the model has no joints. */
export const motionOut = (motion: JointMotion[]) => (motion.length ? { motion } : {});

/** `interference` for a tool result, or nothing when no parts overlap. */
export const interferenceOut = (clashes: Clash[]) => (clashes.length ? { interference: clashes } : {});

/**
 * Pairwise min distance between refs in different parts (same-part pairs are skipped), for `resolve`.
 * `refs` are live refs (part, feature, feature:n, feature.role) with the part each belongs to.
 */
export async function gapsFor(b: Built | null, refs: { ref: string; part: string }[]): Promise<{ between: [string, string]; mm: number }[]> {
  const pairs: [typeof refs[number], typeof refs[number]][] = [];
  for (let i = 0; i < refs.length; i++)
    for (let j = i + 1; j < refs.length; j++) if (refs[i].part !== refs[j].part) pairs.push([refs[i], refs[j]]);
  if (!b || !pairs.length) return [];
  const out: { between: [string, string]; mm: number }[] = [];
  try {
    const s = partSolids(await loadManifold(), b.res.bodies, new Set(refs.map((r) => r.part)));
    try {
      for (const [x, y] of pairs.slice(0, 45)) {
        const g = minGap(s, x.part, y.part, [x.ref], [y.ref]);
        if (g != null) out.push({ between: [x.ref, y.ref], mm: g });
      }
    } finally {
      s.delete();
    }
  } catch (e) {
    console.error("gap check failed", e);
  }
  return out;
}

/** What a ref means when there's no kernel: the source, its roles and the dependency graph. */
export function sourceOnly(doc: CadDoc, refStr: string): Record<string, unknown> {
  const r = parseRef(refStr)!;
  const part = doc.parts.find((p) => p.id === r.id);
  if (part) return { kind: "part", features: part.features.map((f) => f.id) };
  const loc = findFeature(doc, r.id)!;
  const pr = paramsOf(doc);
  const concrete = findFeature(pr.doc, r.id)?.feature ?? loc.feature;
  const { dependsOn, dependents } = dependencies(doc, r.id);
  return {
    kind: r.role ? "face" : "feature",
    part: loc.part.id,
    feature: r.id,
    type: loc.feature.type,
    ...(r.role ? { role: r.role } : { roles: rolesOf(concrete) }),
    dependsOn,
    dependents,
    source: loc.feature,
    ...drivenParams(pr.drivenBy[r.id], concrete),
  };
}

/** Kernel resolve, with its geometry status renamed to `presence` so `status` stays the link's status. */
export function factsFor(doc: CadDoc, b: Built | null, refStr: string): { ok: boolean; out: Record<string, unknown> } {
  if (!b) return { ok: true, out: sourceOnly(doc, refStr) };
  const { status: presence, ref: _ref, ...rest } = resolveRef(doc, b.res, b.facts, refStr) as Record<string, unknown>;
  if (rest.kind === "unknown") return { ok: false, out: rest };
  return { ok: true, out: { ...rest, ...(presence ? { presence } : {}) } };
}

/** The facts kept with a comment pinned to `ref` at `version`. Throws if the ref isn't in that tree. */
export async function anchorFacts(modelId: string, version: number, doc: CadDoc, ref: string): Promise<FactsSnapshot | null> {
  const problem = refProblem(doc, ref);
  if (problem) throw new ToolError(`Can't pin a comment to "${ref}": ${problem} in v${version}.`);
  return snapshotOf(modelId, version, doc, ref);
}

/** A ref's facts snapshot at a version, or null if it doesn't resolve there. */
export async function snapshotOf(modelId: string, version: number, doc: CadDoc, ref: string): Promise<FactsSnapshot | null> {
  if (refProblem(doc, ref)) return null;
  const b = await buildFor(modelId, version, doc);
  return b ? snapshotFacts(resolveRef(doc, b.res, b.facts, ref)) : sourceSnapshot(doc, ref);
}
