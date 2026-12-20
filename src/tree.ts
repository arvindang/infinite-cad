// Pure tree operations: canonical JSON, lookup, diff, scoped edits (applyOps), did-you-mean.
// Runs in the Durable Object, the Worker and the browser: no DOM, no node, no WASM.

import type { ItemDiff, PropertyChange, VersionDiff } from "./collab.ts";
import { type CadDoc, type Feature, type Issue, type Joint, type Part, ID_RE, PART_FIELDS, instanceCount, parseRef, rolesOf, validate } from "./schema.ts";
import { paramUsers, paramsOf, resolvedDoc, valueAt } from "./params.ts";

// ---------- canonical JSON ----------

const KEY_ORDER = [
  "units", "params", "parts", "id", "name", "type", "op", "at", "position", "rotation",
  "size", "diameter", "diameterTop", "height", "depth", "points", "arcs", "edges", "angle", "center",
  "pattern", "linear", "grid", "circular", "count", "step", "appearance", "preset", "color", "metalness", "roughness", "note", "features",
  "joints", "part", "axis", "range", "follows", "ratio",
];
const rank = (k: string) => { const i = KEY_ORDER.indexOf(k); return i < 0 ? KEY_ORDER.length : i; };

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  return v;
}

/** Compact JSON with a stable key order (id/type/op/at first, then params). Works on any value. */
export function canonical(doc: unknown): string {
  return JSON.stringify(sortKeys(doc));
}

// ---------- lookup ----------

export interface FeatureLocation {
  feature: Feature;
  part: Part;
  partIndex: number;
  index: number;
}

export function findFeature(doc: CadDoc, id: string): FeatureLocation | undefined {
  const parts = doc.parts ?? [];
  for (let pi = 0; pi < parts.length; pi++) {
    const i = (parts[pi].features ?? []).findIndex((f) => f.id === id);
    if (i >= 0) return { feature: parts[pi].features[i], part: parts[pi], partIndex: pi, index: i };
  }
  return undefined;
}

/** Part ids, feature ids, then joint ids, in document order. */
export function allIds(doc: CadDoc): string[] {
  const parts = doc.parts ?? [];
  return [...parts.map((p) => p.id), ...parts.flatMap((p) => (p.features ?? []).map((f) => f.id)), ...jointsOf(doc).map((j) => j?.id)];
}

/** The tree's joints (none when absent or malformed). */
export const jointsOf = (doc: CadDoc): Joint[] => (Array.isArray(doc?.joints) ? doc.joints : []);
export const findJoint = (doc: CadDoc, id: string): Joint | undefined => jointsOf(doc).find((j) => j?.id === id);

// ---------- diff ----------

export interface TreeDiff {
  added: string[];
  changed: string[];
  removed: string[];
  /** Param names added, changed or removed. */
  params: string[];
}

/** Each expression field of a feature with the value it resolves to, or undefined when it has none. */
function drivenValues(doc: CadDoc, id: string): Record<string, unknown> | undefined {
  const r = paramsOf(doc);
  const paths = r.drivenBy[id];
  if (!paths) return undefined;
  const f = findFeature(r.doc, id)?.feature;
  return Object.fromEntries(Object.keys(paths).map((p) => [p, valueAt(f, p)]));
}

/**
 * By id. A feature is "changed" when its canonical JSON or its part differs, or when a field that's
 * an expression resolves to another value (a param it uses changed); a part when any of its own
 * fields (name, appearance, print, …) does (feature membership shows up as added/removed features).
 * Reordering alone isn't reported. `params` lists the params that differ.
 */
export function diff(prev: CadDoc, next: CadDoc): TreeDiff {
  const key = (d: CadDoc) => {
    const m = new Map<string, string>();
    for (const p of d.parts ?? []) {
      const { features: _f, ...head } = p;
      m.set(p.id, canonical({ part: true, ...head }));
      for (const f of p.features ?? []) {
        const r = drivenValues(d, f.id);
        m.set(f.id, canonical(r ? { part: p.id, f, r } : { part: p.id, f }));
      }
    }
    for (const j of jointsOf(d)) m.set(j?.id, canonical({ joint: true, ...j }));
    return m;
  };
  const a = key(prev), b = key(next);
  const out: TreeDiff = { added: [], changed: [], removed: [], params: paramChanges(prev, next).map((c) => c.path) };
  for (const [id, v] of b) {
    if (!a.has(id)) out.added.push(id);
    else if (a.get(id) !== v) out.changed.push(id);
  }
  for (const id of a.keys()) if (!b.has(id)) out.removed.push(id);
  return out;
}

