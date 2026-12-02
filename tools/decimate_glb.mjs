// Makes the small preview meshes (samples/xmas_*.glb) for the "Brick from 3D" view from the original GLB files.
// usage: npm install --no-save @gltf-transform/core@4.1.1 @gltf-transform/extensions@4.1.1 @gltf-transform/functions@4.1.1 meshoptimizer@0.22.0 sharp
//        node tools/decimate_glb.mjs in.glb samples/xmas_<name>.glb 20000
// Copyright (c) Gerd Schwaderer. All rights reserved.
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { weld, simplify, dedup, prune, textureCompress, quantize } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
const [,, inp, out, tgt] = process.argv;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const doc = await io.read(inp);
let tris = 0; for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) tris += p.getIndices() ? p.getIndices().getCount()/3 : p.getAttribute('POSITION').getCount()/3;
// keep only the colour texture; normal / metal-roughness maps add MBs for little visible gain
for (const mat of doc.getRoot().listMaterials()) {
  mat.setNormalTexture(null); mat.setMetallicRoughnessTexture(null); mat.setOcclusionTexture(null); mat.setEmissiveTexture(null);
  mat.setMetallicFactor(0); mat.setRoughnessFactor(0.8);
}
await MeshoptSimplifier.ready;
await doc.transform(
  weld(),
  simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(1, +tgt / tris), error: 0.01, lockBorder: false }),
  prune(), dedup(),
  textureCompress({ encoder: sharp, targetFormat: 'jpeg', resize: [1024, 1024], quality: 82 }),
  quantize(),
);
await io.write(out, doc);
let t2 = 0; for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) t2 += p.getIndices().getCount()/3;
console.log(out, 'tris', tris, '->', t2);
