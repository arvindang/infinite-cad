// Arrangement: where parts are drawn, never what they are. Assembled (as modelled, or as posed by
// motion), Exploded (each part moves along its `explode` direction, else away from the assembly's
// center, by the slider's amount) and Plate (each printed part laid out by plateLayout(), copies
// included, on the bed outline). V cycles them, I isolates the selected parts. Pure view state: the
// link keeps it (?arr=exploded&ex=0.6, ?arr=plate, ?iso=lid,base), the tree never does.
//
// Parts move through host.setPartMatrices(): picking, fitting, measuring and comment pins follow the
// moved bodies (hits and pins stay in model coordinates). Section is refused while anything is moved
// (its caps assume bodies at rest). Compare draws its own assembled bodies, so V and I wait for it.
import * as THREE from "three";
import type { ViewerHost } from "./host";
import { $ } from "./shared";
import { parseRef } from "../src/schema.ts";
import { plateLayout, type PlateLayout } from "../src/plate.ts";

export type Arrangement = "assembled" | "exploded" | "plate";
export const ARRANGEMENTS: Arrangement[] = ["assembled", "exploded", "plate"];
const LABEL: Record<Arrangement, string> = { assembled: "Assembled", exploded: "Exploded", plate: "Plate" };
const ANIM_MS = 300;
const DEFAULT_AMOUNT = 0.5;
const SECTION_WHY = "Section works in the Assembled view: press <kbd>V</kbd> to go back";
const POSED_WHY = "Section works with every part at rest";

export interface Arrange {
  mode(): Arrangement;
  setMode(m: Arrangement, opts?: { animate?: boolean; fit?: boolean }): void;
  /** Exploded amount, 0–1. */
  setAmount(a: number): void;
  /** Show only these parts (empty = all). */
  isolate(parts: string[]): void;
  /**
   * The assembled pose per part (model → world; missing = as modelled), e.g. joint values from motion.
   * Assembled shows it, Exploded moves parts on from it, the plate ignores it. null clears. Animate for
   * a smooth move (a pose scrubbed every frame shouldn't).
   */
  setPartTransforms(map: Map<string, THREE.Matrix4> | null, opts?: { animate?: boolean }): void;
}

type Pose = { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 };
const I4 = new THREE.Matrix4();
const poseOf = (m: THREE.Matrix4 | undefined): Pose => {
  const r = { p: new THREE.Vector3(), q: new THREE.Quaternion(), s: new THREE.Vector3(1, 1, 1) };
  (m ?? I4).decompose(r.p, r.q, r.s);
  return r;
};
const isIdentity = (m: THREE.Matrix4) => m.elements.every((v, i) => Math.abs(v - I4.elements[i]) < 1e-9);

