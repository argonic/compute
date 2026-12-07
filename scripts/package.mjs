// Checks the built package as consumers see it: the published files, require() and import through "exports",
// TypeScript consumers in every module mode, and build/compute.min.js in a browser. Run after `npm run build`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { encoding: "utf8", ...options });

// 1. Published files
const [packed] = JSON.parse(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root }));
const files = packed.files.map((f) => f.path).sort();
for (const file of ["package.json", "README.md", "build/compute.js", "build/compute.mjs", "build/compute.min.js",
  "build/compute.d.ts", "build/compute.d.mts", "build/compute.js.map", "build/compute.d.ts.map", "src/compute.ts",
  "build/lite.js", "build/lite.mjs", "build/lite.min.js", "build/lite.d.ts", "build/lite.d.mts", "build/lite.js.map"]) {
  assert.ok(files.includes(file), `${file} is published`);
}
for (const file of files) {
  assert.ok(/^(package\.json|README\.md|LICENSE|build\/|src\/)/.test(file), `${file} should not be published`);
}
console.log(`ok - npm pack: ${files.length} files, ${(packed.size / 1024).toFixed(1)} kB packed, ${(packed.unpackedSize / 1024).toFixed(1)} kB unpacked`);

// 2. A consumer project resolving the package by name
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compute-package-"));
try {
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.symlinkSync(root, path.join(dir, "node_modules", pkg.name), "dir");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "consumer", private: true }));
  const program = `
    const out = Compute.transpile("f32[3] (f32[3] a) { return @a * 2.0; }").input("a", new Float32Array([1, 2, 3])).run();
    if (out.join() !== "2,4,6") throw new Error("wrong result " + out.join());`;
  fs.writeFileSync(path.join(dir, "cjs.cjs"), `
    const Compute = require("${pkg.name}");
    if (typeof Compute !== "function" || Compute.default !== Compute || Compute.Compute !== Compute) throw new Error("bad CJS exports");
    if (typeof Compute.logShaderSourceAndInfoLog !== "function") throw new Error("missing named export");
    ${program}
    {
      const Compute = require("${pkg.name}/lite");
      if (typeof Compute !== "function" || Compute.default !== Compute) throw new Error("bad lite CJS exports");
      ${program}
    }`);
  fs.writeFileSync(path.join(dir, "esm.mjs"), `
    import Compute, { Compute as Named, logShaderSourceAndInfoLog } from "${pkg.name}";
    if (Named !== Compute || typeof logShaderSourceAndInfoLog !== "function") throw new Error("bad ESM exports");
    ${program}
    {
      const { default: Compute, Tensor } = await import("${pkg.name}/lite");
      if (typeof Tensor !== "function") throw new Error("bad lite ESM exports");
      ${program}
    }`);
  run(process.execPath, ["cjs.cjs"], { cwd: dir });
  console.log("ok - require() gets the class (and .default)");
  run(process.execPath, ["esm.mjs"], { cwd: dir });
  console.log("ok - import gets the default and named exports");
  console.log("ok - compute.js/lite resolves through require() and import");

  // 3. TypeScript consumers
  const usage = `
    const c = new Compute().input("a", Float32Array, [2, 3]).output(Float32Array, [6]);
    c.cpu<{ a: 2 }>(({ $a, $a__coords, thread }) => $a + $a__coords.y + thread);
    const meta: TensorMetadata = Compute.tensor(Uint8Array, [2]);
    const out: TypedArray = c.run({ runtime: "cpu" });
    // @ts-expect-error unknown runtime
    c.run({ runtime: "quantum" });
    const kept: Tensor = new Lite().output(Float32Array, [2]).run({ runtime: "cpu", keep: true });
    const lite: Promise<TypedArray> = new Lite().input("x", kept).runAsync();
    export { meta, out, lite };`;
  const header = `import Compute, { TensorMetadata, TypedArray } from "${pkg.name}";\nimport Lite, { Tensor } from "${pkg.name}/lite";`;
  fs.writeFileSync(path.join(dir, "esm.mts"), `${header}\n${usage}`);
  fs.writeFileSync(path.join(dir, "cjs.cts"), `${header}\n${usage}`);
  fs.writeFileSync(path.join(dir, "bundler.ts"), `${header}\n${usage}`);
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  const modes = [
    ["node16 ESM", ["--module", "node16", "--moduleResolution", "node16", "esm.mts"]],
    ["node16 CJS", ["--module", "node16", "--moduleResolution", "node16", "--esModuleInterop", "cjs.cts"]],
    ["nodenext", ["--module", "nodenext", "--moduleResolution", "nodenext", "esm.mts", "cjs.cts"]],
    ["bundler", ["--module", "esnext", "--moduleResolution", "bundler", "bundler.ts"]],
    ["node10", ["--module", "commonjs", "--moduleResolution", "node10", "--ignoreDeprecations", "6.0", "--esModuleInterop", "bundler.ts"]],
  ];
  for (const [name, args] of modes) {
    try {
      run(process.execPath, [tsc, "--noEmit", "--strict", "--lib", "es2019,dom", ...args], { cwd: dir });
    } catch (e) {
      throw new Error(`TypeScript ${name} consumer failed:\n${e.stdout}${e.stderr}`);
    }
    console.log(`ok - TypeScript consumer (${name}) resolves the typings`);
  }
  // 4. The typings stand alone
  const dts = fs.readFileSync(path.join(root, "build", "compute.d.ts"), "utf8");
  assert.ok(!/\bimport\b/.test(dts.replace(/\/\*[\s\S]*?\*\//g, "")), "compute.d.ts imports nothing");
  assert.ok(dts.includes("//# sourceMappingURL=compute.d.ts.map"));
  assert.ok(fs.readFileSync(path.join(root, "build", "lite.d.ts"), "utf8").includes("//# sourceMappingURL=lite.d.ts.map"));

  // 5. The browser bundles define the global Compute, as plain scripts
  for (const file of ["compute.min.js", "lite.min.js"]) {
    const code = fs.readFileSync(path.join(root, "build", file), "utf8");
    const context = vm.createContext({});
    vm.runInContext(code, context);
    const out = vm.runInContext(`Compute.transpile("i16[3] () { return thread * 7; }").run({ runtime: "cpu", safe: false }).join()`, context);
    assert.equal(out, "0,7,14", file);
    console.log(`ok - ${file} defines Compute (${(code.length / 1024).toFixed(1)} kB)`);
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 6. The browser bundle on a real GPU
execFileSync(process.execPath, [path.join(root, "scripts", "browser.mjs"), "--build"], { stdio: "inherit" });
