// Builds build/: compute.mjs (ESM), compute.js (CJS), compute.min.js (browser global `Compute`), their source maps,
// and the typings compute.d.ts (CJS) / compute.d.mts (ESM) with declaration maps; then the same files for
// compute.js/lite (lite.*), which leaves WebGPU and the CPU workers out and shares the typings.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "build");
const started = Date.now();

fs.rmSync(out, { recursive: true, force: true });

// The GLSL of src/webgl.ts and the WGSL of src/webgpu.ts are indented for reading: the indentation is dropped from the bundles (it changes neither
// the JavaScript, which is minified anyway, nor the shaders).
const compactGLSL = {
  name: "compact-glsl",
  setup(b) {
    b.onLoad({ filter: /[\\/]src[\\/]web(gl|gpu)\.ts$/ }, (args) => ({
      contents: fs.readFileSync(args.path, "utf8").replace(/\n[ \t]+/g, "\n"),
      loader: "ts",
    }));
  },
};

const common = {
  plugins: [compactGLSL],
  absWorkingDir: root,
  bundle: true,
  minify: true,
  sourcemap: true,
  // src/ is published: the maps point to it instead of embedding it
  sourcesContent: false,
  target: "es2019",
  legalComments: "none",
  logLevel: "warning",
};

function types() {
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: root }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`tsc failed:\n${stdout}${stderr}`));
        return;
      }
      const dir = path.join(out, "types");
      const declaration = fs.readFileSync(path.join(dir, "compute.d.ts"), "utf8");
      // The public surface lives in src/compute.ts: its declarations must stand alone.
      if (/^\s*import\b|\bfrom\s+["']\.|import\(["']\./m.test(declaration)) {
        reject(new Error("build/types/compute.d.ts imports another module: keep the public types in src/compute.ts"));
        return;
      }
      const map = JSON.parse(fs.readFileSync(path.join(dir, "compute.d.ts.map"), "utf8"));
      map.sources = map.sources.map((s) => path.relative(out, path.resolve(dir, s)).split(path.sep).join("/"));
      for (const file of ["compute.d.ts", "compute.d.mts", "lite.d.ts", "lite.d.mts"]) {
        const body = declaration.replace(/\/\/# sourceMappingURL=.*\s*$/, `//# sourceMappingURL=${file}.map\n`);
        fs.writeFileSync(path.join(out, file), body);
        fs.writeFileSync(path.join(out, `${file}.map`), JSON.stringify({ ...map, file }));
      }
      fs.rmSync(dir, { recursive: true, force: true });
      resolve();
    });
  });
}

/** The ESM, CJS and browser bundles of an entry: build/<name>.mjs, .js and .min.js. */
const bundles = (entry, name) => [
  build({ ...common, entryPoints: [entry], format: "esm", outfile: `build/${name}.mjs` }),
  // require("compute.js") is the class itself; `.default` and `.Compute` point to it too.
  build({
    ...common,
    entryPoints: [entry],
    format: "cjs",
    outfile: `build/${name}.js`,
    footer: { js: "module.exports=Object.assign(module.exports.default,module.exports);" },
  }),
  // <script src="compute.min.js"> defines the global `Compute` class.
  build({
    ...common,
    entryPoints: [entry],
    format: "iife",
    globalName: "Compute",
    outfile: `build/${name}.min.js`,
    footer: { js: "Compute=Object.assign(Compute.default,Compute);" },
  }),
];

await Promise.all([...bundles("src/index.ts", "compute"), ...bundles("src/lite.ts", "lite"), types()]);

const sizes = fs.readdirSync(out).filter((f) => !f.endsWith(".map")).map((f) => `${f} ${(fs.statSync(path.join(out, f)).size / 1024).toFixed(1)} kB`);
console.log(`build/ in ${Date.now() - started} ms: ${sizes.join(", ")}`);
