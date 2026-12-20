# Infinite CAD v1 spec (build reference)

Sibling of Divs & Spans (../divs-and-spans): same bones (one Worker, authless capability URLs, MCP-only authoring, one SQLite Durable Object per model, claims + base_version, WebSocket broadcast, soft delete). Payload is a declarative JSON feature tree instead of HTML; addresses are semantic refs instead of data-ds ids.

Planner write-ups with full detail (read the one for your area):
- Kernel: /private/tmp/claude-501/-Users-arvindang--claude-spares-spare-EoXPe3/41f0e09a-ac46-4e46-84b4-857a4da9d42d/scratchpad/kernel/PLAN.md
- Backend: …/scratchpad/backend/PLAN.md
- Viewer: …/scratchpad/viewer/PLAN.md (+ prototype viewer.ts, app.css, index.html)

Where this file and a PLAN.md disagree, this file wins.

## Decisions that override the plans

1. **Tree shape is the kernel's**: `{ "units": "mm", "parts": [{ "id", "name"?, "features": [...] }] }`. Empty model = `{ "units": "mm", "parts": [] }`. Feature types/roles/`at`/patterns exactly as kernel PLAN §2. Ids are unique across parts and features in a file (so a bare id is unambiguous).
2. **Refs**: `part` | `feature` | `feature:n` | `feature.role` | `feature:n.role`. Grammar in `src/schema.ts` (`parseRef`). Link: `<origin>/m/<14-char model id>[?v=<n>][#<ref>,<ref>…]`. Fragment chars: `[a-z0-9:.,-]`.
3. **Geometry runs in the Worker isolate, never in the DO.** The DO only uses pure TS (`validate`, `applyOps`, diff, aliases). MCP builds with manifold after reads/writes, cached per isolate in a small LRU keyed `<modelId>:<version>` (versions are immutable). The browser builds in a Web Worker for rendering. Same `src/geometry.ts` + `src/facts.ts` in both.
4. **Writes**: reject on `validate()` issues (nothing saved). Accept build errors/empty parts and return them as `warnings`.
5. `nodejs_compat` stays on; the Worker manifold loader hides `globalThis.process` around `Module()` (kernel PLAN §4).
6. No `limits.cpu_ms` in wrangler.jsonc for now (dev doesn't need it; note in AGENTS.md that prod needs Workers Paid).
7. History: ~~last 50 versions~~ every version in the DO (see "After v1"). Aliases table for renames/removals (feature and part ids). No role-level aliases in v1.
8. v1 ships: 7 MCP tools, DO, REST + WS, viewer, homepage, soft delete + restore, trimmed analytics, client-side STL export, smoke test. Cuts: comments, notes, embeds, server export, weekly report, history UI (comments, notes and history came after v1, below).

## Module contract (file ownership in brackets)

**[kernel]** `src/schema.ts`, `src/geometry.ts`, `src/facts.ts`, `src/tree.ts`, `src/manifold-worker.ts`, `src/wasm.d.ts`, `scripts/kernel-test.ts`
- `schema.ts`: types (`CadDoc`, `Part`, `Feature`, …), `parseRef`, `formatRef`, `rolesOf`, `validate(doc): Issue[]` (`{path, code, message}`), `LIMITS`, `schemaDoc(): string` (≤ ~3 KB, for CONTRACT + `create_model`), `emptyDoc()`.
- `tree.ts` (pure): `canonical(doc): string` (stable key order), `findFeature(doc, id)`, `allIds(doc)`, `diff(prev, next): { added, changed, removed }` (ids, by canonical feature JSON), `applyOps(doc, ops): { ok: true, doc, changed, renames, removed } | { ok: false, issues }`, `didYouMean(doc, id): string[]`.
  - Ops: `update {id, set}` (JSON merge patch on the feature, not `id`/`type`), `replace {id, feature}`, `add {feature, part?, after?}` (`part` defaults to the only part, required when several), `add_part {part}`, `remove {id}` (feature or part), `rename {id, to}` (feature or part; rewrites every `at` ref). Result validated once; issues reference op index: `op 2 (update "boss"): …`.
- `geometry.ts`: `build(manifold, doc) → BuildResult` (bodies with `positions`, `triVerts`, `triRef` index into `refs[]`, `backside`; per-feature errors).
- `facts.ts`: `indexFacts(res)`, `resolve(doc, res, facts, ref)`, `dependencies(doc, id)`.
- `manifold-worker.ts`: `loadManifold(): Promise<ManifoldToplevel>` for workerd (imports `manifold-3d/manifold.wasm` as a compiled module).
- Imports between src files use `.ts` extensions (`allowImportingTsExtensions` is on). No DOM, no node, no Worker globals in schema/tree/geometry/facts.

**[backend]** `src/index.ts`, `src/mcp.ts`, `src/model-file.ts` (DO `CadModel`, binding `MODELS`), `src/ids.ts`, `src/analytics.ts`, `wrangler.jsonc`, `scripts/smoke.mjs`
- Routes, tables, WS messages, tool names/inputs, error wording, CONTRACT: backend PLAN §1–5, adapted to decision 1 (tree has `parts`; `get_model.features` index includes `part`; `edit_features` ops as above).
- 7 tools: `create_model`, `get_model`, `resolve`, `start_edit`, `write_model`, `edit_features`, `release_edit`.
- `resolve` facts come from `facts.ts` `resolve()` (kernel mode). Each ref result also carries backend fields: `status` (ok/renamed/removed/unknown/unknown_role), `changed_since_seen`, `edit_scope`.
- Smoke test: backend PLAN §5, with the fixture rewritten in the kernel schema (bracket part: base box, mount-holes pattern hole on base.top, boss, boss-bore; plus a `lid` part). Asserts exactly 7 tools.

**[viewer]** `web/viewer.ts`, `web/kernel-worker.ts`, `web/home.ts`, other `web/*.ts`, `public/model.html`, `public/index.html`, `public/app.css`, `public/favicon.svg`
- Viewer PLAN, wired to the real kernel (Web Worker imports `../src/geometry.ts`, loads `/js/manifold.wasm`) and the real REST/WS (backend PLAN §1 WS messages, §2 routes).
- Viewer page served at `/m/<id>` from `public/model.html` (worker fetches asset `/model`). CSP `script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'`.
- Copied links include `?v=<version>`. Claim: show task, pulse `scope` refs. After a `tree` message: rebuild, keep camera + selection, flash `changed`. Delete + restore card (DELETE / POST restore). STL export on E (client-side, from the built meshes).
- Homepage: what it is, the MCP URL to add (`<origin>/mcp`), recent models (localStorage), "New model" (POST /api/models).

`package.json` `build:web` (already set) bundles `web/viewer.ts web/home.ts web/kernel-worker.ts` and copies `manifold.wasm` into `public/js`.

## After v1: history, comments, notes

Shapes live in `src/collab.ts` (shared by Worker, DO and viewer). AGENTS.md has the architecture; this is the summary.
- **History**: every version is kept, each with a `detail` (added/changed/removed/renames/restoredFrom). REST `GET /versions` is a page (`?before=&limit=`, newest first), `GET /diff?from=&to=` gives per-property changes with renames composed across the range, `POST /versions/<n>/restore {baseVersion, by}` commits an old tree as a new version and undoes renames made since (409 while a claim is held or on a stale base). Viewer URLs: `?v=N` = link made at vN; `?v=N&pin` = viewing vN; `?cmp=A-B` = compare.
- **Comments**: a thread pins one ref (or the whole model) as it was at the version the person saw, plus point, normal, camera and a facts snapshot measured in the Worker. Its `target` follows renames through aliases and detaches (removed/unknown) when the ref stops resolving; `thread-targets` broadcasts changes after each commit, and a write that detaches an open thread warns the agent. People start threads in the viewer; agents read them (`get_model`, `resolve` on `?c=<thread>`) and reply/resolve/reopen with `comment`.
- **Notes**: one markdown doc per model, versioned with `baseVersion`, no claim needed. Agents write with `write_notes`; `[text](#ref)` links are not rewritten on rename (`get_model` reports `stale_refs`).
- MCP: 9 tools (adds `comment`, `write_notes`); smoke asserts 9.

## Assemblies: color, clearance, print, explode, params, motion

Ideas weighed against cad-studio (a desktop app whose agent writes build123d scripts). Ours stay MCP-first: the agent declares things in the tree, the kernel measures them, the viewer shows them. People never author geometry; view state (explode amount, arrangement, pose) lives in the link, never in the tree. The shared contract below landed first (src/schema.ts types + part-field validation, `edit_features` `update` on parts, `src/plate.ts` signature); each workstream owns its files and adds only hooks elsewhere.

**Part fields** (validated in `validatePartFields()`; `update` on a part id can set exactly `PART_FIELDS`):
- `color` `"#rrggbb"`, `material` (a `MATERIALS` key or any slug with `density`), `density` g/cm³ (`densityOf(part)`).
- `print {down, qty?, spin?}`: `down` is a flat face ref of a feature in that part; `qty` 1–64 copies; `spin` degrees about bed Z.
- `explode [x,y,z]`: exploded-view direction.
- `reference: true`: a non-printing body (mating part, fixture). Ghosted in the viewer, included in interference/clearance, left out of every export and the plate; can't have `print`.

**Doc fields** (types declared; each owner adds validation, `schemaDoc()` lines, diff/history handling):
- `params {name: number | "expression"}`: numeric fields in features may be expressions over params. [params]
- `joints [{id, type: revolute|prismatic, part, axis: <ref>, range: [min,max], follows?, ratio?}]`. Joint ids share the id namespace. [motion]

**Workstreams** (file ownership in brackets; viewer keys reserved up front, README "Viewer keys" updated by each):
1. **Color + material + print** [`src/plate.ts`, `web/export.ts` color/plate, mass/print facts]. Viewer renders part colors. Part stats gain `mass_g` (and `material`). `plateLayout()` implemented for real: lay `print.down` on z = 0, spin, pack with `PLATE_GAP`, center, report `overflow`. Part stats gain `print: {size, overhang_area_mm2, fits}` for the oriented part. 3MF export writes colors per object; Export gets "Plate 3MF". Parts without `print` go on the plate in their modelled orientation, and `get_model` warns that they have no print face.
2. **Interference + clearance + reference parts** [`src/interference.ts`, its hooks in `src/built.ts`/`src/mcp.ts`]. Pairwise intersection volume of parts whose bboxes overlap (> 0.01 mm³ reported) on every build: write `warnings` and `get_model` `interference: [{parts:[a,b], volume_mm3, refs:[…faces involved]}]`. `resolve` with two or more refs adds `gap_mm` (min distance between them, `Manifold.minGap` or mesh distance). Viewer: reference parts ghosted and excluded from exports; key **K** highlights clashing regions.
3. **Explode + isolate + arrangement** [`web/arrange.ts`]. **V** cycles Assembled → Exploded → Plate (Plate uses `plateLayout()`). Exploded: parts move along `explode` (or away from the assembly center), amount on a slider, link `?arr=exploded&ex=0.6` / `?arr=plate`. **I** isolates the selected parts (others hidden; again to show all). Pure view state.
4. **Params** [`src/params.ts`]. `resolveParams(doc) → {doc, issues, values, uses, drivenBy}` evaluates expressions (numbers, params, + − × ÷, parentheses, min/max/round/floor/ceil/abs/sqrt, pi) into a concrete tree; `validate()` and `build()` work on the resolved tree (`BuildResult.doc`; `resolvedDoc(doc)` elsewhere); the stored tree keeps expressions. Params may reference other params in any order (resolved by dependency, since `canonical()` sorts their keys; a loop is an issue); pattern counts must come out whole. `edit_features` gets `{op: "params", set: {...}}` (merge patch; null deletes, rejected while still used). `resolve` on a feature reports which params drive it; `get_model` lists params and their users.
5. **Motion** [`src/joints.ts`, `web/motion.ts`], after 2 lands. Joint validation, `jointPose(doc, res, values)` → per-part matrices (follows/ratio chains). Kernel sweeps each joint's range (≈ 24 samples) for interference: `get_model` `motion: [{joint, collides_at, with, volume_mm3}]`, write warnings. Viewer: **J** opens the joints bar (scrub per joint, play), link `?pose=hinge:90,slide:20`.
   - As built: `jointPose(res, values)` and `jointAxes(res)` read the concrete tree from the BuildResult (`res.doc`), so they take no separate doc. `motion` entries are `{joint, type, part, range, followers?, free? | collides_at, with: [moving, other], volume_mm3, refs, beyond_range?, unchecked?}`, one per driving joint (followers are swept with their driver; `beyond_range` flags a follower driven past its own range). Joint numbers (`range`, `ratio`) are plain numbers, not param expressions. A part has at most one joint (no parts riding on moving parts in v1). Sweeps ignore part pairs that already overlap at rest. Positive angles are right-handed about the axis direction (a cylinder's or hole's +Z, a flat face's outward normal).
