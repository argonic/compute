// Runs in a browser page after compute.min.js: every case computes on the GPU (WebGL) and on the CPU, and compares
// both to the expected values. scripts/browser.mjs reads the results from the page.
import type ComputeClass from "../../src/compute";
import type { TypedArrayConstructor } from "../../src/compute";

declare const Compute: typeof ComputeClass;

interface IResult {
  name: string;
  ok: boolean;
  details?: string;
}

const results: IResult[] = [];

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

/** Runs a case on both runtimes. `expected` defaults to the CPU's result (then only the GPU is checked). */
function check(name: string, make: () => ComputeClass, expected?: ArrayLike<number>, tolerance = 0) {
  try {
    const compute = make();
    const cpu = compute.run({ runtime: "cpu", safe: false });
    const gpu = compute.run({ runtime: "gpu", safe: false });
    compute.destroy();
    const reference = expected || cpu;
    const errors = [
      expected ? same(cpu, reference, tolerance) : null,
      same(gpu, reference, tolerance),
    ];
    const details = errors[0] ? `CPU ${errors[0]}` : errors[1] ? `GPU ${errors[1]}` : undefined;
    results.push({ name, ok: !details, details });
  } catch (e) {
    results.push({ name, ok: false, details: String((e as Error).stack || e) });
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
      new Compute().input("a", data, shape).output(C, [length]).cpu((m: any) => m.$a).gpu("return $a;"), data);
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
      .gpu(`return $a__access_coords($a__index_coords(${length - 1} - thread));`),
    new Float32Array(length).map((_, i) => (length - 1 - i) * 1.5));
}

// 3. Out of range reads clamp to the edges.
check("clamped access_index", () =>
  new Compute().input("a", new Int16Array([10, 20, 30, 40]), [4]).output(Int16Array, [8])
    .cpu((m: any) => m.$a__access_index(m.thread * 2 - 3))
    .gpu("return $a__access_index(thread * 2 - 3);"), [10, 10, 20, 40, 40, 40, 40, 40]);
check("clamped access_coords", () =>
  new Compute().input("a", new Float32Array([1, 2, 3, 4, 5, 6]), [2, 3]).output(Float32Array, [4])
    .cpu((m: any) => m.$a__access_coords({ x: m.thread - 1, y: 5 - m.thread * 3 }))
    .gpu("return $a__access_coords(ivec2(thread - 1, 5 - thread * 3));"), [3, 3, 4, 4]);
check("value beyond the input", () =>
  new Compute().input("a", new Uint8Array([7, 8]), [2]).output(Uint8Array, [5])
    .cpu((m: any) => m.$a).gpu("return $a;"), [7, 8, 8, 8, 8]);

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
    new Compute().output(C, [12]).cpu((m) => m.thread * k - offset).gpu(`return thread * ${k} - ${offset};`),
    new C(12).map((_, t) => t * k - offset));
}

// 5. Several inputs of different types and ranks, and a large output.
check("mixed inputs", () =>
  new Compute()
    .input("a", new Float32Array([0.5, 1.5, 2.5, 3.5, 4.5, 5.5]), [2, 3])
    .input("b", new Int8Array([-1, -2, -3, -4, -5, -6]), [6])
    .input("c", new Uint16Array([100, 200, 300, 400, 500, 600]), [1, 2, 3])
    .output(Float32Array, [6])
    .cpu((m: any) => m.$a + m.$b + m.$c)
    .gpu("return $a + float($b) + float($c);"), [99.5, 199.5, 299.5, 399.5, 499.5, 599.5]);
const big = new Float32Array(100003).map((_, i) => Math.fround(Math.sin(i) * 1000));
check("100003 floats", () =>
  new Compute().input("a", big).output(Float32Array, [big.length]).cpu((m: any) => m.$a).gpu("return $a;"), big);
const bytes = new Uint8Array(70001).map((_, i) => (i * 7) % 256);
check("70001 bytes", () =>
  new Compute().input("a", bytes).output(Uint8Array, [bytes.length]).cpu((m: any) => m.$a).gpu("return $a;"), bytes);

// 6. Custom GLSL functions.
check("custom function", () =>
  new Compute().input("a", new Float32Array([1, 2, 3])).output(Float32Array, [3])
    .function("triple", "float", "(float x) { return x * 3.0; }")
    .cpu((m: any) => m.$a * 3).gpu("return triple($a);"), [3, 6, 9]);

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
  check(`transpiled ${name}`, () => setup(Compute.transpile(source)), undefined, tolerance || 0);
}

// 8. A transpiled program of every output type.
for (const native of ["f32", "i8", "i16", "i32", "u8", "u16", "u32"]) {
  check(`transpiled ${native} output`, () => Compute.transpile(`${native}[9] () { return thread * 3 - 10; }`));
}

const pre = document.createElement("pre");
pre.id = "results";
pre.textContent = JSON.stringify(results);
document.body.appendChild(pre);
