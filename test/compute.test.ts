import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Compute, { Compute as Named, ICPUMap, IMethodsMap, TensorMetadata, TypedArray, Vector } from "../src/compute";

const cpu = (c: Compute) => [...c.run({ runtime: "cpu", safe: false })];

describe("Compute: exports", () => {
  it("exports the class as default and by name", () => {
    assert.equal(Named, Compute);
    assert.equal(typeof Compute.transpile, "function");
    assert.equal(typeof Compute.Transpile, "function");
    assert.equal(typeof Compute.tensor, "function");
  });
});

describe("Compute: output", () => {
  it("defaults to an empty float output", () => {
    const out = new Compute().run({ runtime: "cpu" });
    assert.equal(out.constructor, Float32Array);
    assert.equal(out.length, 0);
  });

  it("accepts a type, a shape or both in any order", () => {
    assert.equal(new Compute().output(Int8Array).run({ runtime: "cpu" }).constructor, Int8Array);
    assert.equal(new Compute().output([2, 3]).run({ runtime: "cpu" }).length, 6);
    assert.equal(new Compute().output(Uint16Array, [4]).run({ runtime: "cpu" }).constructor, Uint16Array);
    const c = new Compute().output([5], Int32Array);
    assert.deepEqual([c.run({ runtime: "cpu" }).constructor, c.run({ runtime: "cpu" }).length], [Int32Array, 5]);
    assert.equal(new Compute().output(new Uint8Array(3)).output([7]).run({ runtime: "cpu" }).constructor, Uint8Array);
  });

  it("sets a rank of ones from a number", () => {
    assert.equal(new Compute().output(3).run({ runtime: "cpu" }).length, 1);
  });

  it("keeps the type when only the shape changes and the shape when only the type changes", () => {
    const c = new Compute().output(Int16Array, [3]).output([4]);
    assert.equal(c.run({ runtime: "cpu" }).constructor, Int16Array);
    c.output(Float32Array);
    assert.equal(c.run({ runtime: "cpu" }).length, 4);
  });

  it("refuses invalid ranks, shapes and types", () => {
    assert.throws(() => new Compute().output(9), /Invalid rank 9/);
    assert.throws(() => new Compute().output(-1), /Invalid rank -1/);
    assert.throws(() => new Compute().output([2, -2]), /Invalid tensor shape/);
    assert.throws(() => new Compute().output(Float64Array as any), /Unsupported tensor type Float64Array/);
  });

  it("converts the computed values to the output type", () => {
    const run = (C: any, value: number) => new Compute().output(C, [1]).cpu(() => value).run({ runtime: "cpu" })[0];
    assert.equal(run(Uint8Array, 300), 44);
    assert.equal(run(Int8Array, 200), -56);
    assert.equal(run(Int16Array, 2.9), 2);
    assert.equal(run(Uint32Array, -1), 4294967295);
    assert.ok(Math.abs(run(Float32Array, 0.1) - 0.1) < 1e-7);
  });
});

