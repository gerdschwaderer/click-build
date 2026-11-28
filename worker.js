/* Sequence Planner worker: reads the dropped model, finds its connections and plans the build. */
importScripts("core.js");
let lib = null;
const loader = CB.makeLoader("lib/");     // packed official LDraw library, when it is published next to the page

function isFlat(t) {      // thinner than 1 LDU in some axis: a sticker
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (let i = 0; i < t.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], t[i + a]); hi[a] = Math.max(hi[a], t[i + a]); }
  return t.length > 0 && Math.min(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) < 1;
}
async function library() {
  if (!lib) lib = CB.loadLibrary(await (await fetch("parts.json")).json());
  return lib;
}

onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type !== "plan") return;
  const say = (f, text) => postMessage({ type: "progress", f, text });
  try {
    say(0, "Loading part library");
    const L = await library();
    let m = CB.readModel(msg.files, L, { root: msg.root });
    if (m.missing.length) {
      // parts outside the bundled set: fetch them (and their sub-parts) from the packed library
      say(0, "Loading " + m.missing.length + " more part shapes");
      const embedded = CB.embeddedParts(msg.files);
      loader.setLocal(embedded);
      const ok = await loader.ensure(m.missing.map((x) => x[0]), (n) => say(0, "Loading part shapes (" + n + " packets)"));
      if (ok) {
        const added = {};
        for (const [name] of m.missing) {
          const e = loader.build(name);
          if (e && embedded.has(e.name) && !e.prims.length && isFlat(e.tris)) e.title = "Sticker " + e.title;
          if (e) { L.parts.set(e.name, e); added[e.name] = { title: e.title, tris: e.tris, cols: e.cols, edges: e.edges, prims: e.prims }; }
        }
        postMessage({ type: "parts", parts: added });
        const subs = [...loader.substituted].filter(([k]) => added[k]);
        if (subs.length) postMessage({ type: "warn", text: "Not in the part library, shown as the base part: " + subs.map(([k, v]) => k + " as " + v).join(", ") });
        m = CB.readModel(msg.files, L, { root: msg.root });
      }
    }
    if (!m.parts.length) {
      postMessage({ type: "error", text: "None of the parts in this file could be found in the part library.", missing: m.missing });
      return;
    }
    postMessage({ type: "model", model: m });
    if (m.parts.length > CB.MAX_PARTS) {
      postMessage({ type: "error", text: "This model has " + m.parts.length.toLocaleString("en") + " parts. The planner in this demo is limited to " +
        CB.MAX_PARTS.toLocaleString("en") + " parts, so it shows the model but does not plan it. Try a sub-model from the list on the right, if the file has any." });
      return;
    }
    if (msg.saved) {   // a plan saved earlier: show it without planning again
      postMessage(Object.assign({}, msg.saved.connections, { type: "connections" }));
      postMessage({ type: "plan", plan: msg.saved.plan, ms: msg.saved.ms });
      return;
    }
    if (m.parts.length > 400) postMessage({ type: "warn", text: "Large model (" + m.parts.length + " parts): planning may take several minutes." });
    say(0.02, "Finding connections");
    const t0 = Date.now();
    let C = CB.findConnections(m.parts, L, (f) => say(0.02 + 0.08 * f, "Finding connections"));
    if (msg.joints && msg.joints.length) C = C.concat(CB.extraConnections(msg.joints, m.parts));
    const kinds = {};
    for (const c of C) kinds[c.kind] = (kinds[c.kind] || 0) + 1;
    const groups = CB.components(m.parts.length, C);
    postMessage({ type: "connections", kinds, count: C.length, groups: groups.map((g) => g.length), connections: C });
    let sweeps = "";
    const plan = CB.plan(m.parts, C, {
      lib: L,
      progress: (f, text) => {
        if (text && /paths checked/.test(text)) sweeps = text;
        say(f === null ? null : 0.1 + 0.9 * f, text || null);
      },
    });
    postMessage({ type: "plan", plan, ms: Date.now() - t0 });
  } catch (e) {
    postMessage({ type: "error", text: String((e && e.message) || e) });
  }
};
