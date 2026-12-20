// Params: named numbers in the tree ("params": {"wall": 3, "lip": "wall*2"}) that numeric feature
// fields can use as expressions ("height": "wall + 1"). The stored tree keeps the expressions;
// resolveParams() turns a tree into the concrete one that validate(), build() and facts read.
// Pure and environment-neutral: a small recursive-descent evaluator, no eval or Function.

import type { CadDoc, Feature, Issue } from "./schema.ts";

/** Param names: lowercase, `_` instead of `-` (which is minus). */
export const PARAM_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const LIMITS_PARAMS = { params: 100, exprLength: 200 };

const FUNCS: Record<string, { min: number; max: number; fn: (...a: number[]) => number }> = {
  min: { min: 1, max: Infinity, fn: Math.min },
  max: { min: 1, max: Infinity, fn: Math.max },
  round: { min: 1, max: 1, fn: Math.round },
  floor: { min: 1, max: 1, fn: Math.floor },
  ceil: { min: 1, max: 1, fn: Math.ceil },
  abs: { min: 1, max: 1, fn: Math.abs },
  sqrt: { min: 1, max: 1, fn: Math.sqrt },
};
const CONSTS: Record<string, number> = { pi: Math.PI };
/** Names a param can't take. */
export const RESERVED = [...Object.keys(FUNCS), ...Object.keys(CONSTS)];

// ---------- expressions ----------

type Node =
  | { k: "num"; v: number }
  | { k: "name"; n: string }
  | { k: "neg"; a: Node }
  | { k: "bin"; op: "+" | "-" | "*" | "/"; a: Node; b: Node }
  | { k: "call"; f: string; args: Node[] };

class ExprError extends Error {}

const TOKEN = /\s*(?:(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|([-+*/(),]))/y;

function tokenize(src: string): string[] {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) throw new ExprError(`unexpected ${JSON.stringify(src.slice(i).trim()[0])}`);
    out.push(m[1] ?? m[2] ?? m[3]);
    i = TOKEN.lastIndex;
  }
  return out;
}

/** Parses an expression; throws ExprError with a short reason. */
function parse(src: string): Node {
  if (src.length > LIMITS_PARAMS.exprLength) throw new ExprError(`longer than ${LIMITS_PARAMS.exprLength} characters`);
  const t = tokenize(src);
  if (!t.length) throw new ExprError("empty expression");
  let i = 0;
  const peek = () => t[i];
  const expect = (s: string) => {
    if (t[i] !== s) throw new ExprError(t[i] == null ? `expected "${s}" at the end` : `expected "${s}", got "${t[i]}"`);
    i++;
  };
  const sum = (): Node => {
    let a = product();
    while (peek() === "+" || peek() === "-") { const op = t[i++] as "+" | "-"; a = { k: "bin", op, a, b: product() }; }
    return a;
  };
  const product = (): Node => {
    let a = unary();
    while (peek() === "*" || peek() === "/") { const op = t[i++] as "*" | "/"; a = { k: "bin", op, a, b: unary() }; }
    return a;
  };
  const unary = (): Node => {
    if (peek() === "-") { i++; return { k: "neg", a: unary() }; }
    if (peek() === "+") { i++; return unary(); }
    return atom();
  };
  const atom = (): Node => {
    const s = t[i++];
    if (s == null) throw new ExprError("ends too early");
    if (s === "(") { const a = sum(); expect(")"); return a; }
    if (/^[\d.]/.test(s)) return { k: "num", v: Number(s) };
    if (/^[A-Za-z_]/.test(s)) {
      if (peek() === "(") {
        i++;
        const f = FUNCS[s];
        if (!f) throw new ExprError(`unknown function "${s}" (functions: ${Object.keys(FUNCS).join(", ")})`);
        const args: Node[] = [];
        if (peek() !== ")") { args.push(sum()); while (peek() === ",") { i++; args.push(sum()); } }
        expect(")");
        if (args.length < f.min || args.length > f.max) throw new ExprError(`${s}() takes ${f.min === f.max ? f.min : `at least ${f.min}`} argument${f.min === 1 && f.max === 1 ? "" : "s"}`);
        return { k: "call", f: s, args };
      }
      return s in CONSTS ? { k: "num", v: CONSTS[s] } : { k: "name", n: s };
    }
    throw new ExprError(`unexpected "${s}"`);
  };
  const out = sum();
  if (i < t.length) throw new ExprError(`unexpected "${t[i]}"`);
  return out;
}

