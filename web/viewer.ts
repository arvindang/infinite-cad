// The model viewer at /m/<id>: renders the feature tree live, picks faces and features by ref,
// and copies links (…/m/<id>?v=<n>#base.top,mount-holes:2) to paste back to the agent.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { type Body, disposeBody, toBody } from "./mesh";
import { type ExportFormat, FORMATS, exportBodies, exportPlate, printable } from "./export";
import type { RenderJob } from "./render";
import { openRender } from "./render-view";
import { type Dim, DimLayer, type Unit, UNITS, boxDims, faceDims, formatLength, formatMass, pitchCircle, transformDim } from "./measure";
import { Section } from "./section";
import { ClashLayer } from "./clash";
import type { BuildReply, BuildRequest } from "./kernel-worker";
import type { StepReply, StepRequest } from "./step-worker";
import { densityOf, parseRef, type CadDoc, type Ref, type Vec3 } from "../src/schema.ts";
import { type Look, looksByFeature, partLook } from "../src/appearance.ts";
import type { PartStats } from "../src/geometry.ts";
import { paramsOf, resolvedDoc } from "../src/params.ts";
import type { CameraPose, ModelState, ServerMessage, VersionDiff, VersionInfo, VersionPage, VersionTree } from "../src/collab.ts";
import { $, MOD, copy, escapeHtml, prefs, rememberModel, toast, viewerId, wireCopyButtons } from "./shared";
import type { Hit, HostEvent, SelAction, Split, Tool, UrlParam, ViewerHost } from "./host";
import type { BuildResult } from "../src/geometry.ts";
import { initComments } from "./comments";
import { initHistory } from "./history";
import { initArrange } from "./arrange";
import { initMotion } from "./motion";
import type { JointMotion } from "../src/joints.ts";

const modelId = location.pathname.split("/")[2] ?? "";
const phone = matchMedia("(max-width: 820px)");
const coarse = matchMedia("(pointer: coarse)");
const query = new URLSearchParams(location.search);
const linkedVersion = Number(query.get("v")) || 0;
/** Params the modules own; syncUrl keeps them. ?v=N&pin opens vN pinned. arr/ex/iso (web/arrange.ts) and pose (web/motion.ts) are view state copied links keep. */
const URL_PARAMS: UrlParam[] = ["pin", "cmp", "c", "arr", "ex", "iso", "pose"];
const VIEW_PARAMS: UrlParam[] = ["arr", "ex", "iso", "pose"];
/** k=v pairs; commas and colons stay readable (iso=lid,base, pose=hinge:90). */
const urlQuery = (keys: UrlParam[]) => keys.filter((k) => urlParams.has(k))
  .map((k) => (k === "pin" ? k : `${k}=${encodeURIComponent(urlParams.get(k)!).replace(/%2C/gi, ",").replace(/%3A/gi, ":")}`));
const urlParams = new Map<UrlParam, string>();
for (const k of URL_PARAMS) if (query.has(k)) urlParams.set(k, k === "pin" ? "1" : query.get(k)!);
let pinned: number | null = urlParams.has("pin") && linkedVersion ? linkedVersion : null;

// ---------- module hooks (web/host.ts) ----------
const listeners = new Map<HostEvent, (() => void)[]>();
const emit = (ev: HostEvent) => listeners.get(ev)?.forEach((fn) => fn());
const msgHandlers: ((msg: ServerMessage) => boolean | void)[] = [];
const keyHandlers: ((e: KeyboardEvent) => boolean)[] = [];
const escHandlers: { priority: number; fn: () => boolean }[] = [];
const selActions: SelAction[] = [];
let selHint: (() => string | null) | null = null;
let tool: Tool | null = null;
let toolExiting = false;
let lastHitV: Hit | null = null;
let rightInset = 0;
let split: Split | null = null;
let bodiesHidden = false;
const sheets = new Map<string, () => void>();
function claimSheet(name: string, close: () => void) {
  for (const [n, fn] of [...sheets]) if (n !== name) sheets.delete(n), fn();
  sheets.set(name, close);
}
const releaseSheet = (name: string) => void sheets.delete(name);

type Claim = Pick<ModelState, "status" | "task" | "scope" | "lockExpiresAt">;
type BuildError = { featureId: string; message: string };

// ---------- theme ----------
type Theme = "light" | "dark";
const sysDark = matchMedia("(prefers-color-scheme: dark)");
let theme: Theme = prefs.get<Theme | null>("theme", null) ?? (sysDark.matches ? "dark" : "light");
const PALETTE = {
  light: { bg: 0xececea, body: 0xc4c7cc, edge: 0x2b2d31, grid1: 0xdadad6, grid2: 0xc6c6c2, accent: 0x4f46e5, flash: 0xf59e0b, dim: 0x0b7285 },
  dark: { bg: 0x161617, body: 0x7d8189, edge: 0x0c0c0d, grid1: 0x222224, grid2: 0x2f2f32, accent: 0x8b85ff, flash: 0xfbbf24, dim: 0x66d9e8 },
};
const pal = () => PALETTE[theme];

// ---------- three ----------
const canvas = $<HTMLCanvasElement>("#view");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, stencil: true }); // stencil: section caps
renderer.localClippingEnabled = true;
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
const persp = new THREE.PerspectiveCamera(30, 1, 0.1, 100000);
// Orthographic shares the pose: its frustum is what the perspective one shows at the target, and a
// zoom is folded back into the distance every frame (zoom stays 1), so fit, poses and links don't care which is on.
const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -100000, 100000);
for (const c of [persp, ortho]) c.up.set(0, 0, 1); // CAD: Z up, mm
persp.position.set(120, -160, 110);
let camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = persp;
const controls = new OrbitControls(camera as THREE.Camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.15;
controls.screenSpacePanning = true;
controls.zoomToCursor = true;
const hemi = new THREE.HemisphereLight(0xffffff, 0x8a8a90, 1.4);
scene.add(hemi);
const headlight = new THREE.DirectionalLight(0xffffff, 1.6);
headlight.position.set(0.4, 0.6, 1); // follows the camera: whatever you look at is lit
camera.add(headlight);
scene.add(persp, ortho);
const material = new THREE.MeshStandardMaterial({
  vertexColors: true, roughness: 0.85, metalness: 0,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, // lines sit on top
  clipShadows: true, // in Realistic, the half a section removes casts no shadow
});
const edgeMaterial = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.55 });
// Reference parts (mating bodies, fixtures): ghosted, still pickable and linkable.
const ghostMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0, transparent: true, opacity: 0.28, depthWrite: false });
const ghostEdgeMaterial = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.2 });
const clipped: THREE.Material[] = [material, edgeMaterial, ghostMaterial, ghostEdgeMaterial];
const section = new Section(scene, clipped);
const clashLayer = new ClashLayer(scene);
// Parts with an appearance get a material per metalness/roughness (color stays in the vertex
// colors, so highlights work the same) and a room to reflect: metal needs one.
let roomEnv: THREE.Texture | null = null;
const roomEnvironment = () => (roomEnv ??= new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture);
const lookMaterials = new Map<string, THREE.MeshStandardMaterial>();
function materialFor(look: Look | null): THREE.Material {
  if (!look) return material;
  const key = `${look.metalness}/${look.roughness}`;
  let m = lookMaterials.get(key);
  if (!m) {
    m = material.clone();
    m.metalness = look.metalness;
    m.roughness = look.roughness;
    m.envMap = roomEnvironment();
    m.envMapIntensity = realistic ? 0.8 : 0.6;
    lookMaterials.set(key, m);
    clipped.push(m);
  }
  return m;
}
const bodyMaterials = () => [material, ...lookMaterials.values()];
section.setColors(pal().body, pal().edge);
let grid: THREE.GridHelper | null = null;

// ---------- realistic ----------
// Tone mapping, the room on every material, a soft key light fixed above the model that casts
// shadows onto a ground plane and the parts, and no feature lines or grid. Picking, highlights,
// section and measure work the same. A display preference, like the theme.
let realistic = false;
renderer.shadowMap.type = THREE.PCFShadowMap;
const keyLight = new THREE.DirectionalLight(0xffffff, 1.1);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.radius = 6; // PCF samples a disk this many texels wide: soft edges
keyLight.visible = false;
const ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: theme === "dark" ? 0.45 : 0.18 }));
ground.receiveShadow = true;
ground.raycast = () => {};
ground.visible = false;
scene.add(keyLight, keyLight.target, ground);
const KEY_DIR = new THREE.Vector3(-0.35, -0.55, 1.6).normalize(); // from above, front left
function placeKeyLight(box: THREE.Box3) {
  const center = box.getCenter(new THREE.Vector3());
  const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 10);
  keyLight.target.position.copy(center);
  keyLight.position.copy(center).addScaledVector(KEY_DIR, r * 4);
  const cam = keyLight.shadow.camera;
  cam.left = cam.bottom = -r * 1.6;
  cam.right = cam.top = r * 1.6;
  cam.near = r;
  cam.far = r * 7;
  cam.updateProjectionMatrix();
  keyLight.shadow.normalBias = r * 0.004;
  ground.scale.setScalar(r * 12);
  ground.position.set(center.x, center.y, box.min.z - 0.01);
}
function setRealistic(on: boolean) {
  realistic = on;
  prefs.set("realistic", on);
  renderer.toneMapping = on ? THREE.NeutralToneMapping : THREE.NoToneMapping;
  renderer.shadowMap.enabled = on;
  scene.environment = on ? roomEnvironment() : null;
  scene.environmentIntensity = 0.7;
  renderer.toneMappingExposure = 0.9;
  hemi.intensity = on ? 0.35 : 1.4;
  headlight.intensity = on ? 0.6 : 1.6;
  keyLight.visible = ground.visible = on;
  for (const m of lookMaterials.values()) m.envMapIntensity = on ? 0.8 : 0.6;
  for (const m of bodyMaterials()) m.needsUpdate = true;
  for (const b of bodies) b.edges.visible = bodyShown(b) && !on;
  if (grid) grid.visible = !on;
  $("#realBtn").setAttribute("aria-pressed", String(on));
  needsRender = true;
}

// ---------- model ----------
let state: ModelState | null = null; // latest from the server
let doc: CadDoc = { units: "mm", parts: [] }; // the tree that's on screen
let shownVersion = 0; // the version that's on screen
let errors: BuildError[] = [];
let failed: { version: number; lines: string[] } | null = null; // newest version didn't build at all
let bodies: Body[] = [];
let allRefs: string[] = [];
const refInfo = new Map<string, { ref: Ref; body: Body; index: number }>();
const partOfFeature = new Map<string, string>();
const partIds = new Set<string>();
let partStats: Record<string, PartStats> = {}; // from the build on screen: volumes for mass
// per-part placement (web/arrange.ts): model -> world matrices and which parts are shown
let partMatrices = new Map<string, THREE.Matrix4>();
let partMatrixWhy = "";
let partShownFn: ((part: string) => boolean) | null = null;
let sceneBoxFn: (() => THREE.Box3 | null) | null = null;
let lastBuild: BuildResult | null = null;
let lastMotion: JointMotion[] = [];
const bodyShown = (b: Body) => !bodiesHidden && (partShownFn?.(b.id) ?? true);
function placeBody(b: Body) {
  const m = partMatrices.get(b.id);
  for (const o of [b.mesh, b.edges]) {
    o.matrixAutoUpdate = false;
    if (m) o.matrix.copy(m);
    else o.matrix.identity();
    o.matrixWorld.copy(o.matrix); // direct children of the scene: picking right away, before a render
    o.visible = bodyShown(b);
  }
}
const bodyMatrix = (b: Body) => partMatrices.get(b.id) ?? null;

