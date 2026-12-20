// Builds feature trees off the main thread with the same kernel the server uses.
// In: { seq, doc }. Out: { seq, ok, issues, errors, bodies, parts, features, clashes, motion, ms } with mesh buffers transferred,
// or { seq, fatal } when the kernel itself couldn't load or threw.
import Module from "manifold-3d";
import { build, type BodyMesh, type BuildResult, type PartStats } from "../src/geometry.ts";
import { type Clash, interference } from "../src/interference.ts";
import { type JointMotion, sweepJoints } from "../src/joints.ts";
import type { CadDoc, Issue } from "../src/schema.ts";

/** clashes: also intersect the parts and sweep the joints (the main viewer asks; compare doesn't). */
export type BuildRequest = { seq: number; doc: CadDoc; clashes?: boolean };
export type BuildReply =
  | { seq: number; ok: boolean; issues: Issue[]; errors: { featureId: string; message: string }[]; bodies: BodyMesh[]; parts: Record<string, PartStats>; features: BuildResult["features"]; clashes: Clash[]; motion: JointMotion[]; ms: number }
  | { seq: number; fatal: string };

const ready = Module({ locateFile: () => "/js/manifold.wasm" }).then((w) => {
  w.setup();
  return w;
});

self.onmessage = async (e: MessageEvent<BuildRequest>) => {
  const { seq, doc, clashes: wantClashes } = e.data;
  try {
    const w = await ready;
    const res = build(w, doc);
    let clashes: Clash[] = [];
    if (wantClashes) try {
      clashes = interference(w, res.bodies, { mesh: true }); // overlap solids for K
    } catch (err) {
      console.warn("interference check failed", err);
    }
    let motion: JointMotion[] = [];
    if (wantClashes && res.doc.joints?.length) try {
      motion = sweepJoints(w, res, { rest: clashes }); // where each joint first collides, for the joints bar
    } catch (err) {
      console.warn("motion check failed", err);
    }
    const reply: BuildReply = { seq, ok: res.ok, issues: res.issues, errors: res.errors, bodies: res.bodies, parts: res.parts, features: res.features, clashes, motion, ms: res.ms };
    const transfer = [
      ...res.bodies.flatMap((b) => [b.positions.buffer, b.indices.buffer, b.triRef.buffer, b.backside.buffer]),
      ...clashes.flatMap((c) => (c.mesh ? [c.mesh.positions.buffer, c.mesh.triVerts.buffer] : [])),
    ] as ArrayBuffer[];
    self.postMessage(reply, { transfer });
  } catch (err) {
    self.postMessage({ seq, fatal: err instanceof Error ? err.message : String(err) } satisfies BuildReply);
  }
};
