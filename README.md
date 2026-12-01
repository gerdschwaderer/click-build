# Sequence Planner

**Open a building-brick model and the browser works out the order to assemble it, then plays the build step by step in 3D.**

Concept demo by [gerdschwaderer](https://github.com/gerdschwaderer).

**Try it:** https://gerdschwaderer.github.io/click-build/ (no login, no install, runs in any current desktop browser)

![Sequence Planner showing step 34 of 81 for the 75895 Porsche 911 Turbo](docs/screenshot.jpg)

## What it does

1. You open a model in the [LDraw](https://www.ldraw.org) format (`.ldr` or `.mpd`). You can pick one of the eight sample files or use any model from the [LDraw Official Model Repository](https://library.ldraw.org/omr).
2. The page finds every joint between the parts: studs in sockets, axles and pins in holes, tyres on rims, and minifigures.
3. It plans a build order in which every part goes on along a free, physically sensible path, and it checks for collisions as it goes.
4. It plays the sequence in 3D. Each step has an arrow for the insertion direction, a strip of upcoming parts, and a timeline that marks the special steps.

Everything runs on the visitor's own computer. There is no server, no account and no tracking.

## How the plan is made

The planner works backwards: it **takes the model apart virtually**, and the reverse of that order is the build order.

| Step | What happens |
|---|---|
| Read | The model file only lists parts with a position and rotation. The shapes come from the official LDraw parts library. |
| Find joints | The library marks where studs, sockets, axles and holes sit on each part, so every joint comes with its direction. Tyres on rims and minifigure joints are found by shape and name. |
| Disassemble | Repeatedly pick a part or sub-assembly that can leave along its joint direction. Its whole path is swept through a 3D grid of 0.4 mm cells and must not cross anything still in place. A part held by studs may only leave straight along the stud axis. |
| Fallbacks | If no straight path is free, the planner tries an L-shaped path, moving one neighbour aside first, or pressing a wheel on. Anything still blocked is shown as **not solved** instead of being hidden. |
| Reverse | The disassembly order, played backwards, is the build. Sub-models in the file are built aside first and then put on as one piece. |

In the plan, a step can be labelled as follows:

- **straight**: the part goes on in a straight line.
- **two-leg**: L-shaped path.
- **lift neighbour**: a neighbouring part has to be lifted aside first.
- **press fit**: for example, a wheel pressed onto its axle.
- **two knob axes**: the part is held by studs pointing in two different directions.
- **reorder**: the order of a sub-model was changed so the build works.
- **not solved**: the part needs tilting or flexing, which the planner does not do.

## Using the page

- **Open model…**, or drag a file onto the 3D view. Parts that are not among the sample shapes are downloaded from the packed library on first use.
- **Mouse:** left-drag rotates, the wheel zooms toward the pointer, right-drag moves the view. Double-click a part to centre on it.
- **Zoom all** (or the F key) shows the whole model again. Click the tripod at the top right for front, top, side or 3D views.
- **Play, step and scrub** with the controls under the parts strip. You can also use Space, ← → and Home.
- **Add note** pins a comment to a part at the current step. Notes show during playback and in recordings.
- **Record** saves the 3D view as a video.
- **Save plan / Load plan** stores a finished plan as a small file, so a long planning run doesn't have to be repeated.

## Limits

- Up to 1,000 parts. Planning time grows faster than the part count. A few hundred parts take well under a minute; very large models can take many minutes.
- Only studs, axles and pins, tyres and minifigures are understood. Clips, hinges, ball joints and most Technic connections are not, so such parts show as loose groups or are flagged.
- Moves are straight, L-shaped or "move one neighbour aside". Tilted or flexed moves, such as a minifigure seated in a car, are flagged **not solved**.
- Stickers have nothing to snap into. They show as loose groups and go on after the part they sit on.

## Repository structure

| Path | What it is |
|---|---|
| `index.html` | The page: 3D view (three.js), controls, step list, parts strip, notes, recording |
| `core.js` | The engine: LDraw reader, joint finder and assembly planner (plain JavaScript, no dependencies) |
| `worker.js` | Runs the engine in a background thread, so the page stays responsive while planning |
| `parts.json` | Shapes of the parts used by the samples, so they open instantly |
| `lib/` | The complete official LDraw parts library (about 29,000 files) packed into 216 compressed chunks, loaded on demand |
| `samples/` | Eight sample models from the LDraw Official Model Repository |
| `tools/pack_library.py` | Builds `lib/` from an LDraw library download |
| `tools/test_rules.js` | Plans the samples and checks the rules (legs go on from below, stud-held parts move along the stud axis) |
| `docs/ARCHITECTURE.md` | How the code is organised and how the data flows, for developers |

To run it locally, serve the folder with any static web server, for example `python -m http.server` in this folder, then open http://localhost:8000. Opening `index.html` straight from disk does not work, because browsers block the background worker for files opened that way.

To run the checks: `node tools/test_rules.js parts.json samples/*.mpd`

## Copyright

© 2026 gerdschwaderer. All rights reserved. The code in this repository (`index.html`, `core.js`, `worker.js`, `tools/`, `docs/`) may be viewed, but not copied, modified or reused without written permission. The third-party material below keeps its own licences.

## Credits and licences

- **LDraw parts library:** © LDraw.org contributors, redistributed under [CCAL 2.0](lib/LDRAW_CAlicense.txt). LDraw is a trademark of the Estate of James Jessiman.
- **Sample models** from the LDraw Official Model Repository, CCAL 2.0:
  - 75895 Porsche 911 Turbo by Adrien Pennamen (driver placement added)
  - 75870 Chevrolet Corvette Z06 by Magnus Forsberg (one car, without driver and camera, body sub-model inlined)
  - 21013 Big Ben by Greg Teft
  - 21011 Brandenburg Gate by Orion Pobursky
  - 40425 Nutcracker by Vincent Messenet
  - 40367 Lady Liberty by Vincent Messenet
  - 21002 Empire State Building by Orion Pobursky
  - 40380 Sheep by Vincent Messenet
- **three.js** (MIT) is loaded from jsDelivr.
- Set names and numbers only identify the models. This project is not affiliated with or endorsed by the LEGO Group or the owners of the brands shown.

## Deployment

The live site is built by `.github/workflows/pages.yml`: `tools/build.js` obfuscates `core.js`, `worker.js` and the inline scripts in `index.html` and publishes only the runtime files (no `tools/`, `docs/` or README). Pages source must be set to "GitHub Actions".
