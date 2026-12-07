// Runs in a browser page after compute.min.js: every case computes on the GPU (WebGL) and on the CPU, and compares
// both to the expected values. scripts/browser.mjs reads the results from the page. It runs on index.html, then again
// on csp.html, served with a Content Security Policy that forbids eval and blob workers.
import type ComputeClass from "../../src/compute";
import type { IProfile, TypedArrayConstructor } from "../../src/compute";

declare const Compute: typeof ComputeClass;

interface IResult {
  name: string;
  ok: boolean;
  details?: string;
}

interface ICheck {
  /** Defaults to the CPU's result (then only the other backends are checked). */
  expected?: ArrayLike<number>;
  tolerance?: number;
  /** Has WGSL (transpiled, or given with wgsl()): runs on WebGPU too. */
  webgpu?: boolean;
  /** Transpiled: runs on CPU workers too. */
  workers?: boolean;
}

/** The page forbids eval: transpiled programs run the closure kernel, on the calling thread. */
const csp = location.pathname.includes("csp");
const results: IResult[] = [];
const queue: Array<() => Promise<void>> = [];

function same(actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance: number) {
  if (actual.length !== expected.length) {
    return `length ${actual.length} instead of ${expected.length}`;
  }
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i];
    const e = expected[i];
    const close = tolerance === 0 ? Object.is(a, e) || a === e : Math.abs(a - e) <= tolerance * Math.max(1, Math.abs(e));
    if (!close) {
      return `[${i}] is ${a} instead of ${e}`;
    }
  }
  return null;
}

/** Runs a case on every backend it supports and compares each result to the expected values. */
function check(name: string, make: () => ComputeClass, { expected, tolerance = 0, webgpu = false, workers = false }: ICheck = {}) {
  queue.push(async () => {
    let compute: ComputeClass | null = null;
    try {
      compute = make();
      const c = compute;
      const cpu = c.run({ runtime: "cpu", safe: false });
      const reference = expected || cpu;
      const runs: Array<[string, () => ArrayLike<number> | Promise<ArrayLike<number>>]> = [
        ["CPU", () => cpu],
        ["WebGL", () => c.run({ runtime: "gpu", backend: "webgl", safe: false })],
        ["WebGL 2", () => c.run({ runtime: "gpu", backend: "webgl2", safe: false })],
        ["WebGL 2 async", () => c.runAsync({ runtime: "gpu", backend: "webgl2", safe: false })],
      ];
      if (webgpu) {
        runs.push(["WebGPU", () => c.runAsync({ runtime: "gpu", backend: "webgpu", safe: false })]);
      }
      if (workers) {
        runs.push(["CPU workers", () => c.runAsync({ runtime: "cpu", threads: 3, safe: false })]);
      }
      const errors: string[] = [];
      for (const [backend, run] of runs) {
        if (backend === "CPU" && !expected) {
          continue;
        }
        try {
          const error = same(await run(), reference, tolerance);
          if (error) {
            errors.push(`${backend} ${error}`);
          }
        } catch (e) {
          errors.push(`${backend} threw ${String((e as Error).message || e).slice(0, 300)}`);
        }
      }
      results.push({ name, ok: errors.length === 0, details: errors.join("; ") || undefined });
    } catch (e) {
      results.push({ name, ok: false, details: String((e as Error).stack || e) });
    } finally {
      if (compute) {
        compute.destroy();
      }
    }
  });
}

/** A check of its own (chaining, profiles ...): throws on failure. */
function test(name: string, run: () => Promise<void>) {
  queue.push(async () => {
    try {
      await run();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, details: String((e as Error).stack || e) });
    }
  });
}

function assertSame(actual: ArrayLike<number>, expected: ArrayLike<number>, what: string) {
  const error = same(actual, expected, 0);
  if (error) {
    throw new Error(`${what}: ${error}`);
  }
}

const TYPES: Array<[TypedArrayConstructor, number[]]> = [
  [Float32Array, [0, 1, -1, 0.5, -123.456, 3.4e38, -3.4e38, 1.5e-38, 16777216, 16777217, 1 / 3, Math.PI, 2 ** -20, 65504.5]],
  [Int8Array, [0, 1, -1, 127, -128, 42, -42, 100]],
  [Uint8Array, [0, 1, 255, 128, 127, 200]],
  [Int16Array, [0, 1, -1, 32767, -32768, 256, -256, 12345]],
  [Uint16Array, [0, 1, 65535, 32768, 256, 54321]],
  [Int32Array, [0, 1, -1, 2147483647, -2147483648, 65536, -65537, 16777217, -16777217, 123456789]],
  [Uint32Array, [0, 1, 4294967295, 2147483648, 65536, 16777217, 3000000000]],
];

