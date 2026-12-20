// Motion: the joints bar (J). One scrubber per driving joint (followers move with it), Play sweeps
// every range back and forth, and the link keeps the pose (?pose=lid-hinge:90,slide:20). Poses come
// from jointPose() on the build on screen and go through arrange.setPartTransforms(), so Exploded
// moves parts on from the pose and picking, pins and Measure follow. J again or Esc: back to rest.
// Pure view state: the tree never changes. Where the kernel's sweep found a collision, the scrubber
// shows a red tick at that value.
import * as THREE from "three";
import type { ViewerHost } from "./host";
import type { Arrange } from "./arrange";
import { $, escapeHtml } from "./shared";
import type { Joint } from "../src/schema.ts";
import { followersOf, jointPose } from "../src/joints.ts";

/** Seconds for one pass across a range while playing. */
const PASS_S = 3;
const STEPS = 400;

export function initMotion(host: ViewerHost, arrange: Arrange) {
  const btn = $<HTMLButtonElement>("#motionBtn");
  const bar = $("#motionBar");
  const rows = $("#motionRows");
  const playBtn = $<HTMLButtonElement>("#motionPlay");

  let open = false;
  const values = new Map<string, number>();
  let playing: { last: number; dir: Map<string, 1 | -1> } | null = null;
  let posed = false; // a pose is on screen (so a rebuild must re-pose or clear it)

  // ?pose=id:value,… (read once; applied when the first build with those joints lands)
  const linked = new Map<string, number>();
  for (const pair of (host.urlParam("pose") ?? "").split(",")) {
    const [id, v] = pair.split(":");
    if (id && Number.isFinite(Number(v))) linked.set(id.trim(), Number(v));
  }

  const joints = (): Joint[] => host.buildResult()?.doc.joints ?? [];
  const drivers = () => joints().filter((j) => j.follows == null);
  const unit = (j: Joint) => (j.type === "revolute" ? "°" : " mm");
  const fmt = (j: Joint, v: number) => `${j.type === "revolute" ? Math.round(v) : Math.round(v * 10) / 10}${unit(j)}`;
  const clamp = (j: Joint, v: number) => THREE.MathUtils.clamp(v, j.range[0], j.range[1]);

  // ---------- pose ----------
  function apply(animate = false) {
    const res = host.buildResult();
    const any = [...values.values()].some((v) => v !== 0);
    if (!res || !open || !any) {
      if (posed) arrange.setPartTransforms(null, { animate });
      posed = false;
      return;
    }
    posed = true;
    const P = jointPose(res, Object.fromEntries(values));
    const map = new Map<string, THREE.Matrix4>();
    for (const [part, m] of Object.entries(P)) if (m) map.set(part, new THREE.Matrix4().fromArray(m as number[]));
    arrange.setPartTransforms(map, { animate });
  }
  function writeUrl() {
    const pairs = open ? drivers().filter((j) => (values.get(j.id) ?? 0) !== 0).map((j) => `${j.id}:${+(values.get(j.id)!).toFixed(2)}`) : [];
    host.setUrlParam("pose", pairs.length ? pairs.join(",") : null);
  }

  // ---------- bar ----------
  function renderRows() {
    const ds = drivers();
    const motion = host.motion();
    rows.innerHTML = ds.map((j) => {
      const fol = followersOf(host.buildResult()!.doc, j.id);
      const m = motion.find((x) => x.joint === j.id);
      const span = j.range[1] - j.range[0];
      const hit = m?.collides_at != null
        ? `<span class="hit" style="left:${(((m.collides_at - j.range[0]) / span) * 100).toFixed(2)}%" title="${escapeHtml(`${m.with?.[0]} hits ${m.with?.[1]} at ${fmt(j, m.collides_at)}`)}"></span>`
        : "";
      return `<div class="joint" data-joint="${escapeHtml(j.id)}">
        <span class="name" title="${escapeHtml(`${j.type} · ${j.part} about ${j.axis}${fol.length ? ` · moves ${fol.join(", ")} too` : ""}`)}">${escapeHtml(j.id)}${fol.length ? ` <span class="fol">+${fol.length}</span>` : ""}</span>
        <span class="track"><input type="range" min="0" max="${STEPS}" step="1" aria-label="${escapeHtml(j.id)}">${hit}</span>
        <span class="val"></span>
      </div>`;
    }).join("");
    syncRows();
  }
  function syncRows() {
    for (const j of drivers()) {
      const row = rows.querySelector<HTMLElement>(`[data-joint="${CSS.escape(j.id)}"]`);
      if (!row) continue;
      const v = values.get(j.id) ?? 0;
      row.querySelector<HTMLInputElement>("input")!.value = String(Math.round(((v - j.range[0]) / (j.range[1] - j.range[0])) * STEPS));
      const m = host.motion().find((x) => x.joint === j.id);
      const val = row.querySelector<HTMLElement>(".val")!;
      val.textContent = fmt(j, v);
      val.classList.toggle("warn", m?.collides_at != null && (m.collides_at >= 0 ? v >= m.collides_at : v <= m.collides_at));
    }
    playBtn.setAttribute("aria-pressed", String(!!playing));
    playBtn.querySelector(".label")!.textContent = playing ? "Pause" : "Play";
  }
  function render() {
    const has = drivers().length > 0;
    btn.hidden = !has;
    btn.setAttribute("aria-pressed", String(open));
    bar.hidden = !open || !has || host.bodiesHidden();
    document.body.classList.toggle("motion-on", !bar.hidden);
    if (!bar.hidden && rows.childElementCount !== drivers().length) renderRows();
  }

  // ---------- open / close ----------
  function setOpen(on: boolean) {
    if (on && !drivers().length) return void host.toast("This model has no joints", 1500);
    if (on && host.bodiesHidden()) return void host.toast("Compare shows both versions at rest: close it (<kbd>Esc</kbd>) to move joints", 2400);
    open = on;
    if (!on) {
      stop();
      values.clear();
    }
    renderRows();
    render();
    apply(true);
    writeUrl();
  }

  // ---------- play ----------
  function stop() {
    if (!playing) return;
    playing = null;
    syncRows();
    writeUrl();
  }
  function play() {
    if (playing) return stop();
    playing = { last: performance.now(), dir: new Map(drivers().map((j) => [j.id, (values.get(j.id) ?? 0) >= j.range[1] ? -1 : 1] as [string, 1 | -1])) };
    syncRows();
    requestAnimationFrame(tick);
  }
  function tick(now: number) {
    if (!playing || !open) return;
    const dt = Math.min(0.1, (now - playing.last) / 1000);
    playing.last = now;
    for (const j of drivers()) {
      let d = playing.dir.get(j.id) ?? 1;
      let v = (values.get(j.id) ?? 0) + (d * dt * (j.range[1] - j.range[0])) / PASS_S;
      if (v >= j.range[1]) (v = j.range[1]), (d = -1);
      if (v <= j.range[0]) (v = j.range[0]), (d = 1);
      playing.dir.set(j.id, d);
      values.set(j.id, v);
    }
    apply();
    syncRows();
    requestAnimationFrame(tick);
  }

  // ---------- events ----------
  rows.addEventListener("input", (e) => {
    const input = e.target as HTMLInputElement;
    const id = input.closest<HTMLElement>("[data-joint]")?.dataset.joint;
    const j = drivers().find((x) => x.id === id);
    if (!j) return;
    stop();
    values.set(j.id, j.range[0] + (Number(input.value) / STEPS) * (j.range[1] - j.range[0]));
    apply();
    syncRows();
  });
  rows.addEventListener("change", writeUrl);
  rows.addEventListener("dblclick", (e) => {
    // double-click a joint's name: back to its modelled pose
    const id = (e.target as Element).closest<HTMLElement>(".name")?.closest<HTMLElement>("[data-joint]")?.dataset.joint;
    if (!id) return;
    values.delete(id);
    apply(true);
    syncRows();
    writeUrl();
  });
  playBtn.addEventListener("click", play);
  btn.addEventListener("click", () => setOpen(!open));
  $("#motionClose").addEventListener("click", () => setOpen(false));

  host.onKey((e) => {
    if (e.code !== "KeyJ" || e.shiftKey) return false;
    setOpen(!open);
    return true;
  });
  host.onEscape(65, () => {
    if (!open || host.selection().length) return false;
    setOpen(false);
    return true;
  });

  host.on("build", () => {
    // keep values for joints that are still there, clamped to their (maybe new) ranges
    const ds = drivers();
    for (const id of [...values.keys()]) {
      const j = ds.find((x) => x.id === id);
      if (!j) values.delete(id);
      else values.set(id, clamp(j, values.get(id)!));
    }
    if (linked.size && ds.length) {
      for (const j of ds) if (linked.has(j.id)) values.set(j.id, clamp(j, linked.get(j.id)!));
      linked.clear();
      open = true;
    }
    if (open && !ds.length) {
      open = false;
      values.clear();
      writeUrl();
    }
    if (open) renderRows(); // joints, ranges and collision ticks come with each build
    render();
    apply();
  });
  host.on("bodies", render);
  render();
}
