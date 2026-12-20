// Kernel tests: validate, applyOps, diff, build provenance, resolve facts, determinism.
// Run: node scripts/kernel-test.ts   (exits 1 on any failure)
import Module from "manifold-3d";
import { build, type BuildResult } from "../src/geometry.ts";
import { indexFacts, resolve } from "../src/facts.ts";
import { clashWarning, clashes, interference, minGap, partSolids } from "../src/interference.ts";
import { emptyDoc, schemaDoc, validate, parseRef, type CadDoc } from "../src/schema.ts";
import { allIds, applyOps, canonical, diff, didYouMean, findFeature, propertyDiff, type EditOp } from "../src/tree.ts";
import { evalExpr, paramUsers, resolveParams } from "../src/params.ts";
import { jointAxes, jointFacts, jointPose, motionWarnings, sweepJoints } from "../src/joints.ts";
import { refProblem } from "../src/tree.ts";

let passed = 0, failed = 0;
function check(name: string, cond: unknown, detail?: unknown) {
  if (cond) passed++;
  else { failed++; console.log(`FAIL ${name}${detail !== undefined ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}
const section = (s: string) => console.log(`\n# ${s}`);

const fixture: CadDoc = {
  units: "mm",
  parts: [
    {
      id: "bracket",
      features: [
        { id: "base", type: "box", size: [80, 40, 6] },
        { id: "mount-holes", type: "hole", diameter: 5, at: "base.top", position: [-30, -12, 0], pattern: { grid: { count: [2, 2], step: [60, 24] } } },
        { id: "boss", type: "cylinder", diameter: 16, height: 10, at: "base.top" },
        { id: "boss-bore", type: "hole", diameter: 8, depth: 12, at: "boss.top" },
        { id: "slots", type: "box", op: "subtract", size: [4, 10, 20], center: true, at: "base.top", position: [-15, 0, 0], pattern: { linear: { count: 2, step: [30, 0, 0] } } },
      ],
    },
    { id: "lid", features: [{ id: "lid-plate", type: "box", size: [80, 40, 3], position: [0, 0, 30] }] },
  ],
};

const w = await Module();
w.setup();

// ---------------------------------------------------------------- schema
section("schema");
check("fixture validates", validate(fixture).length === 0, validate(fixture));
check("emptyDoc validates and builds", validate(emptyDoc()).length === 0 && build(w, emptyDoc()).bodies.length === 0);
check("schemaDoc <= 3 KB", schemaDoc().length <= 3072, schemaDoc().length);
check("parseRef instance+role", JSON.stringify(parseRef("mount-holes:2.wall")) === JSON.stringify({ id: "mount-holes", instance: 2, role: "wall" }));
check("parseRef rejects junk", parseRef("Base.Top") === null && parseRef("a:0.top") === null && parseRef("a..b") === null);

const bad = {
  parts: [{
    id: "p",
    features: [
      { id: "base", type: "box", size: [10, 10, -1] },
      { id: "base", type: "cylinder", diameter: 5, height: 2 },
      { id: "Hole_1", type: "hole", diameter: 3, at: "base.topp" },
      { id: "h2", type: "hole", diameter: 3, at: "later.top" },
      { id: "h3", type: "hole", diameter: 3, at: "h2.wall" },
      { id: "pegs", type: "cylinder", diameter: 2, height: 2, pattern: { linear: { count: 3, step: [5, 0, 0] } } },
      { id: "h4", type: "hole", diameter: 1, at: "pegs.top" },
      { id: "later", type: "box", size: [1, 1, 1], op: "glue" },
      { id: "tri", type: "extrude", height: 2, points: [[0, 0], [1, 1], [2, 2]] },
      { id: "x", type: "torus" },
    ],
  }],
} as unknown as CadDoc;
const codes = validate(bad).map((i) => i.code);
for (const c of ["bad_param", "duplicate_id", "bad_id", "unknown_role", "unknown_ref", "not_planar", "ambiguous_ref", "bad_op", "unknown_type"])
  check(`validate reports ${c}`, codes.includes(c as never), codes);
for (const i of validate(bad)) console.log(`  ${i.code.padEnd(14)} ${i.path.padEnd(28)} ${i.message}`);

// ---------------------------------------------------------------- tree
section("tree");
check("allIds", JSON.stringify(allIds(fixture)) === JSON.stringify(["bracket", "lid", "base", "mount-holes", "boss", "boss-bore", "slots", "lid-plate"]), allIds(fixture));
check("findFeature", findFeature(fixture, "boss")?.part.id === "bracket" && findFeature(fixture, "boss")?.index === 2 && !findFeature(fixture, "nope"));
check("canonical key order", canonical({ size: [1, 2, 3], type: "box", id: "a", at: undefined }) === '{"id":"a","type":"box","size":[1,2,3]}', canonical({ size: [1, 2, 3], type: "box", id: "a" }));
check("canonical stable across key order", canonical(JSON.parse(JSON.stringify(fixture))) === canonical(structuredClone(fixture)));
check("didYouMean typo", didYouMean(fixture, "mount-hole")[0] === "mount-holes" && didYouMean(fixture, "bos").includes("boss"), didYouMean(fixture, "mount-hole"));
check("didYouMean nothing close", didYouMean(fixture, "zzzzzzzz").length === 0);

const ok = (ops: EditOp[]) => {
  const r = applyOps(fixture, ops);
  if (!r.ok) console.log("  unexpected issues:", r.issues.map((i) => i.message));
  return r;
};

// update: merge patch, only that feature changes
let r = ok([{ op: "update", id: "mount-holes", set: { diameter: 3.2 } }]);
check("update ok", r.ok);
if (r.ok) {
  check("update changed only mount-holes", JSON.stringify(r.changed) === '["mount-holes"]', r.changed);
  const others = allIds(fixture).filter((id) => id !== "mount-holes" && findFeature(fixture, id));
  check("update leaves other features byte-identical", others.every((id) => canonical(findFeature(fixture, id)!.feature) === canonical(findFeature(r.ok ? r.doc : fixture, id)!.feature)));
  check("update kept other fields", (findFeature(r.doc, "mount-holes")!.feature as { pattern?: unknown }).pattern !== undefined);
  check("input doc not mutated", (findFeature(fixture, "mount-holes")!.feature as { diameter: number }).diameter === 5);
}
r = ok([{ op: "update", id: "slots", set: { pattern: null, note: "one slot" } }]);
check("update null deletes a field", r.ok && !("pattern" in findFeature(r.doc, "slots")!.feature) && findFeature(r.doc, "slots")!.feature.note === "one slot");

// replace: may change type
r = ok([{ op: "replace", id: "boss", feature: { id: "boss", type: "box", size: [16, 16, 10], at: "base.top" } }]);
check("replace changes type", r.ok && findFeature(r.doc, "boss")!.feature.type === "box" && JSON.stringify(r.changed) === '["boss"]');

// add: default part is ambiguous with two parts; part / after work
let rf = applyOps(fixture, [{ op: "add", feature: { id: "rib", type: "box", size: [2, 30, 8], at: "base.top" } }]);
check("add without part fails when several parts", !rf.ok && rf.issues[0].message.startsWith('op 0 (add "rib"): the model has 2 parts'), !rf.ok && rf.issues);
r = ok([{ op: "add", feature: { id: "rib", type: "box", size: [2, 30, 8], at: "base.top" }, part: "bracket" }]);
check("add to part appends", r.ok && findFeature(r.doc, "rib")!.index === 5 && JSON.stringify(r.changed) === '["rib"]');
r = ok([{ op: "add", feature: { id: "rib", type: "box", size: [2, 30, 8], at: "base.top" }, after: "base" }]);
check("add after inserts", r.ok && findFeature(r.doc, "rib")!.index === 1);
const single: CadDoc = { units: "mm", parts: [fixture.parts[0]] };
const rs = applyOps(single, [{ op: "add", feature: { id: "rib", type: "box", size: [2, 30, 8], at: "base.top" } }]);
check("add defaults to the only part", rs.ok && findFeature(rs.doc, "rib")?.part.id === "bracket");

// add_part
r = ok([{ op: "add_part", part: { id: "spacer", features: [{ id: "spacer-ring", type: "cylinder", diameter: 10, height: 4 }] } }]);
check("add_part", r.ok && r.doc.parts.length === 3 && r.changed.includes("spacer") && r.changed.includes("spacer-ring"), r.ok && r.changed);
const fromEmpty = applyOps(emptyDoc(), [{ op: "add_part", part: { id: "p", features: [{ id: "b", type: "box", size: [1, 1, 1] }] } }]);
check("add_part on empty doc", fromEmpty.ok);

// remove: feature and part
r = ok([{ op: "remove", id: "boss-bore" }]);
check("remove feature", r.ok && !findFeature(r.doc, "boss-bore") && JSON.stringify(r.removed) === '["boss-bore"]' && r.changed.length === 0);
r = ok([{ op: "remove", id: "lid" }]);
check("remove part removes its features", r.ok && r.doc.parts.length === 1 && r.removed.includes("lid") && r.removed.includes("lid-plate"), r.ok && r.removed);
rf = applyOps(fixture, [{ op: "remove", id: "base" }]);
check("remove base fails (others are placed on it)", !rf.ok && rf.issues.some((i) => i.message.startsWith('op 0 (remove "base"): "mount-holes" is placed on base.top')), !rf.ok && rf.issues.map((i) => i.message));
r = ok([{ op: "remove", id: "boss-bore" }, { op: "remove", id: "boss" }]);
check("remove dependent then referent in one edit", r.ok);

// rename: feature (rewrites at, keeps instance/role), part, chains collapse
r = ok([{ op: "rename", id: "base", to: "plate" }]);
check("rename feature ok", r.ok);
if (r.ok) {
  check("rename rewrites every at", ["mount-holes", "boss", "slots"].every((id) => findFeature(r.ok ? r.doc : fixture, id)!.feature.at === "plate.top"));
  check("rename result", JSON.stringify(r.renames) === '{"base":"plate"}' && r.removed.length === 0 && r.changed.includes("plate") && r.changed.includes("boss"), r);
}
const inst: CadDoc = structuredClone(fixture);
inst.parts[0].features.push({ id: "pin", type: "cylinder", diameter: 2, height: 3, at: "mount-holes:2.wall" } as never);
inst.parts[0].features[1] = { ...inst.parts[0].features[1], depth: 4 } as never;
inst.parts[0].features[5] = { ...inst.parts[0].features[5], at: "mount-holes:2.floor" } as never;
r = applyOps(inst, [{ op: "rename", id: "mount-holes", to: "holes" }]);
check("rename keeps instance and role", r.ok && findFeature(r.doc, "pin")!.feature.at === "holes:2.floor", r.ok ? findFeature(r.doc, "pin")!.feature.at : r.issues);
r = ok([{ op: "rename", id: "bracket", to: "mount" }]);
check("rename part", r.ok && r.doc.parts[0].id === "mount" && r.renames.bracket === "mount");
r = ok([{ op: "rename", id: "boss", to: "post" }, { op: "rename", id: "post", to: "pillar" }]);
check("rename chain collapses", r.ok && JSON.stringify(r.renames) === '{"boss":"pillar"}' && findFeature(r.doc, "boss-bore")!.feature.at === "pillar.top", r.ok && r.renames);
rf = applyOps(fixture, [{ op: "rename", id: "boss", to: "base" }]);
check("rename to used id fails", !rf.ok && rf.issues[0].message === 'op 0 (rename "boss"): id "base" is already used');

// atomic failure, op-indexed messages, did-you-mean
rf = applyOps(fixture, [
  { op: "update", id: "boss", set: { diameter: 20 } },
  { op: "update", id: "mount-hole", set: { diameter: 3 } },
  { op: "update", id: "boss", set: { id: "x" } },
  { op: "frobnicate" } as never,
]);
check("failed edit returns every op issue", !rf.ok && rf.issues.length === 3, !rf.ok && rf.issues);
if (!rf.ok) {
  check("op 1 message with did-you-mean", rf.issues[0].message === 'op 1 (update "mount-hole"): no feature, part or joint "mount-hole" (did you mean "mount-holes"?)', rf.issues[0].message);
  check("op 2 can't change id", rf.issues[1].message.startsWith('op 2 (update "boss"): set can\'t change id or type'));
  check("op 3 unknown op", rf.issues[2].message.startsWith("op 3 (frobnicate): unknown op"));
}
rf = applyOps(fixture, [{ op: "update", id: "base", set: { size: [80, 40] } }, { op: "update", id: "boss", set: { at: "base.side" } }]);
check("validation issues attributed to ops", !rf.ok && rf.issues.some((i) => i.message.startsWith('op 0 (update "base"): box "base": size')) && rf.issues.some((i) => i.message.startsWith('op 1 (update "boss"): cylinder "boss": at "base.side"')), !rf.ok && rf.issues.map((i) => i.message));
check("fixture untouched after failures", canonical(fixture) === canonical(structuredClone(fixture)) && findFeature(fixture, "boss")!.feature.type === "cylinder");
if (!rf.ok) for (const i of rf.issues) console.log(`  ${i.message}`);

// diff
const d = diff(fixture, (applyOps(fixture, [{ op: "update", id: "boss", set: { height: 12 } }, { op: "remove", id: "lid" }, { op: "add", feature: { id: "rib", type: "box", size: [1, 1, 1] }, part: "bracket" }]) as { doc: CadDoc }).doc);
check("diff", JSON.stringify(d) === '{"added":["rib"],"changed":["boss"],"removed":["lid","lid-plate"],"params":[]}', d);

// ---------------------------------------------------------------- build + provenance
section("build");
function counts(res: BuildResult, body: string) {
  const b = res.bodies.find((x) => x.bodyId === body)!;
  const m = new Map<string, number>();
  for (const t of b.triRef) m.set(b.refs[t], (m.get(b.refs[t]) ?? 0) + 1);
  return m;
}
const res = build(w, fixture);
check("build ok", res.ok && res.errors.length === 0, res.errors);
check("two bodies", res.bodies.map((b) => b.bodyId).join() === "bracket,lid");
const bc = counts(res, "bracket");
console.log(`  bracket: ${res.bodies[0].triRef.length} tris; ` + [...bc].sort().map(([k, v]) => `${k}=${v}`).join(" "));
for (const ref of ["base.top", "base.bottom", "mount-holes:1.wall", "mount-holes:4.wall", "boss.side", "boss.top", "boss-bore.wall", "boss-bore.floor", "slots:2.left"])
  check(`ref present: ${ref}`, (bc.get(ref) ?? 0) > 0);
check("boss.bottom consumed by union", !bc.has("boss.bottom"));
check("every triangle has a known ref", res.bodies.every((b) => b.refs.every((r) => !r.startsWith("?"))));
check("triVerts and indices are the same array", res.bodies[0].triVerts === res.bodies[0].indices && res.bodies[0].triVerts.length === res.bodies[0].triRef.length * 3);
const bb = res.bodies[0];
check("hole walls flagged backside", bb.triRef.every((t, i) => !bb.refs[t].includes(".wall") || bb.backside[i] === 1));
check("genus counts through holes (4 mount + 2 slots)", res.parts.bracket.genus === 6, res.parts.bracket.genus);
const res2 = build(w, fixture);
check("rebuild deterministic", res2.bodies[0].triRef.length === bb.triRef.length && res2.bodies[0].triRef.every((v, i) => res2.bodies[0].refs[v] === bb.refs[bb.triRef[i]]));
const grown = applyOps(fixture, [{ op: "update", id: "base", set: { size: [120, 50, 8] } }]);
const res3 = grown.ok ? build(w, grown.doc) : res;
check("resize keeps ref set", JSON.stringify([...counts(res3, "bracket").keys()].sort()) === JSON.stringify([...bc.keys()].sort()));

// ---------------------------------------------------------------- resolve
section("resolve");
const facts = indexFacts(res);
const R = (ref: string) => resolve(fixture, res, facts, ref) as Record<string, any>;
const hole = R("mount-holes:2.wall");
console.log("  mount-holes:2.wall", JSON.stringify({ ...hole, source: undefined }));
check("face facts", hole.kind === "face" && hole.exists && hole.surface === "cylinder" && hole.fromCut && Math.abs(hole.area - 94.18) < 0.1 && hole.patches === 1);
check("face adjacency", hole.adjacent.map((a: { ref: string }) => a.ref).sort().join() === "base.bottom,base.top");
check("face design + deps", hole.design.diameter === 5 && hole.dependsOn[0] === "base.top");
const top = R("base.top");
check("plane facts", top.normal.join() === "0,0,1" && top.planeOffset === 6 && top.design.origin.join() === "0,0,6");
check("dependents transitive", ["mount-holes", "boss", "boss-bore", "slots"].every((id) => top.dependents.includes(id)), top.dependents);
check("consumed face", R("boss.bottom").exists === false && R("boss.bottom").status === "consumed");
const boss = R("boss");
check("feature facts", boss.kind === "feature" && boss.status === "present" && boss.touches.includes("base") && boss.dependents.includes("boss-bore"), boss);
const part = R("bracket");
check("part facts", part.kind === "part" && part.genus === 6 && part.components === 1 && part.size.join() === "80,40,16", part);
check("unknown role", R("base.topp").kind === "unknown");
check("instance required", R("slots.left").kind === "unknown" && /slots:1.left/.test(R("slots.left").message));
check("lid part", R("lid").kind === "part" && R("lid-plate.top").exists === true);

// ---------------------------------------------------------------- other primitives
section("other primitives");
const enclosure: CadDoc = {
  parts: [
    {
      id: "case",
      features: [
        { id: "shell", type: "extrude", height: 30, points: [[0, 0], [60, 0], [60, 40], [0, 40]], edges: ["front", "right", "back", "left"] },
        { id: "cavity", type: "box", op: "subtract", size: [56, 36, 30], at: "shell.top", position: [0, 0, -28] },
        { id: "port", type: "hole", diameter: 8, at: "shell.front" },
        { id: "vents", type: "hole", diameter: 3, at: "shell.bottom", position: [-15, -10, 0], pattern: { grid: { count: [4, 3], step: [10, 10] } } },
        { id: "round", type: "sphere", diameter: 74, op: "intersect", position: [30, 20, 15] },
      ],
    },
    {
      id: "knob",
      features: [
        { id: "knob-body", type: "revolve", points: [[0, 0], [10, 0], [10, 8], [6, 14], [0, 14]], edges: ["base", "skirt", "taper", "crown", "axis"] },
        { id: "grips", type: "box", op: "subtract", size: [2, 4, 10], position: [10, 0, 0], pattern: { circular: { count: 8 } } },
      ],
    },
  ],
};
const e = build(w, enclosure);
const ef = indexFacts(e);
const E = (ref: string) => resolve(enclosure, e, ef, ref) as Record<string, any>;
check("enclosure builds", e.ok, e.errors);
check("extrude named edge", E("shell.front").normal?.join() === "0,-1,0");
check("through port cuts both walls (2 patches)", E("port.wall").patches === 2);
check("grid instance 12", E("vents:12.wall").exists);
check("intersect face present", E("round.surface").exists && E("round.surface").surface === "sphere");
check("revolve roles", E("knob-body.crown").surface === "plane" && E("knob-body.taper").surface === "cone" && E("knob-body.skirt").surface === "cylinder");
check("circular pattern instance", E("grips:8.left").exists);
const empty = build(w, { parts: [{ id: "nothing", features: [{ id: "a", type: "box", size: [10, 10, 10] }, { id: "b", type: "box", size: [5, 5, 5], op: "intersect", position: [50, 0, 0] }] }] });
check("empty part reported", !empty.ok && /is empty/.test(empty.errors[0]?.message ?? ""), empty.errors);

// ---------------------------------------------------------------- arcs
section("arcs");
const arcDoc: CadDoc = {
  parts: [
    {
      id: "plate",
      features: [
        { id: "slot", type: "extrude", height: 4, points: [[-15, -5], [15, -5], [15, 5], [-15, 5]], arcs: [null, 5, null, 5] },
        { id: "pin", type: "cylinder", diameter: 2, height: 3, at: "slot.top" },
        { id: "tab", type: "box", size: [2, 2, 2], at: "slot.side-1" },
      ],
    },
    { id: "dee", features: [{ id: "d", type: "extrude", height: 2, points: [[0, -10], [10, -10], [10, 10], [0, 10]], arcs: [null, null, null, 10] }] },
    { id: "bite", features: [{ id: "b", type: "extrude", height: 1, points: [[0, 0], [20, 0], [20, 20], [0, 20]], arcs: [-10] }] },
    { id: "dome", features: [{ id: "cap", type: "revolve", points: [[0, 0], [10, 0], [0, 10]], arcs: [null, 10] }] },
    { id: "bead", features: [{ id: "ring", type: "revolve", points: [[5, 0], [10, 0], [10, 6], [5, 6]], arcs: [null, 4] }] },
  ],
};
check("arc doc validates", validate(arcDoc).length === 0, validate(arcDoc));
const ab = build(w, arcDoc);
check("arc doc builds", ab.ok, ab.errors);
const af = indexFacts(ab);
const A = (ref: string) => resolve(arcDoc, ab, af, ref) as Record<string, any>;
const near = (got: number, want: number, rel = 0.005) => Math.abs(got - want) / want < rel;
check("slot volume (rect + two half circles)", near(ab.parts.plate.volume, (300 + Math.PI * 25) * 4 + Math.PI * 3 + 8, 0.005), ab.parts.plate.volume);
check("arc side is a cylinder with its axis", A("slot.side-2").surface === "cylinder" && A("slot.side-2").design?.radius === 5 && A("slot.side-2").design?.axisOrigin.join() === "15,0,0" && A("slot.side-2").design?.arcDegrees === 180, A("slot.side-2"));
check("straight side stays planar", A("slot.side-1").surface === "plane" && A("slot.side-1").normal?.join() === "0,-1,0");
check("arc side tagged on the mesh", A("slot.side-4").exists && A("slot.side-4").triangles > 2);
check("dee volume", near(ab.parts.dee.volume, (200 + 50 * Math.PI) * 2), ab.parts.dee.volume);
const deeX = (1000 - 50 * Math.PI * (40 / (3 * Math.PI))) / (200 + 50 * Math.PI);
check("top frame at the exact centroid", Math.abs(A("d.top").design?.origin[0] - deeX) < 1e-3, { got: A("d.top").design?.origin, want: deeX });
check("concave arc bites in", near(ab.parts.bite.volume, 400 - 50 * Math.PI), ab.parts.bite.volume);
check("concave arc is not convex", A("b.side-1").design?.convex === false);
check("revolved arc on the axis is a sphere", A("cap.face-2").surface === "sphere" && near(ab.parts.dome.volume, (2 / 3) * Math.PI * 1000, 0.01), ab.parts.dome.volume);
check("revolved arc off the axis is a torus", A("ring.face-2").surface === "torus");
const arcIssues = (f: Record<string, unknown>) => validate({ parts: [{ id: "p", features: [f as any] }] }).map((i) => i.path);
check("arc can't be on an at face", validate({ parts: [{ id: "p", features: [arcDoc.parts[0].features[0], { id: "x", type: "box", size: [1, 1, 1], at: "slot.side-2" }] }] }).some((i) => i.code === "not_planar"));
check("arc radius too small rejected", arcIssues({ id: "s", type: "extrude", height: 1, points: [[0, 0], [10, 0], [10, 10]], arcs: [4] }).includes("parts[0].features[0].arcs[0]"));
check("arc radius must be a number", arcIssues({ id: "s", type: "extrude", height: 1, points: [[0, 0], [10, 0], [10, 10]], arcs: [0] }).includes("parts[0].features[0].arcs[0]"));
check("too many arcs rejected", arcIssues({ id: "s", type: "extrude", height: 1, points: [[0, 0], [10, 0], [10, 10]], arcs: [null, null, null, 5] }).includes("parts[0].features[0].arcs"));
check("revolve arc across the axis rejected", arcIssues({ id: "s", type: "revolve", points: [[0, 0], [10, 0], [10, 10], [0, 10]], arcs: [null, null, null, 5] }).includes("parts[0].features[0].arcs"));
check("arcs sort right after points", canonical(arcDoc.parts[1]).includes('"points":[[0,-10],[10,-10],[10,10],[0,10]],"arcs"'), canonical(arcDoc.parts[1]));

// ---------------------------------------------------------------- params
section("params");
{
  const ev = (s: string, v: Record<string, number> = {}) => { const r = evalExpr(s, v); return r.ok ? r.value : r.message; };
  check("precedence", ev("1 + 2 * 3") === 7 && ev("(1 + 2) * 3") === 9 && ev("10 - 4 - 3") === 3 && ev("8 / 4 / 2") === 1);
  check("unary minus", ev("-2 * -3") === 6 && ev("-(1 + 2)") === -3 && ev("2 - -1") === 3);
  check("functions and pi", ev("min(3, 1, 2)") === 1 && ev("max(1, 4)") === 4 && ev("round(2.5)") === 3 && ev("sqrt(16)") === 4 && Math.abs((ev("pi") as number) - Math.PI) < 1e-12);
  check("decimals and exponents", ev("1.5 + .5") === 2 && ev("1e2") === 100);
  check("names", ev("wall * 2 + bolt_d", { wall: 3, bolt_d: 5 }) === 11);
  check("unknown name suggests", ev("wal", { wall: 3 }) === 'unknown param "wal" (did you mean "wall"?)', ev("wal", { wall: 3 }));
  check("syntax errors", typeof ev("1 +") === "string" && typeof ev("(1") === "string" && typeof ev("1 2") === "string" && typeof ev("2 ** 3") === "string" && typeof ev("a.b") === "string");
  check("division by zero", ev("1 / (2 - 2)") === "division by zero");
  check("unknown function", String(ev("cos(1)")).startsWith('unknown function "cos"'));
  check("arity", String(ev("round(1, 2)")).includes("takes 1 argument") && String(ev("min()")).includes("at least 1"));
  check("no code paths", typeof ev("constructor") === "string" && typeof ev("__proto__") === "string" && typeof ev("this") === "string");

  const pdoc: CadDoc = {
    units: "mm",
    params: { lip: "wall * 2", wall: 3, n: 4, pitch: "60 / (n - 1)" },
    parts: [{ id: "tray", features: [
      { id: "base", type: "box", size: [80, 40, "wall"] as any },
      { id: "rim", type: "box", size: [80, 40, "lip"] as any, at: "base.top" },
      { id: "pegs", type: "cylinder", diameter: "wall + 1" as any, height: 5, at: "rim.top", position: [-30, 0, 0], pattern: { linear: { count: "n" as any, step: ["pitch", 0, 0] as any } } },
      { id: "plain", type: "box", size: [5, 5, 5], position: [0, 0, -10] },
    ] }],
  };
  const pr = resolveParams(pdoc);
  check("params resolve in dependency order", pr.issues.length === 0 && pr.values.lip === 6 && pr.values.pitch === 20, pr.issues);
  check("concrete tree has numbers", JSON.stringify((pr.doc.parts[0].features[2] as any).pattern) === '{"linear":{"count":4,"step":[20,0,0]}}' && (pr.doc.parts[0].features[0] as any).size[2] === 3);
  check("stored tree untouched", (pdoc.parts[0].features[0] as any).size[2] === "wall");
  check("drivenBy paths", JSON.stringify(pr.drivenBy.pegs) === '{"diameter":"wall + 1","pattern.linear.count":"n","pattern.linear.step[0]":"pitch"}', pr.drivenBy);
  check("uses are transitive", JSON.stringify(pr.uses.wall) === '["base","rim","pegs"]' && JSON.stringify(pr.uses.n) === '["pegs"]' && JSON.stringify(pr.uses.lip) === '["rim"]', pr.uses);
  check("no params: same object, no clone", resolveParams(fixture).doc === fixture);
  check("params doc validates", validate(pdoc).length === 0, validate(pdoc));
  const pb = build(w, pdoc);
  check("params doc builds", pb.ok && pb.features.pegs.instances.length === 4 && pb.doc !== pdoc, pb.errors);
  check("params build volume", Math.abs(pb.parts.tray.volume - (80 * 40 * 9 + 4 * Math.PI * 2 * 2 * 5 + 125)) / pb.parts.tray.volume < 0.01, pb.parts.tray.volume);
  const pf = indexFacts(pb);
  const pegs = resolve(pdoc, pb, pf, "pegs") as Record<string, any>;
  check("resolve: params on a feature", pegs.params?.diameter?.expr === "wall + 1" && pegs.params?.diameter?.value === 4 && pegs.source.diameter === "wall + 1", pegs.params);
  const rimTop = resolve(pdoc, pb, pf, "rim.top") as Record<string, any>;
  check("resolve: params on a face", rimTop.params?.["size[2]"]?.value === 6 && Math.abs(rimTop.centroid[2] - 9) < 1e-6, rimTop.params);
  check("resolve: none on a plain feature", (resolve(pdoc, pb, pf, "plain") as Record<string, any>).params === undefined);

  const iss = (d: unknown) => validate(d as CadDoc);
  const one = (f: Record<string, unknown>, params?: Record<string, unknown>) => iss({ ...(params ? { params } : {}), parts: [{ id: "p", features: [{ id: "base", type: "box", ...f }] }] });
  const typo = one({ size: [10, "width/2 + wal", 3] }, { wall: 3, width: 20 });
  check("typo names feature, field and expression", typo.length === 1 && typo[0].code === "bad_expr" && typo[0].path === "parts[0].features[0].size[1]"
    && typo[0].message === 'box "base": size[1] "width/2 + wal": unknown param "wal" (did you mean "wall"?)', typo);
  check("no params declared", one({ size: [10, 10, "wall"] })[0]?.message.includes("has no params"), one({ size: [10, 10, "wall"] }));
  check("resolved value still validated", one({ size: [10, 10, "wall - 5"] }, { wall: 3 }).some((i) => i.path === "parts[0].features[0].size" && i.code === "bad_param"));
  const cyc = iss({ params: { a: "b + 1", b: "c", c: "a * 2" }, parts: [{ id: "p", features: [{ id: "base", type: "box", size: [1, 1, "a"] }] }] });
  check("cycle reported once, dependents flagged", cyc.filter((i) => i.message.includes("loop")).length === 1 && cyc.some((i) => i.path === "parts[0].features[0].size[2]" && i.message.includes("has an error")), cyc);
  check("self reference is a loop", iss({ params: { a: "a + 1" }, parts: [{ id: "p", features: [{ id: "base", type: "box", size: [1, 1, 1] }] }] }).some((i) => i.message.includes("loop (a → a)")));
  const cnt = iss({ params: { n: 5 }, parts: [{ id: "p", features: [{ id: "base", type: "box", size: [1, 1, 1] }, { id: "c", type: "box", size: [1, 1, 1], pattern: { linear: { count: "n / 2", step: [2, 0, 0] } } }] }] });
  check("counts must be whole", cnt.length === 1 && cnt[0].path === "parts[0].features[1].pattern.linear.count" && cnt[0].message.includes("whole number"), cnt);
  check("round() makes a count whole", iss({ params: { n: 5 }, parts: [{ id: "p", features: [{ id: "base", type: "box", size: [1, 1, 1], pattern: { grid: { count: ["round(n / 2)", 2], step: [2, 2] } } }] }] }).length === 0);
  check("bad param names", iss({ params: { "bolt-d": 3, pi: 2, Wall: 1 }, parts: [{ id: "p", features: [{ id: "base", type: "box", size: [1, 1, 1] }] }] }).filter((i) => i.code === "bad_param").length === 3);
  check("bad param values", iss({ params: { a: true, b: "1 +" }, parts: [{ id: "p", features: [{ id: "base", type: "box", size: [1, 1, 1] }] }] }).map((i) => i.code).join() === "bad_param,bad_expr");
  check("params must be an object", iss({ params: [1], parts: [{ id: "p", features: [{ id: "base", type: "box", size: [1, 1, 1] }] }] })[0]?.path === "params");

  // applyOps params op
  const r1 = applyOps(pdoc, [{ op: "params", set: { wall: 4 } }]);
  check("params op changes dependents", r1.ok && JSON.stringify([...r1.changed].sort()) === '["base","pegs","rim"]', r1);
  check("params op keeps expressions", r1.ok && (r1.doc.parts[0].features[0] as any).size[2] === "wall" && r1.doc.params!.wall === 4);
  const d1 = r1.ok ? diff(pdoc, r1.doc) : null;
  check("diff lists params", JSON.stringify(d1?.params) === '["wall"]' && !d1?.changed.includes("plain"), d1);
  const pd = r1.ok ? propertyDiff(pdoc, r1.doc) : null;
  const pitem = pd?.changes.find((c) => c.kind === "params");
  check("propertyDiff params item", pitem?.id === "params" && JSON.stringify(pitem.props) === '[{"path":"wall","from":3,"to":4}]', pd);
  const baseCh = pd?.changes.find((c) => c.id === "base");
  check("propertyDiff resolved change carries expr", JSON.stringify(baseCh?.props) === '[{"path":"size[2]","from":3,"to":4,"expr":"wall"}]', baseCh);
  const r2 = applyOps(pdoc, [{ op: "params", set: { n: null } }]);
  check("deleting a used param is rejected with its users", !r2.ok && r2.issues[0].message.includes('can\'t delete param "n"') && r2.issues[0].message.includes('cylinder "pegs" (pattern.linear.count)') && r2.issues[0].message.includes('param "pitch"'), r2);
  const r3 = applyOps(pdoc, [{ op: "update", id: "pegs", set: { pattern: { linear: { count: 4, step: [20, 0, 0] } } } }, { op: "params", set: { n: null, pitch: null } }]);
  check("deleting after removing its users works", r3.ok && !("n" in r3.doc.params!), r3);
  check("deleting an unknown param", !applyOps(pdoc, [{ op: "params", set: { nope: null } }]).ok);
  const r4 = applyOps(pdoc, [{ op: "params", set: { lip: "wal * 2" } }]);
  check("bad params op names the op", !r4.ok && r4.issues.some((i) => i.message.startsWith("op 0 (params):") && i.message.includes("did you mean")), r4);
  const r5 = applyOps(pdoc, [{ op: "update", id: "plain", set: { size: ["wall", 5, 5] } }]);
  check("update with an expression", r5.ok && r5.changed.join() === "plain", r5);
  const r6 = applyOps(pdoc, [{ op: "params", set: { spare: 1 } }]);
  check("adding an unused param: no feature changes, params listed", r6.ok && r6.changed.length === 0 && diff(pdoc, r6.doc).params.join() === "spare", r6);
  check("paramUsers", paramUsers(pdoc, "wall").join("; ") === 'param "lip"; box "base" (size[2]); cylinder "pegs" (diameter)');
  check("canonical puts params first and sorts them", canonical(pdoc).startsWith('{"units":"mm","params":{"lip":"wall * 2","n":4,"pitch":"60 / (n - 1)","wall":3},"parts"'), canonical(pdoc).slice(0, 120));
  check("canonical round trip still resolves", validate(JSON.parse(canonical(pdoc))).length === 0);
}

// ---------------------------------------------------------------- interference
section("interference");
{
  // 20 mm cube at the origin, a 10 x 10 x 10 box overlapping it by 5 mm in x, and a reference pin 3 mm clear of it.
  const doc: CadDoc = { parts: [
    { id: "block", features: [{ id: "block-body", type: "box", size: [20, 20, 20] }] },
    { id: "lid", features: [{ id: "lid-body", type: "box", size: [10, 10, 10], position: [10, 0, 5] }] },
    { id: "pin", reference: true, features: [{ id: "pin-body", type: "cylinder", diameter: 4, height: 10, position: [-15, 0, 0] }] },
  ] };
  const b = build(w, doc);
  check("interference fixture builds", b.ok, b.errors);
  const t0 = performance.now();
  const cs = interference(w, b.bodies);
  const ms = performance.now() - t0;
  check("one clash", cs.length === 1, cs);
  const c = cs[0];
  check("clash pair", c && c.parts.join() === "block,lid", c?.parts);
  check("clash volume 5x10x10", c && Math.abs(c.volume_mm3 - 500) < 1e-3, c?.volume_mm3);
  check("clash refs name both parts' faces", c && c.refs.includes("block-body.right") && c.refs.includes("lid-body.left"), c?.refs);
  check("clash bbox", c && JSON.stringify(c.bbox) === JSON.stringify({ min: [5, -5, 5], max: [10, 5, 15] }), c?.bbox);
  check("clash warning", c && clashWarning(c).startsWith('parts "block" and "lid" overlap 500 mm³ ('), c && clashWarning(c));
  const s = partSolids(w, b.bodies);
  const lidX = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1] as any; // lid moved +5 mm in x: just touching
  check("placement clears the clash", clashes(s, { placements: { lid: lidX } }).length === 0);
  check("placement halfway", Math.abs((clashes(s, { placements: { lid: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2.5, 0, 0, 1] as any } })[0]?.volume_mm3 ?? 0) - 250) < 1e-3);
  check("clash mesh on request", (clashes(s, { mesh: true })[0]?.mesh?.triVerts.length ?? 0) > 0);
  check("part gap block-pin 3 mm", Math.abs((minGap(s, "block", "pin") ?? -1) - 3) < 1e-3, minGap(s, "block", "pin"));
  check("part gap overlapping is 0", minGap(s, "block", "lid") === 0);
  check("face gap block.left to pin side 3 mm", Math.abs((minGap(s, "block", "pin", ["block-body.left"], ["pin-body.side"]) ?? -1) - 3) < 1e-3, minGap(s, "block", "pin", ["block-body.left"], ["pin-body.side"]));
  check("face gap block.right to pin side", Math.abs((minGap(s, "block", "pin", ["block-body.right"], ["pin-body"]) ?? -1) - 23) < 1e-3, minGap(s, "block", "pin", ["block-body.right"], ["pin-body"]));
  check("face gap with placement", Math.abs((minGap(s, "block", "lid", ["block-body.top"], ["lid-body.bottom"], { lid: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 20, 1] as any }) ?? -1) - 5) < 1e-3);
  check("no face matches -> null", minGap(s, "block", "pin", ["nope"]) === null);
  s.delete();
  check("touching parts don't clash", interference(w, build(w, { parts: [
    { id: "a", features: [{ id: "a-box", type: "box", size: [10, 10, 10] }] },
    { id: "b", features: [{ id: "b-box", type: "box", size: [10, 10, 10], position: [0, 0, 10] }] },
  ] }).bodies).length === 0);
  const nested = build(w, { parts: [
    { id: "shell", features: [{ id: "shell-body", type: "box", size: [30, 30, 30] }] },
    { id: "core", features: [{ id: "core-body", type: "box", size: [4, 4, 4], position: [0, 0, 10] }] },
  ] });
  const ns = partSolids(w, nested.bodies);
  check("a part buried inside another clashes", Math.abs((clashes(ns)[0]?.volume_mm3 ?? 0) - 64) < 1e-3);
  check("and its gap is 0, not the surface distance", minGap(ns, "shell", "core") === 0, minGap(ns, "shell", "core"));
  check("its top is still 16 mm under the shell's top", Math.abs((minGap(ns, "shell", "core", ["shell-body.top"], ["core-body.top"]) ?? -1) - 16) < 1e-3, minGap(ns, "shell", "core", ["shell-body.top"], ["core-body.top"]));
  ns.delete();
  console.log(`  3 parts: interference ${ms.toFixed(1)} ms`);
}

