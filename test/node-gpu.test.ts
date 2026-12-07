// The GPU backends in Node.js, on real devices: headless-gl (`gl`) and Dawn (`webgpu`). Skipped unless
// COMPUTE_GPU_MODULES names a node_modules folder holding both, for example after
// `npm install --prefix /tmp/gpu gl webgpu`: COMPUTE_GPU_MODULES=/tmp/gpu/node_modules npm run test:unit
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import Compute from "../src";

const modules = process.env.COMPUTE_GPU_MODULES;

const programs: Array<[string, (c: Compute) => Compute]> = [
  ["f32[8] (f32[8] a) { return @a * 2.0 + float(thread); }", (c) => c.input("a", new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]))],
  ["i8[9] () { return thread * 3 - 10; }", (c) => c],
  ["i16[5] (i16[5] a) { return @a * 3; }", (c) => c.input("a", new Int16Array([-1, 2, 30000, -4, 5]))],
  ["u32[3] (u32[3] a) { return @a + 1; }", (c) => c.input("a", new Uint32Array([0, 7, 4000000000]))],
  [
    `f32[6] (f32[2, 3] a) {
      f32 arr[4] = {1.0, 2.0};
      arr[thread % 4] += @a;
      vec3 v = vec3(1.0, 2.0, 3.0);
      v.xy = v.zy * 2.0;
      i32 i = 0;
      f32 s = 0.0;
      while (i < 3) { s += arr[i]; i++; }
      for (i32 k = 0; k < 2; k++) { if (k == 0) { continue; } s += 10.0; }
      ivec2 c = @a.coords;
      return s + v.x + float(c.y) + round(1.5) + trunc(-1.5) + mod(-1.0, 3.0) + smoothstep(0.0, 1.0, 0.5);
    }`,
    (c) => c.input("a", new Float32Array([1, 2, 3, 4, 5, 6])),
  ],
];

describe("Node.js GPU backends", { skip: modules ? false : "set COMPUTE_GPU_MODULES to run" }, () => {
  before(async () => {
    const gl = createRequire(path.join(modules as string, "/"))("gl");
    const { create, globals } = await import(pathToFileURL(path.join(modules as string, "webgpu", "index.js")).href);
    Object.assign(globalThis, globals);
    Compute.configure({ webgl: gl, webgpu: create([]) });
  });

  after(() => {
    Compute.configure({ webgl: undefined, webgpu: undefined });
    Compute.release();
  });

  for (const [code, setup] of programs) {
    it(`gives the CPU's results on WebGL and WebGPU: ${code.split("{")[0].trim()}`, async () => {
      const c = setup(Compute.transpile(code));
      const expected = [...c.run({ runtime: "cpu", safe: false })];
      assert.deepEqual([...c.run({ runtime: "gpu", safe: false })], expected);
      assert.equal(c.profile!.backend, "webgl");
      assert.deepEqual([...(await c.runAsync({ runtime: "gpu", safe: false }))], expected);
      assert.equal(c.profile!.backend, "webgpu");
    });
  }

  it("chains GPU tensors on each backend, and across them", async () => {
    const a = Compute.transpile("f32[4] (f32[4] x) { return @x + 1.0; }").input("x", new Float32Array([1, 2, 3, 4]));
    const b = Compute.transpile("f32[4] (f32[4] y) { return @y * 10.0; }");
    const texture = a.run({ runtime: "gpu", keep: true, safe: false });
    assert.equal(texture.location, "webgl");
    assert.deepEqual([...b.input("y", texture).run({ safe: false })], [20, 30, 40, 50]);
    assert.equal(b.profile!.reason, 'input "y" is on the GPU');
    const buffer = await a.runAsync({ runtime: "gpu", keep: true, safe: false });
    assert.equal(buffer.location, "webgpu");
    assert.throws(() => buffer.read(), /readAsync/);
    assert.deepEqual([...(await b.input("y", buffer).runAsync({ safe: false }))], [20, 30, 40, 50]);
    assert.equal(b.profile!.backend, "webgpu");
    // a WebGPU tensor read back for WebGL
    assert.deepEqual([...(await b.runAsync({ backend: "webgl", safe: false }))], [20, 30, 40, 50]);
    texture.destroy();
    buffer.destroy();
  });
});
