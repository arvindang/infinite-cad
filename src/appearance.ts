// Appearance: what a part or feature is made of, for the viewer and exports. Never affects geometry.
// Environment-neutral, shared by validation, the viewer and the exporters.

import type { CadDoc, Issue, Part } from "./schema.ts";

export interface AppearanceSpec {
  preset?: string;
  /** sRGB "#rrggbb". */
  color?: string;
  metalness?: number;
  roughness?: number;
}
/** A preset name, or a preset with overrides, or raw values. */
export type Appearance = string | AppearanceSpec;

/** Resolved appearance. key is stable for equal looks. */
export interface Look {
  key: string;
  name: string;
  color: string;
  metalness: number;
  roughness: number;
}

type Base = Omit<Look, "key" | "name">;
// Metals use measured reflectance (base color is F0), dielectrics a neutral default the agent recolors.
export const PRESETS: Record<string, Base> = {
  aluminum: { color: "#e6e8ea", metalness: 1, roughness: 0.35 },
  "anodized-aluminum": { color: "#b9bdc2", metalness: 1, roughness: 0.5 },
  "stainless-steel": { color: "#d3d4d5", metalness: 1, roughness: 0.25 },
  steel: { color: "#b5b7ba", metalness: 1, roughness: 0.45 },
  chrome: { color: "#eceded", metalness: 1, roughness: 0.05 },
  brass: { color: "#e6cc8a", metalness: 1, roughness: 0.3 },
  copper: { color: "#f1b494", metalness: 1, roughness: 0.3 },
  gold: { color: "#ffd98a", metalness: 1, roughness: 0.2 },
  plastic: { color: "#e8e8e8", metalness: 0, roughness: 0.35 },
  "plastic-matte": { color: "#d9d9d9", metalness: 0, roughness: 0.75 },
  rubber: { color: "#2b2b2b", metalness: 0, roughness: 0.9 },
  paint: { color: "#f2f2f2", metalness: 0, roughness: 0.45 },
  wood: { color: "#b0845a", metalness: 0, roughness: 0.7 },
  ceramic: { color: "#f4f2ec", metalness: 0, roughness: 0.15 },
};
const NEUTRAL: Base = { color: "#c4c7cc", metalness: 0, roughness: 0.6 };

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const KEYS = ["preset", "color", "metalness", "roughness"];

export function lookOf(a: Appearance | undefined): Look | null {
  if (a == null) return null;
  const spec: AppearanceSpec = typeof a === "string" ? { preset: a } : a;
  const base = (spec.preset && PRESETS[spec.preset]) || NEUTRAL;
  const color = (spec.color ?? base.color).toLowerCase();
  const metalness = spec.metalness ?? base.metalness;
  const roughness = spec.roughness ?? base.roughness;
  const name = spec.preset ?? "custom";
  return { key: `${color}/${metalness}/${roughness}`, name, color, metalness, roughness };
}

/** A part's own look: its appearance, else its material when that names a preset. */
export function partLook(p: Part): Look | null {
  return lookOf(p.appearance) ?? (p.material && PRESETS[p.material] ? lookOf(p.material) : null);
}

/** Feature id -> its look: the feature's own appearance, else its part's, else its part's material when that is a preset, else null (viewer default). */
export function looksByFeature(doc: CadDoc): Map<string, Look | null> {
  const out = new Map<string, Look | null>();
  for (const p of doc.parts ?? []) {
    const part = partLook(p);
    for (const f of p.features ?? []) out.set(f.id, lookOf(f.appearance) ?? part);
  }
  return out;
}

export function validateAppearance(v: unknown, path: string, label: string, add: (p: string, c: Issue["code"], m: string) => void) {
  const presetIssue = (name: unknown, p: string) => {
    if (typeof name === "string" && PRESETS[name]) return;
    add(p, "bad_param", `${label}: unknown appearance preset ${JSON.stringify(name)} (presets: ${Object.keys(PRESETS).join(", ")})`);
  };
  if (typeof v === "string") return presetIssue(v, path);
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    add(path, "bad_param", `${label}: appearance must be a preset name or {preset?, color?: "#rrggbb", metalness?: 0-1, roughness?: 0-1}`);
    return;
  }
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.includes(k)) add(`${path}.${k}`, "bad_param", `${label}: appearance has no field "${k}" (fields: ${KEYS.join(", ")})`);
  if (o.preset != null) presetIssue(o.preset, `${path}.preset`);
  if (o.color != null && (typeof o.color !== "string" || !COLOR_RE.test(o.color))) add(`${path}.color`, "bad_param", `${label}: appearance color must be "#rrggbb" (got ${JSON.stringify(o.color)})`);
  for (const k of ["metalness", "roughness"]) {
    const x = o[k];
    if (x != null && (typeof x !== "number" || !Number.isFinite(x) || x < 0 || x > 1)) add(`${path}.${k}`, "bad_param", `${label}: appearance ${k} must be a number from 0 to 1`);
  }
}
