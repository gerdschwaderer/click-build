// Rule checks on a planned model: joint directions must match how the parts really go on.
// usage: node tools/test_rules.js parts.json samples/*.mpd   (parts bundle as .json or .json.gz)
// Fails (exit 1) when
//  * a minifig leg does not come on from below its hips (it snaps onto the hip pin, it cannot slide along it),
//  * a part held by studs to a part placed before it does not come in along the stud axis.
const fs = require("fs"), zlib = require("zlib"), path = require("path");
const CB = require("../core.js");
const [bundleF, ...models] = process.argv.slice(2);
const lib = CB.loadLibrary(JSON.parse((b => (b[0] === 0x1f ? zlib.gunzipSync(b) : b).toString("utf8"))(fs.readFileSync(bundleF))));
let bad = 0;
const near = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 0.05;
for (const f of models) {
  const m = CB.readModel([{ name: path.basename(f), text: fs.readFileSync(f, "utf8") }], lib);
  const C = CB.findConnections(m.parts, lib);
  const r = CB.plan(m.parts, C, { lib });
  const dirOf = new Map(), order = new Map();
  let n = 0;
  for (const st of r.steps) {
    for (const b of st.build) { dirOf.set(b.part, b.dir); order.set(b.part, n++); }
    if (!st.build.length) for (const p of st.parts) { dirOf.set(p, st.dir); order.set(p, n++); }
  }
  const P = m.parts, title = (k) => (P[k].title || "").toLowerCase();
  // legs: from below the hips
  const hips = P.map((p, k) => k).filter((k) => /minifig hips/.test(title(k)));
  for (const k of P.keys()) {
    if (!/minifig leg/.test(title(k))) continue;
    const h = hips.reduce((a, b) => (a === null || CB.vec.norm(CB.vec.sub(P[b].pos, P[k].pos)) < CB.vec.norm(CB.vec.sub(P[a].pos, P[k].pos)) ? b : a), null);
    const want = CB.vec.mulMV(P[h].rot, [0, 1, 0]);
    const got = dirOf.get(k);
    // the leg goes on after its hips and comes from below, or the hips go on the leg from above
    const ok = order.get(k) > order.get(h) ? near(got, want) : near(dirOf.get(h), want.map((x) => -x));
    if (!ok) { bad++; console.log("FAIL", f, "leg", k, P[k].name, "dir", got, "want from below", want.map((x) => +x.toFixed(3))); }
  }
  // stud-held parts: along the stud axis of a joint to an earlier part
  for (const c of C) {
    if (c.kind !== "stud") continue;
    const [a, b] = [c.a, c.b];
    const later = order.get(a) > order.get(b) ? a : b;
    if (r.steps.some((s) => s.parts.includes(a) && s.parts.includes(b))) {
      if (!dirOf.has(later)) continue;
    }
    const d = dirOf.get(later);
    if (!d) continue;
    const stp = r.steps.find((s) => s.parts.includes(later)), entry = stp.build.find((b) => b.part === later) || stp;
    if (!entry.clean) continue;     // flagged "not solved": shown openly, not a rule break
    const want = later === b ? c.axis : c.axis.map((x) => -x);
    const sameUnit = r.steps.find((s) => s.parts.includes(later));
    if (sameUnit && sameUnit.build.length && !sameUnit.parts.includes(later === b ? a : b)) continue;  // unit goes on as a whole
    const dd = d.reduce((s, x, i) => s + x * want[i], 0);
    if (dd < 0.7) { bad++; console.log("FAIL", f, "stud joint", P[later].name, "dir", d, "stud axis", want); }
  }
  // nothing floats: every step after the first touches something already placed (loose groups in the file excepted)
  const groupOf = new Map();
  CB.components(P.length, C).forEach((g, gi) => g.forEach((k) => groupOf.set(k, gi)));
  const nbrs = P.map(() => new Set());
  for (const c of C) { nbrs[c.a].add(c.b); nbrs[c.b].add(c.a); }
  const placed = new Set(), seenGroup = new Set();
  let floating = 0;
  r.steps.forEach((st, i) => {
    const g = groupOf.get(st.parts[0]);
    const touches = st.parts.some((p) => [...nbrs[p]].some((q) => placed.has(q)));
    if (seenGroup.has(g) && !touches) { floating++; bad++; console.log("FAIL", f, "step", i + 1, st.label, "is placed without touching anything already built"); }
    seenGroup.add(g);
    st.parts.forEach((p) => placed.add(p));
  });
  fs.writeFileSync("/tmp/claude-0/rule_" + path.basename(f) + ".json", JSON.stringify(r));
  console.log(path.basename(f), r.steps.length, "steps", JSON.stringify(r.summary), "unsolved:", r.unclean.map((u) => u.unit + " (" + u.reason + ")").join("; ") || "none");
}
console.log(bad ? bad + " rule failures" : "all rule checks passed");
process.exit(bad ? 1 : 0);