// 1. Every type survives a trip through the GPU, at every rank (inputs are packed 1, 2 or 4 per texel).
for (const [C, values] of TYPES) {
  for (let rank = 1; rank <= 8; rank++) {
    const length = 30;
    const shape = rank === 1 ? [length] : [...Array.from({ length: rank - 2 }, () => 1), 5, 6];
    const data = new C(length).map((_, i) => values[i % values.length]);
    check(`${C.name} rank ${rank} passthrough`, () =>
      new Compute().input("a", data, shape).output(C, [length]).cpu((m: any) => m.$a).gpu("return $a;").wgsl("return $a;"), { expected: data, webgpu: true });
  }
}

// 2. Coordinates and accessors at every rank.
for (let rank = 1; rank <= 8; rank++) {
  const shape = Array.from({ length: rank }, (_, i) => (i % 3) + 2);
  const length = shape.reduce((p, c) => p * c, 1);
  const keys = ["x", "y", "z", "w", "i", "i1", "i2", "i3"].slice(0, rank);
  const data = new Float32Array(length).map((_, i) => i * 1.5);
  const sum = keys.map((k, i) => `$a__coords.${k} * ${10 ** i}`).join(" + ");
  check(`rank ${rank} coordinates`, () =>
    new Compute().input("a", data, shape).output(Int32Array, [length])
      .cpu((m: any) => keys.reduce((s, k, i) => s + m.$a__coords[k] * 10 ** i, 0))
      .gpu(`return ${sum};`));
  check(`rank ${rank} index to coordinates to index`, () =>
    new Compute().input("a", data, shape).output(Float32Array, [length])
      .cpu((m: any) => m.$a__access_coords(m.$a__index_coords(length - 1 - m.thread)))
      .gpu(`return $a__access_coords($a__index_coords(${length - 1} - thread));`)
      .wgsl(`return $a__access_coords($a__index_coords(${length - 1} - thread));`),
    { expected: new Float32Array(length).map((_, i) => (length - 1 - i) * 1.5), webgpu: true });
}

// 3. Out of range reads clamp to the edges.
check("clamped access_index", () =>
  new Compute().input("a", new Int16Array([10, 20, 30, 40]), [4]).output(Int16Array, [8])
    .cpu((m: any) => m.$a__access_index(m.thread * 2 - 3))
    .gpu("return $a__access_index(thread * 2 - 3);"), { expected: [10, 10, 20, 40, 40, 40, 40, 40] });
check("clamped access_coords", () =>
  new Compute().input("a", new Float32Array([1, 2, 3, 4, 5, 6]), [2, 3]).output(Float32Array, [4])
    .cpu((m: any) => m.$a__access_coords({ x: m.thread - 1, y: 5 - m.thread * 3 }))
    .gpu("return $a__access_coords(ivec2(thread - 1, 5 - thread * 3));"), { expected: [3, 3, 4, 4] });
check("value beyond the input", () =>
  new Compute().input("a", new Uint8Array([7, 8]), [2]).output(Uint8Array, [5])
    .cpu((m: any) => m.$a).gpu("return $a;"), { expected: [7, 8, 8, 8, 8] });

// 4. Integer outputs wrap like typed arrays.
const WRAPS: Array<[number, number]> = [[37, 300], [9000, 70000], [300000000, 1800000000]];
for (const [C, [k, offset]] of [
  [Int8Array, WRAPS[0]],
  [Uint8Array, WRAPS[0]],
  [Int16Array, WRAPS[1]],
  [Uint16Array, WRAPS[1]],
  [Int32Array, WRAPS[2]],
  [Uint32Array, WRAPS[2]],
] as Array<[TypedArrayConstructor, [number, number]]>) {
  check(`${C.name} output wraps`, () =>
    new Compute().output(C, [12]).cpu((m) => m.thread * k - offset).gpu(`return thread * ${k} - ${offset};`).wgsl(`return thread * ${k} - ${offset};`),
    { expected: new C(12).map((_, t) => t * k - offset), webgpu: true });
}