describe("Compute: input", () => {
  it("validates names for GLSL", () => {
    for (const name of ["a", "input", "my_input", "x2", "A_b_C"]) {
      assert.doesNotThrow(() => new Compute().input(name, Float32Array, [1]), name);
    }
    for (const name of ["", "_a", "a_", "a__b", "2a", "a-b", "a b", "é"]) {
      assert.throws(() => new Compute().input(name, Float32Array, [1]), /Invalid input name/, name);
    }
  });

  it("declares types and shapes in any order", () => {
    const c = new Compute()
      .output(Float32Array, [2])
      .input("a", Int8Array, [2])
      .input("b", [2], Uint8Array)
      .input("c", new Int16Array([5, 6]), [2])
      .input("d", [2], new Int32Array([7, 8]))
      .cpu((m: any) => m.$a + m.$b + m.$c + m.$d);
    c.input("a", new Int8Array([1, 2])).input("b", new Uint8Array([3, 4]));
    assert.deepEqual(cpu(c), [16, 20]);
  });

  it("keeps the declared shape when the data comes later", () => {
    const c = new Compute()
      .input("a", Float32Array, [2, 3])
      .output(Float32Array, [6])
      .cpu((m: any) => m.$a__coords.y);
    c.input("a", new Float32Array(6));
    assert.deepEqual(cpu(c), [0, 1, 2, 0, 1, 2]);
  });

  it("infers [1, ..., length] for an input declared with a rank only", () => {
    const c = new Compute()
      .input("a", Float32Array, 2)
      .output(Float32Array, [4])
      .cpu((m: any) => m.$a * 10 + m.$a__coords.y);
    c.input("a", new Float32Array([1, 2, 3, 4]));
    assert.deepEqual(cpu(c), [10, 21, 32, 43]);
  });

  it("uses the output's shape for data of the output's length, else a flat shape", () => {
    const same = new Compute().output(Float32Array, [2, 2]).input("a", new Float32Array(4)).cpu((m: any) => m.$a__coords.x);
    assert.deepEqual(cpu(same), [0, 0, 1, 1]);
    const flat = new Compute().output(Float32Array, [2, 2]).input("a", new Float32Array(3)).cpu((m: any) => m.$a__coords.x);
    // the coordinates of the thread, beyond the input for thread 3
    assert.deepEqual(cpu(flat), [0, 1, 2, 3]);
  });

  it("uses the output's type and shape for a name alone", () => {
    const c = new Compute().output(Int8Array, [3]).input("a", 1);
    c.input("a", new Int8Array([1, 2, 3])).cpu((m: any) => m.$a);
    assert.deepEqual(cpu(c), [1, 2, 3]);
  });

  it("refuses data shorter than its shape", () => {
    assert.throws(() => new Compute().input("a", new Float32Array(5), [2, 3]), /Input "a" has 5 items, its shape \[2,3\] needs 6/);
  });

  it("accepts data longer than its shape", () => {
    const c = new Compute().input("a", new Float32Array([1, 2, 3, 4]), [2]).output(Float32Array, [3]).cpu((m: any) => m.$a);
    assert.deepEqual(cpu(c), [1, 2, 2]);
  });

  it("drops data that no longer fits a new shape or type", () => {
    const c = new Compute().input("a", new Float32Array(2)).output(Float32Array, [1]).cpu(() => 1);
    c.input("a", [3]);
    assert.throws(() => c.run({ runtime: "cpu", safe: false }), /Input "a" has no data/);
    c.input("a", new Float32Array(3));
    c.input("a", Int8Array);
    assert.throws(() => c.run({ runtime: "cpu", safe: false }), /Input "a" has no data/);
  });

  it("keeps data when redeclaring a compatible shape", () => {
    const c = new Compute().input("a", new Float32Array([1, 2, 3, 4])).output(Float32Array, [4]).cpu((m: any) => m.$a__coords.y);
    c.input("a", [2, 2]);
    assert.deepEqual(cpu(c), [0, 1, 0, 1]);
  });

  it("refuses invalid ranks", () => {
    assert.throws(() => new Compute().input("a", Float32Array, 1.5), /Invalid rank 1.5/);
  });
});