function setModel(meshes: Body[], next: CadDoc) {
  for (const b of bodies) {
    scene.remove(b.mesh, b.edges);
    disposeBody(b);
  }
  bodies = meshes;
  doc = next;
  for (const b of bodies) {
    placeBody(b);
    b.edges.visible &&= !realistic;
    b.mesh.castShadow = b.mesh.receiveShadow = !([] as THREE.Material[]).concat(b.mesh.material).includes(ghostMaterial); // only drawn while realistic; ghosts cast none
    scene.add(b.mesh, b.edges);
  }
  hoverKey = null;
  hoverRefs = new Set();
  moveDirty = true; // re-pick under the cursor
  refInfo.clear();
  for (const b of bodies) b.refs.forEach((r, index) => {
    const ref = parseRef(r);
    if (ref) refInfo.set(r, { ref, body: b, index });
  });
  allRefs = [...refInfo.keys()];
  partOfFeature.clear();
  partIds.clear();
  for (const p of doc.parts) {
    partIds.add(p.id);
    for (const f of p.features) partOfFeature.set(f.id, p.id);
  }
  faceCache.clear();
  gapCache = 0;
  section.attach(bodies.map((b) => b.mesh));
  if (section.on) renderSection();
  sizeGrid();
  paintAll();
  refreshDims();
}
const triCount = () => bodies.reduce((n, b) => n + b.triRef.length, 0);

// ---------- refs: keys are what links say ----------
/** A link key (part, feature, feature:n, feature.role, feature:n.role) to the face refs it covers. */
function expand(key: string): string[] {
  if (partIds.has(key)) return allRefs.filter((r) => refInfo.get(r)!.body.id === key);
  const k = parseRef(key);
  if (!k) return [];
  return allRefs.filter((r) => {
    const p = refInfo.get(r)!.ref;
    return p.id === k.id && (k.instance == null || p.instance === k.instance) && (k.role == null || p.role === k.role);
  });
}
/** One level up: face → instance → feature → part. A part is the top. */
function parent(key: string): string | null {
  if (partIds.has(key)) return null;
  const k = parseRef(key);
  if (!k) return null;
  if (k.role) return k.instance ? `${k.id}:${k.instance}` : k.id;
  if (k.instance) return k.id;
  return partOfFeature.get(k.id) ?? null;
}
const exists = (key: string) => expand(key).length > 0 || partIds.has(key) || partOfFeature.has(key);
/** The key, or the nearest level around it that's still here (a face that's gone falls back to its feature). */
function resolveKey(key: string): string | null {
  if (exists(key)) return key;
  for (let p: string | null | undefined = parent(key) ?? parseRef(key)?.id; p; p = parent(p)) if (exists(p)) return p;
  return null;
}

// ---------- highlight: vertex colors, one draw call, per-ref range writes ----------
let selection: string[] = [];
let selectedRefs = new Set<string>();
let hoverRefs = new Set<string>();
let hoverKey: string | null = null;
const flashAmt = new Map<string, number>();
let pulseRefs = new Set<string>();
let pulseAmt = 0;
const tmp = new THREE.Color();
const accentC = new THREE.Color();
const flashC = new THREE.Color();
function paintRef(b: Body, r: number) {
  const ref = b.refs[r];
  const p = pal();
  const own = b.looks[r];
  tmp.setHex(own ? parseInt(own.color.slice(1), 16) : p.body);
  accentC.setHex(p.accent);
  const sel = selectedRefs.has(ref), hov = hoverRefs.has(ref);
  if (sel) tmp.lerp(accentC, own ? (hov ? 1 : 0.9) : hov ? 0.9 : 0.75); // a colored part needs more to read as selected
  else if (hov) tmp.lerp(accentC, 0.35);
  else if (pulseRefs.has(ref)) tmp.lerp(accentC, pulseAmt);
  const f = flashAmt.get(ref);
  if (f) tmp.lerp(flashC.setHex(p.flash), f);
  const R = Math.round(tmp.r * 255), G = Math.round(tmp.g * 255), B = Math.round(tmp.b * 255);
  const a = b.color.array as Uint8Array;
  const { start, count } = b.range[r];
  for (let v = start * 3, end = (start + count) * 3; v < end; v += 3) {
    a[v] = R; a[v + 1] = G; a[v + 2] = B;
  }
  b.color.addUpdateRange(start * 3, count * 3);
  b.color.needsUpdate = true;
}
function paintAll() {
  for (const b of bodies) {
    for (let r = 0; r < b.refs.length; r++) paintRef(b, r);
    b.color.clearUpdateRanges(); // upload the whole buffer
  }
  const p = pal();
  scene.background = new THREE.Color(p.bg);
  edgeMaterial.color.setHex(p.edge);
  ghostEdgeMaterial.color.setHex(p.edge);
  needsRender = true;
}
function repaint(refs: Iterable<string>) {
  for (const ref of refs) {
    const info = refInfo.get(ref);
    if (info) paintRef(info.body, info.index);
  }
  needsRender = true;
}

// ---------- selection ----------
function setSelection(keys: string[], opts: { fit?: boolean; hash?: boolean } = {}) {
  selection = [...new Set(keys)];
  const prev = selectedRefs;
  selectedRefs = new Set(selection.flatMap(expand));
  repaint([...prev, ...selectedRefs]);
  if (opts.hash !== false) syncUrl();
  if (opts.fit && selectedRefs.size) fitRefs([...selectedRefs]);
  renderSelBar();
  markTree();
  refreshDims();
  if (section.on) renderSection(); // the Face button follows the selection
  emit("selection");
}
/** The address bar is always the link you'd copy, plus the modules' params (pinned version, compare, thread). */
function syncUrl() {
  const q = [shownVersion ? `v=${shownVersion}` : "", ...urlQuery(URL_PARAMS)].filter(Boolean).join("&");
  const url = `/m/${modelId}${q ? `?${q}` : ""}${selection.length ? `#${selection.join(",")}` : ""}`;
  if (location.pathname + location.search + location.hash !== url) history.replaceState(null, "", url);
}
/** Add or remove one key; adding drops keys it covers and keys that cover it. */
function toggleKey(key: string) {
  if (selection.includes(key)) return setSelection(selection.filter((k) => k !== key));
  const inner = new Set(expand(key));
  const keep = selection.filter((k) => {
    const e = expand(k);
    if (!e.length) return true;
    if (e.every((r) => inner.has(r))) return false; // inside the new one
    return ![...inner].every((r) => e.includes(r)); // around the new one
  });
  setSelection([...keep, key]);
}
function setHover(key: string | null) {
  if (key === hoverKey) return;
  hoverKey = key;
  const prev = hoverRefs;
  hoverRefs = new Set(key ? expand(key) : []);
  repaint([...prev, ...hoverRefs]);
  document.querySelectorAll(".tree .row.hover").forEach((n) => n.classList.remove("hover"));
  if (key) document.querySelector(`.tree [data-key="${CSS.escape(key)}"]`)?.classList.add("hover");
}
// ---------- picking ----------
const raycaster = new THREE.Raycaster();
raycaster.firstHitOnly = true;
const ndc = new THREE.Vector2();
function pickHit(x: number, y: number): Hit | null {
  if (bodiesHidden) return null;
  const r = canvas.getBoundingClientRect();
  ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  raycaster.firstHitOnly = !section.on; // sectioned: the first hit on the kept side
  const hit = raycaster.intersectObjects(bodies.filter(bodyShown).map((b) => b.mesh), false).find((h) => section.keeps(h.point));
  if (!hit?.face) return null;
  const b = bodies.find((x) => x.mesh === hit.object)!;
  // The BVH reorders the index it adds, so faceIndex isn't our triangle order; the
  // non-indexed positions are (vertex / 3 = triangle).
  const ref = b.refs[b.triRef[Math.floor(hit.face.a / 3)]];
  // model coordinates: a moved part (exploded, plate) hits where the face is in the tree
  const point = bodyMatrix(b) ? hit.object.worldToLocal(hit.point.clone()) : hit.point;
  return { ref, point, normal: hit.face.normal.clone(), distance: hit.distance };
}
const pickAt = (x: number, y: number): string | null => pickHit(x, y)?.ref ?? null;
/** A click picks the face; Option picks the level around it (its instance or feature). */
function keyFor(ref: string, up: boolean): string {
  return (up && parent(ref)) || ref;
}
const tip = $("#tip");
let lastMove: { x: number; y: number; alt: boolean } | null = null;
let moveDirty = false;
let down: { x: number; y: number; t: number } | null = null;
let multi = false; // touch's Shift
canvas.addEventListener("pointermove", (e) => {
  if (e.pointerType === "touch") return;
  lastMove = { x: e.clientX, y: e.clientY, alt: e.altKey };
  moveDirty = true;
});
canvas.addEventListener("pointerleave", () => {
  lastMove = null;
  setHover(null);
  tip.hidden = true;
});
canvas.addEventListener("pointerdown", (e) => {
  down = { x: e.clientX, y: e.clientY, t: performance.now() };
  closePops();
});
canvas.addEventListener("pointerup", (e) => {
  if (!down) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5 || performance.now() - down.t > 600;
  down = null;
  if (moved || e.button !== 0) return; // an orbit or pan
  const hit = pickHit(e.clientX, e.clientY);
  lastHitV = hit;
  if (tool?.click?.(hit, e)) return;
  const ref = hit?.ref;
  if (!ref) {
    if (!e.shiftKey && !multi) setSelection([]);
    return;
  }
  const key = keyFor(ref, e.altKey);
  if (e.shiftKey || multi) toggleKey(key);
  else setSelection(selection.length === 1 && selection[0] === key ? [] : [key]);
});
canvas.addEventListener("dblclick", () => selectedRefs.size && fitRefs([...selectedRefs]));
function hoverFrame() {
  if (!moveDirty || !lastMove || down) return;
  moveDirty = false;
  if (tool && tool.hover === false) {
    setHover(null);
    tip.hidden = true;
    canvas.style.cursor = tool.cursor ?? "";
    return;
  }
  const ref = pickAt(lastMove.x, lastMove.y);
  const key = ref ? keyFor(ref, lastMove.alt) : null;
  setHover(key);
  canvas.style.cursor = tool?.cursor ?? (key ? "pointer" : "");
  tip.hidden = !key;
  if (key) {
    tip.textContent = key;
    tip.style.transform = `translate(${lastMove.x + 14}px, ${lastMove.y + 16}px)`;
  }
}
// holding Option previews the level it would pick
for (const type of ["keydown", "keyup"] as const)
  addEventListener(type, (e) => {
    if (e.key !== "Alt" || !lastMove) return;
    lastMove.alt = type === "keydown";
    moveDirty = true;
  });