// 5. Several inputs of different types and ranks, and a large output.
check("mixed inputs", () =>
  new Compute()
    .input("a", new Float32Array([0.5, 1.5, 2.5, 3.5, 4.5, 5.5]), [2, 3])
    .input("b", new Int8Array([-1, -2, -3, -4, -5, -6]), [6])
    .input("c", new Uint16Array([100, 200, 300, 400, 500, 600]), [1, 2, 3])
    .output(Float32Array, [6])
    .cpu((m: any) => m.$a + m.$b + m.$c)
    .gpu("return $a + float($b) + float($c);")
    .wgsl("return $a + f32($b) + f32($c);"), { expected: [99.5, 199.5, 299.5, 399.5, 499.5, 599.5], webgpu: true });
const big = new Float32Array(100003).map((_, i) => Math.fround(Math.sin(i) * 1000));
check("100003 floats", () =>
  Compute.transpile(`f32[${big.length}] (f32[${big.length}] a) { return @a; }`).input("a", big), { expected: big, webgpu: true, workers: true });
const bytes = new Uint8Array(70001).map((_, i) => (i * 7) % 256);
check("70001 bytes", () =>
  Compute.transpile(`u8[${bytes.length}] (u8[${bytes.length}] a) { return @a; }`).input("a", bytes), { expected: bytes, webgpu: true, workers: true });

// 6. Custom GLSL functions.
check("custom function", () =>
  new Compute().input("a", new Float32Array([1, 2, 3])).output(Float32Array, [3])
    .function("triple", "float", "(float x) { return x * 3.0; }")
    .cpu((m: any) => m.$a * 3).gpu("return triple($a);"), { expected: [3, 6, 9] });

// 7. Transpiled programs: GPU and CPU agree.
const transpiled: Array<[string, string, (c: ComputeClass) => ComputeClass, number?]> = [
  ["arithmetic and precedence", "f32[16] () { f32 t = float(thread); return t * 2.0 - 3.0 / (t + 1.0) + t ^ 2.0 - 7.0 % 3.0; }", (c) => c, 1e-5],
  ["integer division and mod", "i32[16] () { return (thread * 7 + 3) / 4 + imodish(thread); } ", (c) => c],
  ["loops with break and continue", `i32[12] () {
      i32 s = 0;
      for (i32 i = 0; i < 20; i++) {
        if (i % 3 == 0) { continue; }
        if (i > thread) { break; }
        s += i;
      }
      return s;
    }`, (c) => c],
  ["nested loops", `i32[6] () {
      i32 s = 0;
      for (i32 i = 0; i < 4; i++) {
        for (i32 j = 0; j < 4; j++) {
          if (j == i) { continue; }
          if (j > thread) { break; }
          s += i * 10 + j;
        }
      }
      return s;
    }`, (c) => c],
  ["conditions and ternaries", `f32[10] () {
      f32 r = 0.0;
      if (thread < 3) { r = 1.0; } else if (thread < 6) { r = 2.0; } else { r = thread == 9 ? 9.0 : 3.0; }
      return !(thread > 4) && true ? r : -r;
    }`, (c) => c],
  ["builtins", `f32[8] () {
      f32 t = float(thread) / 8.0;
      return sin(t) + cos(t) + exp2(t) + sqrt(t) + floor(t * 3.0) + ceil(t) + fract(t * 3.0) + abs(t - 0.5)
        + min(t, 0.3) + max(t, 0.6) + clamp(t, 0.2, 0.7) + mix(1.0, 2.0, t) + step(0.5, t) + pow(t, 2.0) + atan(t, 1.0);
    }`, (c) => c, 1e-4],
  ["vectors", `f32[6] (f32[2, 3] a) {
      vec3 v = vec3(@a, 2.0, float(thread));
      vec3 w = v * 2.0 + vec3(1.0);
      w.y += 1.0;
      ivec2 c = @a.coords;
      return length(w) + dot(v, w) + float(c.x * 10 + c.y) + distance(vec2(0.0), vec2(3.0, 4.0));
    }`, (c) => c.input("a", new Float32Array([1, 2, 3, 4, 5, 6])), 1e-5],
  ["struct vectors", `f32[4] () {
      vec5<f32> v = vec5(1.5);
      v.i = float(thread);
      ivec6 c = ivec6(1, 2, 3, 4, 5, thread);
      return v.x + v.i + float(c.i1 + c.w);
    }`, (c) => c],
  ["user functions with interpolates", `
    f32 scaled(f32 k) { return @a * k; }
    f32 twice(f32 x) { return x + x; }
    f32[4] (f32[4] a) { return twice(scaled(1.5)) + float(@a.coords#x); }`, (c) => c.input("a", new Float32Array([1, 2, 3, 4]))],
  ["mixed int and float", `f32[5] (i8[5] b) {
      i32 n = @b * 3;
      f32 x = n / 2;
      f32 y = float(n) / 2.0;
      n += 1.5;
      return x + y + float(n) + @b * 0.5;
    }`, (c) => c.input("b", new Int8Array([-7, -1, 0, 3, 100]))],
  ["increments", `i32[4] () {
      i32 a = thread;
      i32 b = a++;
      i32 c = ++a;
      a--;
      return a * 100 + b * 10 + c;
    }`, (c) => c],
  ["README example", `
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
            acc += l + float(r.x);
        }
        return acc + l + float(r_v);
    }`, (c) => c.input("left", new Float32Array(30).map((_, i) => i / 10)).input("right", new Int8Array(30).map((_, i) => i - 15)), 1e-5],
];
for (const [name, code, setup, tolerance] of transpiled) {
  const source = code.replace("imodish(thread)", "thread % 5");
  check(`transpiled ${name}`, () => setup(Compute.transpile(source)), { tolerance: tolerance || 0, webgpu: true, workers: true });
}

