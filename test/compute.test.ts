import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import Compute, { Compute as Named, ICPUMap, IMethodsMap, IProfile, Tensor, TensorMetadata, TypedArray, Vector } from "../src";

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
    assert.throws(() => c.run({ runtime: "gpu", safe: false }), /WebGL is not available/);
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

describe("Compute: README backends", () => {
  after(() => Compute.release());

  it("runs the blur and chaining examples on the CPU", async () => {
    const size = 8;
    const blur = Compute.transpile(`f32[${size}, ${size}] (f32[${size}, ${size}] image) {
      ivec2 c = @image.coords;
      return (@image.access_coords(c - ivec2(1, 0)) + @image + @image.access_coords(c + ivec2(1, 0))) / 3.0;
    }`);
    const pixels = new Float32Array(size * size).map((_, i) => i);
    const output = await blur.input("image", pixels).runAsync();
    // c.x is the row: the neighbours are above and below, clamped at the edges
    assert.equal(output[9], Math.fround((1 + 9 + 17) / 3));
    assert.equal(output[1], Math.fround((1 + 1 + 9) / 3));
    assert.deepEqual([...(await blur.runAsync({ runtime: "cpu", threads: 4 }))], [...output]);
    blur.run({ threshold: 128 });
    assert.equal(blur.profile!.reason, 'input "image" has 256 bytes, over the threshold of 128; the GPU failed (WebGL is not available)');
    const data = new Float32Array(4096).map((_, i) => i);
    const a = Compute.transpile("f32[4096] (f32[4096] x) { return @x * 2.0; }").input("x", data);
    const b = Compute.transpile("f32[4096] (f32[4096] y) { return sqrt(@y); }");
    const tensor = await a.runAsync({ keep: true });
    const result = await b.input("y", tensor).runAsync();
    assert.equal(result[8], 4);
    tensor.destroy();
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

describe("Compute: tensors", () => {
  it("keeps CPU outputs as tensors that feed other instances with their shape", () => {
    const kept = Compute.transpile("i16[2, 3] () { return thread * 2; }").run({ runtime: "cpu", keep: true });
    assert.ok(kept instanceof Tensor);
    assert.equal(kept.location, "cpu");
    assert.deepEqual(kept.meta.shape, [2, 3]);
    const next = Compute.transpile("i16[2, 3] (i16[2, 3] a) { return @a + @a.coords.x; }").input("a", kept);
    assert.deepEqual(cpu(next), [0, 2, 4, 7, 9, 11]);
    // a declared input takes the tensor's shape when it has none
    const closure = new Compute().input("x", kept).output(Int16Array, [6]).cpu<{ x: 2 }>(({ $x, $x__coords }) => $x + $x__coords.y);
    assert.deepEqual(cpu(closure), [0, 3, 6, 6, 9, 12]);
  });

  it("reads asynchronously, and refuses reads after destroy", async () => {
    const kept = new Compute().output(Float32Array, [2]).cpu(({ thread }) => thread + 0.5).run({ runtime: "cpu", keep: true });
    assert.deepEqual([...(await kept.readAsync())], [0.5, 1.5]);
    kept.destroy();
    assert.throws(() => kept.read(), /The tensor was destroyed/);
    await assert.rejects(kept.readAsync(), /The tensor was destroyed/);
    assert.throws(() => new Compute().input("x", kept).output(Float32Array, [2]).run({ runtime: "cpu", safe: false }), /destroyed/);
  });

  it("refuses tensors shorter than the declared shape", () => {
    const kept = new Compute().output(Float32Array, [2]).run({ runtime: "cpu", keep: true });
    const c = new Compute().input("x", Float32Array, [4]);
    assert.throws(() => c.input("x", kept), /Input "x" has 2 items, its shape \[4\] needs 4/);
  });
});

describe("Compute: profiles", () => {
  it("is null before the first run, then says what ran and why", () => {
    const c = new Compute().output(Float32Array, [4]).cpu(({ thread }) => thread);
    assert.equal(c.profile, null);
    c.run({ runtime: "cpu" });
    const profile = c.profile as unknown as IProfile;
    assert.deepEqual([profile.runtime, profile.backend, profile.reason, profile.threads], ["cpu", "cpu", 'runtime "cpu"', 1]);
    for (const key of ["compile", "upload", "run", "read", "total"] as const) {
      assert.ok(profile[key] >= 0, key);
    }
    assert.ok(profile.total >= profile.run);
  });

  it("records the failure of a safe run", () => {
    const c = new Compute().output(Float32Array, [1]).cpu(() => {
      throw new Error("boom");
    });
    c.run({ runtime: "cpu" });
    assert.equal(c.profile!.reason, 'runtime "cpu"; failed (boom)');
  });

  it("records the fallback to the CPU without WebGL", () => {
    const c = new Compute().output(Float32Array, [2]).cpu(() => 1).gpu("return 1.0;");
    c.run({ runtime: "fallback" });
    assert.equal(c.profile!.reason, 'runtime "fallback"; the GPU failed (WebGL is not available)');
  });
});

describe("Compute: runAsync", () => {
  after(() => Compute.release());

  it("runs closures and transpiled programs on the CPU", async () => {
    const closure = new Compute().output(Float32Array, [3]).cpu(({ thread }) => thread * 2);
    assert.deepEqual([...(await closure.runAsync({ runtime: "cpu" }))], [0, 2, 4]);
    const program = Compute.transpile("f32[3] (f32[3] a) { return @a + 1.0; }").input("a", new Float32Array([1, 2, 3]));
    assert.deepEqual([...(await program.runAsync())], [2, 3, 4]);
    assert.equal(program.profile!.threads, 1);
    const kept = await program.runAsync({ runtime: "cpu", keep: true });
    assert.equal(kept.location, "cpu");
  });

  it("falls back to the CPU without a GPU, and returns zeros on failure unless safe is false", async () => {
    const program = Compute.transpile("f32[2] () { return 3.0; }");
    assert.deepEqual([...(await program.runAsync({ runtime: "fallback" }))], [3, 3]);
    assert.equal(program.profile!.reason, 'runtime "fallback"; the GPU failed (WebGL is not available)');
    assert.deepEqual([...(await program.runAsync({ runtime: "gpu", backend: "webgpu" }))], [0, 0]);
    await assert.rejects(program.runAsync({ runtime: "gpu", backend: "webgpu", safe: false }), /WebGPU is not available/);
  });

  it("splits transpiled programs across worker threads, with the same results", async () => {
    const source = `i32[1000] (i32[1000] a, f32[10, 10] m) {
      i32 sum = 0;
      for (i32 i = 0; i < 10; i++) { sum += int(@m.access_coords(ivec2(i, thread % 10))); }
      return @a * 3 + sum;
    }`;
    const a = new Int32Array(1000).map((_, i) => i - 500);
    const m = new Float32Array(100).map((_, i) => i % 7);
    const program = Compute.transpile(source).input("a", a).input("m", m);
    const single = program.run({ runtime: "cpu", safe: false });
    const parallel = await program.runAsync({ runtime: "cpu", threads: 3, safe: false });
    assert.equal(parallel.constructor, Int32Array);
    assert.deepEqual([...parallel], [...single]);
    assert.equal(program.profile!.threads, 3);
    // the workers stay ready for the next run
    assert.deepEqual([...(await program.runAsync({ runtime: "cpu", threads: 3, safe: false }))], [...single]);
  });

  it("uses every core for large outputs, and one thread for closures", async () => {
    const program = Compute.transpile("u8[70000] () { return thread % 256; }");
    const out = await program.runAsync({ runtime: "cpu", safe: false });
    assert.deepEqual([out[0], out[255], out[256], out[69999]], [0, 255, 0, 69999 % 256]);
    assert.ok(program.profile!.threads >= 1);
    const closure = new Compute().output(Float32Array, [4]).cpu(({ thread }) => thread);
    await closure.runAsync({ runtime: "cpu", threads: 4 });
    assert.equal(closure.profile!.threads, 1);
  });

  it("runs on the calling thread when the workers fail, and says why", async () => {
    const program = Compute.transpile("f32[8] (f32[8] a) { return @a; }").input("a", new Float32Array(8));
    // data the calling thread reads, but that cannot be copied into shared memory for the workers
    (program as any).inputs.a.data = { ...[1, 2, 3, 4, 5, 6, 7, 8], length: 8 };
    const out = await program.runAsync({ runtime: "cpu", threads: 2, safe: false });
    assert.deepEqual([...out], [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.match(program.profile!.reason, /^runtime "cpu"; the workers failed \(/);
    assert.equal(program.profile!.threads, 1);
  });
});

describe("Compute: configuration", () => {
  after(() => Compute.release());

  it("uses the WebGL factory and the WebGPU entry point it is given, until they are reset", async () => {
    let asked = 0;
    Compute.configure({
      webgl: () => {
        asked++;
        return null;
      },
      webgpu: {
        requestAdapter: async () => {
          asked += 10;
          return null;
        },
      },
    });
    const program = Compute.transpile("f32[2] () { return 1.0; }");
    assert.throws(() => program.run({ runtime: "gpu", safe: false }), /WebGL is not available/);
    await assert.rejects(program.runAsync({ runtime: "gpu", backend: "webgpu", safe: false }), /WebGPU is not available/);
    assert.equal(asked, 11);
    Compute.configure({ webgl: undefined, webgpu: undefined });
    Compute.configure({});
    assert.throws(() => program.run({ runtime: "gpu", safe: false }), /WebGL is not available/);
    assert.equal(asked, 11);
  });

  it("releases the transpiled programs: transpiling again works", () => {
    const code = "f32[1] () { return 2.0; }";
    Compute.transpile(code);
    Compute.release();
    assert.deepEqual(cpu(Compute.transpile(code)), [2]);
  });

  it("takes a WGSL body that replaces the transpiled one", async () => {
    const program = Compute.transpile("f32[2] () { return 1.0; }").wgsl("return 2.0;");
    assert.equal(program.wgsl("return 3.0;"), program);
    // the CPU kernel stays the transpiled one
    assert.deepEqual(cpu(program), [1, 1]);
  });
});