// ---------- camera ----------
let anim: { from: THREE.Vector3[]; to: THREE.Vector3[]; t0: number } | null = null;
let visibleAspect = 1;
function flyTo(target: THREE.Vector3, position: THREE.Vector3) {
  anim = { from: [controls.target.clone(), camera.position.clone()], to: [target, position], t0: performance.now() };
  needsRender = true;
}
function landNow() {
  if (anim) anim.t0 = -1e9;
}
/** Where refs are drawn (model = where they are in the tree, ignoring moved parts). */
function boxOfRefs(refs: string[], model = false) {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (const ref of refs) {
    const info = refInfo.get(ref);
    if (!info) continue;
    const pos = info.body.mesh.geometry.attributes.position.array as Float32Array;
    const { start, count } = info.body.range[info.index];
    const m = model ? null : bodyMatrix(info.body);
    for (let i = start; i < start + count; i++) {
      v.fromArray(pos, i * 3);
      box.expandByPoint(m ? v.applyMatrix4(m) : v);
    }
  }
  return box;
}
/** What fitAll frames: everything shown where it's drawn, or the arrangement's own box (the plate and its bed). */
function sceneBox() {
  const own = sceneBoxFn?.();
  return own && !own.isEmpty() ? own : boxOfRefs(allRefs.filter((r) => bodyShown(refInfo.get(r)!.body)));
}
function fitBox(box: THREE.Box3, dir?: THREE.Vector3) {
  if (box.isEmpty()) return;
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const r = Math.max(sphere.radius, 3);
  const fov = THREE.MathUtils.degToRad(persp.fov);
  const hfov = 2 * Math.atan(Math.tan(fov / 2) * visibleAspect);
  const dist = (r / Math.sin(Math.min(fov, hfov) / 2)) * 1.25;
  const d = (dir ?? camera.position.clone().sub(controls.target)).normalize();
  flyTo(sphere.center.clone(), sphere.center.clone().addScaledVector(d, dist));
}
const fitRefs = (refs: string[]) => fitBox(boxOfRefs(refs));
const fitAll = (dir?: THREE.Vector3) => fitBox(sceneBox(), dir);
const fitSelectionOrAll = () => (selectedRefs.size ? fitRefs([...selectedRefs]) : fitAll());
// +Z up, front looks along +Y (box front is -Y)
const VIEWS: Record<string, [number, number, number]> = {
  "1": [0, -1, 0], "2": [0, 1, 0], "3": [-1, 0, 0], "4": [1, 0, 0], "5": [0, -0.0001, 1], "6": [0, -0.0001, -1], "7": [1, -1, 0.8],
};
const VIEW_NAMES: Record<string, string> = { "1": "Front", "2": "Back", "3": "Left", "4": "Right", "5": "Top", "6": "Bottom", "7": "Iso" };
let currentView: string | null = null;
function markView(k: string | null) {
  currentView = k;
  $("#viewLabel").textContent = k ? VIEW_NAMES[k] : "View";
  document.querySelectorAll<HTMLElement>("#viewMenu [data-view]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.view === k)));
}
function setView(k: string) {
  if (k !== "7") setOrtho(true); // a view normal to a plane is only flat without perspective
  fitAll(new THREE.Vector3(...VIEWS[k]));
  markView(k);
  closeViewMenu();
  toast(VIEW_NAMES[k], 700);
}
// ---------- view cube + axis triad: X red, Y green, Z blue (as in CAM), turning with the camera ----------
const SVG_NS = "http://www.w3.org/2000/svg";
const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const CUBE = 14; // half size
const AXIS_LEN = 2 * CUBE + 20; // axes run from the cube's -X -Y -Z corner along its edges, then out past it
const CORNER = new THREE.Vector3(-CUBE, -CUBE, -CUBE);
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const TRIAD = [
  { axis: V(1, 0, 0), name: "X", color: "#e5484d", faces: ["1", "6"] },
  { axis: V(0, 1, 0), name: "Y", color: "#30a46c", faces: ["3", "6"] },
  { axis: V(0, 0, 1), name: "Z", color: "#3e7bfa", faces: ["3", "1"] },
].map(({ axis, name, color, faces }) => {
  const g = svgEl("g", { class: "end" });
  const title = svgEl("title");
  title.textContent = `+${name}`;
  const label = svgEl("text");
  label.textContent = name;
  g.append(title, svgEl("circle", { r: "7.5", fill: color }), label);
  return { axis, faces, g, line: svgEl("line", { stroke: color }) };
});
// each face as seen from outside: its normal, and the directions that read as right and up on it
const FACES = [
  { view: "1", n: V(0, -1, 0), u: V(1, 0, 0), v: V(0, 0, 1) },
  { view: "2", n: V(0, 1, 0), u: V(-1, 0, 0), v: V(0, 0, 1) },
  { view: "3", n: V(-1, 0, 0), u: V(0, -1, 0), v: V(0, 0, 1) },
  { view: "4", n: V(1, 0, 0), u: V(0, 1, 0), v: V(0, 0, 1) },
  { view: "5", n: V(0, 0, 1), u: V(1, 0, 0), v: V(0, 1, 0) },
  { view: "6", n: V(0, 0, -1), u: V(1, 0, 0), v: V(0, -1, 0) },
].map((f) => {
  const g = svgEl("g", { class: "face", "data-triad-view": f.view });
  const title = svgEl("title");
  title.textContent = `${VIEW_NAMES[f.view]} (${f.view})`;
  const poly = svgEl("polygon");
  const label = svgEl("text");
  label.textContent = VIEW_NAMES[f.view].toUpperCase();
  g.append(title, poly, label);
  return { ...f, g, poly, label };
});
const triadSvg = document.querySelector<SVGSVGElement>("#triad")!;
const triadQ = new THREE.Quaternion();
const triadInv = new THREE.Quaternion();
/** World direction to the triad's screen (x right, y down) and depth (toward the eye). */
const toTriad = (w: THREE.Vector3) => {
  const p = w.clone().applyQuaternion(triadInv);
  return { x: p.x, y: -p.y, z: p.z };
};
function updateTriad() {
  if (triadQ.equals(camera.quaternion)) return;
  triadQ.copy(camera.quaternion);
  triadInv.copy(camera.quaternion).invert();
  // only the faces turned toward you; a label is drawn in its face's plane
  const faces: Element[] = [];
  const shown = new Set<string>();
  for (const f of FACES) {
    const n = toTriad(f.n), u = toTriad(f.u), v = toTriad(f.v);
    if (n.z < 0.02) continue;
    shown.add(f.view);
    const c = { x: n.x * CUBE, y: n.y * CUBE };
    const corner = (a: number, b: number) => `${c.x + (u.x * a + v.x * b) * CUBE},${c.y + (u.y * a + v.y * b) * CUBE}`;
    f.poly.setAttribute("points", [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)].join(" "));
    f.label.setAttribute("transform", `matrix(${u.x} ${u.y} ${-v.x} ${-v.y} ${c.x} ${c.y})`);
    f.g.style.setProperty("--shade", String(0.55 + 0.45 * n.z));
    faces.push(f.g);
  }
  // an axis edge shows when a face beside it does; its labelled end always shows
  const behind: Element[] = [], front: Element[] = [];
  const o = toTriad(CORNER);
  for (const t of TRIAD) {
    const e = toTriad(CORNER.clone().addScaledVector(t.axis, AXIS_LEN));
    t.line.setAttribute("x1", String(o.x)); t.line.setAttribute("y1", String(o.y));
    t.line.setAttribute("x2", String(e.x)); t.line.setAttribute("y2", String(e.y));
    t.g.setAttribute("transform", `translate(${e.x} ${e.y})`);
    (t.faces.some((k) => shown.has(k)) ? front : behind).push(t.line);
    front.push(t.g);
  }
  triadSvg.replaceChildren(...behind, ...faces, ...front);
}
triadSvg.addEventListener("click", (e) => {
  const k = (e.target as Element).closest<SVGGElement>("[data-triad-view]")?.dataset.triadView;
  if (k) setView(k);
});

// ---------- projection: perspective or orthographic, same pose ----------
let orthoOn = false;
function setOrtho(on: boolean) {
  if (on === orthoOn) return;
  orthoOn = on;
  const next = on ? ortho : persp;
  next.position.copy(camera.position);
  next.quaternion.copy(camera.quaternion);
  next.add(headlight);
  camera = next;
  controls.object = camera;
  resize();
  controls.update();
  $("#orthoBtn").setAttribute("aria-pressed", String(on));
  $("#orthoLabel").textContent = on ? "Ortho" : "Persp";
}
/** Ortho: fold any zoom back into the distance, then size the frustum to what perspective would show at the target. */
const offset = new THREE.Vector3();
function syncOrtho() {
  if (camera !== ortho) return;
  offset.subVectors(ortho.position, controls.target);
  if (ortho.zoom !== 1) {
    offset.setLength(THREE.MathUtils.clamp(offset.length() / ortho.zoom, 0.5, 50000));
    ortho.position.addVectors(controls.target, offset);
    ortho.zoom = 1;
  }
  const h = offset.length() * Math.tan(THREE.MathUtils.degToRad(persp.fov / 2));
  const w = h * persp.aspect;
  if (ortho.top === h && ortho.right === w) return;
  Object.assign(ortho, { top: h, bottom: -h, left: -w, right: w });
  ortho.updateProjectionMatrix();
}
// orbiting away from a named view drops its name from the menu button
controls.addEventListener("end", () => {
  if (!currentView) return;
  const want = new THREE.Vector3(...VIEWS[currentView]).normalize();
  const have = camera.position.clone().sub(controls.target).normalize();
  if (want.dot(have) < 0.9995) markView(null);
});
function sizeGrid() {
  // the ground under every part (isolating doesn't move it), or the arrangement's own (the plate)
  const own = sceneBoxFn?.();
  const box = own && !own.isEmpty() ? own : boxOfRefs(allRefs);
  if (box.isEmpty()) box.set(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 0));
  const size = box.getSize(new THREE.Vector3());
  const span = Math.ceil((Math.max(size.x, size.y) * 3) / 100) * 100 || 200;
  if (grid) {
    scene.remove(grid);
    grid.dispose();
  }
  const p = pal();
  grid = new THREE.GridHelper(span, span / 10, p.grid2, p.grid1); // 10 mm cells
  grid.rotation.x = Math.PI / 2; // into XY
  grid.position.set(Math.round(box.getCenter(new THREE.Vector3()).x / 10) * 10, Math.round(box.getCenter(new THREE.Vector3()).y / 10) * 10, box.min.z - 0.01);
  grid.visible = !realistic;
  scene.add(grid);
  placeKeyLight(box);
}

// ---------- kernel worker ----------
const worker = new Worker("/js/kernel-worker.js", { type: "module" });
let seq = 0;
let building: { seq: number; version: number; tree: CadDoc; changed?: string[]; summary?: string } | null = null;
let firstBuild = true;
const buildWaiters = new Map<number, () => void>(); // seq -> resolve, for showVersion
function requestBuild(version: number, tree: CadDoc, extra: { changed?: string[]; summary?: string } = {}) {
  building = { seq: ++seq, version, tree, ...extra };
  renderSelBar();
  worker.postMessage({ seq, doc: tree, clashes: true } satisfies BuildRequest);
  return seq;
}
function settleBuilds(upTo = Infinity) {
  for (const [s, done] of buildWaiters) if (s <= upTo) buildWaiters.delete(s), done();
}
worker.addEventListener("message", (e: MessageEvent<BuildReply>) => {
  const r = e.data;
  if (!building || r.seq !== building.seq) return; // a newer version is on its way
  const job = building;
  building = null;
  try {
    built(r, job);
  } finally {
    settleBuilds(job.seq);
  }
});
function built(r: BuildReply, job: NonNullable<typeof building>) {
  if ("fatal" in r) {
    failed = { version: job.version, lines: [`The geometry kernel stopped: ${escapeHtml(r.fatal)}`] };
    return renderStatus();
  }
  if (r.issues.length || (!r.bodies.length && job.tree.parts.length && bodies.length)) {
    // keep the last version that built
    failed = {
      version: job.version,
      lines: r.issues.length
        ? r.issues.map((i) => `<code>${escapeHtml(i.path)}</code> ${escapeHtml(i.message)}`)
        : r.errors.map((x) => `<button class="id" data-key="${escapeHtml(x.featureId)}">${escapeHtml(x.featureId)}</button> ${escapeHtml(x.message)}`),
    };
    if (job.summary) toast(`v${job.version} didn't build`, 3000);
    return renderStatus();
  }
  failed = null;
  errors = r.errors;
  const before = shownVersion;
  shownVersion = job.version;
  lastBuild = { ok: r.ok, issues: r.issues, errors: r.errors, bodies: r.bodies, parts: r.parts ?? {}, features: r.features ?? {}, designedRefs: [], ms: r.ms, ...(({ doc, values, uses, drivenBy }) => ({ doc, params: { values, uses, drivenBy } }))(paramsOf(job.tree)) };
  lastMotion = r.motion ?? [];
  partStats = r.parts;
  const reference = new Set(job.tree.parts.filter((p) => p.reference).map((p) => p.id));
  const looks = looksByFeature(job.tree);
  const lookOf = (ref: string) => looks.get(parseRef(ref)?.id ?? "") ?? null;
  setModel(r.bodies.map((m) => (reference.has(m.bodyId) ? toBody(m, ghostMaterial, ghostEdgeMaterial, lookOf) : toBody(m, materialFor, edgeMaterial, lookOf))), job.tree);
  clashLayer.set(r.clashes);
  if (clashLayer.on && !r.clashes.length) setClashes(false), toast("No parts overlap now", 1500);
  renderTree();
  const first = firstBuild && bodies.length > 0;
  if (!first) {
    setSelection(selection, { hash: false }); // refs are stable: the same keys find the new faces
    syncUrl();
  }
  renderStatus();
  if (job.changed?.length) {
    flash(job.changed);
    toast(`v${job.version}${job.summary ? ` · ${escapeHtml(job.summary)}` : ""}`, 3000);
  }
  if (first) {
    firstBuild = false;
    if (!applyHash()) fitAll();
    landNow();
    if (linkedVersion && linkedVersion < job.version && before === 0 && pinned == null) changedSinceLink(linkedVersion);
  }
  setClaim(claim); // scope refs may have appeared
  emit("build");
}
worker.addEventListener("error", (e) => {
  failed = { version: state?.version ?? 0, lines: [`Couldn't load the geometry kernel: ${escapeHtml(e.message || "unknown error")}`] };
  renderStatus();
  settleBuilds();
});

