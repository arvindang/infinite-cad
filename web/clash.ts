// Clash highlight (K): the overlap solids the kernel worker computed for the build, drawn in red
// through the bodies so a clash buried inside a part still shows. Never pickable.
import * as THREE from "three";
import type { Clash } from "../src/interference.ts";

export class ClashLayer {
  on = false;
  readonly group = new THREE.Group();
  private clashes: Clash[] = [];
  private fill = new THREE.MeshBasicMaterial({ color: 0xe5383b, transparent: true, opacity: 0.6, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
  private lines = new THREE.LineBasicMaterial({ color: 0xb00020, transparent: true, opacity: 0.9, depthTest: false });

  constructor(scene: THREE.Scene) {
    this.group.renderOrder = 10;
    this.group.visible = false;
    scene.add(this.group);
  }

  get count() { return this.clashes.length; }
  get list() { return this.clashes; }

  /** New build: keep its clashes, redraw if shown. */
  set(clashes: Clash[]) {
    this.clashes = clashes;
    if (this.on) this.draw();
  }

  show(on: boolean) {
    this.on = on;
    if (on) this.draw();
    else this.clear();
    this.group.visible = on;
  }

  private clear() {
    for (const o of [...this.group.children]) {
      this.group.remove(o);
      (o as THREE.Mesh).geometry.dispose();
    }
  }

  private draw() {
    this.clear();
    for (const c of this.clashes) {
      if (!c.mesh) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(c.mesh.positions, 3));
      g.setIndex(new THREE.BufferAttribute(c.mesh.triVerts, 1));
      const mesh = new THREE.Mesh(g, this.fill);
      mesh.renderOrder = 10;
      mesh.raycast = () => {};
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 20), this.lines);
      edges.renderOrder = 11;
      edges.raycast = () => {};
      this.group.add(mesh, edges);
    }
  }
}