// 8. A transpiled program of every output type.
for (const native of ["f32", "i8", "i16", "i32", "u8", "u16", "u32"]) {
  check(`transpiled ${native} output`, () => Compute.transpile(`${native}[9] () { return thread * 3 - 10; }`), { webgpu: true, workers: true });
}

// 9. The transpiler's arrays, while loops, swizzles and builtins.
const features: Array<[string, string, number?]> = [
  ["arrays", `f32[8] () {
      f32 a[5] = {1.5, 2.5};
      vec2 v[3];
      for (i32 i = 0; i < 5; i++) { a[i] += float(i * thread); }
      v[thread % 3] = vec2(float(thread), 2.0);
      v[1].y += 1.0;
      a[thread] = a[thread - 1] * 2.0;
      return a[0] + a[4] + a[thread + 10] + v[thread % 3].x + v[1].y;
    }`],
  ["while loops and empty for parts", `i32[6] () {
      i32 n = thread;
      i32 steps = 0;
      while (n > 1) { n = n % 2 == 0 ? n / 2 : n * 3 + 1; steps++; }
      for (;;) { steps += 100; break; }
      i32 i = 0;
      for (; i < 3;) { i++; }
      return steps + i;
    }`],
  ["swizzles", `f32[4] (f32[2, 2] a) {
      vec4 c = vec4(1.0, 2.0, 3.0, float(thread));
      vec3 v = c.wzy;
      c.xy = v.zx * 2.0;
      c.zw += vec2(10.0);
      ivec2 p = @a.coords.yx;
      vec5<f32> s = vec5(1.0, 2.0, 3.0, 4.0, 5.0);
      vec2 t = s.wx;
      return c.x + c.y * 10.0 + c.z + c.w + c.b + float(p.x * 100) + t.x + t.y;
    }`],
  ["new builtins", `f32[8] () {
      f32 t = float(thread) / 4.0 - 1.0;
      vec3 a = vec3(t, 1.0, 2.0);
      vec3 c = cross(a, vec3(0.0, 1.0, 0.0));
      vec3 r = reflect(a, vec3(0.0, 1.0, 0.0));
      return mod(t * 3.0, 1.5) + round(t * 2.5) + trunc(t * 3.0) + smoothstep(-1.0, 1.0, t) + inversesqrt(t + 2.0)
        + radians(t * 90.0) + degrees(t) / 100.0 + atan(t, 2.0) + acos(t * 0.5) + c.x + c.z + r.y;
    }`, 1e-4],
  ["int arrays, compound assignments and increments", `i32[5] (i16[5] b) {
      i32 h[3] = {0, 0, 0};
      h[@b % 3] += @b;
      h[thread % 3] *= 2;
      h[1] %= 7;
      i32 k = 0;
      i32 j = k++ + ++k;
      ivec3 v = ivec3(h[0], h[1], h[2]);
      v.yz -= ivec2(1);
      return v.x * 100 + v.y * 10 + v.z + j;
    }`],
];
for (const [name, code, tolerance] of features) {
  check(`transpiled ${name}`, () => {
    const c = Compute.transpile(code);
    return code.includes("i16[5] b") ? c.input("b", new Int16Array([5, -4, 9, 1, 300])) : code.includes("[2, 2] a") ? c.input("a", new Float32Array(4)) : c;
  }, { tolerance: tolerance || 0, webgpu: true, workers: true });
}

