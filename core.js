/* Sequence Planner core: LDraw model reader, connection finder and assembly planner.
 *
 * JavaScript port of legocrash/ldparts.py (find_connections) and scripts/assembly_order.py
 * (disassembly planning with a 1 LDU swept-path check). Runs in a Web Worker in the app and
 * under node for tests. Units are LDraw units (1 LDU = 0.4 mm, -Y up).
 *
 * Ported: studs (any direction), seated minifig, minifig joints, axles/pins in holes, tyres on rims,
 * sub-models as sub-assemblies, stud-axis rule, 26 straight directions, two-leg paths, regroup,
 * lift neighbour, press fit, pre-assembly of hanging parts. Not ported: hook and wiggle paths,
 * --auto-units (flat models). Hand-added joints (clips, handles) can be passed as `extraJoints`.
 */
(function (root) {
  "use strict";
  const CB = {};

  // ------------------------------------------------------------------ small vector helpers
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = (a) => Math.hypot(a[0], a[1], a[2]);
  const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = (a) => { const n = norm(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
  // 3x3 matrices as row-major arrays of 9
  const mulMV = (M, v) => [M[0] * v[0] + M[1] * v[1] + M[2] * v[2], M[3] * v[0] + M[4] * v[1] + M[5] * v[2], M[6] * v[0] + M[7] * v[1] + M[8] * v[2]];
  const mulMtV = (M, v) => [M[0] * v[0] + M[3] * v[1] + M[6] * v[2], M[1] * v[0] + M[4] * v[1] + M[7] * v[2], M[2] * v[0] + M[5] * v[1] + M[8] * v[2]];
  const mulMM = (A, B) => {
    const C = new Array(9);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    return C;
  };
  const r3 = (x) => Math.round(x * 1000) / 1000 + 0;
  const dkey = (v) => v.map((x) => (Math.round(x * 1000) / 1000 + 0).toFixed(3)).join(",");
  CB.vec = { dot, norm, scale, add, sub, cross, unit, mulMV, mulMtV, mulMM };

  // ------------------------------------------------------------------ part library (bundle)
  function b64bytes(s) {
    if (typeof atob === "function") {
      const bin = atob(s), out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(s, "base64"));
  }
  function i16(s) { const b = b64bytes(s); return new Int16Array(b.buffer, b.byteOffset, b.byteLength >> 1); }

  const MALE_STUD = /^stud(2a?|6a?|10|15|17a?)?\.dat$/;
  const AXLE_HOLE = /^(axlehole|axlhol\d*|axl\dhol\d*)\.dat$/;
  const ROUND_HOLE = /^(peghole|beamhole|connhole|npeghol\d*)\.dat$/;
  const SHAFT = /^(axle|connect\d*|confric\d*)\.dat$/;

  CB.loadLibrary = function (bundle) {
    const parts = new Map();
    for (const [name, e] of Object.entries(bundle.parts)) {
      const q = i16(e.tris), tris = new Float32Array(q.length);
      for (let i = 0; i < q.length; i++) tris[i] = q[i] / 50;
      let edges = null;
      if (e.edges) { const qe = i16(e.edges); edges = new Float32Array(qe.length); for (let i = 0; i < qe.length; i++) edges[i] = qe[i] / 50; }
      parts.set(name, { name, title: e.title || "", tris, cols: e.cols ? i16(e.cols) : null, edges, prims: e.prims });
    }
    return { parts, colours: bundle.colours || {} };
  };

  /* ---------------------------------------------------------------- on-demand part library
   * Parts that are not in the bundle come from the packed official LDraw library (tools/pack_library.py):
   * <base>/index.json maps each file name to a packet; packets are gzip JSON {name: text}.
   * Geometry is flattened here exactly like the Python bundle builder does. */
  CB.makeLoader = function (base, fetchFn) {
    const get = fetchFn || ((u) => fetch(u));
    const texts = new Map(), packets = new Map(), local = new Map(), substituted = new Map();
    let index = null;
    async function gunzip(buf) {
      let u8 = new Uint8Array(buf);
      if (u8[0] === 0x48 && u8[1] === 0x34 && u8[2] === 0x73) {     // "H4s": base64 text of a gzip file (hosts that serve no binary types)
        const bin = atob(new TextDecoder().decode(u8).trim());
        u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      }
      if (!(u8[0] === 0x1f && u8[1] === 0x8b)) return new TextDecoder().decode(u8);     // server already unpacked it
      if (typeof DecompressionStream === "function") {
        const ds = new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream("gzip")));
        return await ds.text();
      }
      return require("zlib").gunzipSync(Buffer.from(u8)).toString("utf8");
    }
    async function loadIndex() {
      if (index !== null) return index;
      try { const r = await get(base + "index.json"); index = r.ok ? await r.json() : false; } catch (e) { index = false; }
      return index;
    }
    function resolve(n) {               // parts embedded in the model file first, then the LDraw library: parts/, p/, parts/s/, p/48/
      n = key(n);
      if (local.has(n)) return n;
      if (!index) return null;
      for (const c of [n, "s/" + n, "48/" + n]) if (c in index.map) return c;
      // a lettered mould variant the library does not hold (3023b.dat): use the base part (3023.dat)
      const m = /^(\d+)[a-z]\.dat$/.exec(n);
      if (m && (m[1] + ".dat") in index.map) { substituted.set(n, m[1] + ".dat"); return m[1] + ".dat"; }
      return null;
    }
    function packet(id) {
      if (!packets.has(id)) packets.set(id, get(base + "p" + String(id).padStart(3, "0") + (index.ext || ".json.gz"))
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error("packet " + id + ": HTTP " + r.status))))
        .then(gunzip).then((t) => { for (const [k, v] of Object.entries(JSON.parse(t))) texts.set(k, v); }));
      return packets.get(id);
    }
    /** Fetch the files for these part names and everything they reference. progress(loadedPackets) optional. */
    async function ensure(names, progress) {
      if (!(await loadIndex())) return false;
      let todo = [...new Set(names.map(resolve).filter(Boolean))];
      const seen = new Set();
      while (todo.length) {
        const ids = [...new Set(todo.filter((n) => !texts.has(n) && !local.has(n)).map((n) => index.map[n]))];
        await Promise.all(ids.map(packet));
        if (progress) progress(packets.size);
        const next = [];
        for (const n of todo) {
          if (seen.has(n)) continue;
          seen.add(n);
          const t = local.get(n) || texts.get(n) || "";
          for (const line of t.split("\n")) {
            if (line[0] !== "1") continue;
            const p = line.split(" ");
            if (p.length >= 15) { const r = resolve(p.slice(14).join(" ")); if (r && !seen.has(r)) next.push(r); }
          }
        }
        todo = [...new Set(next)];
      }
      return true;
    }
    const text = (n) => { const r = resolve(n); return r ? (local.has(r) ? local.get(r) : texts.get(r)) : undefined; };
    /** Parts defined inside the model file (CB.embeddedParts); they shadow library files of the same name. */
    function setLocal(map) { local.clear(); for (const [k, v] of map) local.set(key(k), v); }
    /** Library entry for a part (same shape as CB.loadLibrary's): flattened triangles, colours, edges, primitives. */
    function build(name) {
      const tris = [], cols = [], edges = [], prims = [];
      let ok = true;
      const flat = (n, M, T, col, depth, inPrim) => {
        const t = text(n);
        if (t === undefined) { if (depth === 0) ok = false; return; }
        for (const line of t.split("\n")) {
          const p = line.split(" ");
          const ty = p[0];
          if (ty !== "1" && ty !== "2" && ty !== "3" && ty !== "4") continue;
          let c = parseInt(p[1], 10);
          if (!(c >= 0)) c = 16;
          c = c === 16 ? col : c;
          const v = p.slice(2).map(Number);
          const X = (i) => [M[0] * v[i] + M[1] * v[i + 1] + M[2] * v[i + 2] + T[0], M[3] * v[i] + M[4] * v[i + 1] + M[5] * v[i + 2] + T[1], M[6] * v[i] + M[7] * v[i + 1] + M[8] * v[i + 2] + T[2]];
          if (ty === "1" && p.length >= 15) {
            const sub = p.slice(14).join(" "), A = v.slice(3, 12);
            const T2 = X(0), M2 = mulMM(M, A);
            const baseName = key(sub).split("/").pop();
            const isPrim = MALE_STUD.test(baseName) || AXLE_HOLE.test(baseName) || ROUND_HOLE.test(baseName) || SHAFT.test(baseName) || /^stud\d*[a-z]?\.dat$/.test(baseName);
            if (isPrim && !inPrim) prims.push([baseName, T2[0], T2[1], T2[2], M2[1], M2[4], M2[7]]);
            if (depth < 40) flat(sub, M2, T2, c, depth + 1, inPrim || isPrim);
          } else if (ty === "3") { tris.push(...X(0), ...X(3), ...X(6)); cols.push(c); }
          else if (ty === "4") { const a = X(0), b = X(3), cc = X(6), d = X(9); tris.push(...a, ...b, ...cc, ...a, ...cc, ...d); cols.push(c, c); }
          else if (ty === "2") edges.push(...X(0), ...X(3));
        }
      };
      flat(name, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0], 16, 0, false);
      if (!ok) return null;
      // prims below a connection primitive are not listed (as in ldparts.Library._walk)
      const first = (text(name) || "").split("\n")[0] || "";
      const all16 = cols.every((c) => c === 16);
      return { name: key(name), title: first.replace(/^0\s*/, "").trim(), tris: Float32Array.from(tris), cols: all16 ? null : Int16Array.from(cols),
        edges: edges.length ? Float32Array.from(edges) : null, prims };
    }
    return { ensure, build, setLocal, has: (n) => !!resolve(n), loadIndex, substituted };
  };

  // derived, cached per part file
  function info(lib, name) {
    const p = lib.parts.get(name);
    if (p._info) return p._info;
    const t = p.tris, lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let i = 0; i < t.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], t[i + a]); hi[a] = Math.max(hi[a], t[i + a]); }
    const title = p.title.toLowerCase();
    const prims = p.prims.map((x) => ({ base: x[0], pos: [x[1], x[2], x[3]], y: [x[4], x[5], x[6]] }));
    p._info = {
      lo, hi, title, prims,
      studs: prims.filter((x) => MALE_STUD.test(x.base)),
      isShaft: prims.some((x) => SHAFT.test(x.base)),
      isMinifig: title.replace(/^[~_ ]+/, "").startsWith("minifig"),
      isTyre: title.includes("tyre"),
      isRim: title.includes("rim"),
    };
    return p._info;
  }

  // points spread over the part surface (part frame), about 1 LDU apart (ldparts.Library.samples)
  function localSamples(lib, name) {
    const p = lib.parts.get(name);
    if (p._samples) return p._samples;
    const t = p.tris, seen = new Set(), out = [];
    for (let i = 0; i < t.length; i += 9) {
      const e = Math.max(Math.hypot(t[i] - t[i + 3], t[i + 1] - t[i + 4], t[i + 2] - t[i + 5]),
        Math.hypot(t[i + 3] - t[i + 6], t[i + 4] - t[i + 7], t[i + 5] - t[i + 8]),
        Math.hypot(t[i + 6] - t[i], t[i + 7] - t[i + 1], t[i + 8] - t[i + 2]));
      const k = Math.min(60, Math.max(1, Math.ceil(e)));
      for (let u = 0; u <= k; u++) for (let v = 0; u + v <= k; v++) {
        const a = u / k, b = v / k, c = 1 - a - b;
        const x = Math.round((c * t[i] + a * t[i + 3] + b * t[i + 6]) * 100) / 100;
        const y = Math.round((c * t[i + 1] + a * t[i + 4] + b * t[i + 7]) * 100) / 100;
        const z = Math.round((c * t[i + 2] + a * t[i + 5] + b * t[i + 8]) * 100) / 100;
        const key = x + "," + y + "," + z;
        if (!seen.has(key)) { seen.add(key); out.push(x, y, z); }
      }
    }
    p._samples = new Float32Array(out);
    return p._samples;
  }

  // ------------------------------------------------------------------ model reader
  function lineRefs(lines) {
    const out = [];
    for (const line of lines) {
      const p = line.trim().split(/\s+/);
      if (p[0] === "1" && p.length >= 15) {
        const n = p.slice(2, 14).map(Number);
        out.push({ col: parseInt(p[1], 10), pos: n.slice(0, 3), rot: n.slice(3, 12), name: p.slice(14).join(" ") });
      }
    }
    return out;
  }
  const key = (s) => s.toLowerCase().replace(/\\/g, "/").trim();

  /** files: [{name, text}]. Returns {parts, missing, root, submodels, dropped}.
   *  The main file is the one with the most part lines; the others are placed in the same frame (e.g. a driver).
   *  root: sub-model to use; by default the largest sub-model holding >= 80% of the parts (skips wrapper files). */
  /** Parts defined inside the dropped files (MPD sections named *.dat or marked as LDraw parts, e.g. stickered parts),
   *  as Map key -> text with normalised whitespace. */
  CB.embeddedParts = function (files) {
    const out = new Map();
    for (const f of files) {
      let cur = null, buf = null;
      const flush = () => { if (cur && (/\.dat$/i.test(cur) || /^0\s+!LDRAW_ORG\s+\S*(Part|Subpart|Primitive|Shortcut)/im.test(buf.join("\n")))) out.set(key(cur), buf.join("\n")); };
      for (const l of f.text.split(/\r?\n/)) {
        if (l.startsWith("0 FILE ")) { flush(); cur = l.slice(7).trim(); buf = []; }
        else if (l.startsWith("0 NOFILE")) { flush(); cur = null; }
        else if (cur !== null) buf.push(l.trim().split(/\s+/).join(" "));
      }
      flush();
    }
    return out;
  };

  CB.readModel = function (files, lib, opts = {}) {
    const secs = new Map(), order = [], extras = [], display = new Map();
    const embedded = new Set(CB.embeddedParts(files).keys());
    const per = files.map((f) => {
      const lines = f.text.split(/\r?\n/), local = [];
      let cur = null;
      for (const l of lines) {
        if (l.startsWith("0 FILE ")) {
          cur = key(l.slice(7));
          if (embedded.has(cur)) { cur = null; continue; }     // a part defined inside the file: resolved like a library part
          secs.set(cur, []); local.push(cur); display.set(cur, l.slice(7).trim());
        }
        else if (l.startsWith("0 NOFILE")) cur = null;
        else if (cur !== null) secs.get(cur).push(l);
      }
      if (!local.length) { const k = key(f.name); secs.set(k, lines); local.push(k); display.set(k, f.name); }
      return { f, local, count: lines.filter((l) => /^\s*1\s/.test(l)).length };
    });
    per.sort((a, b) => b.count - a.count);
    for (const x of per) order.push(...x.local);
    const mainSecs = per[0].local;
    const counts = new Map();
    const count = (s, depth = 0) => {
      if (counts.has(s)) return counts.get(s);
      let n = 0;
      if (depth < 30) for (const r of lineRefs(secs.get(s))) n += secs.has(key(r.name)) ? count(key(r.name), depth + 1) : 1;
      counts.set(s, n);
      return n;
    };
    let root = opts.root ? key(opts.root) : mainSecs[0];
    if (!opts.root) {
      for (;;) {
        const total = count(root);
        let best = null;
        for (const r of lineRefs(secs.get(root))) {
          const k = key(r.name);
          if (secs.has(k) && count(k) >= 0.97 * total && (!best || count(k) > count(best))) best = k;
        }
        if (!best) break;
        root = best;
      }
    }
    const parts = [], missing = new Map();
    const walk = (s, M, T, col, path, depth) => {
      for (const r of lineRefs(secs.get(s))) {
        const c = r.col === 16 ? col : r.col, k = key(r.name);
        const M2 = mulMM(M, r.rot), T2 = add(T, mulMV(M, r.pos));
        if (secs.has(k)) { if (depth < 30) walk(k, M2, T2, c, path.concat([r.name]), depth + 1); }
        else if (lib.parts.has(k)) parts.push({ name: k, color: c, pos: T2, rot: M2, group: path.join("/") });
        else missing.set(k, (missing.get(k) || 0) + 1);
      }
    };
    walk(root, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0], 16, [], 0);
    // further files whose sections the main model does not use: placed in the same frame
    const used = new Set();
    const mark = (s) => { if (used.has(s)) return; used.add(s); for (const r of lineRefs(secs.get(s))) if (secs.has(key(r.name))) mark(key(r.name)); };
    mark(mainSecs[0]);
    for (const x of per.slice(1)) {
      const s = x.local[0];
      if (used.has(s)) continue;
      walk(s, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0], 16, [x.f.name], 0);
      extras.push(x.f.name);
    }
    // exact duplicates (same part, same place) are dropped
    const seen = new Set(), unique = [], dropped = [];
    for (const p of parts) {
      const k = p.name + "|" + p.pos.map((v) => v.toFixed(1)).join(",") + "|" + p.rot.map((v) => v.toFixed(3)).join(",");
      if (seen.has(k)) { dropped.push(p); continue; }
      seen.add(k);
      unique.push(p);
    }
    for (const p of unique) p.title = lib.parts.get(p.name).title;
    const submodels = order.filter((s) => count(s) > 0).map((s) => ({ name: s, title: display.get(s) || s, parts: count(s) }));
    return { parts: unique, missing: [...missing.entries()], root, rootTitle: display.get(root) || root, submodels, dropped: dropped.length, extras };
  };

  // ------------------------------------------------------------------ connections
  function worldVerts(lib, p) {
    const t = lib.parts.get(p.name).tris, out = new Float32Array(t.length), M = p.rot, T = p.pos;
    for (let i = 0; i < t.length; i += 3) {
      const x = t[i], y = t[i + 1], z = t[i + 2];
      out[i] = M[0] * x + M[1] * y + M[2] * z + T[0];
      out[i + 1] = M[3] * x + M[4] * y + M[5] * z + T[1];
      out[i + 2] = M[6] * x + M[7] * y + M[8] * z + T[2];
    }
    return out;
  }
  CB.worldVerts = worldVerts;

  // does part q hold a stud whose base is at p, pointing along d? (ldparts._receives)
  function receives(q, samples, p, d) {
    const ql = mulMtV(q.rot, sub(p, q.pos)), dl = mulMtV(q.rot, d);
    if (dl[1] > -0.95) return false;
    let grip = 0, oct = 0;
    for (let i = 0; i < samples.length; i += 3) {
      const ry = samples[i + 1] - ql[1];
      if (ry <= -3.5 || ry >= 0.5) continue;
      const rx = samples[i] - ql[0], rz = samples[i + 2] - ql[2], r = Math.hypot(rx, rz);
      if (ry < -0.5 && r < 4.5) return false;
      if (r > 4.5 && r < 9.6) {
        grip++;
        oct |= 1 << (((Math.floor((Math.atan2(rz, rx) + Math.PI) / (Math.PI / 4)) % 8) + 8) % 8);
      }
    }
    let bits = 0;
    for (let b = 0; b < 8; b++) if (oct & (1 << b)) bits++;
    return grip >= 3 && bits >= 3;
  }

  function longAxis(inf, p) {           // shaft: longest bounding-box side
    const s = [0, 1, 2].map((a) => inf.hi[a] - inf.lo[a]);
    const k = s.indexOf(Math.max(...s)), e = [0, 0, 0];
    e[k] = 1;
    const c = [0, 1, 2].map((a) => (inf.lo[a] + inf.hi[a]) / 2);
    return { ax: mulMV(p.rot, e), c: add(mulMV(p.rot, c), p.pos), half: s[k] / 2 };
  }
  function roundAxis(inf, p) {          // wheel/tyre/bush: the side that differs from the other two
    const s = [0, 1, 2].map((a) => inf.hi[a] - inf.lo[a]);
    const med = [...s].sort((a, b) => a - b)[1];
    const dev = s.map((v) => Math.abs(v - med));
    const k = dev.indexOf(Math.max(...dev)), e = [0, 0, 0];
    e[k] = 1;
    const c = [0, 1, 2].map((a) => (inf.lo[a] + inf.hi[a]) / 2);
    return { ax: mulMV(p.rot, e), c: add(mulMV(p.rot, c), p.pos) };
  }

  CB.findConnections = function (parts, lib, progress) {
    const n = parts.length;
    const inf = parts.map((p) => info(lib, p.name));
    const verts = parts.map((p) => worldVerts(lib, p));
    const lo = [], hi = [];
    for (const v of verts) {
      const l = [1e9, 1e9, 1e9], h = [-1e9, -1e9, -1e9];
      for (let i = 0; i < v.length; i += 3) for (let a = 0; a < 3; a++) { l[a] = Math.min(l[a], v[i + a]); h[a] = Math.max(h[a], v[i + a]); }
      lo.push(l.map((x) => x - 1));
      hi.push(h.map((x) => x + 1));
    }
    const conns = new Map();
    const get = (a, b, kind, axis) => {
      const k = a + "|" + b + "|" + kind;
      if (!conns.has(k)) conns.set(k, { a, b, kind, n: 0, points: [], axis: axis.map(r3) });
      return conns.get(k);
    };
    // studs
    for (let i = 0; i < n; i++) {
      if (progress && i % 10 === 0) progress(i / n);
      const p = parts[i];
      for (const s of inf[i].studs) {
        const base = add(mulMV(p.rot, s.pos), p.pos), d = unit(scale(mulMV(p.rot, s.y), -1));
        const tip = add(base, scale(d, 2));
        for (let j = 0; j < n; j++) {
          if (j === i || inf[j].isTyre) continue;
          if (!(tip[0] >= lo[j][0] && tip[0] <= hi[j][0] && tip[1] >= lo[j][1] && tip[1] <= hi[j][1] && tip[2] >= lo[j][2] && tip[2] <= hi[j][2])) continue;
          if (inf[j].isMinifig) {
            if (inf[i].isMinifig) continue;
            // seated figure: studs pressed into the back of the legs / hips
            if ([0, 1, 2].every((a) => tip[a] > lo[j][a] + 1.999 && tip[a] < hi[j][a] - 1.999)) {
              const c = get(i, j, "seat", d);
              c.n++;
              c.points.push(base.map(r3));
            }
            continue;
          }
          const smp = localSamples(lib, parts[j].name);
          if ([0, 1, -1].some((k) => receives(parts[j], smp, add(base, scale(d, k)), d))) {
            const c = get(i, j, "stud", d);
            c.n++;
            c.points.push(base.map(r3));
          }
        }
      }
    }
    // a minifigure is one rigid body (for the crash solver; assembly replaces it with real joints)
    const figs = [];
    for (let i = 0; i < n; i++) if (inf[i].isMinifig) figs.push(i);
    for (let k = 0; k + 1 < figs.length; k++) {
      const i = figs[k], j = figs[k + 1];
      if (norm(sub(parts[i].pos, parts[j].pos)) < 120) {
        const c = get(i, j, "rigid", [0, 0, 0]);
        c.n = 1;
        c.points = [parts[j].pos.map(r3)];
      }
    }
    // axles and pins through holes, bushes, hubs
    for (let i = 0; i < n; i++) {
      if (!inf[i].isShaft) continue;
      const { ax, c: c0, half } = longAxis(inf[i], parts[i]);
      const perp = unit(cross(ax, Math.abs(ax[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), perp2 = cross(ax, perp);
      for (let j = 0; j < n; j++) {
        if (j === i || inf[j].isTyre || inf[j].isShaft) continue;
        if ([0, 1, 2].some((a) => c0[a] + half + 12 < lo[j][a] || c0[a] - half - 12 > hi[j][a])) continue;
        const v = verts[j];
        let blocked = false, ring = 0, quad = 0, tsum = 0;
        for (let q = 0; q < v.length; q += 3) {
          const rel = [v[q] - c0[0], v[q + 1] - c0[1], v[q + 2] - c0[2]];
          const t = dot(rel, ax);
          if (Math.abs(t) >= half - 0.5) continue;
          const r = norm(sub(rel, scale(ax, t)));
          if (r < 1.0) { blocked = true; break; }
          if (r > 1.5 && r < 9.6) {
            ring++;
            tsum += t;
            quad |= 1 << (((Math.floor((Math.atan2(dot(rel, perp2), dot(rel, perp)) + Math.PI) / (Math.PI / 2)) % 4) + 4) % 4);
          }
        }
        if (blocked || ring < 6 || quad !== 15) continue;
        let kind = "press";
        const q = parts[j];
        for (const pr of inf[j].prims) {
          const w = sub(add(mulMV(q.rot, pr.pos), q.pos), c0), t = dot(w, ax);
          if (norm(sub(w, scale(ax, t))) < 2 && Math.abs(t) < half + 10)
            kind = AXLE_HOLE.test(pr.base) ? "axle-locked" : ROUND_HOLE.test(pr.base) ? "revolute" : kind;
        }
        if (kind === "press") kind = inf[j].title.includes("axle hole") ? "axle-locked" : inf[j].title.includes("pin hole") ? "revolute" : kind;
        const c = get(i, j, kind, ax);
        c.n = 1;
        c.points = [add(c0, scale(ax, tsum / ring)).map(r3)];
      }
    }
    // tyres on rims
    for (let i = 0; i < n; i++) {
      if (!inf[i].isTyre) continue;
      const A = roundAxis(inf[i], parts[i]);
      for (let j = 0; j < n; j++) {
        if (j === i || inf[j].isTyre || !inf[j].isRim) continue;
        const B = roundAxis(inf[j], parts[j]);
        if (Math.abs(dot(A.ax, B.ax)) > 0.99 && norm(sub(A.c, B.c)) < 12) {
          const c = get(i, j, "tyre", A.ax);
          c.n = 1;
          c.points = [A.c.map(r3)];
        }
      }
    }
    return [...conns.values()];
  };

  /** Hand-added joints (clips on bars, handles): [{a:[name,[x,y,z]], b:[name,[x,y,z]], kind, axis, points, n}] */
  CB.extraConnections = function (list, parts) {
    return list.map((e) => {
      const idx = [e.a, e.b].map(([name, pos]) => {
        let best = -1, bd = Infinity;
        parts.forEach((q, k) => { if (q.name === key(name)) { const d = norm(sub(q.pos, pos)); if (d < bd) { bd = d; best = k; } } });
        if (bd > 0.5) throw new Error("joint list: no " + name + " at " + pos);
        return best;
      });
      return { a: idx[0], b: idx[1], kind: e.kind, n: e.n || 1, points: e.points || [], axis: e.axis };
    });
  };

  CB.components = function (n, conns) {
    const root = [...Array(n).keys()];
    const f = (x) => { while (root[x] !== x) { root[x] = root[root[x]]; x = root[x]; } return x; };
    for (const c of conns) root[f(c.a)] = f(c.b);
    const g = new Map();
    for (let i = 0; i < n; i++) { const r = f(i); if (!g.has(r)) g.set(r, []); g.get(r).push(i); }
    return [...g.values()].sort((a, b) => b.length - a.length);
  };

  // ------------------------------------------------------------------ minifig joints (assembly_order.minifig_joints)
  const MINIFIG = [["hips", "hips"], ["leg", "leg"], ["torso", "torso"], ["arm", "arm"], ["hand", "hand"],
    ["head", "head"], ["gear", "helmet"], ["gear", "hat"], ["gear", "hair"], ["gear", "cap"]];
  function minifigJoints(P, C) {
    const role = new Map();
    P.forEach((p, k) => {
      const t = (p.title || "").toLowerCase();
      if (!t.includes("minifig")) return;
      for (const [r, word] of MINIFIG) if (t.includes(word) && !(word === "arm" && t.includes("armour"))) { role.set(k, r); break; }
    });
    if (!role.size) return C;
    const isRig = (c) => c.kind === "rigid" && role.has(c.a) && role.has(c.b);
    const keep = C.filter((c) => !isRig(c));
    const par = new Map([...role.keys()].map((k) => [k, k]));
    const f = (x) => { while (par.get(x) !== x) x = par.get(x); return x; };
    for (const c of C) if (isRig(c)) par.set(f(c.a), f(c.b));
    const figs = new Map();
    for (const k of role.keys()) { const r = f(k); if (!figs.has(r)) figs.set(r, []); figs.get(r).push(k); }
    const R = (k, v) => mulMV(P[k].rot, v);
    for (const mem of figs.values()) {
      const by = {};
      for (const k of mem) (by[role.get(k)] = by[role.get(k)] || []).push(k);
      const one = (r) => (by[r] ? by[r][0] : null);
      const hips = one("hips"), torso = one("torso"), head = one("head");
      const addJ = (kind, a, b, ax) => { if (a !== null && b !== null && a !== undefined && b !== undefined) keep.push({ a, b, kind, n: 1, points: [], axis: ax }); };
      // legs snap onto the hip pin from below (not slid along the pin): strict axis, like a stud
      for (const leg of by.leg || []) addJ("snap", hips, leg, hips !== null ? R(hips, [0, 1, 0]) : [0, 1, 0]);
      addJ("stud", hips, torso, hips !== null ? R(hips, [0, -1, 0]) : [0, -1, 0]);
      for (const arm of by.arm || []) addJ("pin", torso, arm, torso !== null ? R(torso, [1, 0, 0]) : [1, 0, 0]);
      for (const hand of by.hand || []) {
        let arm = null, bd = Infinity;
        for (const x of by.arm || []) { const d = norm(sub(P[x].pos, P[hand].pos)); if (d < bd) { bd = d; arm = x; } }
        addJ("pin", arm, hand, R(hand, [0, -1, 0]));
      }
      addJ("stud", torso, head, torso !== null ? R(torso, [0, -1, 0]) : [0, -1, 0]);
      for (const g of by.gear || []) addJ("stud", head, g, head !== null ? R(head, [0, -1, 0]) : [0, -1, 0]);
    }
    return keep;
  }
  CB.minifigJoints = minifigJoints;

  // ------------------------------------------------------------------ planner
  const CELL = 1.0, H = 0.8, STEP = 0.8, SKIP = 6.0, SLOTS = 4;
  CB.MAX_PARTS = 1000;          // planner limit for the browser demo (time grows faster than the part count)
  CB.DENSE_BYTES = 400e6;     // above this the collision grid is stored sparse
  CB.BITMAP_BYTES = 200e6;    // one bit per grid cell for quick "empty" answers; left out above this size
  CB.MAX_CELLS = 30e6;          // surface cells (~0.5 GB of grid and part data)
  const DIRS6 = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
  const DIRS26 = DIRS6.slice();
  {
    const seen = new Set();
    for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
      if (Math.abs(x) + Math.abs(y) + Math.abs(z) > 1) { const v = unit([x, y, z]); const k = dkey(v); if (!seen.has(k)) { seen.add(k); DIRS26.push(v); } }
    }
  }
  CB.DIRS26 = DIRS26;

  /** Plan the build. P: parts (from readModel, with title), C: connections.
   *  opts: {tolerance=2, twoLeg, regroup, lift, press, progress(fraction, text)}.
   *  Returns {steps, unclean, summary, units}. */
  CB.plan = function (P, C, popts = {}) {
    const o = Object.assign({ tolerance: 2, twoLeg: true, regroup: true, lift: true, press: true }, popts);
    const MIN_HIT = o.tolerance + 1;
    const say = o.progress || (() => {});
    const n = P.length;
    P = P.map((p) => Object.assign({}, p));
    C = minifigJoints(P, C);
    const lib = o.lib;

    // ---- geometry: cells of each part's surface in a shared 1 LDU grid
    say(0, "Sampling part surfaces");
    const W = P.map((p) => worldVerts(lib, p));
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (const v of W) for (let i = 0; i < v.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], v[i + a]); hi[a] = Math.max(hi[a], v[i + a]); }
    const g0 = lo.map((x) => Math.floor(x / CELL) * CELL - 4 * CELL);
    const shape = [0, 1, 2].map((a) => Math.ceil((hi[a] + 4 * CELL - g0[a]) / CELL) + 1);
    const SX = shape[0], SY = shape[1], SZ = shape[2];
    const cellsOf = [];          // Int32Array of cell triples per part
    for (let k = 0; k < n; k++) {
      const v = W[k];
      const plo = [1e9, 1e9, 1e9], phi = [-1e9, -1e9, -1e9];
      for (let i = 0; i < v.length; i += 3) for (let a = 0; a < 3; a++) { plo[a] = Math.min(plo[a], v[i + a]); phi[a] = Math.max(phi[a], v[i + a]); }
      const mid = [0, 1, 2].map((a) => (plo[a] + phi[a]) / 2);
      const set = new Set(), out = [];
      const put = (x, y, z) => {
        // points on a cell boundary go to the cell on the part's own side (touching faces share no cells)
        const q = [x, y, z];
        for (let a = 0; a < 3; a++) {
          let w = Math.round(q[a] * 10) / 10;
          if (Math.abs(w / CELL - Math.round(w / CELL)) < 1e-6) w += 0.01 * Math.sign(mid[a] - w);
          q[a] = Math.floor((w - g0[a]) / CELL);
        }
        const id = q[0] + SX * (q[1] + SY * q[2]);
        if (!set.has(id)) { set.add(id); out.push(q[0], q[1], q[2]); }
      };
      for (let i = 0; i < v.length; i += 9) {
        const e = Math.max(Math.hypot(v[i] - v[i + 3], v[i + 1] - v[i + 4], v[i + 2] - v[i + 5]),
          Math.hypot(v[i + 3] - v[i + 6], v[i + 4] - v[i + 7], v[i + 5] - v[i + 8]),
          Math.hypot(v[i + 6] - v[i], v[i + 7] - v[i + 1], v[i + 8] - v[i + 2]));
        const m = Math.ceil(e / H);
        put(v[i], v[i + 1], v[i + 2]); put(v[i + 3], v[i + 4], v[i + 5]); put(v[i + 6], v[i + 7], v[i + 8]);
        if (m < 2) continue;
        for (let a = 0; a <= m; a++) for (let b = 0; a + b <= m; b++) {
          const u = a / m, w = b / m;
          put(v[i] + u * (v[i + 3] - v[i]) + w * (v[i + 6] - v[i]),
            v[i + 1] + u * (v[i + 4] - v[i + 1]) + w * (v[i + 7] - v[i + 1]),
            v[i + 2] + u * (v[i + 5] - v[i + 2]) + w * (v[i + 8] - v[i + 2]));
        }
      }
      // cells in grid order: a moving part then reads the grid nearly in sequence (far fewer cache misses)
      const m = out.length / 3, ids = new Float64Array(m), arr = new Int32Array(out.length);
      for (let i = 0; i < m; i++) ids[i] = out[3 * i] + SX * (out[3 * i + 1] + SY * out[3 * i + 2]);
      ids.sort();
      for (let i = 0; i < m; i++) { const id = ids[i], x = id % SX, r = (id - x) / SX, y = r % SY; arr[3 * i] = x; arr[3 * i + 1] = y; arr[3 * i + 2] = (r - y) / SY; }
      cellsOf.push(arr);
    }
    // sparse grid: only cells that hold a part surface are stored (open-addressing hash, 4 part slots per cell),
    // so memory follows the number of parts, not the volume of the model's bounding box
    let nCells = 0;
    for (const c of cellsOf) nCells += c.length / 3;
    if (nCells > CB.MAX_CELLS) throw new Error("This model is too large for the planner in the browser (" + Math.round(nCells / 1e6) + " million surface cells, limit " + Math.round(CB.MAX_CELLS / 1e6) + " million).");
    // small models keep the fast dense grid; big ones switch to the hash (about 3x slower per lookup)
    const dense = SX * SY * SZ * SLOTS * 2 <= CB.DENSE_BYTES;
    let cap = 1024;
    if (dense) cap = SX * SY * SZ; else while (cap < nCells * 1.5) cap *= 2;
    const mask = cap - 1, keys = dense ? null : new Float64Array(cap).fill(-1), grid = new Int16Array(cap * SLOTS).fill(-1);
    const hash = (x, y, z) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
    const cellBase = dense ? (x, y, z) => (x + SX * (y + SY * z)) * SLOTS : (x, y, z) => {   // slot base of a stored cell, or -1
      const id = x + SX * (y + SY * z);
      for (let h = hash(x, y, z); ; h = (h + 1) & mask) { const k = keys[h]; if (k === id) return h * SLOTS; if (k < 0) return -1; }
    };
    const cellBaseAdd = dense ? cellBase : (x, y, z) => {
      const id = x + SX * (y + SY * z);
      for (let h = hash(x, y, z); ; h = (h + 1) & mask) { const k = keys[h]; if (k === id) return h * SLOTS; if (k < 0) { keys[h] = id; return h * SLOTS; } }
    };
    for (let k = 0; k < n; k++) {
      const c = cellsOf[k];
      for (let i = 0; i < c.length; i += 3) {
        const base = cellBaseAdd(c[i], c[i + 1], c[i + 2]);
        for (let s = 0; s < SLOTS; s++) if (grid[base + s] < 0) { grid[base + s] = k; break; }
      }
    }
    // quick rejects for the path check: one bit per cell (occupied or not), one byte per block of 8 x 8 x 8 cells,
    // and each part's box in cells. Both grid kinds use them; the bit map is skipped only when it would be huge.
    const BS = 3, BX = (SX >> BS) + 1, BY = (SY >> BS) + 1, BZ = (SZ >> BS) + 1;
    const blk = new Uint8Array(BX * BY * BZ);
    const occ = SX * SY * SZ / 8 <= CB.BITMAP_BYTES ? new Uint8Array(Math.ceil(SX * SY * SZ / 8) + 1) : null;
    const pbox = cellsOf.map((c) => {
      const b = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9];
      for (let i = 0; i < c.length; i += 3) {
        if (occ) { const id = c[i] + SX * (c[i + 1] + SY * c[i + 2]); occ[id >> 3] |= 1 << (id & 7); }
        blk[(c[i] >> BS) + BX * ((c[i + 1] >> BS) + BY * (c[i + 2] >> BS))] = 1;
        for (let a = 0; a < 3; a++) { if (c[i + a] < b[a]) b[a] = c[i + a]; if (c[i + a] > b[3 + a]) b[3 + a] = c[i + a]; }
      }
      return b;
    });
    // own-cell contents ("touch"): parts that share a cell in the final pose never count as hits
    const touchOf = cellsOf.map((c) => {
      const t = new Int16Array((c.length / 3) * SLOTS);
      for (let i = 0, p = 0; i < c.length; i += 3, p++) {
        const base = cellBase(c[i], c[i + 1], c[i + 2]);
        for (let s = 0; s < SLOTS; s++) t[p * SLOTS + s] = grid[base + s];
      }
      return t;
    });
    const centre = cellsOf.map((c) => {
      const m = [0, 0, 0];
      for (let i = 0; i < c.length; i += 3) for (let a = 0; a < 3; a++) m[a] += c[i + a] + 0.5;
      const k = c.length / 3 || 1;
      return m.map((x, a) => x / k * CELL + g0[a]);
    });
    // model box in cell coordinates
    const blo = [0, 1, 2].map((a) => lo[a] - g0[a]), bhi = [0, 1, 2].map((a) => hi[a] - g0[a]);
    const corners = [];
    for (const x of [blo[0], bhi[0]]) for (const y of [blo[1], bhi[1]]) for (const z of [blo[2], bhi[2]]) corners.push([x, y, z]);

    const cnt = new Int32Array(n + 1), best = new Int32Array(n + 1), touchedList = new Int32Array(n + 1);
    /** Most cells of each other part crossed at once while part k moves through the given translations (cell units). */
    function pathHits(k, poses) {
      const c = cellsOf[k], t = touchOf[k], np = c.length / 3;
      best.fill(0);
      const bb = pbox[k];
      let px = 0, py = 0, pz = 0, first = true;
      for (const off of poses) {
        let nt = 0;
        const ox = off[0] + 0.5, oy = off[1] + 0.5, oz = off[2] + 0.5;
        if (np) {
          // cells are whole numbers, so the same whole-cell shift as the pose before gives the same counts
          const fx = Math.floor(c[0] + ox), fy = Math.floor(c[1] + oy), fz = Math.floor(c[2] + oz);
          if (!first && fx === px && fy === py && fz === pz) continue;
          first = false; px = fx; py = fy; pz = fz;
          // no occupied block inside the moved box: nothing can be hit at this pose
          const x0 = Math.max(0, Math.floor(bb[0] + ox)) >> BS, x1 = Math.min(SX - 1, Math.floor(bb[3] + ox)) >> BS;
          const y0 = Math.max(0, Math.floor(bb[1] + oy)) >> BS, y1 = Math.min(SY - 1, Math.floor(bb[4] + oy)) >> BS;
          const z0 = Math.max(0, Math.floor(bb[2] + oz)) >> BS, z1 = Math.min(SZ - 1, Math.floor(bb[5] + oz)) >> BS;
          let any = false;
          scan: for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (blk[x + BX * (y + BY * z)]) { any = true; break scan; }
          if (!any) continue;
        }
        for (let p = 0, i = 0; p < np; p++, i += 3) {
          let x = Math.floor(c[i] + ox), y = Math.floor(c[i + 1] + oy), z = Math.floor(c[i + 2] + oz);
          if (x < 0 || y < 0 || z < 0 || x >= SX || y >= SY || z >= SZ) continue;
          if (occ) { const id = x + SX * (y + SY * z); if (!(occ[id >> 3] & (1 << (id & 7)))) continue; }
          const base = cellBase(x, y, z), tb = p * SLOTS;
          if (base < 0) continue;
          for (let s = 0; s < SLOTS; s++) {
            const h = grid[base + s];
            if (h < 0) break;
            if (h === t[tb] || h === t[tb + 1] || h === t[tb + 2] || h === t[tb + 3]) continue;
            if (cnt[h] === 0) touchedList[nt++] = h;
            cnt[h]++;
          }
        }
        for (let q = 0; q < nt; q++) { const h = touchedList[q]; if (cnt[h] > best[h]) best[h] = cnt[h]; cnt[h] = 0; }
      }
      const res = new Map();
      for (let j = 0; j < n; j++) if (best[j] && j !== k) res.set(j, best[j]);
      return res;
    }
    function farAlong(k, v, start) {   // offset that takes part k clear of the model box along v
      const c = cellsOf[k];
      let mn = Infinity;
      for (let i = 0; i < c.length; i += 3) mn = Math.min(mn, (c[i] + 0.5 + (start ? start[0] : 0)) * v[0] + (c[i + 1] + 0.5 + (start ? start[1] : 0)) * v[1] + (c[i + 2] + 0.5 + (start ? start[2] : 0)) * v[2]);
      return Math.max(...corners.map((q) => dot(q, v))) - mn + 2 * CELL;
    }
    function* straight(k, v) { const far = farAlong(k, v); for (let d = SKIP; d < far; d += STEP) yield [v[0] * d, v[1] * d, v[2] * d]; }

    const psweep = new Map();
    let nSweeps = 0;
    const partSweep = (k, v) => {
      const kk = k + "|" + dkey(v);
      if (!psweep.has(kk)) { psweep.set(kk, pathHits(k, straight(k, v))); nSweeps++; if (nSweeps % 25 === 0) say(null, nSweeps + " insertion paths checked"); }
      return psweep.get(kk);
    };

    // ---- connections and insertion options per part: (partner, direction away from it)
    const opts = P.map(() => []), sopts = P.map(() => []);
    for (const c of C) {
      const ax = c.axis.map(Number), i = c.a, j = c.b;
      if (norm(ax) < 0.5) { for (const v of DIRS6) { opts[i].push([j, v]); opts[j].push([i, v]); } }
      else if (c.kind === "stud" || c.kind === "snap" || c.kind === "seat") {   // can only leave straight along the axis
        opts[j].push([i, ax]); opts[i].push([j, scale(ax, -1)]);
        sopts[j].push([i, ax]); sopts[i].push([j, scale(ax, -1)]);
      } else for (const v of [ax, scale(ax, -1)]) { opts[i].push([j, v]); opts[j].push([i, v]); }
    }

    function makeUnits() {
      const unitOf = new Array(n).fill(-1), units = [];
      for (let k = 0; k < n; k++) {
        if (unitOf[k] >= 0) continue;
        const g = P[k].group, members = [], st = [k];
        unitOf[k] = units.length;
        while (st.length) {
          const x = st.pop();
          members.push(x);
          if (!g) break;
          for (const [y] of opts[x]) if (unitOf[y] < 0 && P[y].group === g) { unitOf[y] = units.length; st.push(y); }
        }
        units.push(members.sort((a, b) => a - b));
      }
      return [unitOf, units];
    }
    let [unitOf, units] = makeUnits();

    const sweepCache = new Map();
    function sweep(members, v) {
      const kk = members.join(",") + "|" + dkey(v);
      if (!sweepCache.has(kk)) {
        const hit = new Set();
        for (const k of members) for (const [j, c] of partSweep(k, v)) if (c >= MIN_HIT) hit.add(j);
        for (const k of members) hit.delete(k);
        sweepCache.set(kk, hit);
      }
      return sweepCache.get(kk);
    }
    function guides(members, v) {
      const dk = dkey(v), out = new Set();
      for (const k of members) for (const [p, w] of opts[k]) if (dkey(w) === dk) out.add(p);
      return out;
    }
    const altCache = new Map();
    function altHits(members, path) {
      const kk = members.join(",") + "|" + JSON.stringify(path);
      if (!altCache.has(kk)) {
        const hit = new Set();
        for (const k of members) {
          const v1 = path.dir, v2 = path.dir2, d1 = path.d1;
          const poses = function* () {
            for (let d = SKIP; d < d1; d += STEP) yield scale(v1, d);
            const s = scale(v1, d1), far = farAlong(k, v2, s);
            for (let d = 0; d < far; d += STEP) yield add(s, scale(v2, d));
          };
          for (const [j, c] of pathHits(k, poses())) if (c >= MIN_HIT) hit.add(j);
        }
        for (const k of members) hit.delete(k);
        altCache.set(kk, hit);
      }
      return altCache.get(kk);
    }
    function* altPaths(anchorDirs) {
      if (!o.twoLeg) return;
      for (const v1 of anchorDirs) for (const d1 of [8, 16, 24]) for (const v2 of DIRS6)
        if (Math.abs(dot(v2, v1)) < 0.01) yield { type: "two-leg", dir: v1, d1, dir2: v2 };
    }
    const WHEELY = ["wheel", "rim", "bush", "hub", "tyre", "tire"];
    const shaftPairs = new Set(C.filter((c) => ["revolute", "axle-locked", "press", "tyre"].includes(c.kind)).map((c) => Math.min(c.a, c.b) + "|" + Math.max(c.a, c.b)));
    const wheely = (k) => WHEELY.some((w) => (P[k].title || "").toLowerCase().includes(w));
    const pressOk = (members, nb) => members.some(wheely) &&
      [...nb].every((b) => wheely(b) || members.some((k) => shaftPairs.has(Math.min(k, b) + "|" + Math.max(k, b))));
    const liftCache = new Map();
    function liftOk(members, v, b) {
      const kk = members.join(",") + "|" + dkey(v) + "|" + b;
      if (!liftCache.has(kk)) {
        liftCache.set(kk, null);
        const pc = new Set();
        for (const k of members) {
          const c = cellsOf[k];
          for (let d = SKIP; d < 60; d += STEP) for (let i = 0; i < c.length; i += 3)
            pc.add(Math.floor(c[i] + 0.5 + v[0] * d) + SX * (Math.floor(c[i + 1] + 0.5 + v[1] * d) + SY * Math.floor(c[i + 2] + 0.5 + v[2] * d)));
        }
        outer: for (const w of DIRS6) {
          if (Math.abs(dot(w, v)) > 0.99) continue;
          for (const d of [4, 8]) {
            const c = cellsOf[b], seen = new Set();
            let hitN = 0;
            for (let i = 0; i < c.length; i += 3) {
              const id = Math.floor(c[i] + 0.5 + w[0] * d) + SX * (Math.floor(c[i + 1] + 0.5 + w[1] * d) + SY * Math.floor(c[i + 2] + 0.5 + w[2] * d));
              if (!seen.has(id)) { seen.add(id); if (pc.has(id)) hitN++; }
            }
            if (hitN < MIN_HIT) { liftCache.set(kk, { part: b, dir: w, dist: d }); break outer; }
          }
        }
      }
      return liftCache.get(kk);
    }

    const cmpKey = (a, b) => { for (let i = 0; i < a.length; i++) { const x = a[i], y = b[i]; if (x < y) return -1; if (x > y) return 1; } return 0; };
    let planned = 0, total = 0;

    function plan(items, itemOpts, rankOf, heightOf, studOpts) {
      const rest = new Set(items.keys());
      const nbr = itemOpts.map((l) => [...new Set(l.map(([y]) => y).filter((y) => y !== null))]);
      const groupsIn = (r) => {          // number of connected groups among the items in r
        const seen = new Set();
        let g = 0;
        for (const s0 of r) {
          if (seen.has(s0)) continue;
          g++;
          seen.add(s0);
          const st = [s0];
          while (st.length) { const x = st.pop(); for (const y of nbr[x]) if (r.has(y) && !seen.has(y)) { seen.add(y); st.push(y); } }
        }
        return g;
      };
      const removed = [], studDirs = new Map(), diag = new Set();
      while (rest.size) {
        const restGroups = groupsIn(rest);
        const restParts = new Set();
        for (const i of rest) for (const p of items[i]) restParts.add(p);
        const cands = [];
        for (const i of rest) {
          let anchors = itemOpts[i].filter(([y]) => rest.has(y));
          if (!anchors.length) anchors = itemOpts[i].map(([, v]) => [null, v]);
          if (!anchors.length) anchors = DIRS6.map((v) => [null, v]);
          const sv = (studOpts ? studOpts[i] : []).filter(([y]) => rest.has(y));
          let trial, clamp = new Set();
          if (sv.length) {        // held by studs: straight off along the stud axis, nothing else
            let ok = sv.filter(([, v]) => sv.every(([, w]) => dot(v, w) > 0.99));
            const axes = [...new Map(sv.map(([, w]) => [dkey(w), w])).values()];
            if (!ok.length && axes.length === 2 && dot(axes[0], axes[1]) > -0.5) {   // knobs on two axes: diagonal, flagged
              ok = [[sv[0][0], unit(add(axes[0], axes[1]))]];
              diag.add(i);
            } else diag.delete(i);
            trial = ok.length ? ok.slice(0, 1) : sv.slice(0, 1);
            if (!ok.length) for (const [y, w] of sv) if (dot(w, trial[0][1]) < 0.99) for (const p of items[y]) clamp.add(p);
            studDirs.set(i, trial.map(([, v]) => v));
          } else {
            trial = anchors.concat(DIRS26.map((v) => [anchors[0][0], v]));
            studDirs.set(i, null);
          }
          let bestT = null;
          for (const [y, v] of trial) {
            const g = guides(items[i], v), nb = new Set(clamp);
            for (const b of sweep(items[i], v)) if (restParts.has(b) && !g.has(b)) nb.add(b);
            if (!bestT || nb.size < bestT[2].size) bestT = [y, v, nb];
            if (!nb.size) break;
          }
          const [y, v, nb] = bestT;
          // splits: taking i off cuts the rest into more groups (the model file may already hold loose groups)
          let splits = false;
          if (rest.size > 1) {
            const r2 = new Set(rest); r2.delete(i);
            const alone = !nbr[i].some((y) => rest.has(y));
            splits = groupsIn(r2) > restGroups - (alone ? 1 : 0);
          }
          const floating = rest.size > 1 && !itemOpts[i].some(([y2]) => rest.has(y2));
          // never take off a holder while something still hangs on it: in the build that part would float.
          // A blocked part is taken off instead and flagged "not solved" (honest instead of floating).
          // of the last two items the bigger one stays: it is the base the build starts from
          const k = [rankOf(i) === 0 && rest.size > 1 ? 1 : 0, splits ? 1 : 0, rest.size === 2 ? items[i].length : 0, nb.size ? 1 : 0, floating ? 1 : 0, -rankOf(i),
            Math.round(heightOf(i) / 8), -items[i][0]];
          cands.push({ k, i, v, y, nb });
        }
        cands.sort((a, b) => cmpKey(a.k, b.k));
        let { i, v, y, nb } = cands[0];
        let path = null;
        // fallbacks may pick another item, but never one whose removal leaves something floating
        const keeps = (c) => rest.size > 2 && (!c.k[1] || cands[0].k[1]);
        const tries = [cands[0]].concat(cands.slice(1).filter(keeps).sort((a, b) => a.nb.size - b.nb.size).slice(0, 3));
        if (nb.size && o.press) {
          for (const c of cands.filter(keeps).sort((a, b) => a.nb.size - b.nb.size)) {
            if (pressOk(items[c.i], c.nb)) { ({ i, v, y } = c); nb = new Set(); path = { type: "press", dir: c.v }; break; }
          }
        }
        if (nb.size && !path && o.twoLeg) {
          search: for (const c of tries) {
            const dirs = studDirs.get(c.i) || [...new Map(itemOpts[c.i].map(([, w]) => [dkey(w), w])).values()].slice(0, 3);
            for (const pth of altPaths(dirs.length ? dirs : [c.v])) {
              const g = guides(items[c.i], pth.dir);
              const bad = [...altHits(items[c.i], pth)].filter((b) => restParts.has(b) && !g.has(b));
              if (!bad.length) { ({ i, y } = c); v = pth.dir; nb = new Set(); path = pth; break search; }
            }
          }
        }
        if (nb.size && !path && o.lift) {
          for (const c of tries) {
            if (c.nb.size === 1) {
              const mv = liftOk(items[c.i], c.v, c.nb.values().next().value);
              if (mv) { ({ i, v, y } = c); nb = new Set(); path = { type: "lift", dir: c.v, lift: mv }; break; }
            }
          }
        }
        if (!path && diag.has(i)) path = { type: "two-axis", dir: v };
        removed.push({ i, v, y, nb: [...nb].sort((a, b) => a - b), path });
        rest.delete(i);
        planned++;
        say(Math.min(0.99, 0.1 + 0.9 * planned / Math.max(1, total)), null);
      }
      return removed.reverse();
    }

    // ---- units: every sub-model is a sub-assembly, built aside first; loose parts one by one
    let inner, outer;
    const regrouped = new Set();
    for (let attempt = 0; attempt < 5; attempt++) {
      planned = 0;
      total = n + units.length;
      say(0.1, "Planning (round " + (attempt + 1) + ")");
      inner = new Map();
      units.forEach((mem, u) => {
        if (mem.length === 1) return;
        const idx = new Map(mem.map((p, t) => [p, t]));
        const iopt = mem.map((p) => opts[p].filter(([y]) => idx.has(y)).map(([y, v]) => [idx.get(y), v]));
        const sopt = mem.map((p) => sopts[p].filter(([y]) => idx.has(y)).map(([y, v]) => [idx.get(y), v]));
        const res = plan(mem.map((p) => [p]), iopt, () => 1, (t) => centre[mem[t]][1], sopt);
        inner.set(u, res.map((r) => ({ part: mem[r.i], v: r.v, y: r.y === null ? null : mem[r.y], nb: r.nb, path: r.path })));
      });
      const uopts = units.map((mem, u) => mem.flatMap((p) => opts[p].filter(([y]) => unitOf[y] !== u).map(([y, v]) => [unitOf[y], v])));
      const usopts = units.map((mem, u) => mem.flatMap((p) => sopts[p].filter(([y]) => unitOf[y] !== u).map(([y, v]) => [unitOf[y], v])));
      outer = plan(units, uopts, () => 0, (u) => units[u].reduce((s, p) => s + centre[p][1], 0) / units[u].length, usopts);
      // a part joined only to parts placed after it would hang in the air: pre-assemble it with its holder
      let hanging = 0;
      if (attempt < 4) {
        const seen = new Set();
        outer.forEach((st, k) => {
          const u = st.i;
          const partOf = new Set();
          for (const p of units[u]) for (const [q] of opts[p]) if (unitOf[q] !== u) partOf.add(unitOf[q]);
          if (k && partOf.size && ![...partOf].some((x) => seen.has(x)) && units[u].length === 1) {
            const later = outer.slice(k + 1).map((s) => s.i).filter((w) => partOf.has(w));
            const w = later[0];
            let g = P[units[w][0]].group || "auto: " + P[units[w][0]].name.replace(/\.dat$/, "") + " group";
            for (const q of units[w].concat(units[u])) P[q].group = g;
            hanging++;
          }
          seen.add(u);
        });
        if (hanging) { [unitOf, units] = makeUnits(); say(null, "Pre-assembled " + hanging + " hanging parts, planning again"); continue; }
      }
      if (o.regroup && attempt < 2) {       // blocked part and its single blocking neighbour become one unit
        let merged = 0;
        for (const st of outer) {
          const bu = new Set(st.nb.map((b) => unitOf[b]));
          if (bu.size !== 1) continue;
          const w = bu.values().next().value, u = st.i;
          if (w === u || !units[u].some((p) => opts[p].some(([q]) => unitOf[q] === w))) continue;
          const [small, big] = units[u].length <= units[w].length ? [u, w] : [w, u];
          const g = P[units[big][0]].group || "auto: " + P[units[big][0]].name.replace(/\.dat$/, "") + " group";
          regrouped.add(g);
          for (const q of units[big].concat(units[small])) P[q].group = g;
          merged++;
        }
        if (merged) { [unitOf, units] = makeUnits(); say(null, "Regrouped " + merged + " blocked steps, planning again"); continue; }
      }
      break;
    }

    function reason(mem, nb) {
      const t = mem.map((k) => P[k].title || "").join(" ").toLowerCase();
      if (t.includes("minifig")) return "minifig: arms/legs need flexing";
      if (t.includes("bush") || t.includes("pin") || t.includes("axle")) return "slides on through a gap: needs tilt";
      if (t.includes("mudguard") || t.includes("wheel arch")) return "mudguard: snaps over, needs flex";
      return ("needs tilt or flex: " + [...new Set(nb.map((b) => (P[b].title || P[b].name).slice(0, 24)))].sort().join(", ")).slice(0, 80);
    }
    const TAG = { "two-leg": "two-leg", lift: "lift neighbour", press: "press fit", "two-axis": "two knob axes" };
    const tagOf = (clean, path) => (!clean ? "not solved" : path ? TAG[path.type] : "straight");
    const steps = [], unclean = [];
    for (const st of outer) {
      const mem = units[st.i];
      const grp = P[mem[0]].group;
      const label = (grp.split("/").pop().split(" - ").pop().replace(/\.ldr$/i, "").replace("auto: ", "")) || (P[mem[0]].title || P[mem[0]].name);
      const e = { unit: st.i, label, parts: mem, dir: st.v.map(r3), anchorUnit: st.y, clean: !st.nb.length, blockedBy: st.nb, path: st.path, build: [] };
      e.difficulty = tagOf(e.clean, e.path);
      if (e.clean && !e.path && regrouped.has(grp)) e.difficulty = "reorder";
      if (!e.clean) unclean.push({ unit: label, parts: mem, blockedBy: st.nb, reason: reason(mem, st.nb) });
      for (const b of inner.get(st.i) || []) {
        const x = { part: b.part, dir: b.v.map(r3), clean: !b.nb.length, blockedBy: b.nb, path: b.path };
        x.difficulty = tagOf(x.clean, x.path);
        e.build.push(x);
        if (!x.clean) unclean.push({ unit: label + " (sub-build)", parts: [b.part], blockedBy: b.nb, reason: reason([b.part], b.nb) });
      }
      steps.push(e);
    }
    const summary = {};
    for (const e of steps) for (const x of [e].concat(e.build)) summary[x.difficulty] = (summary[x.difficulty] || 0) + 1;
    say(1, "Done");
    return { steps, unclean, summary, sweeps: nSweeps, units: units.length, subAssemblies: inner.size };
  };

  root.CB = CB;
  if (typeof module !== "undefined") module.exports = CB;
})(typeof self !== "undefined" ? self : globalThis);