// ---------- pinned: viewing a past version ----------
async function showVersion(v: number | null): Promise<void> {
  if (v == null) {
    const was = pinned;
    pinned = null;
    urlParams.delete("pin");
    syncUrl();
    if (was != null) renderStatus();
    if (!state || state.version === (building?.version ?? shownVersion)) return;
    const s = requestBuild(state.version, state.tree);
    return new Promise((done) => buildWaiters.set(s, done));
  }
  pinned = v;
  urlParams.set("pin", "1");
  renderStatus();
  if (v === (building?.version ?? shownVersion)) return syncUrl();
  try {
    const res = await fetch(`/api/models/${modelId}/versions/${v}`);
    if (!res.ok) throw new Error(String(res.status));
    const t = (await res.json()) as VersionTree;
    if (pinned !== v) return; // moved on meanwhile
    const s = requestBuild(v, t.tree);
    return new Promise((done) => buildWaiters.set(s, done));
  } catch {
    toast(`Couldn't load v${v}`, 3000);
    if (pinned === v) return showVersion(null);
  }
}

// ---------- flash what changed ----------
const FLASH_MS = 1100;
let flashT0 = 0;
let flashRefs: string[] = [];
function flash(featureIds: string[]) {
  const ids = new Set(featureIds);
  flashRefs = allRefs.filter((r) => ids.has(refInfo.get(r)!.ref.id) || ids.has(refInfo.get(r)!.body.id));
  flashT0 = performance.now();
}
function stepFlash(now: number) {
  if (!flashRefs.length) return;
  const k = Math.max(0, 1 - (now - flashT0) / FLASH_MS);
  for (const r of flashRefs) flashAmt.set(r, k * k * 0.85);
  repaint(flashRefs);
  if (k === 0) {
    for (const r of flashRefs) flashAmt.delete(r);
    flashRefs = [];
  }
}
/** Opened a link from an older version: show what changed since. */
async function changedSinceLink(v: number) {
  try {
    let changed: string[];
    const res = await fetch(`/api/models/${modelId}/diff?from=${v}`);
    if (res.ok) changed = [...new Set(((await res.json()) as VersionDiff).changes.map((c) => c.id))];
    else {
      // older Worker: no /diff yet
      const r2 = await fetch(`/api/models/${modelId}/versions`);
      if (!r2.ok) return;
      const page = (await r2.json()) as VersionPage | VersionInfo[];
      const list = Array.isArray(page) ? page : page.versions;
      changed = [...new Set(list.filter((x) => x.version > v).flatMap((x) => x.changed))];
    }
    if (!changed.length) return;
    flash(changed);
    toast(`This link is from v${v}. Changed since: ${changed.slice(0, 6).map((c) => `<code>${escapeHtml(c)}</code>`).join(", ")}${changed.length > 6 ? ` and ${changed.length - 6} more` : ""}`, 6000);
  } catch {}
}

// ---------- claim: the agent holds the edit lock ----------
let claim: Claim = { status: "ready", task: null, scope: [], lockExpiresAt: null };
const claimActive = () => claim.status === "working" && (!claim.lockExpiresAt || claim.lockExpiresAt > Date.now());
function setClaim(c: Claim) {
  claim = c;
  const on = claimActive();
  const pill = $("#working");
  pill.hidden = !on;
  document.body.classList.toggle("working-on", on);
  pill.querySelector(".task")!.textContent = on && c.task ? c.task : "";
  pill.title = on && c.scope?.length ? `Scope: ${c.scope.join(", ")}` : "";
  const prev = pulseRefs;
  pulseRefs = new Set(on ? (c.scope ?? []).flatMap(expand) : []);
  if (!pulseRefs.size) pulseAmt = 0;
  repaint([...prev, ...pulseRefs]);
  renderStatus();
  emit("claim");
}
setInterval(() => {
  if (claim.status === "working" && !claimActive()) setClaim({ ...claim, status: "ready" });
}, 10000);
function stepPulse(now: number) {
  if (!pulseRefs.size) return;
  pulseAmt = 0.08 + 0.3 * (0.5 + 0.5 * Math.sin((now / 1400) * Math.PI * 2));
  repaint(pulseRefs);
}

// ---------- features panel ----------
const treeEl = $("#tree");
const openFeatures = new Set<string>();
function renderTree() {
  const errored = new Set(errors.map((e) => e.featureId));
  const present = new Map<string, Ref[]>(); // feature id -> refs on screen
  for (const r of allRefs) {
    const p = refInfo.get(r)!.ref;
    if (!present.has(p.id)) present.set(p.id, []);
    present.get(p.id)!.push(p);
  }
  const role = (key: string, label: string) => `<li><button class="row role" data-key="${key}"><span class="id">${label}</span></button></li>`;
  treeEl.innerHTML = !doc.parts.length ? `<li class="none">No parts yet</li>` : doc.parts.map((part) => `
    <li><button class="row part ${errored.has(part.id) ? "err" : ""}" data-key="${part.id}" title="${escapeHtml(partTitle(part.id))}">${partLook(part) ? `<span class="swatch" style="background:${partLook(part)!.color}"></span>` : ""}<span class="id">${part.id}</span><span class="op">${escapeHtml([part.name ?? "part", massOf(part.id) != null ? formatMass(massOf(part.id)!, unit) : ""].filter(Boolean).join(" · "))}</span></button>
      <ol>${part.features.map((f) => {
        const refs = present.get(f.id) ?? [];
        const instances = [...new Set(refs.map((r) => r.instance).filter((n): n is number => n != null))].sort((a, b) => a - b);
        const roles = (inst?: number) => [...new Set(refs.filter((r) => r.instance === inst && r.role).map((r) => r.role!))]
          .map((ro) => role(`${f.id}${inst ? `:${inst}` : ""}.${ro}`, `.${ro}`)).join("");
        const kids = instances.length
          ? instances.map((n) => `<li><button class="row inst" data-key="${f.id}:${n}"><span class="id">:${n}</span></button><ol>${roles(n)}</ol></li>`).join("")
          : roles();
        return `<li class="feat ${openFeatures.has(f.id) ? "open" : ""}" data-feature="${f.id}">
          <button class="row ${errored.has(f.id) ? "err" : ""} ${refs.length ? "" : "absent"}" data-key="${f.id}" title="${escapeHtml(f.note ?? "")}">
            <span class="caret" data-act="toggle" aria-label="Show faces">${kids ? `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M6.5 4 11.5 9 6.5 14" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/></svg>` : ""}</span><span class="id">${f.id}</span><span class="op">${f.type}${f.pattern ? ` ×${instances.length || "?"}` : ""}</span>
          </button><ol>${kids}</ol></li>`;
      }).join("")}</ol>
    </li>`).join("");
  markTree();
  emit("tree");
}
/** Grams, when the part has a material or density and built. */
function massOf(id: string): number | null {
  const p = doc.parts.find((x) => x.id === id), s = partStats[id];
  const d = p ? densityOf(p) : null;
  return p && s && d != null ? (s.volume * d) / 1000 : null;
}
function partTitle(id: string): string {
  const p = doc.parts.find((x) => x.id === id), s = partStats[id], m = massOf(id);
  if (!p || !s) return "";
  const vol = unit === "in" ? `${Number((s.volume / 16387.064).toFixed(3))} in³` : unit === "m" ? `${Number((s.volume / 1e9).toPrecision(4))} m³` : `${Number((s.volume / 1000).toFixed(2))} cm³`;
  return [p.material, vol, m != null ? formatMass(m, unit) : ""].filter(Boolean).join(" · ");
}
/** Selection and hover classes only: the tree's markup is rebuilt per version, not per click. */
function markTree() {
  const sel = new Set(selection);
  treeEl.querySelectorAll<HTMLElement>("[data-key]").forEach((n) => {
    const key = n.dataset.key!;
    const covered = !sel.has(key) && expand(key).length > 0 && expand(key).every((r) => selectedRefs.has(r));
    n.classList.toggle("on", sel.has(key));
    n.classList.toggle("in", covered);
  });
  // open the features that hold a selected face so it's visible
  for (const key of selection) {
    const k = parseRef(key);
    if (k && (k.role || k.instance)) {
      treeEl.querySelector(`.feat[data-feature="${CSS.escape(k.id)}"]`)?.classList.add("open");
    }
  }
  treeEl.querySelector(".row.on")?.scrollIntoView({ block: "nearest" });
  syncTreeAll();
}
treeEl.addEventListener("click", (e) => {
  const t = e.target as Element;
  if (t.closest("[data-act=toggle]")) {
    const li = t.closest<HTMLElement>(".feat")!;
    li.classList.toggle("open");
    const id = li.dataset.feature!;
    li.classList.contains("open") ? openFeatures.add(id) : openFeatures.delete(id);
    syncTreeAll();
    return;
  }
  const key = t.closest<HTMLElement>("[data-key]")?.dataset.key;
  if (!key) return;
  if (e.shiftKey || multi) toggleKey(key);
  else setSelection([key]);
});
treeEl.addEventListener("dblclick", (e) => {
  const key = (e.target as Element).closest<HTMLElement>("[data-key]")?.dataset.key;
  if (key) fitRefs(expand(key));
});
treeEl.addEventListener("pointerover", (e) => setHover((e.target as Element).closest<HTMLElement>("[data-key]")?.dataset.key ?? null));
treeEl.addEventListener("pointerleave", () => setHover(null));
/** Shift+B: expand every feature's faces, or collapse them all when all are already open. */
function toggleAllFeatures() {
  const feats = [...treeEl.querySelectorAll<HTMLElement>(".feat")].filter((li) => li.querySelector("[data-act=toggle] svg"));
  const open = feats.some((li) => !li.classList.contains("open"));
  for (const li of feats) {
    li.classList.toggle("open", open);
    open ? openFeatures.add(li.dataset.feature!) : openFeatures.delete(li.dataset.feature!);
  }
  if (open) setTreeOpen(true);
  syncTreeAll();
}
function syncTreeAll() {
  const feats = [...treeEl.querySelectorAll<HTMLElement>(".feat")].filter((li) => li.querySelector("[data-act=toggle] svg"));
  const allOpen = feats.length > 0 && feats.every((li) => li.classList.contains("open"));
  $("#treeAllLabel").textContent = allOpen ? "Collapse all" : "Expand all";
  ($("#treeAllBtn") as HTMLButtonElement).disabled = !feats.length;
}
$("#treeAllBtn").addEventListener("click", toggleAllFeatures);

function setTreeOpen(on: boolean) {
  if (on && phone.matches) closeViewSheet(), claimSheet("tree", () => setTreeOpen(false));
  if (!on) releaseSheet("tree");
  document.body.classList.toggle("tree-open", on);
  $("#treeBtn").setAttribute("aria-pressed", String(on));
  if (!phone.matches) prefs.set("tree", on);
  resize();
}

