# Sequence Planner

Assembly sequence planner for LDraw models, running entirely in the browser. Concept demo by [gerdschwaderer](https://github.com/gerdschwaderer).

Live: https://gerdschwaderer.github.io/click-build/ (GitHub Pages, branch `main`, root folder)

Drop an `.ldr` / `.mpd` file (or pick a built-in model). The page finds the joints from the part
geometry (studs in any direction, axles and pins in holes, tyres on rims, seated figures), plans the
build by taking the model apart along collision-free paths (1 LDU = 0.4 mm grid), and plays the
sequence in 3D. Pause to pin notes to parts; Record saves the viewport as a video; Save plan keeps a
finished plan as a file so it can be reloaded without planning again.

Free models: [LDraw Official Model Repository](https://library.ldraw.org/omr).

Nothing runs on a server: the planner is plain JavaScript in a Web Worker on the visitor's computer.
Part shapes the page does not carry are loaded on demand from `lib/`, a packed copy of the official
LDraw parts library.

## Limits
- Up to 1,000 parts. Planning time grows faster than the part count (a few hundred parts: under a minute).
- Only studs, axles/pins and tyres are understood. Clips, hinges, ball joints and most Technic
  connections are not, so such parts show as loose or are flagged "not solved".
- Paths are straight, L-shaped or "move one neighbour aside"; tilted or flexed moves are flagged.

## Credits and licences
- LDraw parts library: © LDraw.org contributors, redistributed under CCAL 2.0 (`lib/LDRAW_CAlicense.txt`).
  LDraw is a trademark of the Estate of James Jessiman. Not affiliated with or endorsed by the LEGO Group.
- Built-in models from the LDraw Official Model Repository (CCAL 2.0): 75895 Porsche 911 Turbo by
  Adrien Pennamen (driver placement added), 75870 Chevrolet Corvette Z06 by Magnus Forsberg (one car,
  without driver and camera), 21013 Big Ben by Greg Teft, 21011 Brandenburg Gate by Orion Pobursky,
  40425 Nutcracker, 40367 Lady Liberty and 40380 Sheep by Vincent Messenet, 21002 Empire State Building
  by Orion Pobursky. Set names and numbers only identify the models; not affiliated with the LEGO Group
  or the brand owners.
- three.js (MIT) is loaded from jsDelivr.
