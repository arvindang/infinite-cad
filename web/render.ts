// Path-traced stills on WebGPU (three-gpu-pathtracer), bundled on its own and loaded only when
// someone renders. It runs its own three.js build and renderer, so the viewer hands over plain
// arrays and numbers, never three.js objects. The light is the same room Realistic mode reflects.
import * as THREE from "three/webgpu";
import { WebGPUPathTracer } from "three-gpu-pathtracer/webgpu";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

export interface RenderLook { color: string; metalness: number; roughness: number }
export interface RenderJob {
  width: number; // output pixels
  height: number;
  meshes: {
    position: Float32Array;
    normal: Float32Array;
    index: Uint32Array | null;
    groups: { start: number; count: number; look: RenderLook }[];
  }[];
  camera: {
    ortho: boolean;
    position: [number, number, number];
    quaternion: [number, number, number, number];
    fov: number; // perspective, degrees vertical
    viewHeight: number; // orthographic: frustum height in mm
    near: number;
    far: number;
  };
  /** A floor under the model that catches its shadows. */
  ground: { z: number; center: [number, number]; radius: number; color: string };
  background: string;
}
export interface RenderProgress { stage: "building" | "compiling" | "rendering"; samples: number; ms: number; done: boolean }
export interface RenderSession {
  /** The current image as a PNG. */
  snapshot(): Promise<Blob>;
  dispose(): void;
}

export const webgpuAvailable = () => typeof navigator !== "undefined" && "gpu" in navigator;

export async function startRender(canvas: HTMLCanvasElement, job: RenderJob, maxSamples: number, onProgress: (p: RenderProgress) => void): Promise<RenderSession> {
  if (!webgpuAvailable()) throw new Error("this browser has no WebGPU");
  const renderer = new THREE.WebGPURenderer({ canvas, antialias: false, trackTimestamp: true }); // timestamps let the tracer size its per-frame work
  await renderer.init();
  if (!(renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend) {
    renderer.dispose();
    throw new Error("this browser has no WebGPU");
  }
  const disposables: { dispose(): void }[] = [];
  let tracer: WebGPUPathTracer | null = null;
  const cleanup = () => {
    tracer?.dispose();
    for (const d of disposables) d.dispose();
    renderer.dispose();
  };
  try {
    return await build();
  } catch (err) {
    cleanup();
    throw err;
  }

  async function build(): Promise<RenderSession> {
    renderer.setPixelRatio(1);
    renderer.setSize(job.width, job.height, false);
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 0.9;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(job.background);
    const envTarget = new THREE.CubeRenderTarget(256, { type: THREE.HalfFloatType });
    const room = new RoomEnvironment();
    room.rotation.x = Math.PI / 2; // the room is Y up, the model Z up: its ceiling lights go overhead
    room.updateMatrixWorld(true);
    new THREE.CubeCamera(0.1, 100, envTarget).update(renderer, room);
    room.dispose(); // captured in the cube map; its meshes aren't needed after
    scene.environment = envTarget.texture;
    scene.environmentIntensity = 0.8;

    disposables.push(envTarget);
    for (const m of job.meshes) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(m.position, 3));
      g.setAttribute("normal", new THREE.BufferAttribute(m.normal, 3));
      if (m.index) g.setIndex(new THREE.BufferAttribute(m.index, 1));
      const mats = m.groups.map((gr, i) => {
        g.addGroup(gr.start, gr.count, i);
        return new THREE.MeshStandardMaterial({ color: new THREE.Color(gr.look.color), metalness: gr.look.metalness, roughness: gr.look.roughness });
      });
      disposables.push(g, ...mats);
      scene.add(new THREE.Mesh(g, mats));
    }
    const groundGeo = new THREE.CircleGeometry(job.ground.radius, 96);
    const groundMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(job.ground.color), roughness: 0.95, metalness: 0 });
    disposables.push(groundGeo, groundMat);
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.position.set(job.ground.center[0], job.ground.center[1], job.ground.z);
    scene.add(ground);

    const c = job.camera, aspect = job.width / job.height;
    const camera = c.ortho
      ? new THREE.OrthographicCamera((-c.viewHeight * aspect) / 2, (c.viewHeight * aspect) / 2, c.viewHeight / 2, -c.viewHeight / 2, c.near, c.far)
      : new THREE.PerspectiveCamera(c.fov, aspect, c.near, c.far);
    camera.position.fromArray(c.position);
    camera.quaternion.fromArray(c.quaternion);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    const t = (tracer = new WebGPUPathTracer(renderer));
    t.maxSamples = maxSamples;
    t.maxBounces = 8;
    t.synchronizeRenderSize = false;
    t.setSize(job.width, job.height);
    const t0 = performance.now();
    let stage: RenderProgress["stage"] = "building";
    let samples = 0, done = false, stopped = false;
    const report = () => onProgress({ stage, samples, ms: performance.now() - t0, done });
    t.addEventListener("progress", (e: { stage: string; samples?: { avg: number } }) => {
      if (e.stage === "building" || e.stage === "compiling" || e.stage === "rendering") stage = e.stage;
      if (e.samples) samples = e.samples.avg;
      report();
    });
    t.addEventListener("complete", () => {
      done = true;
      samples = maxSamples;
      report();
    });
    report();
    await t.setScene(scene, camera);

    const frame = () => {
      if (stopped) return;
      t.renderSample();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);

    return {
      snapshot() {
        // draw and read in the same task, while the canvas's current texture is still the one drawn
        t.renderTo(null);
        return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no image"))), "image/png"));
      },
      dispose() {
        stopped = true;
        cleanup();
      },
    };
  }
}