// ---------------------------------------------------------------- joints
section("joints");
{
  // A box with a wall behind it, a lid hinged on a pin along X at the back, a drawer in a cabinet, two gears.
  const hinge: CadDoc = { units: "mm", parts: [
    { id: "base", features: [
      { id: "base-body", type: "box", size: [60, 40, 20] },
      { id: "wall", type: "box", size: [60, 4, 60], position: [0, 22, 0] },
      { id: "hinge-pin", type: "cylinder", diameter: 2, height: 4, rotation: [0, -90, 0], position: [36, 18, 24] },
    ] },
    { id: "lid", features: [{ id: "lid-body", type: "box", size: [60, 40, 3], position: [0, -2, 20] }] },
  ], joints: [{ id: "lid-hinge", type: "revolute", part: "lid", axis: "hinge-pin.side", range: [0, 150] }] };
  check("hinge validates", validate(hinge).length === 0, validate(hinge));
  const hb = build(w, hinge);
  check("hinge builds", hb.ok, hb.errors);
  const ax = jointAxes(hb)["lid-hinge"]!;
  check("hinge axis along -X", !!ax && Math.abs(ax.direction[0] + 1) < 1e-9, ax);
  check("hinge axis through the pin", !!ax && Math.abs(ax.origin[1] - 18) < 1e-9 && Math.abs(ax.origin[2] - 24) < 1e-9, ax);
  // at +90° the lid stands up: its front edge (y = -22) goes to z = 24 + 40
  const P90 = jointPose(hb, { "lid-hinge": 90 })["lid"] as number[];
  const front = [P90[0] * 0 + P90[4] * -22 + P90[8] * 20 + P90[12], P90[1] * 0 + P90[5] * -22 + P90[9] * 20 + P90[13], P90[2] * 0 + P90[6] * -22 + P90[10] * 20 + P90[14]];
  check("positive turn lifts the lid", Math.abs(front[2] - 64) < 1e-6 && Math.abs(front[1] - 14) < 1e-6, front);
  const t0 = performance.now();
  const hm = sweepJoints(w, hb);
  const hms = performance.now() - t0;
  const m = hm[0];
  check("hinge collides past 90°", !!m && m.collides_at != null && m.collides_at > 90 && m.collides_at < 150, m);
  check("lid hits base", m?.with?.[0] === "lid" && m?.with?.[1] === "base", m?.with);
  check("collision refs: lid faces first, then the wall", m?.refs?.[0]?.startsWith("lid-body") && m.refs.some((r) => r.startsWith("wall")), m?.refs);
  const warn = motionWarnings(hm)[0] ?? "";
  check("motion warning wording", /^joint "lid-hinge": lid hits base at [\d.]+° \([\d.]+ mm³, lid-body\./.test(warn), warn);
  const facts = jointFacts(hinge, hb, hm, "lid-hinge")!;
  check("joint facts: kind, axis, motion", facts.kind === "joint" && (facts.axis as any).direction[0] === -1 && (facts.motion as any).collides_at === m.collides_at, facts);
  const clear = build(w, { ...hinge, joints: [{ ...hinge.joints![0], range: [0, 90] }] });
  const cm = sweepJoints(w, clear);
  check("hinge clear to 90°", cm[0]?.free === true && cm[0].collides_at == null, cm);
  console.log(`  hinge: sweep ${hms.toFixed(0)} ms (${hb.bodies.reduce((n, b) => n + b.triRef.length, 0)} tris)`);

  // A part that clashes at rest with the base is ignored for that pair; a new pair still counts.
  const restClash = build(w, { ...hinge, parts: [hinge.parts[0], { id: "lid", features: [{ id: "lid-body", type: "box", size: [60, 40, 3], position: [0, -2, 19] }] }] });
  const rm = sweepJoints(w, restClash);
  check("clash at rest isn't a motion collision", rm[0]?.free === true, rm);

  const drawer: CadDoc = { parts: [
    { id: "cabinet", features: [
      { id: "cabinet-body", type: "box", size: [50, 50, 30] },
      { id: "cavity", type: "box", op: "subtract", size: [46, 60, 26], position: [0, 0, 2] },
    ] },
    { id: "drawer", features: [{ id: "drawer-body", type: "box", size: [44, 40, 24], position: [0, 0, 3] }] },
  ], joints: [{ id: "slide", type: "prismatic", part: "drawer", axis: "cabinet-body.front", range: [-5, 60] }] };
  check("drawer validates", validate(drawer).length === 0, validate(drawer));
  const db = build(w, drawer);
  const dax = jointAxes(db)["slide"]!;
  check("drawer axis is the front normal (-Y)", Math.abs(dax.direction[1] + 1) < 1e-9, dax);
  check("slide moves along it", Math.abs((jointPose(db, { slide: 20 })["drawer"] as number[])[13] + 20) < 1e-9);
  const t1 = performance.now();
  const dm = sweepJoints(w, db);
  console.log(`  drawer: sweep ${(performance.now() - t1).toFixed(0)} ms`);
  check("drawer is clear", dm[0]?.free === true, dm);
  // a back panel 2 mm behind the drawer stops it sliding back past -2 mm
  const stop = build(w, { ...drawer, parts: [{ ...drawer.parts[0], features: [...drawer.parts[0].features, { id: "stop", type: "box", size: [46, 2, 26], position: [0, 23, 2] }] }, drawer.parts[1]] });
  const sm = sweepJoints(w, stop);
  check("drawer back stop at -2 mm", sm[0]?.collides_at != null && sm[0].collides_at <= -2 && sm[0].collides_at > -2.5 && sm[0].with?.[1] === "cabinet", sm);

  const gears: CadDoc = { parts: [
    { id: "gear-a", features: [{ id: "gear-a-body", type: "cylinder", diameter: 20, height: 5 }] },
    { id: "gear-b", features: [{ id: "gear-b-body", type: "cylinder", diameter: 10, height: 5, position: [16, 0, 0] }] },
  ], joints: [
    { id: "drive", type: "revolute", part: "gear-a", axis: "gear-a-body.side", range: [0, 360] },
    { id: "driven", type: "revolute", part: "gear-b", axis: "gear-b-body.side", range: [-720, 0], follows: "drive", ratio: -2 },
  ] };
  check("gears validate", validate(gears).length === 0, validate(gears));
  const gb = build(w, gears);
  const gp = jointPose(gb, { drive: 45 });
  const B = gp["gear-b"] as number[];
  check("follower turns ratio × (-90° about its own axis)", Math.abs(B[0]) < 1e-9 && Math.abs(B[1] + 1) < 1e-9, B);
  check("follower axis point stays put", Math.abs(B[0] * 16 + B[12] - 16) < 1e-9 && Math.abs(B[1] * 16 + B[13]) < 1e-9, B);
  const gm = sweepJoints(w, gb);
  check("one sweep per driving joint, followers listed", gm.length === 1 && gm[0].joint === "drive" && gm[0].followers?.[0] === "driven" && gm[0].free === true, gm);
  check("follower facts name their driver", (jointFacts(gears, gb, gm, "driven") as any).driven_by === "drive");
  const tight = build(w, { ...gears, joints: [gears.joints![0], { ...gears.joints![1], range: [-90, 0] }] });
  check("follower driven past its range", sweepJoints(w, tight)[0]?.beyond_range?.joint === "driven" && sweepJoints(w, tight)[0].beyond_range!.at === 45, sweepJoints(w, tight));

  // validation
  const bad = (joints: unknown[], parts = hinge.parts) => validate({ parts, joints } as CadDoc);
  const J = hinge.joints![0];
  check("joint id shares the namespace", bad([{ ...J, id: "lid" }]).some((i) => i.code === "duplicate_id" && i.path === "joints[0].id"));
  check("unknown part", bad([{ ...J, part: "nope" }]).some((i) => i.path === "joints[0].part" && i.code === "unknown_ref"));
  check("axis needs an axis", bad([{ ...J, axis: "base-body" }]).some((i) => i.path === "joints[0].axis"));
  check("axis feature unknown", bad([{ ...J, axis: "nope.side" }]).some((i) => i.path === "joints[0].axis" && i.code === "unknown_ref"));
  check("sphere has no axis", bad([{ ...J, axis: "ball.surface" }], [...hinge.parts, { id: "b", features: [{ id: "ball", type: "sphere", diameter: 4 }] }]).some((i) => i.path === "joints[0].axis" && i.code === "bad_ref"));
  check("min < max", bad([{ ...J, range: [10, 10] }]).some((i) => i.path === "joints[0].range"));
  check("revolute range limit", bad([{ ...J, range: [0, 4000] }]).some((i) => i.path === "joints[0].range"));
  check("bad type", bad([{ ...J, type: "ball" }]).some((i) => i.path === "joints[0].type"));
  check("follows a later joint", bad([{ ...J, follows: "j2" }, { ...J, id: "j2", part: "base" }]).some((i) => i.path === "joints[0].follows" && i.code === "forward_ref"));
  check("ratio non-zero", bad([{ ...J }, { ...J, id: "j2", part: "base", follows: "lid-hinge", ratio: 0 }]).some((i) => i.path === "joints[1].ratio"));
  check("ratio needs follows", bad([{ ...J, ratio: 2 }]).some((i) => i.path === "joints[0].ratio"));
  check("one joint per part", bad([J, { ...J, id: "j2" }]).some((i) => i.path === "joints[1].part" && /at most one joint/.test(i.message)));
  check("joints must be an array", validate({ parts: hinge.parts, joints: {} } as any).some((i) => i.path === "joints"));

  // tree ops
  check("allIds has joints", allIds(gears).includes("driven"));
  check("refProblem: joint ok, joint face not", refProblem(gears, "drive") === null && !!refProblem(gears, "drive.side"));
  check("did you mean a joint", didYouMean(gears, "drivn").includes("driven"));
  const rn = applyOps(gears, [{ op: "rename", id: "drive", to: "crank" }]);
  check("rename joint keeps follows", rn.ok && rn.doc.joints![1].follows === "crank" && rn.renames.drive === "crank", rn);
  const rf = applyOps(gears, [{ op: "rename", id: "gear-b-body", to: "pinion" }, { op: "rename", id: "gear-a", to: "wheel" }]);
  check("rename feature/part rewrites axis and part", rf.ok && rf.doc.joints![1].axis === "pinion.side" && rf.doc.joints![0].part === "wheel", rf);
  const up = applyOps(hinge, [{ op: "update", id: "lid-hinge", set: { range: [0, 90] } }]);
  check("update a joint", up.ok && up.doc.joints![0].range[1] === 90 && up.changed.includes("lid-hinge"), up);
  const rm2 = applyOps(hinge, [{ op: "remove", id: "hinge-pin" }]);
  check("removing the axis feature names the joint", !rm2.ok && rm2.issues.some((i) => /op 0 \(remove "hinge-pin"\): joint "lid-hinge" uses "hinge-pin"/.test(i.message)), rm2);
  const rj = applyOps(hinge, [{ op: "remove", id: "lid-hinge" }]);
  check("remove a joint", rj.ok && rj.doc.joints === undefined && rj.removed.includes("lid-hinge"), rj);
  const aj = applyOps(rj.ok ? rj.doc : hinge, [{ op: "add_joint", joint: J }]);
  check("add_joint", aj.ok && aj.doc.joints?.length === 1 && aj.changed.includes("lid-hinge"), aj);
  check("add_joint id collision", !applyOps(hinge, [{ op: "add_joint", joint: { ...J, id: "lid" } }]).ok);
  const pd = propertyDiff(hinge, up.ok ? up.doc : hinge);
  check("propertyDiff: joint kind", pd.changes.some((c) => c.kind === "joint" && c.id === "lid-hinge" && c.props[0]?.path === "range"), pd);
  check("canonical: joints after parts, keys in order", canonical(hinge).indexOf('"joints"') > canonical(hinge).indexOf('"parts"') && canonical(hinge).includes('{"id":"lid-hinge","type":"revolute","part":"lid","axis":"hinge-pin.side","range":[0,150]}'), canonical(hinge));
}

// ---------------------------------------------------------------- perf
section("perf");
for (const [nx, ny] of [[4, 4], [10, 10], [15, 15]]) {
  const doc: CadDoc = { parts: [{ id: "plate", features: [
    { id: "base", type: "box", size: [nx * 10 + 10, ny * 10 + 10, 4] },
    { id: "holes", type: "hole", diameter: 4, at: "base.top", position: [-(nx - 1) * 5, -(ny - 1) * 5, 0], pattern: { grid: { count: [nx, ny], step: [10, 10] } } },
  ] }] };
  const t = performance.now(); const b = build(w, doc); const t1 = performance.now(); indexFacts(b); const t2 = performance.now();
  // the same plate again, 2 mm up: a worst-case clash (every hole wall cuts the other plate)
  const twin = build(w, { parts: [doc.parts[0], { id: "twin", features: doc.parts[0].features.map((f) => ({ ...f, id: `${f.id}-2`, ...(f.at ? { at: "base-2.top" } : { position: [0, 0, 2] }) })) as any }] });
  const t3 = performance.now(); interference(w, twin.bodies); const t4 = performance.now();
  // the twin 10 mm up on a slide down onto the plate: a motion sweep whose every sample after contact cuts every hole
  const slid = build(w, { parts: [doc.parts[0], { id: "twin", features: doc.parts[0].features.map((f) => ({ ...f, id: `${f.id}-2`, ...(f.at ? { at: "base-2.top" } : { position: [0, 0, 10] }) })) as any }],
    joints: [{ id: "drop", type: "prismatic", part: "twin", axis: "base-2.bottom", range: [0, 20] }] });
  const t5 = performance.now(); const sw = sweepJoints(w, slid); const t6 = performance.now();
  check(`${nx * ny} holes: slide hits at 6 mm`, Math.abs((sw[0]?.collides_at ?? 0) - 6) < 0.5, sw[0]);
  console.log(`  ${nx * ny} holes: ${b.bodies[0]?.triRef.length} tris, build ${(t1 - t).toFixed(0)} ms, facts ${(t2 - t1).toFixed(0)} ms, interference of two ${(t4 - t3).toFixed(0)} ms, motion sweep ${(t6 - t5).toFixed(0)} ms`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