// 10. GPU tensors feed other instances without leaving the GPU, and are read back.
const square = () => Compute.transpile("f32[6] (f32[6] x) { return @x * @x; }").input("x", new Float32Array([1, 2, 3, 4, 5, 6]));
const plus = () => Compute.transpile("f32[2, 3] (f32[2, 3] y) { return @y + float(@y.coords.x); }");
const chained = [1, 4, 9, 17, 26, 37];
for (const backend of ["webgl", "webgl2", "webgpu"] as const) {
  test(`chaining on ${backend}`, async () => {
    const a = square();
    const tensor = await a.runAsync({ runtime: "gpu", backend, keep: true, safe: false });
    if (tensor.location !== backend) {
      throw new Error(`the tensor is on ${tensor.location}`);
    }
    const b = plus().input("y", tensor);
    assertSame(await b.runAsync({ backend, safe: false }), chained, "chained output");
    if (b.profile?.reason !== 'input "y" is on the GPU' || b.profile.backend !== backend) {
      throw new Error(`profile ${JSON.stringify(b.profile)}`);
    }
    assertSame(await tensor.readAsync(), [1, 4, 9, 16, 25, 36], "readAsync");
    if (backend !== "webgpu") {
      assertSame(tensor.read(), [1, 4, 9, 16, 25, 36], "read");
      assertSame(b.run({ runtime: "cpu", safe: false }), chained, "CPU run of a GPU tensor");
    }
    tensor.destroy();
    a.destroy();
    b.destroy();
  });
}
test("a WebGPU tensor feeds WebGL and the CPU", async () => {
  const tensor = await square().runAsync({ runtime: "gpu", backend: "webgpu", keep: true, safe: false });
  const b = plus().input("y", tensor);
  assertSame(await b.runAsync({ backend: "webgl2", safe: false }), chained, "WebGL");
  assertSame(await b.runAsync({ runtime: "cpu", safe: false }), chained, "CPU");
  tensor.destroy();
});
test("a destroyed tensor cannot be read", async () => {
  const tensor = square().run({ runtime: "gpu", keep: true, safe: false });
  tensor.destroy();
  try {
    tensor.read();
  } catch (e) {
    return;
  }
  throw new Error("read() did not throw");
});

// 11. Profiles and backend choice.
test("profiles name the backend and the reason", async () => {
  const c = square();
  const profile = (): IProfile => c.profile as IProfile;
  await c.runAsync();
  if (profile().backend !== "cpu" || !/threshold of 4096/.test(profile().reason)) {
    throw new Error(`small run: ${JSON.stringify(profile())}`);
  }
  await c.runAsync({ threshold: 1 });
  if (profile().backend !== "webgpu" || !/over the threshold of 1/.test(profile().reason)) {
    throw new Error(`large run: ${JSON.stringify(profile())}`);
  }
  c.run({ threshold: 1 });
  if (profile().backend !== "webgl2") {
    throw new Error(`sync run: ${JSON.stringify(profile())}`);
  }
  const hand = new Compute().output(Float32Array, [4]).gpu("return float(thread);");
  await hand.runAsync({ runtime: "gpu" });
  const reason = (hand.profile as IProfile).reason;
  if ((hand.profile as IProfile).backend !== "webgl2" || !/WebGPU skipped \(The program has no WGSL/.test(reason)) {
    throw new Error(`hand-written GLSL: ${JSON.stringify(hand.profile)}`);
  }
});

if (csp) {
  test("eval is forbidden here, and workers fall back to the calling thread", async () => {
    let evaluates = true;
    try {
      new Function("return 1")();
    } catch (e) {
      evaluates = false;
    }
    if (evaluates) {
      throw new Error("the page allows eval");
    }
    const c = Compute.transpile("i32[70000] () { return thread % 1000; }");
    const out = await c.runAsync({ runtime: "cpu", threads: 3, safe: false });
    if (out[69999] !== 999 || (c.profile as IProfile).threads !== 1) {
      throw new Error(`workers: ${out[69999]} ${JSON.stringify(c.profile)}`);
    }
  });
}

(async () => {
  for (const run of queue) {
    await run();
  }
  Compute.release();
  const named = results.map((r) => (csp ? { ...r, name: `[CSP] ${r.name}` } : r));
  await fetch("/results", { method: "POST", body: JSON.stringify(named) });
  if (!csp) {
    location.href = "/csp.html";
  }
})();