function names(n: Node, out: Set<string> = new Set()): Set<string> {
  if (n.k === "name") out.add(n.n);
  else if (n.k === "neg") names(n.a, out);
  else if (n.k === "bin") { names(n.a, out); names(n.b, out); }
  else if (n.k === "call") n.args.forEach((a) => names(a, out));
  return out;
}

function evaluate(n: Node, lookup: (name: string) => number): number {
  switch (n.k) {
    case "num": return n.v;
    case "name": return lookup(n.n);
    case "neg": return -evaluate(n.a, lookup);
    case "call": return FUNCS[n.f].fn(...n.args.map((a) => evaluate(a, lookup)));
    case "bin": {
      const a = evaluate(n.a, lookup), b = evaluate(n.b, lookup);
      if (n.op === "/" && b === 0) throw new ExprError("division by zero");
      return n.op === "+" ? a + b : n.op === "-" ? a - b : n.op === "*" ? a * b : a / b;
    }
  }
}

/** Evaluates a standalone expression over the given values. For tests and tools. */
export function evalExpr(src: string, values: Record<string, number> = {}): { ok: true; value: number } | { ok: false; message: string } {
  try {
    const v = evaluate(parse(src), (name) => {
      if (name in values) return values[name];
      throw new ExprError(unknownName(name, Object.keys(values)));
    });
    if (!Number.isFinite(v)) throw new ExprError("is not a finite number");
    return { ok: true, value: v };
  } catch (e) {
    if (e instanceof ExprError) return { ok: false, message: e.message };
    throw e;
  }
}

/** Param names an expression uses ([] if it doesn't parse). */
export function exprNames(src: string): string[] {
  try { return [...names(parse(src))]; } catch { return []; }
}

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

function unknownName(name: string, known: string[]): string {
  const close = known.filter((k) => lev(k, name) <= Math.max(1, Math.floor(name.length / 3))).slice(0, 3);
  if (!known.length) return `unknown param "${name}" (the model has no params; declare it in "params")`;
  return `unknown param "${name}"${close.length ? ` (did you mean ${close.map((c) => `"${c}"`).join(", ")}?)` : ` (params: ${known.slice(0, 12).join(", ")})`}`;
}

// ---------- numeric slots in a feature ----------

interface Slot { path: string; get: () => unknown; set: (v: number) => void; count: boolean }

/** Every numeric field of a feature that may hold an expression, with its path relative to the feature. */
function slots(f: Feature): Slot[] {
  const out: Slot[] = [];
  const isObj = (x: unknown): x is Record<string | number, unknown> => !!x && typeof x === "object";
  const scalar = (o: unknown, k: string | number, path: string, count = false) => {
    if (isObj(o) && o[k] !== undefined) out.push({ path, get: () => o[k], set: (v) => { o[k] = v; }, count });
  };
  const vec = (o: unknown, k: string | number, path: string, count = false) => {
    const a = isObj(o) ? o[k] : undefined;
    if (Array.isArray(a)) a.forEach((_, i) => scalar(a, i, `${path}[${i}]`, count));
  };
  const g = f as unknown as Record<string, unknown>;
  for (const k of ["diameter", "diameterTop", "height", "depth", "angle"]) scalar(g, k, k);
  for (const k of ["position", "rotation", "size", "arcs"]) vec(g, k, k);
  if (Array.isArray(g.points)) g.points.forEach((_, i) => vec(g.points, i, `points[${i}]`));
  const p = g.pattern;
  if (isObj(p)) {
    scalar(p.linear, "count", "pattern.linear.count", true);
    vec(p.linear, "step", "pattern.linear.step");
    vec(p.grid, "count", "pattern.grid.count", true);
    vec(p.grid, "step", "pattern.grid.step");
    scalar(p.circular, "count", "pattern.circular.count", true);
    scalar(p.circular, "angle", "pattern.circular.angle");
    vec(p.circular, "center", "pattern.circular.center");
  }
  return out;
}

/** The value at a feature-relative path like "size[1]" or "pattern.grid.count[0]". */
export function valueAt(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const m of path.matchAll(/([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g)) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[m[1] ?? Number(m[2])];
  }
  return cur;
}

// ---------- resolution ----------