export function initArrange(host: ViewerHost): Arrange {
  const bar = $("#arrangeBar");
  const slider = $<HTMLInputElement>("#explodeAmt");
  const plateNote = $("#plateNote");
  const isoChip = $("#isoChip");

  const fromUrl = host.urlParam("arr");
  let mode: Arrangement = fromUrl === "exploded" || fromUrl === "plate" ? fromUrl : "assembled";
  const ex = Number(host.urlParam("ex"));
  let amount = host.urlParam("ex") != null && Number.isFinite(ex) ? THREE.MathUtils.clamp(ex, 0, 1) : DEFAULT_AMOUNT;
  let iso: string[] = (host.urlParam("iso") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  let pose = new Map<string, THREE.Matrix4>();
  let layout: PlateLayout | null = null;
  let shown = new Map<string, THREE.Matrix4>(); // what's on screen now
  let anim: { from: Map<string, Pose>; to: Map<string, THREE.Matrix4>; t0: number } | null = null;
  let firstBuild = true;

  // ---------- scene extras: plate copies and the bed ----------
  const extras = new THREE.Group();
  extras.visible = false;
  host.three.scene.add(extras);
  const copies = new THREE.Group();
  const bedFill = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide }));
  const bedLine = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]].map(([x, y]) => new THREE.Vector3(x, y, 0))),
    new THREE.LineBasicMaterial({ transparent: true, opacity: 0.8 }));
  bedFill.raycast = bedLine.raycast = () => {};
  // just under the bodies' bottoms (which sit at z = 0), so their feature lines don't fight it
  bedFill.position.z = bedLine.position.z = -0.05;
  extras.add(copies, bedFill, bedLine);
  function paintBed() {
    const p = host.palette();
    (bedFill.material as THREE.MeshBasicMaterial).color.setHex(p.accent);
    (bedLine.material as THREE.LineBasicMaterial).color.setHex(p.accent);
  }
  paintBed();

  // ---------- geometry of the arrangement ----------
  const doc = () => host.doc();
  const partBox = (id: string) => host.bodies().find((b) => b.id === id)?.mesh.geometry.boundingBox ?? null;
  const plate = (): PlateLayout | null => {
    if (layout) return layout;
    const res = host.buildResult();
    if (!res) return null;
    try {
      layout = plateLayout(doc(), res);
    } catch (err) {
      console.warn("plate layout failed", err);
      layout = { placements: [], bed: [256, 256], overflow: [] };
    }
    return layout;
  };
  const placed = () => new Set(plate()?.placements.map((pl) => pl.part) ?? []);

  /** Each part's offset in the exploded view: along its `explode`, else away from the center, further the further out it is. */
  function explodeOffsets(a: number): Map<string, THREE.Vector3> {
    const out = new Map<string, THREE.Vector3>();
    if (a <= 0) return out;
    const boxes = new Map<string, THREE.Box3>();
    const all = new THREE.Box3();
    for (const b of host.bodies()) {
      const bb = b.mesh.geometry.boundingBox;
      if (!bb || bb.isEmpty()) continue;
      const box = bb.clone().applyMatrix4(pose.get(b.id) ?? I4);
      boxes.set(b.id, box);
      all.union(box);
    }
    if (all.isEmpty()) return out;
    const C = all.getCenter(new THREE.Vector3());
    const D = Math.max(all.getSize(new THREE.Vector3()).length(), 1);
    for (const part of doc().parts) {
      const box = boxes.get(part.id);
      if (!box) continue;
      const c = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const fromC = c.clone().sub(C);
      let dir: THREE.Vector3;
      if (part.explode) dir = new THREE.Vector3(...part.explode).normalize();
      else if (fromC.length() < 1e-3 * D) continue; // at the center: it stays
      else dir = fromC.clone().normalize();
      const along = Math.abs(fromC.dot(dir));
      const half = 0.5 * (Math.abs(dir.x) * size.x + Math.abs(dir.y) * size.y + Math.abs(dir.z) * size.z);
      out.set(part.id, dir.multiplyScalar(a * (1.2 * (along + half) + 0.15 * D)));
    }
    return out;
  }

  /** Model → world per part for an arrangement (missing = identity). */
  function targets(m: Arrangement): Map<string, THREE.Matrix4> {
    const out = new Map<string, THREE.Matrix4>();
    if (m === "plate") {
      for (const pl of plate()?.placements ?? []) if (pl.copy === 1) out.set(pl.part, new THREE.Matrix4().fromArray(pl.matrix));
      return out;
    }
    for (const [id, mat] of pose) out.set(id, mat.clone());
    if (m === "exploded")
      for (const [id, off] of explodeOffsets(amount)) out.set(id, new THREE.Matrix4().makeTranslation(off).multiply(pose.get(id) ?? I4));
    return out;
  }

  function apply(next: Map<string, THREE.Matrix4>) {
    shown = next;
    const moved = [...next].filter(([, m]) => !isIdentity(m));
    host.setPartMatrices(moved.length ? new Map(moved) : null, mode === "assembled" ? POSED_WHY : SECTION_WHY);
  }

  /** Which parts show: the isolated ones, and on the plate only parts that got a place (no reference parts). */
  function applyShown() {
    const onPlate = mode === "plate" ? placed() : null;
    const filter = iso.length || onPlate ? (part: string) => (!iso.length || iso.includes(part)) && (!onPlate || onPlate.has(part)) : null;
    host.setPartShown(filter);
  }

  function buildCopies() {
    for (const c of [...copies.children]) copies.remove(c);
    const lay = mode === "plate" ? plate() : null;
    if (lay) {
      const bodies = new Map(host.bodies().map((b) => [b.id, b]));
      for (const pl of lay.placements) {
        const b = bodies.get(pl.part);
        if (pl.copy === 1 || !b || !host.partShown(pl.part)) continue;
        const m = new THREE.Matrix4().fromArray(pl.matrix);
        // shares the body's geometry: highlights and colors show on every copy; never picked
        for (const o of [new THREE.Mesh(b.mesh.geometry, b.mesh.material), new THREE.LineSegments(b.edges.geometry, b.edges.material)]) {
          o.matrixAutoUpdate = false;
          o.matrix.copy(m);
          o.raycast = () => {};
          copies.add(o);
        }
      }
      const [w, d] = lay.bed;
      bedFill.scale.set(w, d, 1);
      bedLine.scale.set(w, d, 1);
    }
    syncExtras();
  }
  function syncExtras() {
    extras.visible = mode === "plate" && !anim && !host.bodiesHidden();
    host.requestRender();
  }

  /** The plate's own box for fitting and the grid: the bed and every copy. */
  function extraBox(): THREE.Box3 | null {
    if (mode !== "plate") return null;
    const lay = plate();
    if (!lay) return null;
    const [w, d] = lay.bed;
    const box = new THREE.Box3(new THREE.Vector3(-w / 2, -d / 2, 0), new THREE.Vector3(w / 2, d / 2, 0));
    for (const pl of lay.placements) {
      const bb = partBox(pl.part);
      if (bb && host.partShown(pl.part)) box.union(bb.clone().applyMatrix4(new THREE.Matrix4().fromArray(pl.matrix)));
    }
    return box;
  }

  /** Where everything will be once it lands: what a mode switch frames. */
  function targetBox(to: Map<string, THREE.Matrix4>): THREE.Box3 {
    const box = new THREE.Box3();
    for (const b of host.bodies()) {
      const bb = b.mesh.geometry.boundingBox;
      if (bb && host.partShown(b.id)) box.union(bb.clone().applyMatrix4(to.get(b.id) ?? I4));
    }
    const extra = extraBox();
    if (extra) box.union(extra);
    return box;
  }

  // ---------- animation ----------
  function animateTo(to: Map<string, THREE.Matrix4>) {
    const from = new Map<string, Pose>();
    for (const b of host.bodies()) from.set(b.id, poseOf(shown.get(b.id)));
    anim = { from, to, t0: performance.now() };
    syncExtras();
    requestAnimationFrame(step);
  }
  function step(now: number) {
    if (!anim) return;
    const k = Math.min(1, (now - anim.t0) / ANIM_MS);
    const e = k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2; // ease in-out
    if (k === 1) return land();
    const next = new Map<string, THREE.Matrix4>();
    for (const [id, a] of anim.from) {
      const b = poseOf(anim.to.get(id));
      next.set(id, new THREE.Matrix4().compose(a.p.clone().lerp(b.p, e), a.q.clone().slerp(b.q, e), a.s.clone().lerp(b.s, e)));
    }
    apply(next);
    requestAnimationFrame(step);
  }
  function land() {
    const to = anim?.to;
    anim = null;
    if (to) apply(to);
    buildCopies();
    host.setSceneBox(extraBox); // re-frames the grid
  }

  // ---------- modes ----------
  function setMode(m: Arrangement, opts: { animate?: boolean; fit?: boolean } = {}) {
    const changed = m !== mode;
    mode = m;
    layout = null;
    applyShown();
    const to = targets(m);
    if (opts.fit !== false && changed) host.fitBox(targetBox(to));
    if (opts.animate !== false && changed) animateTo(to);
    else {
      anim = { from: new Map(), to, t0: 0 };
      land();
    }
    writeUrl();
    renderBar();
  }
  function cycle(dir: 1 | -1) {
    if (host.bodiesHidden()) return void host.toast("Compare shows both versions assembled: close it (<kbd>Esc</kbd>) to arrange", 2400);
    if (!host.bodies().length) return void host.toast("Nothing to arrange yet", 1500);
    const next = ARRANGEMENTS[(ARRANGEMENTS.indexOf(mode) + dir + ARRANGEMENTS.length) % ARRANGEMENTS.length];
    setMode(next);
    host.toast(next === "plate" && (plate()?.overflow.length ?? 0) ? `Plate · ${plate()!.overflow.length} didn't fit` : LABEL[next], 800);
  }
  function setAmount(a: number) {
    amount = THREE.MathUtils.clamp(a, 0, 1);
    slider.value = String(Math.round(amount * 100));
    if (mode === "exploded") {
      anim = null;
      apply(targets("exploded"));
    }
  }

  // ---------- isolate ----------
  /** The parts a selection touches: parts themselves, and the parts holding selected features or faces. */
  function partsOf(keys: string[]): string[] {
    const out = new Set<string>();
    for (const key of keys) {
      const d = doc();
      if (d.parts.some((p) => p.id === key)) out.add(key);
      else {
        const id = parseRef(key)?.id;
        const p = id ? d.parts.find((x) => x.features.some((f) => f.id === id)) : null;
        if (p) out.add(p.id);
      }
    }
    return [...out];
  }
  function isolate(parts: string[]) {
    iso = [...new Set(parts)];
    applyShown();
    if (mode === "plate") buildCopies();
    host.setSceneBox(extraBox);
    writeUrl();
    renderBar();
    host.renderSelBar();
  }
  function toggleIsolate() {
    if (iso.length) return isolate([]), host.toast("Showing every part", 900);
    if (host.bodiesHidden()) return void host.toast("Compare shows every part: close it (<kbd>Esc</kbd>) to isolate", 2400);
    const parts = partsOf(host.selection());
    if (!parts.length) return void host.toast("Select a part, feature or face to isolate its part (<kbd>I</kbd>)", 2200);
    isolate(parts);
    host.fitRefs(parts.flatMap((p) => host.expand(p)));
  }

  // ---------- link ----------
  function writeUrl() {
    host.setUrlParam("arr", mode === "assembled" ? null : mode);
    host.setUrlParam("ex", mode === "exploded" ? String(Math.round(amount * 100) / 100) : null);
    host.setUrlParam("iso", iso.length ? iso.join(",") : null);
  }

  // ---------- controls ----------
  function renderBar() {
    const any = host.bodies().length > 0;
    bar.hidden = !any || host.bodiesHidden();
    document.body.classList.toggle("arrange-on", !bar.hidden);
    bar.querySelectorAll<HTMLElement>("[data-arr]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.arr === mode)));
    slider.hidden = mode !== "exploded";
    slider.value = String(Math.round(amount * 100));
    const lay = mode === "plate" ? plate() : null;
    plateNote.hidden = !lay;
    if (lay) {
      const n = lay.placements.length;
      const over = lay.overflow;
      plateNote.innerHTML = `${lay.bed[0]} × ${lay.bed[1]} mm · ${n} ${n === 1 ? "body" : "bodies"}`
        + (over.length ? ` · <b class="warn" title="${over.join(", ")}">didn't fit: ${over.slice(0, 3).join(", ")}${over.length > 3 ? ` +${over.length - 3}` : ""}</b>` : "");
    }
    isoChip.hidden = !iso.length;
    if (iso.length) isoChip.querySelector(".parts")!.textContent = iso.join(" · ");
  }
  bar.addEventListener("click", (e) => {
    const t = e.target as Element;
    const m = t.closest<HTMLElement>("[data-arr]")?.dataset.arr as Arrangement | undefined;
    if (m) {
      if (host.bodiesHidden()) return;
      setMode(m);
    } else if (t.closest("[data-act=show-all]")) isolate([]);
  });
  slider.addEventListener("input", () => setAmount(Number(slider.value) / 100));
  slider.addEventListener("change", () => (writeUrl(), host.setSceneBox(extraBox)));
  host.addSelAction({
    act: "isolate",
    html: () => iso.length
      ? `<button class="btn" data-act="isolate" title="Show every part again (I)">Show all <kbd>I</kbd></button>`
      : `<button class="btn" data-act="isolate" title="Show only the parts the selection is on (I)">Isolate <kbd>I</kbd></button>`,
    run: toggleIsolate,
  });
  host.onKey((e) => {
    if (e.code === "KeyV") return cycle(e.shiftKey ? -1 : 1), true;
    if (e.code === "KeyI" && !e.shiftKey) return toggleIsolate(), true;
    return false;
  });
  // Esc clears the selection first, then shows every part again
  host.onEscape(60, () => {
    if (!iso.length || host.selection().length) return false;
    isolate([]);
    return true;
  });

  // ---------- lifecycle ----------
  host.on("build", () => {
    layout = null;
    const parts = new Set(doc().parts.map((p) => p.id));
    if (iso.some((p) => !parts.has(p))) {
      iso = iso.filter((p) => parts.has(p));
      writeUrl();
    }
    applyShown();
    anim = { from: new Map(), to: targets(mode), t0: 0 };
    land(); // rebuilt bodies land where they belong, no animation
    renderBar();
    if (firstBuild && host.bodies().length) {
      firstBuild = false;
      // the viewer framed the model as modelled: frame it as arranged (the linked selection, else everything)
      if (mode !== "assembled" || iso.length) {
        const sel = host.selection().flatMap((k) => host.expand(k)).filter((r) => host.toWorld(r, new THREE.Vector3()) !== null);
        if (sel.length) host.fitRefs(sel);
        else host.fitAll();
      }
      writeUrl();
    }
  });
  host.on("bodies", () => {
    syncExtras();
    renderBar();
  });
  host.on("theme", paintBed);

  renderBar();

  return {
    mode: () => mode,
    setMode,
    setAmount,
    isolate,
    setPartTransforms(map, opts = {}) {
      pose = new Map([...(map ?? new Map<string, THREE.Matrix4>())].map(([k, v]) => [k, v.clone()]));
      if (mode === "plate") return; // the plate lays parts out as modelled
      const to = targets(mode);
      if (opts.animate) animateTo(to);
      else {
        anim = null;
        apply(to);
      }
    },
  };
}