/** Per-param changes, path = the param name. */
function paramChanges(prev: CadDoc, next: CadDoc): PropertyChange[] {
  const a = (isPlain(prev.params) ? prev.params : {}) as Record<string, unknown>, b = (isPlain(next.params) ? next.params : {}) as Record<string, unknown>;
  const out: PropertyChange[] = [];
  for (const k of [...new Set([...Object.keys(b), ...Object.keys(a)])]) {
    if (!(k in a)) out.push({ path: k, to: b[k] });
    else if (!(k in b)) out.push({ path: k, from: a[k] });
    else if (canonical(a[k]) !== canonical(b[k])) out.push({ path: k, from: a[k], to: b[k] });
  }
  return out;
}

// ---------- refs against a tree ----------

/** Why `ref` doesn't point at anything in `doc` (null when it does). Pure: no geometry, no aliases. */
export function refProblem(doc: CadDoc, ref: string): string | null {
  const r = parseRef(ref);
  if (!r) return `"${ref}" is not a ref (expected part, feature, feature:n, feature.role or feature:n.role)`;
  const part = (doc.parts ?? []).find((p) => p.id === r.id);
  if (part) return r.role || r.instance ? `"${r.id}" is a part; parts have no faces or instances (faces belong to features: <feature>.<role>)` : null;
  if (findJoint(doc, r.id)) return r.role || r.instance ? `"${r.id}" is a joint; joints have no faces or instances` : null;
  const loc = findFeature(resolvedDoc(doc), r.id); // counts and roles can depend on params
  if (!loc) return `no part or feature "${r.id}"`;
  const f = loc.feature;
  const n = instanceCount(f.pattern);
  if (r.instance && r.instance > n) return `"${r.id}" has ${n} instance${n === 1 ? "" : "s"}`;
  if (r.role) {
    const roles = rolesOf(f);
    if (!roles.includes(r.role)) return `${f.type} "${r.id}" has no face "${r.role}" (faces: ${roles.join(", ")})`;
    if (n > 1 && !r.instance) return `"${r.id}" has ${n} instances; use ${r.id}:1.${r.role} … ${r.id}:${n}.${r.role}`;
  }
  return null;
}

// ---------- property diff ----------

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Leaf-level changes between two values. Plain objects recurse; arrays and scalars are compared whole. */
function propChanges(a: unknown, b: unknown, path: string, out: PropertyChange[]) {
  if (isPlain(a) && isPlain(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const k of keys) {
      if (!path && k === "id") continue;
      const p = path ? `${path}.${k}` : k;
      if (a[k] === undefined && b[k] !== undefined) out.push({ path: p, to: b[k] });
      else if (a[k] !== undefined && b[k] === undefined) out.push({ path: p, from: a[k] });
      else if (a[k] !== undefined) propChanges(a[k], b[k], p, out);
    }
    return;
  }
  if (canonical(a) !== canonical(b)) out.push({ path, from: a, to: b });
}

interface Item { id: string; kind: "part" | "feature" | "joint"; part: string; value: unknown; index: number }

function items(doc: CadDoc): Map<string, Item> {
  const m = new Map<string, Item>();
  for (const p of doc.parts ?? []) {
    const { features: _f, ...head } = p;
    m.set(p.id, { id: p.id, kind: "part", part: p.id, value: head, index: m.size });
    (p.features ?? []).forEach((f, i) => m.set(f.id, { id: f.id, kind: "feature", part: p.id, value: f, index: i }));
  }
  jointsOf(doc).forEach((j, i) => m.set(j.id, { id: j.id, kind: "joint", part: j.part, value: j, index: i }));
  return m;
}

/**
 * Per-property changes from prev to next. `renames` maps prev ids to next ids (composed across the
 * range); without them a rename reads as removed + added. Changes come in next's tree order, then
 * what was removed. Never lists `id` as a property; a feature moved to another part changes "part".
 */