// ---------- selection bar ----------
const link = () => {
  const q = [shownVersion ? `v=${shownVersion}` : "", ...urlQuery(VIEW_PARAMS)].filter(Boolean).join("&");
  return `${location.origin}/m/${modelId}${q ? `?${q}` : ""}${selection.length ? `#${selection.join(",")}` : ""}`;
};
function renderSelBar() {
  const bar = $("#selBar");
  const n = selection.length;
  bar.classList.toggle("idle", !n);
  if (n) {
    const chips = selection.map((k) => {
      const gone = !exists(k);
      return `<span class="chip ${gone ? "gone" : ""}" title="${gone ? "Not in this version" : escapeHtml(expand(k).join(", "))}">${escapeHtml(k)}${gone ? " · gone" : ""}</span>`;
    }).join("");
    const up = selection.some((k) => parent(k));
    bar.innerHTML = `<div class="chips">${chips}</div>
      <div class="actions">
        ${coarse.matches && up ? `<button class="btn" data-act="parent" title="Select the feature or part around it">↑ Up</button>` : ""}
        ${coarse.matches ? `<button class="btn" data-act="multi" aria-pressed="${multi}" title="Tap more faces to add or remove them">+ Add</button>` : ""}
        ${selActions.map((a) => a.html()).join("")}
        <button class="btn primary" data-act="copy" title="Copy a link to the selection (${MOD}C)">Copy link <kbd>${MOD}C</kbd></button>
        <button class="btn" data-act="clear" title="Clear (Esc)" aria-label="Clear selection">✕ <kbd>Esc</kbd></button>
      </div>`;
    return;
  }
  const hint = selHint?.();
  if (hint) return void (bar.innerHTML = `<span class="hint">${hint}</span>`);
  bar.innerHTML = measuring && doc.parts.length && !(building && firstBuild)
    ? `<span class="hint">Measuring every part${totalMass() != null ? ` · ${formatMass(totalMass()!, unit)}` : ""} · <b>${coarse.matches ? "Tap" : "Click"}</b> a face to measure only it${coarse.matches ? "" : ` · <kbd>U</kbd> ${unit}`}</span>`
    : building && firstBuild
    ? `<span class="hint"><span class="pulse"></span> Building…</span>`
    : !doc.parts.length
      ? `<span class="hint">Nothing to select yet</span>`
      : coarse.matches
        ? `<span class="hint"><b>Tap</b> a face to select it</span>`
        : `<span class="hint"><b>Click</b> a face to select it · <kbd>⇧</kbd> add · <kbd>⌥</kbd> its feature</span>`;
}
$("#selBar").addEventListener("click", (e) => {
  const act = (e.target as Element).closest<HTMLElement>("[data-act]")?.dataset.act;
  if (act === "copy") copyLink();
  if (act === "clear") setSelection([]);
  if (act === "multi") {
    multi = !multi;
    renderSelBar();
  }
  if (act === "parent") setSelection(selection.map((k) => parent(k) ?? k));
  selActions.find((a) => a.act === act)?.run();
});
/** Mass of every part that has one (null when none does). */
function totalMass(): number | null {
  const ms = doc.parts.map((p) => massOf(p.id)).filter((m): m is number => m != null);
  return ms.length ? ms.reduce((a, b) => a + b, 0) : null;
}
function copyLink() {
  const n = selection.length;
  copy(link(), n ? `Copied link to ${n === 1 ? selection[0] : `${n} refs`}` : "Copied model link");
}

// ---------- deep links ----------
/** Select the link's refs and frame them. A face that's gone falls back to its feature. */
function applyHash(): boolean {
  const joints = new Set((doc.joints ?? []).map((j) => j.id)); // joints have no geometry to select
  const keys = decodeURIComponent(location.hash.slice(1)).split(",").map((s) => s.trim()).filter((k) => k && !joints.has(k));
  if (!keys.length) return false;
  const resolved = keys.map((k) => resolveKey(k) ?? k);
  const fellBack = keys.filter((k, i) => resolved[i] !== k);
  const lost = resolved.filter((k) => !exists(k));
  setSelection(resolved, { fit: true });
  if (!selectedRefs.size) fitAll();
  const msgs = [
    lost.length ? `Not in this version: ${lost.map((k) => `<code>${escapeHtml(k)}</code>`).join(", ")}` : "",
    fellBack.length ? `Gone, selected what's around it: ${fellBack.map((k) => `<code>${escapeHtml(k)}</code>`).join(", ")}` : "",
  ].filter(Boolean);
  if (msgs.length) toast(msgs.join("<br>"), 5000);
  return true;
}
addEventListener("hashchange", () => applyHash());

// ---------- status: build errors, empty model ----------
function renderStatus() {
  const card = $("#errors");
  const v = $("#version");
  v.textContent = failed && shownVersion ? `v${failed.version} · showing v${shownVersion}`
    : pinned != null && state ? `v${pinned} of ${state.version}`
    : shownVersion ? `v${shownVersion}` : state ? `v${state.version}` : "v–";
  document.body.classList.toggle("stale", !!failed && bodies.length > 0);
  if (failed) {
    card.hidden = false;
    card.innerHTML = `<h3>Version ${failed.version} didn't build</h3>
      <p>${shownVersion ? `Showing v${shownVersion}, the last one that did.` : "Nothing to show yet."}</p>
      <ol>${failed.lines.map((l) => `<li>${l}</li>`).join("")}</ol>`;
  } else if (errors.length) {
    card.hidden = false;
    card.innerHTML = `<h3>Built without ${errors.length === 1 ? "one feature" : `${errors.length} features`}</h3>
      <ol>${errors.map((x) => `<li><button class="id" data-key="${escapeHtml(x.featureId)}">${escapeHtml(x.featureId)}</button> ${escapeHtml(x.message)}</li>`).join("")}</ol>`;
  } else card.hidden = true;
  $("#empty").hidden = !(state && !doc.parts.length && !building && !failed && !claimActive() && $("#trashed").hidden);
  renderSelBar();
}
$("#errors").addEventListener("click", (e) => {
  const key = (e.target as Element).closest<HTMLElement>("[data-key]")?.dataset.key;
  if (key) setSelection([key], { fit: true });
});

// ---------- view settings ----------
function setTheme(t: Theme) {
  theme = t;
  document.documentElement.dataset.theme = t;
  prefs.set("theme", t);
  sizeGrid();
  paintAll();
  dimLayer.setColor(pal().dim);
  section.setColors(pal().body, pal().edge);
  (ground.material as THREE.ShadowMaterial).opacity = t === "dark" ? 0.45 : 0.18;
  emit("theme");
}
let xray = false;
function setXray(on: boolean) {
  xray = on;
  for (const m of bodyMaterials()) {
    m.transparent = on;
    m.opacity = on ? 0.35 : 1;
    m.depthWrite = !on;
    m.needsUpdate = true;
  }
  $("#xrayBtn").setAttribute("aria-pressed", String(on));
  needsRender = true;
}
// ---------- clashes ----------
function setClashes(on: boolean) {
  if (on && partMatrices.size) return void toast("Clashes show in the Assembled view: press V", 2200);
  if (on && !clashLayer.count) return void toast("No parts overlap", 1500);
  clashLayer.show(on);
  $("#clashBtn").setAttribute("aria-pressed", String(on));
  if (on) {
    const lines = clashLayer.list.slice(0, 4).map((c) => `<code>${escapeHtml(c.parts[0])}</code> and <code>${escapeHtml(c.parts[1])}</code> overlap ${c.volume_mm3} mm³`);
    toast(lines.join("<br>") + (clashLayer.count > 4 ? `<br>and ${clashLayer.count - 4} more` : ""), 3500);
  }
  needsRender = true;
}
// ---------- section ----------
/** A face aim keeps its own normal and position along it, so flipping doesn't change what the readout means. */
type SectionAim = { kind: "axis"; axis: 0 | 1 | 2 } | { kind: "face"; ref: string; normal: THREE.Vector3; d0: number; flat: boolean };
let sectionAim: SectionAim = { kind: "axis", axis: 1 };
const AXIS_DIRS = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
const toCamera = () => camera.getWorldDirection(new THREE.Vector3()).negate();
/** A face the plane can follow: parallel to a flat face, or through the axis of a round one. */
function sectionFace(): { ref: string; n: THREE.Vector3; d: number; d0: number; flat: boolean } | null {
  const keys = selection.flatMap(expand);
  if (keys.length !== 1 || !refInfo.has(keys[0])) return null;
  const f = dimsOfFace(keys[0]);
  if (f.normal && f.point) {
    const n = f.normal.clone();
    return { ref: keys[0], n, d: section.center(n), d0: n.dot(f.point), flat: true };
  }
  if (f.axis && f.point) {
    // the plane through the axis that faces the camera most
    const n = toCamera().projectOnPlane(f.axis);
    if (n.lengthSq() < 1e-6) n.copy(new THREE.Vector3(0, 0, 1).cross(f.axis).lengthSq() > 1e-6 ? new THREE.Vector3(0, 0, 1).cross(f.axis) : new THREE.Vector3(1, 0, 0));
    n.normalize();
    const d = n.dot(f.point);
    return { ref: keys[0], n, d, d0: d, flat: false };
  }
  return null;
}
/** An axis plane, its removed half toward the camera. */
function aimAxis(axis: 0 | 1 | 2, keep = false) {
  const n = AXIS_DIRS[axis].clone();
  if (toCamera().getComponent(axis) < 0) n.negate();
  const same = keep && sectionAim.kind === "axis" && sectionAim.axis === axis;
  const at = same ? (n.dot(section.n) > 0 ? section.d : -section.d) : null;
  section.aim(n, at ?? section.center(n));
  sectionAim = { kind: "axis", axis };
}
function aimFace(): boolean {
  const f = sectionFace();
  if (!f) return false;
  section.aim(f.n, f.d);
  sectionAim = { kind: "face", ref: f.ref, normal: f.n.clone(), d0: f.d0, flat: f.flat };
  return true;
}
function setSection(on: boolean) {
  if (on && partMatrices.size) return void toast(partMatrixWhy || "Section works on the assembled model", 2200);
  if (on && !section.on) {
    // the selected face, else the axis you're looking along most
    if (!aimFace()) {
      const v = toCamera();
      const a = [Math.abs(v.x), Math.abs(v.y), Math.abs(v.z)];
      aimAxis(a.indexOf(Math.max(...a)) as 0 | 1 | 2);
    }
  }
  section.set(on);
  $("#sectionBtn").setAttribute("aria-pressed", String(on));
  $("#sectionBar").hidden = !on;
  if (on) renderSection();
  needsRender = true;
}
function flipSection() {
  section.flip();
  renderSection();
  needsRender = true;
}
const SLIDER = 1000;
function renderSection() {
  const [lo, hi] = section.range();
  const slider = $<HTMLInputElement>("#sectionPos");
  slider.value = String(Math.round(((section.d - lo) / (hi - lo || 1)) * SLIDER));
  for (const b of document.querySelectorAll<HTMLElement>("#sectionBar [data-axis]"))
    b.setAttribute("aria-pressed", String(sectionAim.kind === "axis" && sectionAim.axis === Number(b.dataset.axis)));
  $("#sectionFaceBtn").setAttribute("aria-pressed", String(sectionAim.kind === "face"));
  // not disabled: a click without a usable face says what to select
  const ready = sectionAim.kind === "face" || !!sectionFace();
  $("#sectionFaceBtn").setAttribute("aria-disabled", String(!ready));
  $("#sectionFaceBtn").title = ready
    ? "Cut along the selected face: parallel to a flat face, or through the axis of a hole or boss"
    : "Select a face first: a flat face to cut parallel to it, or a hole's wall to cut through its middle";
  const at = $("#sectionAt");
  if (sectionAim.kind === "axis") {
    const sign = section.n.getComponent(sectionAim.axis);
    at.textContent = `${"XYZ"[sectionAim.axis]} ${formatLength(section.d * sign, unit)}`;
  } else {
    // where the cut is along the face's own normal: flat faces read inside (into the solid) or outside, round ones from the axis
    const off = Math.sign(section.n.dot(sectionAim.normal)) * section.d - sectionAim.d0;
    const len = formatLength(Math.abs(off), unit);
    at.textContent = Math.abs(off) < 1e-3 ? `on ${sectionAim.flat ? "" : "the axis of "}${sectionAim.ref}`
      : sectionAim.flat ? `${len} ${off < 0 ? "inside" : "outside"} ${sectionAim.ref}` : `${len} off the axis of ${sectionAim.ref}`;
  }
}
function stepFeature(dir: 1 | -1) {
  const ids = doc.parts.flatMap((p) => p.features.map((f) => f.id));
  if (!ids.length) return;
  const last = selection.at(-1);
  const cur = last ? ids.indexOf(parseRef(last)?.id ?? "") : -1;
  const next = ids[cur < 0 ? (dir > 0 ? 0 : ids.length - 1) : (cur + dir + ids.length) % ids.length];
  setSelection([next]);
}
// ---------- measure ----------
let measuring = false;
let unit: Unit = UNITS.includes(prefs.get<Unit>("unit", "mm")) ? prefs.get<Unit>("unit", "mm") : "mm";
const dimLayer = new DimLayer($("#dims"));
scene.add(dimLayer.group);
const faceCache = new Map<string, ReturnType<typeof faceDims>>(); // per build: ref -> its dimensions
let gapCache = 0;
/** How far dimension lines stand off the model: a share of its size, the same for every face. */
function modelGap() {
  if (!gapCache) {
    const size = boxOfRefs(allRefs, true).getSize(new THREE.Vector3());
    gapCache = Math.max(Math.max(size.x, size.y, size.z) * 0.06, 1);
  }
  return gapCache;
}
function dimsOfFace(ref: string) {
  let d = faceCache.get(ref);
  if (!d) {
    const info = refInfo.get(ref)!;
    const { start, count } = info.body.range[info.index];
    d = faceDims(info.body.mesh.geometry.attributes.position.array as Float32Array, start, count, modelGap() * 0.6);
    faceCache.set(ref, d);
  }
  return d;
}
/** A face's dimensions where it's drawn (moved with its part). */
function shownDimsOfFace(ref: string): Dim[] {
  const m = bodyMatrix(refInfo.get(ref)!.body);
  const dims = dimsOfFace(ref).dims;
  return m ? dims.map((d) => transformDim(d, m)) : dims;
}
/** A box's X/Y/Z, plus the Ø of every round wall inside it (which give way to the box when labels collide). */
function dimsOfRefs(refs: string[], priority: number): Dim[] {
  const round = refs.flatMap((r) => {
    const f = dimsOfFace(r);
    return f.shape === "cylinder" ? shownDimsOfFace(r).filter((d) => d.dia).map((d) => ({ ...d, priority: priority - 1 })) : [];
  });
  return [...boxDims(boxOfRefs(refs), modelGap(), priority), ...round];
}
/** Area-weighted center of some face refs' triangles (the same for every copy of a patterned instance). */
function centroidOf(refs: string[]): THREE.Vector3 | null {
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  const sum = new THREE.Vector3();
  let area = 0;
  for (const ref of refs) {
    const info = refInfo.get(ref);
    if (!info) continue;
    const pos = info.body.mesh.geometry.attributes.position.array as Float32Array;
    const { start, count } = info.body.range[info.index];
    for (let i = start; i < start + count; i += 3) {
      a.fromArray(pos, i * 3); b.fromArray(pos, i * 3 + 3); c.fromArray(pos, i * 3 + 6);
      const ar = n.subVectors(c, b).cross(b.clone().sub(a)).length() / 2;
      sum.addScaledVector(a.add(b).add(c), ar / 3);
      area += ar;
    }
  }
  return area > 1e-9 ? sum.divideScalar(area) : null;
}
/** The pitch circle of each circular pattern (of the given features, else all), from where its instances landed. */
function pitchDims(ids?: Set<string>): Dim[] {
  const out: Dim[] = [];
  for (const p of resolvedDoc(doc).parts) for (const f of p.features) {
    const n = f.pattern?.circular?.count ?? 0;
    if (n < 2 || (ids && !ids.has(f.id))) continue;
    const centers: THREE.Vector3[] = [];
    const m = partMatrices.get(p.id);
    if (!(partShownFn?.(p.id) ?? true)) continue;
    for (let i = 1; i <= n; i++) {
      const c = centroidOf(expand(`${f.id}:${i}`));
      if (c) centers.push(m ? c.applyMatrix4(m) : c);
    }
    const d = centers.length === n ? pitchCircle(centers) : null;
    if (d) out.push(d);
  }
  return out;
}
/** Features the selection touches: a part counts as all of its features. */
function selectedFeatures(): Set<string> {
  const ids = new Set<string>();
  for (const key of selection) {
    if (partIds.has(key)) doc.parts.find((p) => p.id === key)?.features.forEach((f) => ids.add(f.id));
    else if (parseRef(key)) ids.add(parseRef(key)!.id);
  }
  return ids;
}
/**
 * Measuring: every part, or only what's selected (a face's own dimensions), with pattern pitch circles.
 * Not measuring: only the pitch circle of a selected circular pattern (or one of its instances or faces).
 */
