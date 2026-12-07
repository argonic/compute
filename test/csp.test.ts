// Transpiled programs where eval is forbidden, as under a Content Security Policy without 'unsafe-eval': `new Function`
// throws, so the CPU runs the closure kernel, on the calling thread.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import Compute from "../src";

const RealFunction = Function;
(globalThis as any).Function = new Proxy(RealFunction, {
  construct() {
    throw new EvalError("Refused to evaluate a string as JavaScript because 'unsafe-eval' is not allowed");
  },
  apply() {
    throw new EvalError("Refused to evaluate a string as JavaScript because 'unsafe-eval' is not allowed");
  },
});

describe("Compute without eval", () => {
  after(() => {
    (globalThis as any).Function = RealFunction;
    Compute.release();
  });

  it("cannot evaluate code here", () => {
    assert.throws(() => new Function("return 1"), EvalError);
  });

  it("runs transpiled programs with inputs, functions, loops, arrays and swizzles", () => {
    const program = Compute.transpile(`
      f32 weigh(f32 x, vec2 w) { return x * w.x + w.y; }
      f32[2, 3] (f32[2, 3] a, i8[3] b) {
        f32 acc[3] = {1.0};
        vec3 v = vec3(1.0, 2.0, 3.0);
        v.zx = v.xy * 2.0;
        i32 i = 0;
        while (i < 3) {
          acc[i] += float(@b.access_index(i));
          i++;
        }
        ivec2 c = @a.coords;
        return weigh(@a, vec2(2.0, 0.5)) + acc[c.y] + v.z + v.x + float(c.x);
      }`);
    program.input("a", new Float32Array([1, 2, 3, 4, 5, 6])).input("b", new Int8Array([10, -20, 30]));
    const out = program.run({ runtime: "cpu", safe: false });
    // acc = [11, -20, 30], v = (4, 2, 2): v.z + v.x = 6
    const acc = [11, -20, 30];
    assert.deepEqual([...out], [1, 2, 3, 4, 5, 6].map((a, t) => a * 2 + 0.5 + acc[t % 3] + 6 + Math.floor(t / 3)));
  });

  it("runs the README's fully featured example", () => {
    const c = Compute.transpile(`
      f32 custom_add(f32 a, f32 b) { return a + b; }
      f32 custom_add_mult(f32 a, f32 b) { return custom_add(a, b) * custom_add(a, b); }
      f32[5, 2, 3] (f32[5, 2, 3] left, right i8[5, 2, 3]) {
        f32 acc = 0.0;
        f32 l = @left;
        vec3<i8> r = @right.coords;
        vec3<i8> r_s = r + ivec3(1);
        i8 r_v = @right.access_coords(r_s);
        for (i8 a = 0; a < 10; a++) {
          if (a % 3 == 0) { continue; }
          if (a > 5) { break; }
          acc = a % 2 < 1 ? acc : custom_add_mult(acc, a);
          acc += l + r.x;
        }
        return acc + l + float(r_v);
      }`);
    const left = new Float32Array(30).map((_, i) => i / 10);
    const right = new Int8Array(30).map((_, i) => i - 15);
    const out = c.input("left", left).input("right", right).run({ runtime: "cpu", safe: false });
    const expected = [...left].map((l, t) => {
      const r = { x: Math.floor(t / 6), y: Math.floor((t % 6) / 3), z: t % 3 };
      const rv = right[Math.min(r.x + 1, 4) * 6 + Math.min(r.y + 1, 1) * 3 + Math.min(r.z + 1, 2)];
      let acc = 0;
      for (let a = 0; a < 10; a++) {
        if (a % 3 === 0) {
          continue;
        }
        if (a > 5) {
          break;
        }
        acc = a % 2 < 1 ? acc : (acc + a) * (acc + a);
        acc += l + r.x;
      }
      return Math.fround(acc + l + rv);
    });
    assert.deepEqual([...out], expected);
  });

  it("runs asynchronously on the calling thread: the workers would need eval too", async () => {
    const program = Compute.transpile("i32[100000] () { return thread * 2; }");
    const out = await program.runAsync({ runtime: "cpu", threads: 4, safe: false });
    assert.deepEqual([out[0], out[99999]], [0, 199998]);
    assert.equal(program.profile!.threads, 1);
  });
});