export function propertyDiff(prev: CadDoc, next: CadDoc, renames: Record<string, string> = {}): Omit<VersionDiff, "from" | "to" | "renamesComplete"> {
  const a = items(prev), b = items(next);
  const fwd = new Map<string, string>();
  for (const [from, to] of Object.entries(renames)) if (a.has(from) && b.has(to) && a.get(from)!.kind === b.get(to)!.kind) fwd.set(from, to);
  const claimed = new Set(fwd.values());
  for (const id of a.keys()) if (!fwd.has(id) && b.has(id) && !claimed.has(id) && !(id in renames)) fwd.set(id, id);
  const back = new Map([...fwd].map(([x, y]) => [y, x]));
  const partOf = (id: string) => fwd.get(id) ?? id;

  const changes: ItemDiff[] = [];
  const pc = paramChanges(prev, next);
  if (pc.length) changes.push({ id: "params", kind: "params", part: "", change: "changed", props: pc });
  for (const it of b.values()) {
    const was = back.get(it.id);
    if (was === undefined) {
      changes.push({ id: it.id, kind: it.kind, part: it.part, change: "added", props: [], value: it.value });
      continue;
    }
    const old = a.get(was)!;
    const props: PropertyChange[] = [];
    if (it.kind === "feature" && partOf(old.part) !== it.part) props.push({ path: "part", from: old.part, to: it.part });
    propChanges(old.value, it.value, "", props);
    if (it.kind === "feature") resolvedChanges(prev, was, next, it.id, props);
    if (was !== it.id) changes.push({ id: it.id, was, kind: it.kind, part: it.part, change: "renamed", props });
    else if (props.length) changes.push({ id: it.id, kind: it.kind, part: it.part, change: "changed", props });
  }
  for (const it of a.values()) {
    if (!fwd.has(it.id)) changes.push({ id: it.id, kind: it.kind, part: it.part, change: "removed", props: [], value: it.value });
  }

  // a part whose surviving features changed relative order
  const reordered: string[] = [];
  for (const p of next.parts ?? []) {
    const oldPart = back.get(p.id);
    if (oldPart === undefined) continue;
    const kept = (p.features ?? []).map((f) => back.get(f.id)).filter((x): x is string => x !== undefined && a.get(x)!.part === oldPart);
    const before = [...kept].sort((x, y) => a.get(x)!.index - a.get(y)!.index);
    if (kept.join() !== before.join()) reordered.push(p.id);
  }
  const effective: Record<string, string> = {};
  for (const [x, y] of fwd) if (x !== y) effective[x] = y;
  return { renames: effective, changes, reordered };
}

/**
 * Expression fields whose source didn't change but whose value did (a param they use changed):
 * one change per field, with the values and the expression.
 */
function resolvedChanges(prev: CadDoc, was: string, next: CadDoc, id: string, props: PropertyChange[]) {
  const now = drivenValues(next, id);
  if (!now) return;
  const then = findFeature(paramsOf(prev).doc, was)?.feature;
  const exprs = paramsOf(next).drivenBy[id];
  for (const [path, to] of Object.entries(now)) {
    if (props.some((p) => path === p.path || path.startsWith(p.path + "[") || path.startsWith(p.path + "."))) continue;
    const from = valueAt(then, path);
    if (canonical(from) !== canonical(to)) props.push({ path, from, to, expr: exprs[path] });
  }
}

// ---------- applyOps ----------

export type EditOp =
  | { op: "update"; id: string; set: Record<string, unknown> }
  | { op: "replace"; id: string; feature: Feature }
  | { op: "add"; feature: Feature; part?: string; after?: string }
  | { op: "add_part"; part: Part }
  | { op: "add_joint"; joint: Joint }
  | { op: "remove"; id: string }
  | { op: "rename"; id: string; to: string }
  | { op: "params"; set: Record<string, number | string | null> };

export type ApplyResult =
  | {
      ok: true;
      doc: CadDoc;
      /** Added or modified ids (features and parts), including features whose `at` a rename rewrote. */
      changed: string[];
      /** old id -> final id, chains collapsed (a->b, b->c gives a->c). */
      renames: Record<string, string>;
      /** Ids that are gone and weren't renamed. */
      removed: string[];
    }
  | { ok: false; issues: Issue[] };

/** RFC 7396 JSON merge patch: null deletes, objects merge, everything else (arrays too) replaces. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> =
    target && typeof target === "object" && !Array.isArray(target) ? { ...(target as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

function opLabel(op: EditOp, i: number): string {
  const id = "id" in op ? op.id : op.op === "add" ? op.feature?.id : op.op === "add_part" ? op.part?.id : op.op === "add_joint" ? op.joint?.id : undefined;
  return `op ${i} (${op?.op ?? "?"}${id ? ` "${id}"` : ""})`;
}

/**
 * Applies ops in order to a copy of doc, then validates the result once. All or nothing: any
 * failure returns every issue (each prefixed with the op it came from) and leaves doc untouched.
 */