describe("Compute: CPU runs", () => {
  const input = new Float32Array([1, 2, 3, 4, 5, 6]);

  it("passes the thread and the interpolates of every input", () => {
    const seen: any[] = [];
    new Compute()
      .input("a", input, [2, 3])
      .output(Float32Array, [2])
      .cpu<{ a: 2 }>((map) => {
        seen.push({
          thread: map.thread,
          value: map.$a,
          coords: map.$a__coords,
          index: map.$a__access_index(4),
          coords4: map.$a__access_coords({ x: 1, y: 2 }),
          toCoords: map.$a__index_coords(5),
          toIndex: map.$a__coords_index({ x: 1, y: 1 }),
        });
        return 0;
      })
      .run({ runtime: "cpu", safe: false });
    assert.deepEqual(seen, [
      { thread: 0, value: 1, coords: { x: 0, y: 0 }, index: 5, coords4: 6, toCoords: { x: 1, y: 2 }, toIndex: 4 },
      { thread: 1, value: 2, coords: { x: 0, y: 1 }, index: 5, coords4: 6, toCoords: { x: 1, y: 2 }, toIndex: 4 },
    ]);
  });

  it("clamps reads beyond an input", () => {
    const c = new Compute().input("a", new Float32Array([1, 2]), [2]).output(Float32Array, [4]).cpu((m: any) => m.$a);
    assert.deepEqual(cpu(c), [1, 2, 2, 2]);
  });

  it("gives each thread its own map", () => {
    const maps: any[] = [];
    new Compute().output(Float32Array, [2]).cpu((m) => {
      maps.push(m);
      return 0;
    }).run({ runtime: "cpu" });
    assert.notEqual(maps[0], maps[1]);
    assert.deepEqual(maps.map((m) => m.thread), [0, 1]);
  });

  it("returns zeros on failure unless safe is false", () => {
    const c = new Compute().output(Float32Array, [3]).cpu(() => {
      throw new Error("boom");
    });
    assert.deepEqual([...c.run({ runtime: "cpu" })], [0, 0, 0]);
    assert.throws(() => c.run({ runtime: "cpu", safe: false }), /boom/);
  });

  it("falls back to the CPU without WebGL", () => {
    const c = new Compute().output(Float32Array, [2]).cpu((m) => m.thread + 1).gpu("return 1.0;");
    assert.deepEqual([...c.run()], [1, 2]);
    assert.deepEqual([...c.run({ runtime: "fallback" })], [1, 2]);
    assert.deepEqual([...c.run({ threshold: 1 })], [1, 2]);
    assert.deepEqual([...c.run({ runtime: "gpu" })], [0, 0]);
    assert.throws(() => c.run({ runtime: "gpu", safe: false }), /WebGL context cannot be created/);
  });

  it("returns zeros from a computation without a CPU closure", () => {
    assert.deepEqual([...new Compute().output(Float32Array, [2]).run({ runtime: "cpu" })], [0, 0]);
  });
});

