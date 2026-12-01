// Builds the deployable site: copies the runtime files and obfuscates all JavaScript
// (core.js, worker.js and the inline scripts in index.html).
// usage: npm install --no-save javascript-obfuscator@4.1.1 html-minifier-terser@7.2.0
//        node tools/build.js _site
// Copyright (c) Gerd Schwaderer. All rights reserved.
const fs = require("fs"), path = require("path");
const JO = require("javascript-obfuscator");
const { minify } = require("html-minifier-terser");

const root = path.join(__dirname, "..");
const out = path.resolve(process.argv[2] || "_site");
const NOTICE = "/* Click Build (c) Gerd Schwaderer. All rights reserved. No licence is granted to copy, modify or redistribute this code. */\n";

// Speed matters (large models plan in the browser), so no control-flow flattening or dead code.
const OPTS = {
  compact: true,
  identifierNamesGenerator: "hexadecimal",
  renameGlobals: false,          // core.js exports the global CB used by the page and the worker
  stringArray: true,
  stringArrayThreshold: 0.75,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 1,
  splitStrings: false,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  selfDefending: false,
  simplify: true,
  numbersToExpressions: false,
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
};
const obf = (code, extra = {}) => NOTICE + JO.obfuscate(code, { ...OPTS, ...extra }).getObfuscatedCode();

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const copy = (rel) => fs.cpSync(path.join(root, rel), path.join(out, rel), { recursive: true });
for (const rel of [".nojekyll", "parts.json", "lib", "samples"]) copy(rel);

fs.writeFileSync(path.join(out, "core.js"), obf(fs.readFileSync(path.join(root, "core.js"), "utf8")));
fs.writeFileSync(path.join(out, "worker.js"), obf(fs.readFileSync(path.join(root, "worker.js"), "utf8")));

(async () => {
  let html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  // Obfuscate inline classic and module scripts; leave src= scripts and the import map alone.
  html = html.replace(/<script(\s+type="module")?>([\s\S]*?)<\/script>/g, (m, mod, code) =>
    "<script" + (mod || "") + ">" + obf(code, mod ? { target: "browser" } : {}) + "</script>");
  html = await minify(html, { collapseWhitespace: true, removeComments: true, minifyCSS: true, minifyJS: false });
  fs.writeFileSync(path.join(out, "index.html"), html);
  console.log("built", out);
})().catch((e) => { console.error(e); process.exit(1); });