export function applyOps(doc: CadDoc, ops: EditOp[]): ApplyResult {
  const next: CadDoc = structuredClone(doc);
  next.parts ??= [];
  const issues: Issue[] = [];
  const touched = new Map<string, number>(); // id -> last op index that touched it
  const removedBy = new Map<string, number>();
  const renames: Record<string, string> = {};
  const deletedParams = new Map<string, number>(); // param -> op index that deleted it
  let paramsOp = -1;
  const fail = (i: number, message: string) => issues.push({ path: `ops[${i}]`, code: "bad_op", message: `${opLabel(ops[i], i)}: ${message}` });
  const exists = (id: string) => allIds(next).includes(id);
  const hint = (id: string) => { const s = didYouMean(next, id); return s.length ? ` (did you mean ${s.map((x) => `"${x}"`).join(", ")}?)` : ""; };

  if (!Array.isArray(ops) || ops.length === 0) return { ok: false, issues: [{ path: "ops", code: "bad_op", message: "ops must be a non-empty array" }] };

  ops.forEach((op, i) => {
    switch (op?.op) {
      case "update": {
        if (!op.set || typeof op.set !== "object" || Array.isArray(op.set)) return fail(i, "set must be an object of fields to change");
        const pi = next.parts.findIndex((p) => p.id === op.id);
        if (pi >= 0) {
          const bad = Object.keys(op.set).filter((k) => !(PART_FIELDS as readonly string[]).includes(k));
          if (bad.length) return fail(i, `a part's update can set ${PART_FIELDS.join(", ")}; not ${bad.join(", ")} (rename for the id; add, replace or remove for its features)`);
          next.parts[pi] = mergePatch(next.parts[pi], op.set) as Part;
          touched.set(op.id, i);
          return;
        }
        const ji = jointsOf(next).findIndex((j) => j?.id === op.id);
        if (ji >= 0) {
          if ("id" in op.set) return fail(i, "set can't change a joint's id; use rename");
          next.joints![ji] = mergePatch(next.joints![ji], op.set) as Joint;
          touched.set(op.id, i);
          return;
        }
        const loc = findFeature(next, op.id);
        if (!loc) return fail(i, `no feature, part or joint "${op.id}"${hint(op.id)}`);
        if ("id" in op.set || "type" in op.set) return fail(i, `set can't change id or type; use rename for the id, replace for the type`);
        loc.part.features[loc.index] = mergePatch(loc.feature, op.set) as Feature;
        touched.set(op.id, i);
        return;
      }
      case "replace": {
        const loc = findFeature(next, op.id);
        if (!loc) return fail(i, `no feature "${op.id}"${hint(op.id)}`);
        if (!op.feature || typeof op.feature !== "object") return fail(i, "feature must be the whole new feature object");
        if (op.feature.id != null && op.feature.id !== op.id) return fail(i, `feature.id "${op.feature.id}" must equal id "${op.id}" (use rename to change ids)`);
        loc.part.features[loc.index] = { ...op.feature, id: op.id };
        touched.set(op.id, i);
        return;
      }
      case "add": {
        const f = op.feature;
        if (!f || typeof f !== "object") return fail(i, "feature is required");
        if (typeof f.id === "string" && exists(f.id)) return fail(i, `id "${f.id}" is already used`);
        let part: Part | undefined;
        let at = -1;
        if (op.after != null) {
          const loc = findFeature(next, op.after);
          if (!loc) return fail(i, `after: no feature "${op.after}"${hint(op.after)}`);
          if (op.part != null && op.part !== loc.part.id) return fail(i, `after "${op.after}" is in part "${loc.part.id}", not "${op.part}"`);
          part = loc.part;
          at = loc.index + 1;
        } else if (op.part != null) {
          part = next.parts.find((p) => p.id === op.part);
          if (!part) return fail(i, `no part "${op.part}"${hint(op.part)}`);
        } else if (next.parts.length === 1) part = next.parts[0];
        else if (next.parts.length === 0) return fail(i, `the model has no parts yet; add one with {"op": "add_part", "part": {"id": …, "features": [...]}}`);
        else return fail(i, `the model has ${next.parts.length} parts; say which with part (${next.parts.map((p) => p.id).join(", ")})`);
        part.features ??= [];
        if (at < 0) part.features.push(f); else part.features.splice(at, 0, f);
        touched.set(f.id, i);
        return;
      }
      case "add_part": {
        const p = op.part;
        if (!p || typeof p !== "object") return fail(i, "part is required: {id, name?, features: [...]}");
        if (typeof p.id === "string" && exists(p.id)) return fail(i, `id "${p.id}" is already used`);
        next.parts.push(p);
        touched.set(p.id, i);
        for (const f of p.features ?? []) touched.set(f?.id, i);
        return;
      }
      case "add_joint": {
        const j = op.joint;
        if (!j || typeof j !== "object" || Array.isArray(j)) return fail(i, "joint is required: {id, type, part, axis, range, follows?, ratio?}");
        if (typeof j.id === "string" && exists(j.id)) return fail(i, `id "${j.id}" is already used`);
        next.joints = [...jointsOf(next), j];
        touched.set(j.id, i);
        return;
      }
      case "remove": {
        const ji = jointsOf(next).findIndex((j) => j?.id === op.id);
        if (ji >= 0) {
          next.joints!.splice(ji, 1);
          if (!next.joints!.length) delete next.joints;
          removedBy.set(op.id, i);
          return;
        }
        const pi = next.parts.findIndex((p) => p.id === op.id);
        if (pi >= 0) {
          for (const f of next.parts[pi].features ?? []) removedBy.set(f.id, i);
          next.parts.splice(pi, 1);
          removedBy.set(op.id, i);
          return;
        }
        const loc = findFeature(next, op.id);
        if (!loc) return fail(i, `no feature, part or joint "${op.id}"${hint(op.id)}`);
        loc.part.features.splice(loc.index, 1);
        removedBy.set(op.id, i);
        return;
      }
      case "rename": {
        if (typeof op.to !== "string" || !ID_RE.test(op.to)) return fail(i, `to ${JSON.stringify(op.to)} must be a lowercase slug (a-z, 0-9, -), starting with a letter`);
        if (op.to === op.id) return fail(i, "to is the same as id");
        if (exists(op.to)) return fail(i, `id "${op.to}" is already used`);
        const part = next.parts.find((p) => p.id === op.id);
        const joint = part ? undefined : findJoint(next, op.id);
        const loc = part || joint ? undefined : findFeature(next, op.id);
        if (!part && !joint && !loc) return fail(i, `no feature, part or joint "${op.id}"${hint(op.id)}`);
        // Joints point at parts (part), features (axis) and other joints (follows): keep them pointing.
        for (const j of jointsOf(next)) {
          if (part && j.part === op.id) { j.part = op.to; touched.set(j.id, i); }
          if (joint && j.follows === op.id) { j.follows = op.to; touched.set(j.id, i); }
          const r = loc && typeof j.axis === "string" ? parseRef(j.axis) : null;
          if (r?.id === op.id) { j.axis = `${op.to}${r.instance ? `:${r.instance}` : ""}${r.role ? `.${r.role}` : ""}`; touched.set(j.id, i); }
        }
        if (part) part.id = op.to;
        else if (joint) joint.id = op.to;
        else {
          loc!.feature.id = op.to;
          // Rewrite every `at` that points at it, keeping instance and role.
          for (const p of next.parts) for (const f of p.features ?? []) {
            const r = typeof f.at === "string" ? parseRef(f.at) : null;
            if (r?.id === op.id) {
              f.at = `${op.to}${r.instance ? `:${r.instance}` : ""}${r.role ? `.${r.role}` : ""}`;
              touched.set(f.id, i);
            }
          }
        }
        // Collapse chains: anything that was renamed to op.id now points at op.to.
        let origin = op.id;
        for (const [from, to] of Object.entries(renames)) if (to === op.id) origin = from;
        if (origin !== op.id) delete renames[origin];
        renames[origin] = op.to;
        touched.set(op.to, i);
        return;
      }
      case "params": {
        if (!isPlain(op.set) || !Object.keys(op.set).length) return fail(i, 'set must be an object of params to change, e.g. {"wall": 4, "lip": "wall*2", "old": null} (null deletes)');
        const cur: Record<string, number | string> = isPlain(next.params) ? { ...next.params } : {};
        for (const [k, v] of Object.entries(op.set)) {
          if (v === null) {
            if (!(k in cur)) return fail(i, `no param "${k}" to delete${Object.keys(cur).length ? ` (params: ${Object.keys(cur).join(", ")})` : ""}`);
            delete cur[k];
            deletedParams.set(k, i);
          } else {
            cur[k] = v;
            deletedParams.delete(k);
          }
        }
        if (Object.keys(cur).length) next.params = cur;
        else delete next.params;
        paramsOp = i;
        return;
      }
      default:
        return fail(i, `unknown op ${JSON.stringify((op as { op?: unknown })?.op)} (expected update, replace, add, add_part, add_joint, remove, rename, params)`);
    }
  });
  for (const [name, i] of deletedParams) {
    const users = paramUsers(next, name);
    if (users.length) fail(i, `can't delete param "${name}": still used by ${users.join(", ")}. Change those in the same edit, or keep the param`);
  }
  if (issues.length) return { ok: false, issues };

  // Validate once, then attribute each issue to the op that caused it.
  for (const iss of validate(next)) {
    const id = idAtPath(next, iss.path);
    const atId = iss.path.endsWith(".at") && id ? parseRef(String(findFeature(next, id)?.feature.at ?? ""))?.id : undefined;
    if (paramsOp >= 0 && (iss.path.startsWith("params") || (iss.code === "bad_expr" && !(id != null && touched.has(id))))) {
      issues.push({ ...iss, message: `${opLabel(ops[paramsOp], paramsOp)}: ${iss.message}` });
    } else if (jointLost(next, iss.path, removedBy, exists) != null) {
      const { joint, gone } = jointLost(next, iss.path, removedBy, exists)!;
      const i = removedBy.get(gone)!;
      issues.push({ ...iss, message: `${opLabel(ops[i], i)}: joint "${joint}" uses "${gone}"; remove or change the joint in the same edit. ${iss.message}` });
    } else if (atId != null && removedBy.has(atId) && !exists(atId)) {
      const i = removedBy.get(atId)!;
      issues.push({ ...iss, message: `${opLabel(ops[i], i)}: "${id}" is placed on ${findFeature(next, id!)?.feature.at} (at); remove or re-place it in the same edit. ${iss.message}` });
    } else if (id != null && touched.has(id)) {
      const i = touched.get(id)!;
      issues.push({ ...iss, message: `${opLabel(ops[i], i)}: ${iss.message}` });
    } else issues.push(iss);
  }
  if (issues.length) return { ok: false, issues };

  const d = diff(doc, next);
  const renamedFrom = new Set(Object.keys(renames));
  return { ok: true, doc: next, changed: [...d.added, ...d.changed], renames, removed: d.removed.filter((id) => !renamedFrom.has(id)) };
}

