// compute.js/lite: WebGL 2, WebGL and the CPU on the calling thread; no WebGPU, no CPU workers.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import Compute, { Compute as Named, Tensor } from "../src/lite";
import { encodePixels, installFakeWebGL } from "./helpers/fake-gl";

describe("compute.js/lite", () => {
  afterEach(() => {
    Compute.configure({ webgl: undefined });
    Compute.release();
  });

  it("exports the same class and tensors", () => {
    assert.equal(Named, Compute);
    assert.equal(typeof Tensor, "function");
  });

  it("runs transpiled programs and closures on the CPU, on the calling thread", async () => {
    const program = Compute.transpile("f32[3] (f32[3] a) { return @a * 2.0; }").input("a", new Float32Array([1, 2, 3]));
    assert.deepEqual([...program.run({ runtime: "cpu", safe: false })], [2, 4, 6]);
    assert.deepEqual([...(await program.runAsync({ runtime: "cpu", threads: 4, safe: false }))], [2, 4, 6]);
    assert.equal(program.profile!.threads, 1);
  });

  it("runs WebGL, and says WebGPU is not part of it", async () => {
    installFakeWebGL((gl) => {
      gl.render = (w, h) => encodePixels([2, 4, 6], Float32Array, w, h);
    }, 2);
    const program = Compute.transpile("f32[3] (f32[3] a) { return @a * 2.0; }").input("a", new Float32Array([1, 2, 3]));
    assert.deepEqual([...(await program.runAsync({ runtime: "gpu", safe: false }))], [2, 4, 6]);
    assert.equal(program.profile!.backend, "webgl2");
    assert.equal(program.profile!.reason, 'runtime "gpu"; WebGPU skipped (WebGPU is not part of compute.js/lite)');
    await assert.rejects(program.runAsync({ runtime: "gpu", backend: "webgpu", safe: false }), /WebGPU is not part of compute.js\/lite/);
    const kept = program.run({ runtime: "gpu", keep: true, safe: false });
    assert.equal(kept.location, "webgl2");
    assert.deepEqual([...(await kept.readAsync())], [2, 4, 6]);
  });

  it("refuses a WebGPU entry point, and accepts its reset", () => {
    assert.throws(() => Compute.configure({ webgpu: { requestAdapter: async () => null } }), /WebGPU is not part of compute.js\/lite: import compute.js/);
    Compute.configure({ webgpu: undefined });
  });
});