export interface ParamResolution {
  /** The concrete tree: every expression replaced by its value (the input itself when there's nothing to resolve). */
  doc: CadDoc;
  issues: Issue[];
  /** Each param's value (params with errors are missing). */
  values: Record<string, number>;
  /** Param -> feature ids that use it, directly or through other params, in tree order. */
  uses: Record<string, string[]>;
  /** Feature id -> path in the feature ("size[2]") -> the expression there. */
  drivenBy: Record<string, Record<string, string>>;
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function hasWork(doc: CadDoc): boolean {
  if (doc.params !== undefined) return true;
  for (const p of doc.parts) {
    if (!Array.isArray(p?.features)) continue;
    for (const f of p.features) if (f && typeof f === "object" && slots(f).some((s) => typeof s.get() === "string")) return true;
  }
  return false;
}

/**
 * Evaluates params and every expression in feature fields. Params may use other params in any
 * order (they're resolved by dependency; a cycle is an issue). Issue paths point at the field
 * (`params.lip`, `parts[0].features[2].size[1]`). Never throws, whatever the input.
 */
export function resolveParams(doc: CadDoc): ParamResolution {
  const out: ParamResolution = { doc, issues: [], values: {}, uses: {}, drivenBy: {} };
  if (!doc || !Array.isArray(doc.parts) || !hasWork(doc)) return out;
  const add = (path: string, code: Issue["code"], message: string) => out.issues.push({ path, code, message });
  const next = structuredClone(doc);
  out.doc = next;

  // params
  const raw = next.params;
  const parsed = new Map<string, { src: string | number; node?: Node }>();
  if (raw !== undefined && !isPlain(raw)) add("params", "bad_param", 'params must be an object of name: number or "expression", e.g. {"wall": 3, "lip": "wall*2"}');
  else if (raw) {
    const entries = Object.entries(raw);
    if (entries.length > LIMITS_PARAMS.params) add("params", "too_big", `at most ${LIMITS_PARAMS.params} params`);
    for (const [name, v] of entries) {
      const path = `params.${name}`;
      if (!PARAM_RE.test(name)) { add(path, "bad_param", `param name ${JSON.stringify(name)} must be lowercase letters, digits and _ (not -, which is minus), starting with a letter`); continue; }
      if (RESERVED.includes(name)) { add(path, "bad_param", `param name "${name}" is taken by a built-in (${RESERVED.join(", ")})`); continue; }
      if (typeof v === "number") {
        if (!Number.isFinite(v)) add(path, "bad_param", `param "${name}" must be a finite number`);
        else parsed.set(name, { src: v });
      } else if (typeof v === "string") {
        try { parsed.set(name, { src: v, node: parse(v) }); } catch (e) { add(path, "bad_expr", `param "${name}" "${v}": ${(e as Error).message}`); }
      } else add(path, "bad_param", `param "${name}" must be a number or an expression string (got ${JSON.stringify(v)})`);
    }
  }
  const declared = raw && isPlain(raw) ? Object.keys(raw) : [];
  const failed = new Set<string>();
  const state = new Map<string, "busy" | "done">();
  const deps = new Map<string, Set<string>>(); // param -> params it uses, transitively
  const evalParam = (name: string, stack: string[]): boolean => {
    if (state.get(name) === "done") return !failed.has(name);
    if (state.get(name) === "busy") {
      const loop = [...stack.slice(stack.indexOf(name)), name];
      throw new ExprError(`params refer to each other in a loop (${loop.join(" → ")})`);
    }
    const p = parsed.get(name);
    if (!p) { failed.add(name); return false; }
    state.set(name, "busy");
    const all = new Set<string>();
    try {
      if (typeof p.src === "number") out.values[name] = p.src;
      else {
        let bad = false;
        for (const n of names(p.node!)) {
          all.add(n);
          if (!parsed.has(n) && !declared.includes(n)) {
            add(`params.${name}`, "bad_expr", `param "${name}" "${p.src}": ${unknownName(n, declared.filter((d) => d !== name))}`);
            bad = true;
          } else if (!evalParam(n, [...stack, name])) bad = true;
          else for (const d of deps.get(n) ?? []) all.add(d);
        }
        if (!bad) {
          try {
            const v = evaluate(p.node!, (n) => out.values[n]);
            if (!Number.isFinite(v)) throw new ExprError("is not a finite number");
            out.values[name] = v;
          } catch (e) {
            if (!(e instanceof ExprError)) throw e;
            add(`params.${name}`, "bad_expr", `param "${name}" "${p.src}": ${e.message}`);
            bad = true;
          }
        }
        if (bad) failed.add(name);
      }
    } finally {
      state.set(name, "done");
      deps.set(name, all);
      if (!(name in out.values)) failed.add(name); // also when a loop was found below it
    }
    return !failed.has(name);
  };
  for (const name of parsed.keys()) {
    try { evalParam(name, []); } catch (e) {
      if (!(e instanceof ExprError)) throw e;
      add(`params.${name}`, "bad_expr", `param "${name}": ${e.message}`);
      failed.add(name);
    }
  }
  for (const n of failed) delete out.values[n];
  for (const n of declared) out.uses[n] = [];

  // features
  next.parts.forEach((part, pi) => {
    if (!Array.isArray(part?.features)) return;
    part.features.forEach((f, fi) => {
      if (!f || typeof f !== "object") return;
      const label = `${f.type ?? "feature"} "${f.id}"`;
      for (const s of slots(f)) {
        const src = s.get();
        if (typeof src !== "string") continue;
        const path = `parts[${pi}].features[${fi}].${s.path}`;
        const fail = (m: string) => add(path, "bad_expr", `${label}: ${s.path} "${src}": ${m}`);
        let node: Node;
        try { node = parse(src); } catch (e) { fail((e as Error).message); continue; }
        (out.drivenBy[f.id] ??= {})[s.path] = src;
        const used = names(node);
        const unknown = [...used].filter((n) => !declared.includes(n));
        for (const n of used) if (declared.includes(n)) for (const p of [n, ...(deps.get(n) ?? [])]) {
          const list = (out.uses[p] ??= []);
          if (!list.includes(f.id)) list.push(f.id);
        }
        if (unknown.length) { fail(unknown.map((n) => unknownName(n, declared)).join("; ")); continue; }
        const broken = [...used].filter((n) => failed.has(n));
        if (broken.length) { fail(`param${broken.length > 1 ? "s" : ""} ${broken.map((n) => `"${n}"`).join(", ")} ha${broken.length > 1 ? "ve" : "s"} an error`); continue; }
        let v: number;
        try {
          v = evaluate(node, (n) => out.values[n]);
          if (!Number.isFinite(v)) throw new ExprError("is not a finite number");
        } catch (e) {
          if (!(e instanceof ExprError)) throw e;
          fail(e.message);
          continue;
        }
        if (s.count && !Number.isInteger(v)) {
          const r = Math.round(v * 1e9) / 1e9;
          if (!Number.isInteger(r)) { fail(`is ${+v.toFixed(6)}; a count must be a whole number (wrap it in round(), floor() or ceil())`); continue; }
          v = r;
        }
        s.set(v);
      }
    });
  });
  return out;
}

/** Feature ids and params whose expressions use `name` (for deleting a param). Labels like `box "base" (size[1])`, `param "lip"`. */
export function paramUsers(doc: CadDoc, name: string): string[] {
  const out: string[] = [];
  if (isPlain(doc.params)) for (const [n, v] of Object.entries(doc.params)) if (n !== name && typeof v === "string" && exprNames(v).includes(name)) out.push(`param "${n}"`);
  for (const p of doc.parts ?? []) for (const f of p.features ?? []) {
    if (!f || typeof f !== "object") continue;
    const paths = slots(f).filter((s) => typeof s.get() === "string" && exprNames(s.get() as string).includes(name)).map((s) => s.path);
    if (paths.length) out.push(`${f.type} "${f.id}" (${paths.join(", ")})`);
  }
  return out;
}

const cache = new WeakMap<object, ParamResolution>();

/**
 * Cached resolveParams() for a tree that won't be mutated afterwards (stored versions, build inputs).
 * Use it wherever code reads numeric feature fields from a stored tree.
 */
export function paramsOf(doc: CadDoc): ParamResolution {
  if (!doc || typeof doc !== "object") return resolveParams(doc);
  let r = cache.get(doc);
  if (!r) { r = resolveParams(doc); cache.set(doc, r); }
  return r;
}

/** The concrete tree (expressions replaced by values) for reading numbers: sizes, counts, angles. */
export const resolvedDoc = (doc: CadDoc): CadDoc => paramsOf(doc).doc;