let dimsShown = false;
function refreshDims() {
  const pitch = selection.length ? pitchDims(selectedFeatures()) : measuring ? pitchDims() : [];
  const dims: Dim[] = !measuring ? pitch : [
    ...(!selection.length
      ? bodies.filter(bodyShown).flatMap((b) => dimsOfRefs(b.refs, 3))
      : selection.flatMap((key) => {
        const refs = expand(key).filter((r) => bodyShown(refInfo.get(r)!.body));
        if (refs.length === 1) return shownDimsOfFace(refs[0]);
        return refs.length ? dimsOfRefs(refs, 4) : [];
      })),
    ...pitch,
  ];
  const was = dimsShown;
  dimsShown = dims.length > 0;
  $("#dims").hidden = !dimsShown;
  if (!dimsShown) {
    if (was) dimLayer.clear(), (needsRender = true);
    return;
  }
  const gap = modelGap();
  dimLayer.setColor(pal().dim);
  dimLayer.set(dims, unit, gap * 0.35);
  placeDims();
  needsRender = true;
}
function placeDims() {
  if (dimsShown) dimLayer.place(camera, canvas.clientWidth, canvas.clientHeight);
}
function setMeasuring(on: boolean) {
  measuring = on;
  $("#measureBtn").setAttribute("aria-pressed", String(on));
  $("#unitBtn").classList.toggle("muted", !on); // always there, so turning Measure on doesn't shift the bar
  refreshDims();
  renderSelBar();
  needsRender = true;
}
function cycleUnit() {
  unit = UNITS[(UNITS.indexOf(unit) + 1) % UNITS.length];
  prefs.set("unit", unit);
  $("#unitLabel").textContent = unit;
  if (!measuring) setMeasuring(true);
  else refreshDims(), renderSelBar();
  if (section.on) renderSection();
  renderTree(); // masses follow the units
  toast(`Units: ${unit === "in" ? "inches" : unit === "m" ? "metres" : "millimetres"}`, 900);
}
$("#unitLabel").textContent = unit;

// ---------- export ----------
const exportMenu = $("#exportMenu");
exportMenu.innerHTML = FORMATS.map((f, i) =>
  `<button class="menu-item" role="menuitem" data-export="${f.id}" title="Download ${f.label}"><span><span class="fmt">${f.label}</span> <span class="note">${f.note}</span></span><kbd>${i + 1}</kbd></button>`).join("");
