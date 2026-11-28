# Architecture

Sequence Planner is a static web page: three script files, a parts bundle and a packed parts library. There is no build step, no framework and no server code. GitHub Pages serves the files as they are.

## Data flow

```
 user opens .ldr/.mpd ─► index.html ──(files)──► worker.js
                                                   │
                                     core.js  readModel      parts + placements
                                              │  missing shapes? ─► makeLoader ─► lib/pNNN.json.gz
                                              findConnections  joints (stud, axle, tyre, …)
                                              plan             disassembly search ─► build steps
                                                   │
 index.html ◄──(model, connections, plan, progress)┘
   three.js scene · timeline · parts strip · notes · recording
```

The worker sends results back in this order: `progress` messages, then `parts` (shapes it downloaded), `model`, `connections` and finally `plan`. The page draws the model as soon as `model` arrives, and enables playback when `plan` arrives.

## Files

### `core.js`: the engine (no dependencies, runs in a browser worker or in Node)

| Function | Purpose |
|---|---|
| `CB.loadLibrary(bundle)` | Turns `parts.json` into a part map: triangles (Float32, LDraw units), per-triangle colours, edges, connection primitives |
| `CB.makeLoader(base)` | On-demand access to `lib/`: `ensure(names)` fetches the packets for those parts and everything they reference, and `build(name)` flattens one part into the same shape as a bundle entry. `setLocal(map)` lets parts defined inside the model file win over library files. |
| `CB.embeddedParts(files)` | Finds parts defined inside an `.mpd` file (sections named `*.dat`, such as stickered parts), so they are treated as parts and not as sub-models |
| `CB.readModel(files, lib)` | Parses the LDraw text and walks sub-models with their transforms. Returns a flat list of placed parts `{name, color, pos, rot, group}`, the missing part names, the root model and the sub-model list. |
| `CB.findConnections(parts, lib)` | Joint finder. Studs are matched against the receiving geometry of the part above, along any axis. Also finds axles and pins in holes (locked or free to turn), press fits, tyres on rims and seated minifigures. Each joint is `{a, b, kind, axis, points}`. |
| `CB.components(n, joints)` | Connected groups, used to report parts that are not attached to anything |
| `CB.plan(parts, joints, {lib})` | The planner, described below. Returns `{steps, unclean, summary, …}`. |

**Planner (`CB.plan`)**

1. **Surface grid.** The surface of every part is sampled into cells of 1 LDU (0.4 mm). Normal models use a dense grid. When that would exceed 400 MB, a hash grid stores only the occupied cells. Next to the grid sit a one-bit-per-cell map and a map of 8-cell blocks, which answer "nothing here" without touching the grid.
2. **Units.** Parts of one sub-model that hold together become a unit, which is built aside and put on as one piece. Minifigure parts get fixed joint rules: legs snap onto the hips from below.
3. **Candidate directions.** Each joint gives a direction away from its partner. Stud, snap and seat joints are strict: the part may only leave along that axis. Other joints are tried both ways, and joints without an axis in all six main directions.
4. **Sweep.** A move is free when its whole straight path out of the model's bounding box hits fewer than `tolerance + 1` cells of other parts. Cells the parts already share at rest do not count. Positions that land on the same whole-cell shift as the one before, or whose moved box holds no occupied block, are skipped: they cannot change the counts.
5. **Choice.** Among the free moves, the planner prefers ones that keep the rest of the model in one piece. It never removes a part while something still hangs on it, prefers parts with no remaining neighbours, then higher parts. Of the last two items, the bigger one stays as the base.
6. **Fallbacks.** These are tried in order: a two-leg (L-shaped) path, lifting one neighbour aside and putting it back, a press fit for wheels, and regrouping a sub-model. If none works, the part is removed anyway and recorded in `unclean` as "not solved", with the reason.
7. The removal order, reversed, becomes `steps`. Each step lists its parts, direction, path type and difficulty.

### `worker.js`

This file loads `core.js` and `parts.json`. It runs `readModel`, fetches any missing shapes through the loader and checks the 1,000-part limit. It then runs `findConnections` and `plan`, and posts each result to the page. A saved plan (from **Save plan**) skips the planning.

### `index.html`

The whole user interface in one file, with HTML, CSS and an ES module:

- **3D scene:** three.js 0.160 from jsDelivr, with one mesh group per part and crease-angle normals and outlines. The scene uses its own wheel zoom toward the pointer, zoom limits, a view tripod and "Zoom all".
- **Timeline:** each step becomes a set of moves along waypoints. Playback, step and scrub controls drive one time value, and every frame sets each part's pose from it.
- **Parts strip:** thumbnails rendered by a second small renderer, cached per part and colour.
- **Overlay canvas:** wordmark, step caption and notes. It is also used for recording.
- **Recording:** `MediaRecorder` on a canvas that combines the 3D view and the overlay.
- **Notes:** stored in the browser (`localStorage`) per model.

### `parts.json` and `lib/`

- `parts.json` holds the parts of the eight samples. Triangles are stored as 16-bit integers (1/50 LDU), base64-encoded.
- `lib/` is the official LDraw library packed by `tools/pack_library.py` into 216 gzip packets of about 1.4 MB raw each. `lib/index.json` maps every file name (`3001.dat`, `s/3001s01.dat`, `stud.dat`, `48/1-4cyli.dat`) to its packet. A typical model downloads a handful of packets.

## Units and axes

LDraw units (LDU): 1 LDU = 0.4 mm, a stud pitch is 20 LDU and a brick is 24 LDU high. LDraw's −Y is up. The scene flips this with a 180° rotation about X.

## Tests

`node tools/test_rules.js parts.json samples/*.mpd` plans each model and fails when:

- a minifigure leg does not come on from below its hips, or
- a part held by studs to an earlier part does not come in along the stud axis.