/** For an issue in a joint that an op left pointing at a removed id: the joint and that id. */
function jointLost(doc: CadDoc, path: string, removedBy: Map<string, number>, exists: (id: string) => boolean): { joint: string; gone: string } | null {
  const m = /^joints\[(\d+)\]\.(part|axis|follows)/.exec(path);
  const j = m ? jointsOf(doc)[Number(m[1])] : undefined;
  if (!j || j.id == null || removedBy.has(j.id)) return null;
  const raw = (j as unknown as Record<string, unknown>)[m![2]];
  const gone = typeof raw === "string" ? (m![2] === "axis" ? parseRef(raw)?.id : raw) : undefined;
  return gone && removedBy.has(gone) && !exists(gone) ? { joint: j.id, gone } : null;
}

/** The part, feature or joint id an issue path like "parts[1].features[3].at" or "joints[0].axis" points into. */
function idAtPath(doc: CadDoc, path: string): string | undefined {
  const jm = /^joints\[(\d+)\]/.exec(path);
  if (jm) return jointsOf(doc)[Number(jm[1])]?.id;
  const m = /^parts\[(\d+)\](?:\.features\[(\d+)\])?/.exec(path);
  if (!m) return undefined;
  const p = doc.parts?.[Number(m[1])];
  return m[2] != null ? p?.features?.[Number(m[2])]?.id : p?.id;
}

// ---------- did you mean ----------

function lev(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}

/** Up to 3 existing ids close to `id` (edit distance, prefix or substring). */
export function didYouMean(doc: CadDoc, id: string): string[] {
  const q = String(id ?? "").toLowerCase();
  if (!q) return [];
  return allIds(doc)
    .map((c) => ({ c, d: lev(q, c) - (c.startsWith(q) || q.startsWith(c) ? 1.5 : c.includes(q) || q.includes(c) ? 1 : 0) }))
    .filter((x) => x.c !== q && x.d <= Math.max(2, Math.floor(q.length / 3)))
    .sort((a, b) => a.d - b.d || a.c.localeCompare(b.c))
    .slice(0, 3)
    .map((x) => x.c);
}