function openExportMenu() {
  exportMenu.hidden = false;
  $("#exportBtn").setAttribute("aria-expanded", "true");
  exportMenu.querySelector<HTMLElement>(".menu-item")!.focus();
}
function closeExportMenu() {
  exportMenu.hidden = true;
  $("#exportBtn").setAttribute("aria-expanded", "false");
}
// Exact STEP and DXF run OpenCascade in their own worker, fetched the first time someone asks for one.
let stepWorker: Worker | null = null;
let stepSeq = 0;
const stepWaiting = new Map<number, (r: StepReply) => void>();
function stepRequest(req: Omit<StepRequest, "seq">): Promise<StepReply> {
  if (!stepWorker) {
    toast(`Loading the CAD kernel for ${req.format.toUpperCase()} (about 7 MB, first time only)…`, 6000);
    stepWorker = new Worker("/js/step-worker.js", { type: "module" });
    stepWorker.onmessage = (e: MessageEvent<StepReply>) => {
      stepWaiting.get(e.data.seq)?.(e.data);
      stepWaiting.delete(e.data.seq);
    };
    stepWorker.onerror = (e) => {
      for (const [seq, done] of stepWaiting) done({ seq, error: e.message || "the CAD kernel didn't load" });
      stepWaiting.clear();
      stepWorker?.terminate();
      stepWorker = null;
    };
  }
  const seq = ++stepSeq;
  return new Promise((done) => {
    stepWaiting.set(seq, done);
    stepWorker!.postMessage({ seq, ...req } satisfies StepRequest);
  });
}
/** Exact B-rep STEP; falls back to the faceted one (and says so) if OpenCascade can't do it. */
async function exactStep(tree: CadDoc, title: string, out: Body[]): Promise<{ blob: Blob; note?: string }> {
  const r = await stepRequest({ doc: tree, format: "step" });
  if ("file" in r) return { blob: new Blob([r.file], { type: "model/step" }) };
  console.warn("exact STEP failed:", r.error);
  return { blob: await exportBodies("step", out, title), note: `faceted: exact STEP failed (${r.error})` };
}
/** DXF of flat-face outlines from the exact solid: the selected flat faces or parts, else every part. */
async function exactDxf(tree: CadDoc): Promise<{ blob: Blob; note?: string }> {
  const r = await stepRequest({ doc: tree, format: "dxf", select: selection });
  if ("error" in r) throw new Error(r.error);
  return { blob: new Blob([r.file], { type: "image/vnd.dxf" }), note: r.note };
}
async function exportAs(id: ExportFormat["id"]) {
  closeExportMenu();
  if (!bodies.length) return void toast("Nothing to export yet");
  const out = printable(doc, bodies);
  if (!out.bodies.length) return void toast("Only reference parts here, and they aren't exported");
  const f = FORMATS.find((x) => x.id === id)!;
  const title = state?.name || "model";
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "model";
  const file = `${slug}-v${shownVersion}.${f.ext}`;
  if (id === "png") {
    if (split) return void toast("Leave compare (<kbd>Esc</kbd>) to render");
    return openRender(renderJob(), file, () => $("#exportBtn").focus());
  }
  let blob: Blob, note: string | undefined;
  try {
    if (id === "step") ({ blob, note } = await exactStep(out.doc, title, out.bodies));
    else if (id === "dxf") ({ blob, note } = await exactDxf(out.doc));
    else if (id === "plate") ({ blob, note } = exportPlate(out.bodies, out.doc));
    else blob = await exportBodies(id, out.bodies, title);
  } catch (err) {
    console.error(err);
    const why = id === "dxf" && err instanceof Error ? ` (${escapeHtml(err.message)})` : "";
    return void toast(`Couldn't export ${f.label}${why}. Try again.`);
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Downloading ${escapeHtml(file)}${note ? ` (${escapeHtml(note)})` : ""}`, note ? 6000 : undefined);
}
/** The view as plain data for the path tracer: the visible area (between the panels) at up to 2x, same camera, every shown part where it's drawn (reference parts left out). */
function renderJob(): RenderJob {
  const dpr = Math.min(devicePixelRatio, 2);
  const w = Math.max(1, canvas.clientWidth - panelInset() - rightInset), h = Math.max(1, canvas.clientHeight);
  const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;
  const reference = new Set(doc.parts.filter((p) => p.reference).map((p) => p.id));
  const shown = bodies.filter((b) => bodyShown(b) && !reference.has(b.id));
  const meshes = shown.map((b) => {
    const g = b.mesh.geometry;
    const ix = g.index?.array;
    const m = bodyMatrix(b);
    let position = g.attributes.position.array as Float32Array, normal = g.attributes.normal.array as Float32Array;
    if (m) { // bake the placement (exploded view, plate) into copies
      const pa = (g.attributes.position as THREE.BufferAttribute).clone().applyMatrix4(m);
      const na = (g.attributes.normal as THREE.BufferAttribute).clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(m));
      position = pa.array as Float32Array;
      normal = na.array as Float32Array;
    }
    return {
      position,
      normal,
      index: ix ? Uint32Array.from(ix) : null, // a copy: the tracer reorders the index it gets, and this one backs picking
      groups: g.groups.map((gr) => ({
        start: gr.start, count: gr.count,
        look: b.groupLooks[gr.materialIndex ?? 0] ?? { color: hex(pal().body), metalness: 0, roughness: 0.85 },
      })),
    };
  });
  const box = boxOfRefs(allRefs.filter((r) => shown.includes(refInfo.get(r)!.body)));
  const center = box.getCenter(new THREE.Vector3());
  const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 10);
  const bg = hex(pal().bg);
  return {
    width: Math.round(w * dpr), height: Math.round(h * dpr),
    meshes,
    camera: {
      ortho: camera === ortho,
      position: camera.position.toArray() as [number, number, number],
      quaternion: camera.quaternion.toArray() as [number, number, number, number],
      fov: persp.fov,
      viewHeight: (ortho.top - ortho.bottom) / ortho.zoom,
      near: camera.near, far: camera.far,
    },
    ground: { z: box.min.z - 0.01, center: [center.x, center.y], radius: r * 60, color: bg },
    background: bg,
  };
}
$("#exportBtn").addEventListener("click", () => (exportMenu.hidden ? openExportMenu() : closeExportMenu()));
exportMenu.addEventListener("click", (e) => {
  const id = (e.target as Element).closest<HTMLElement>("[data-export]")?.dataset.export;
  if (id) exportAs(id as ExportFormat["id"]);
});
exportMenu.addEventListener("keydown", (e) => {
  const items = [...exportMenu.querySelectorAll<HTMLElement>(".menu-item")];
  const i = items.indexOf(document.activeElement as HTMLElement);
  const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
  const n = Number(e.key);
  if (n >= 1 && n <= FORMATS.length) exportAs(FORMATS[n - 1].id);
  else if (e.key === "Home" || e.key === "End") items[e.key === "Home" ? 0 : items.length - 1].focus();
  else if (step) items[(i + step + items.length) % items.length].focus();
  else if (e.key === "Escape" || e.code === "KeyE") closeExportMenu(), $("#exportBtn").focus();
  else return;
  e.preventDefault();
  e.stopPropagation();
});
addEventListener("pointerdown", (e) => {
  if (!exportMenu.hidden && !(e.target as Element).closest("#exportWrap")) closeExportMenu();
});

// ---------- delete / restore ----------
let deleteArmed = 0;
async function deleteModel() {
  const btn = $("#deleteBtn");
  if (Date.now() > deleteArmed) {
    deleteArmed = Date.now() + 4000;
    btn.classList.add("danger");
    btn.firstChild!.textContent = "Click again to delete ";
    setTimeout(() => {
      btn.classList.remove("danger");
      btn.firstChild!.textContent = "Delete ";
    }, 4000);
    toast(`Delete this model? Press again. Anyone with the link can restore it for 30 days.`, 4000);
    return;
  }
  deleteArmed = 0;
  const res = await fetch(`/api/models/${modelId}`, { method: "DELETE" });
  if (!res.ok) return void toast("Couldn't delete the model. Try again.");
  showTrashed((await res.json()) as { deletedAt: number; purgeAt: number });
}
function showTrashed(info: { deletedAt?: number; purgeAt?: number }) {
  closePops();
  $("#trashed").hidden = false;
  $("#empty").hidden = true;
  const when = info.purgeAt ? new Date(info.purgeAt).toLocaleDateString(undefined, { month: "long", day: "numeric" }) : "in 30 days";
  $("#trashedText").textContent = `It will be erased for good on ${when}. Until then anyone with the link can restore it.`;
}
$("#restoreBtn").addEventListener("click", async () => {
  const res = await fetch(`/api/models/${modelId}/restore`, { method: "POST" });
  if (!res.ok) return void toast("Couldn't restore the model. Try again.");
  $("#trashed").hidden = true;
  await load();
  toast("Model restored");
});

// ---------- rename ----------
const nameInput = $<HTMLInputElement>("#modelName");
function setName(name: string) {
  if (document.activeElement !== nameInput) nameInput.value = name;
  document.title = `${name} · Infinite CAD`;
}
async function saveName() {
  const name = nameInput.value.trim();
  if (!state || !name || name === state.name) return void (nameInput.value = state?.name ?? "");
  state.name = name;
  setName(name);
  rememberModel(modelId, name);
  await fetch(`/api/models/${modelId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
}
nameInput.addEventListener("blur", saveName);
nameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") nameInput.blur();
  if (e.key === "Escape") {
    nameInput.value = state?.name ?? "";
    nameInput.blur();
  }
});

// ---------- popovers & phone sheets ----------
function openConnect() {
  const pop = $("#connectPop");
  pop.hidden = !pop.hidden;
  $("#connectBtn").setAttribute("aria-expanded", String(!pop.hidden));
  ($("#mcpUrl") as HTMLInputElement).value = `${location.origin}/mcp`;
  ($("#modelUrl") as HTMLInputElement).value = `${location.origin}/m/${modelId}`;
  $("#copyKey").textContent = `${MOD}C`;
  $("#promptEx").textContent = `${location.origin}/m/${modelId}\nDesign a wall bracket for a 30 mm pipe, two M4 mounting holes.`;
}
function closeViewSheet() {
  releaseSheet("view");
  document.body.classList.remove("view-open");
  $("#viewBtn").setAttribute("aria-expanded", "false");
}
function openViewMenu() {
  $("#viewMenu").hidden = false;
  $("#viewMenuBtn").setAttribute("aria-expanded", "true");
  ($("#viewMenu [aria-checked='true']") ?? $("#viewMenu .menu-item")).focus();
}
function closeViewMenu() {
  $("#viewMenu").hidden = true;
  $("#viewMenuBtn").setAttribute("aria-expanded", "false");
}
function closePops() {
  $("#connectPop").hidden = true;
  $("#connectBtn").setAttribute("aria-expanded", "false");
  closeViewMenu();
  closeExportMenu();
  closeViewSheet();
}
$("#viewMenuBtn").addEventListener("click", () => ($("#viewMenu").hidden ? openViewMenu() : closeViewMenu()));
$("#viewMenu").addEventListener("keydown", (e) => {
  const items = [...$("#viewMenu").querySelectorAll<HTMLElement>(".menu-item")];
  const i = items.indexOf(document.activeElement as HTMLElement);
  const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
  if (e.key === "Home" || e.key === "End") items[e.key === "Home" ? 0 : items.length - 1].focus();
  else if (step) items[(i + step + items.length) % items.length].focus();
  else return;
  e.preventDefault();
  e.stopPropagation();
});
addEventListener("pointerdown", (e) => {
  if (!$("#viewMenu").hidden && !(e.target as Element).closest("#viewMenuWrap")) closeViewMenu();
});
$("#connectBtn").addEventListener("click", openConnect);
$("#emptyConnect").addEventListener("click", openConnect);
wireCopyButtons($("#connectPop"));
$("#viewBtn").addEventListener("click", () => {
  const on = !document.body.classList.contains("view-open");
  if (on) setTreeOpen(false), claimSheet("view", closeViewSheet);
  else releaseSheet("view");
  document.body.classList.toggle("view-open", on);
  $("#viewBtn").setAttribute("aria-expanded", String(on));
});
$("#viewSheet").addEventListener("click", (e) => {
  const v = (e.target as Element).closest<HTMLElement>("[data-view]")?.dataset.view;
  if (v) setView(v);
  if (phone.matches && (e.target as Element).closest(".btn,.menu-item") && !(e.target as Element).closest("#deleteBtn,#connectBtn,#viewMenuBtn,#exportBtn")) closeViewSheet();
});
$("#fitBtn").addEventListener("click", () => (fitSelectionOrAll(), closeViewMenu()));
$("#xrayBtn").addEventListener("click", () => setXray(!xray));
$("#realBtn").addEventListener("click", () => setRealistic(!realistic));
$("#sectionBtn").addEventListener("click", () => setSection(!section.on));
$("#sectionBar").addEventListener("click", (e) => {
  const t = e.target as Element;
  const axis = t.closest<HTMLElement>("[data-axis]")?.dataset.axis;
  if (axis) aimAxis(Number(axis) as 0 | 1 | 2, true);
  else if (t.closest("#sectionFaceBtn")) {
    if (!aimFace()) return void toast(selection.length ? "Face needs one flat face or one hole wall selected" : "Select a face first: a flat face, or a hole's wall", 2200);
  }
  else if (t.closest("#sectionFlipBtn")) return flipSection();
  else if (t.closest("#sectionCloseBtn")) return setSection(false);
  else return;
  renderSection();
  needsRender = true;
});
$("#sectionPos").addEventListener("input", (e) => {
  const [lo, hi] = section.range();
  section.d = lo + ((hi - lo) * Number((e.target as HTMLInputElement).value)) / SLIDER;
  section.update();
  renderSection();
  needsRender = true;
});
$("#measureBtn").addEventListener("click", () => setMeasuring(!measuring));
$("#clashBtn").addEventListener("click", () => setClashes(!clashLayer.on));
$("#orthoBtn").addEventListener("click", () => setOrtho(!orthoOn));
$("#unitBtn").addEventListener("click", cycleUnit);
$("#treeBtn").addEventListener("click", () => setTreeOpen(!document.body.classList.contains("tree-open")));
$("#themeBtn").addEventListener("click", () => setTheme(theme === "light" ? "dark" : "light"));
$("#deleteBtn").addEventListener("click", deleteModel);
$("#shareBtn").addEventListener("click", () => {
  if (navigator.share) navigator.share({ url: link(), title: state?.name ?? undefined }).catch(() => {});
  else copyLink();
});

// ---------- keyboard ----------
addEventListener("keydown", (e) => {
  const tag = (document.activeElement?.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;
  if (!$("#trashed").hidden) return;
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyC" && !getSelection()?.toString()) {
    copyLink();
    e.preventDefault();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key !== "Escape" && keyHandlers.some((fn) => fn(e))) return void e.preventDefault();
  const del = e.key === "Backspace" || e.key === "Delete";
  if (e.key === "Escape") {
    if (!$("#viewMenu").hidden) closeViewMenu(), $("#viewMenuBtn").focus();
    else if (!$("#connectPop").hidden || document.body.classList.contains("view-open")) closePops();
    else if (escHandlers.some((h) => h.fn())) {}
    else if (selection.length) setSelection([]);
    else if (measuring) setMeasuring(false);
    else if (section.on) setSection(false);
    else if (clashLayer.on) setClashes(false);
    else if (xray) setXray(false);
    else if (multi) (multi = false), renderSelBar();
  } else if (del && e.shiftKey) deleteModel();
  else if (e.shiftKey && e.code === "Digit1") fitAll();
  else if (!e.shiftKey && VIEWS[e.key]) setView(e.key);
  else if (e.code === "KeyF") fitSelectionOrAll();
  else if (e.code === "KeyX") setXray(!xray);
  else if (e.code === "KeyR" && !e.shiftKey) setRealistic(!realistic);
  else if (e.code === "KeyS" && e.shiftKey) section.on ? flipSection() : setSection(true);
  else if (e.code === "KeyS") setSection(!section.on);
  else if (e.code === "KeyP") setOrtho(!orthoOn), toast(orthoOn ? "Orthographic" : "Perspective", 700);
  else if (e.code === "KeyM") setMeasuring(!measuring);
  else if (e.code === "KeyK") setClashes(!clashLayer.on);
  else if (e.code === "KeyU") cycleUnit();
  else if (e.code === "KeyB" && e.shiftKey) toggleAllFeatures();
  else if (e.code === "KeyB") setTreeOpen(!document.body.classList.contains("tree-open"));
  else if (e.code === "KeyT") setTheme(theme === "light" ? "dark" : "light");
  else if (e.code === "KeyE") exportMenu.hidden ? openExportMenu() : closeExportMenu();
  else if (e.key === "Tab") stepFeature(e.shiftKey ? -1 : 1);
  else if (e.key === "=" || e.key === "+") (controls.dollyIn(1.25), controls.update(), (needsRender = true));
  else if (e.key === "-") (controls.dollyOut(1.25), controls.update(), (needsRender = true));
  else return;
  e.preventDefault();
});