describe("Compute: transpiler", () => {
  it("builds inputs, output and both programs", () => {
    const c = Compute.transpile("i16[2, 2] (f32[4] a, u8(1) b) { return int(@a) + int(@b); }");
    c.input("a", new Float32Array([1.5, 2.5, 3.5, 4.5])).input("b", new Uint8Array([10, 20, 30, 40]));
    const out = c.run({ runtime: "cpu", safe: false });
    assert.equal(out.constructor, Int16Array);
    assert.deepEqual([...out], [11, 22, 33, 44]);
  });

  it("works as a tagged template, interpolations included", () => {
    const size = 3;
    const factor = 2.5;
    const c = Compute.Transpile`f32[${size}] () { return float(thread) * ${factor}; }`;
    assert.deepEqual(cpu(c), [0, 2.5, 5]);
  });

  it("keeps backslashes of tagged templates", () => {
    const c = Compute.Transpile`f32[1] () { // a comment with \n inside
      return 1.0; }`;
    assert.deepEqual(cpu(c), [1]);
  });

  it("throws syntax errors", () => {
    assert.throws(() => Compute.transpile("f32[2] () { return 1.0 }"), /expected ";"/);
    assert.throws(() => Compute.transpile("f32[2] () { return x; }"), /Unknown variable "x"/);
  });

  it("runs the README's transpiler example", () => {
    const c = Compute.transpile(`
      f32(3) (f32(3) input) {
        i8 acc = 0;
        for (i8 a = 0; a < 10; a++) {
          acc = a % 2 < 1 ? 0 : acc + a;
        }
        return float(acc);
      }`);
    c.output([2, 2, 2]).input("input", new Float32Array(8));
    assert.deepEqual(cpu(c), [9, 9, 9, 9, 9, 9, 9, 9]);
  });

  it("runs the README's fully featured example", () => {
    const c = Compute.transpile(`
      f32 custom_add(f32 a, f32 b) {
        return a + b;
      }
      f32 custom_add_mult(f32 a, f32 b) {
        return custom_add(a, b) * custom_add(a, b);
      }
      f32[5, 2, 3] (f32[5, 2, 3] left, right i8[5, 2, 3]) {
        f32 acc = 0.0;
        f32 l = @left;
        vec3<i8> r = @right.coords;
        vec3<i8> r_s = r + ivec3(1);
        i8 r_v = @right.access_coords(r_s);
        for (i8 a = 0; a < 10; a++) {
          if (a % 3 == 0) {
            continue;
          }
          if (a > 5) {
            break;
          }
          acc = a % 2 < 1 ? acc : custom_add_mult(acc, a);
          acc += l + r.x;
        }
        return acc + l + float(r_v);
      }`);
    const left = new Float32Array(30).map((_, i) => i / 10);
    const right = new Int8Array(30).map((_, i) => i - 15);
    c.input("left", left).input("right", right);
    const out = c.run({ runtime: "cpu", safe: false });
    // the same computation, written in JavaScript
    const expected = [...left].map((l, t) => {
      const r = { x: Math.floor(t / 6), y: Math.floor((t % 6) / 3), z: t % 3 };
      const s = { x: Math.min(r.x + 1, 4), y: Math.min(r.y + 1, 1), z: Math.min(r.z + 1, 2) };
      const rv = right[s.x * 6 + s.y * 3 + s.z];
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
});

describe("Compute: README API", () => {
  it("runs the get started steps", () => {
    const instance = new Compute();
    instance.input("input", Uint8Array, [2, 5, 3]);
    instance.output(Uint8Array, [2, 5, 3]);
    instance.cpu<{ input: 3 }>(({ $input }) => $input);
    instance.gpu("return $input;");
    const input = new Uint8Array(5 * 3 * 2).map(() => Math.floor(Math.random() * 100));
    instance.input("input", input);
    assert.deepEqual([...instance.run()], [...input]);
  });

  it("runs the chained example", () => {
    const input = new Uint8Array(5 * 3 * 2).map((_, i) => i * 3);
    const result = new Compute()
      .input("input", Uint8Array, [5, 3, 2])
      .output(Float32Array, [5, 3, 2])
      .cpu<{ input: 3 }>(({ $input }) => $input)
      .gpu("return float($input);")
      .input("input", input)
      .run();
    assert.equal(result.constructor, Float32Array);
    assert.deepEqual([...result], [...input]);
  });
});

describe("Compute: typings", () => {
  it("types the interpolates of the CPU closure", () => {
    new Compute().cpu<{ a: 3; b: 1 }>((map) => {
      const value: number = map.$a + map.$b + map.thread;
      const coords: { x: number; y: number; z: number } = map.$a__coords;
      const b: { x: number } = map.$b__index_coords(0);
      const index: number = map.$a__coords_index({ x: 1, y: 2, z: 3 }) + map.$b__access_coords({ x: 0 });
      // @ts-expect-error a rank 3 input has no w coordinate
      map.$a__coords.w;
      // @ts-expect-error there is no input c
      map.$c;
      // @ts-expect-error access_index takes an index
      map.$a__access_index({ x: 1 });
      return value + coords.z + b.x + index;
    });
    const map: ICPUMap = { thread: 0 };
    const methods: IMethodsMap<{ x: 2 }> = {
      $x: 1,
      $x__coords: { x: 0, y: 0 },
      $x__access_index: () => 0,
      $x__access_coords: () => 0,
      $x__index_coords: () => ({ x: 0, y: 0 }),
      $x__coords_index: () => 0,
    };
    const v8: Vector<8> = { x: 0, y: 0, z: 0, w: 0, i: 0, i1: 0, i2: 0, i3: 0 };
    const v7: Vector<7> = { x: 0, y: 0, z: 0, w: 0, i: 0, i1: 0, i2: 0 };
    const meta: TensorMetadata = Compute.tensor(Uint32Array, [1]);
    const typed: TensorMetadata["typed"] = "uint32";
    const out: TypedArray = new Compute().run();
    assert.ok(map && methods && v8 && v7 && meta.typed === typed && out);
  });
});