// ---------- render loop ----------
let needsRender = true;
controls.addEventListener("change", () => (needsRender = true));
const panelInset = () => (document.body.classList.contains("tree-open") && !phone.matches ? $("#treePanel").offsetWidth + 12 : 0);
function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  // the features panel covers the left, a side panel the right: shift the projection so the model centers in what's visible
  const L = panelInset(), R = rightInset;
  document.body.style.setProperty("--right-inset", `${R}px`);
  if (split) {
    // each half gets its own viewport (renderSplit), so no offset
    for (const c of [persp, ortho]) c.clearViewOffset();
    persp.aspect = split.dir === "h" ? (w - L - R) / 2 / h : (w - L - R) / (h / 2);
    visibleAspect = persp.aspect;
  } else {
    const d = Math.abs(L - R);
    for (const c of [persp, ortho]) {
      if (!d) c.clearViewOffset();
      else c.setViewOffset(w + d, h, L >= R ? 0 : d, 0, w, h);
    }
    persp.aspect = (w + d) / h;
    visibleAspect = (w - L - R) / h;
  }
  persp.updateProjectionMatrix();
  ortho.top = 0; // re-size the frustum to the new aspect
  syncOrtho();
  needsRender = true;
  emit("resize");
}
/** Compare: two viewports side by side ("h") or stacked ("v", old on top) inside the visible area. */
function renderSplit(s: Split) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const L = panelInset(), vw = w - L - rightInset;
  renderer.setScissorTest(true);
  for (const i of [0, 1] as const) {
    // three's viewport y counts from the bottom
    const [x, y, pw, ph] = s.dir === "h" ? [L + (i * vw) / 2, 0, vw / 2, h] : [L, i === 0 ? h / 2 : 0, vw, h / 2];
    renderer.setViewport(x, y, pw, ph);
    renderer.setScissor(x, y, pw, ph);
    s.pass(i);
    renderer.render(scene, camera);
  }
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, w, h);
}
new ResizeObserver(resize).observe(canvas);
phone.addEventListener("change", resize);
function loop(now: number) {
  requestAnimationFrame(loop);
  if (anim) {
    const k = Math.min(1, (now - anim.t0) / 320);
    const e = 1 - (1 - k) ** 3;
    controls.target.lerpVectors(anim.from[0], anim.to[0], e);
    camera.position.lerpVectors(anim.from[1], anim.to[1], e);
    if (k === 1) anim = null;
    needsRender = true;
  }
  hoverFrame();
  stepFlash(now);
  stepPulse(now);
  controls.update();
  syncOrtho();
  if (needsRender) {
    needsRender = false;
    section.group.visible = section.on && !bodiesHidden;
    clashLayer.group.visible = clashLayer.on && !bodiesHidden;
    if (split) renderSplit(split);
    else renderer.render(scene, camera);
    updateTriad();
    placeDims();
    emit("render");
  }
}

// ---------- live sync ----------
let ws: WebSocket | null = null;
let retry = 0;
function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/api/models/${modelId}/ws?v=${viewerId()}&d=${coarse.matches ? "touch" : "desktop"}`);
  ws.addEventListener("open", () => {
    retry = 0;
    setLive(true);
    load(); // resync anything missed while disconnected
  });
  ws.addEventListener("message", (e) => {
    if (e.data === "pong") return;
    const msg = JSON.parse(e.data) as ServerMessage;
    if (msg.type === "tree") {
      if (state) Object.assign(state, { version: msg.version, tree: msg.tree });
      if (pinned != null) renderStatus(); // stays on the pinned version; "latest" moves on
      else if (msg.version > (building?.version ?? shownVersion)) requestBuild(msg.version, msg.tree, { changed: msg.changed, summary: msg.summary });
    } else if (msg.type === "claim") setClaim(msg);
    else if (msg.type === "model") {
      if (state) state.name = msg.name;
      setName(msg.name);
    } else if (msg.type === "model-deleted") showTrashed(msg);
    else if (msg.type === "model-restored") {
      $("#trashed").hidden = true;
      load();
    }
    for (const fn of msgHandlers) fn(msg);
  });
  ws.addEventListener("close", () => {
    setLive(false);
    setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
  });
}
const ACTIVE_WINDOW_MS = 2 * 60 * 1000;
let lastInput = Date.now();
for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, () => (lastInput = Date.now()), { capture: true, passive: true });
setInterval(() => {
  if (ws?.readyState !== WebSocket.OPEN) return;
  ws.send(document.visibilityState === "visible" && Date.now() - lastInput < ACTIVE_WINDOW_MS ? "ping:active" : "ping");
}, 25000);
function setLive(on: boolean) {
  const dot = $("#liveDot");
  dot.classList.toggle("live", on);
  dot.title = on ? "Live" : "Reconnecting…";
}

async function load() {
  const res = await fetch(`/api/models/${modelId}`);
  if (res.status === 404) {
    document.body.innerHTML = `<main class="home"><div class="home-card"><h1>Model not found</h1><p>This link doesn't point to a model. <a href="/">Make one</a>.</p></div></main>`;
    ws?.close();
    return;
  }
  // in the trash: keep the socket, so a restore from another browser brings it back
  if (res.status === 410) return showTrashed(await res.json());
  if (!res.ok) return void toast("Couldn't load the model. Retrying when the connection comes back.", 4000);
  $("#trashed").hidden = true;
  state = (await res.json()) as ModelState;
  setName(state.name);
  rememberModel(state.id, state.name);
  setClaim(state);
  if (pinned != null) {
    if (pinned !== (building?.version ?? shownVersion)) showVersion(pinned);
  } else if (state.version !== (building?.version ?? shownVersion)) requestBuild(state.version, state.tree);
  renderStatus();
  emit("load");
}

// ---------- the host the modules build on (web/host.ts) ----------
const v3 = (v: THREE.Vector3) => v.toArray().map((n) => Math.round(n * 1000) / 1000) as Vec3;
const host: ViewerHost = {
  modelId,
  state: () => (state ? { name: state.name, version: state.version } : null),
  shownVersion: () => shownVersion,
  pinned: () => pinned,
  doc: () => doc,
  meshes: () => bodies.map((b) => b.mesh),
  claimActive,
  expand,
  exists,
  parent,
  resolveKey,
  refRange(ref) {
    const info = refInfo.get(ref);
    if (!info) return null;
    return { positions: info.body.mesh.geometry.attributes.position.array as Float32Array, ...info.body.range[info.index] };
  },
  selection: () => [...selection],
  setSelection: (keys, opts) => setSelection(keys, { fit: opts?.fit }),
  setHover,
  pickHit,
  lastHit: () => lastHitV,
  three: { renderer, scene, get camera() { return camera; }, controls, canvas },
  cameraPose: (): CameraPose => ({ position: v3(camera.position), target: v3(controls.target), up: v3(camera.up), fov: persp.fov }),
  // up stays Z (OrbitControls fixes it at construction); fov stays the viewer's
  setCameraPose: (p) => flyTo(new THREE.Vector3(...p.target), new THREE.Vector3(...p.position)),
  fitRefs,
  fitBox,
  boxOfRefs,
  requestRender: () => void (needsRender = true),
  palette: () => {
    const { bg, body, edge, accent, flash } = pal();
    return { bg, body, edge, accent, flash };
  },
  setTool(t) {
    if (tool === t || toolExiting) return; // a tool's exit() can't change tools
    const prev = tool;
    tool = t;
    toolExiting = true;
    try {
      prev?.exit();
    } finally {
      toolExiting = false;
    }
    canvas.style.cursor = t?.cursor ?? "";
    if (t?.hover === false) setHover(null), (tip.hidden = true);
    moveDirty = true;
  },
  tool: () => tool,
  setRightInset(px) {
    rightInset = Math.max(0, px);
    resize();
  },
  insets: () => ({ left: panelInset(), right: rightInset }),
  setSplit(s) {
    split = s;
    controls.zoomToCursor = !s;
    resize();
  },
  setBodiesHidden(on) {
    bodiesHidden = on;
    for (const b of bodies) {
      b.mesh.visible = bodyShown(b);
      b.edges.visible = bodyShown(b) && !realistic;
    }
    if (on) setHover(null), (tip.hidden = true);
    needsRender = true;
    emit("bodies");
  },
  bodiesHidden: () => bodiesHidden,
  bodies: () => bodies.map(({ id, mesh, edges }) => ({ id, mesh, edges })),
  buildResult: () => lastBuild,
  motion: () => lastMotion,
  setPartMatrices(m, why) {
    const was = partMatrices.size > 0;
    partMatrices = m ?? new Map();
    partMatrixWhy = why ?? "";
    for (const b of bodies) placeBody(b);
    if (partMatrices.size && section.on) setSection(false), toast(partMatrixWhy || "Section is off while parts are moved", 2200);
    if (partMatrices.size && clashLayer.on) setClashes(false);
    if (partMatrices.size || was) refreshDims();
    moveDirty = true; // what's under the cursor moved
    needsRender = true;
  },
  setPartShown(fn) {
    partShownFn = fn;
    for (const b of bodies) placeBody(b);
    if (hoverKey && !expand(hoverKey).some((r) => bodyShown(refInfo.get(r)!.body))) setHover(null);
    refreshDims();
    moveDirty = true;
    needsRender = true;
  },
  partShown: (part) => partShownFn?.(part) ?? true,
  toWorld(key, p) {
    const r = expand(key)[0];
    const b = r ? refInfo.get(r)!.body : bodies.find((x) => x.id === key);
    if (!b || !bodyShown(b)) return null;
    const m = bodyMatrix(b);
    return m ? p.clone().applyMatrix4(m) : p.clone();
  },
  setSceneBox(fn) {
    sceneBoxFn = fn;
    sizeGrid();
  },
  fitAll: () => fitAll(),
  setMeasuring,
  claimSheet,
  releaseSheet,
  showVersion,
  setUrlParam(key, value) {
    if (value == null) urlParams.delete(key);
    else urlParams.set(key, key === "pin" ? "1" : value);
    syncUrl();
  },
  urlParam: (key) => urlParams.get(key) ?? null,
  onKey: (fn) => void keyHandlers.push(fn),
  onEscape(priority, fn) {
    escHandlers.push({ priority, fn });
    escHandlers.sort((a, b) => a.priority - b.priority);
  },
  addSelAction(a) {
    selActions.push(a);
    renderSelBar();
  },
  setSelHint(fn) {
    selHint = fn;
    renderSelBar();
  },
  renderSelBar,
  toast,
  on(ev, fn) {
    if (!listeners.has(ev)) listeners.set(ev, []);
    listeners.get(ev)!.push(fn);
  },
  onMessage: (fn) => void msgHandlers.push(fn),
};

// ---------- start ----------
document.documentElement.dataset.theme = theme;
setTreeOpen(phone.matches ? false : prefs.get("tree", true));
setRealistic(prefs.get("realistic", false));
renderTree();
renderSelBar();
sizeGrid();
paintAll();
initComments(host);
initHistory(host);
const arrange = initArrange(host);
initMotion(host, arrange);
requestAnimationFrame(loop);
load().then(connect);
