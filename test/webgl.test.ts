import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import Compute, { logShaderSourceAndInfoLog, Tensor, TypedArrayConstructor } from "../src";
import { tensor } from "../src/tensor";
import { fragmentShader, getDevice, header, inputName } from "../src/webgl";
import { encodePixels, FakeGL, FakeGL2, IFakeWebGL, installFakeWebGL } from "./helpers/fake-gl";

let fake: IFakeWebGL | null = null;

function uninstall() {
  if (fake) {
    fake.restore();
    fake = null;
  }
  Compute.release();
}

function install(setup?: (gl: FakeGL) => void, version: 0 | 1 | 2 = 1) {
  uninstall();
  fake = installFakeWebGL(setup, version);
  return fake;
}

/** The fragment shader of the last compilation. */
const lastFragment = (gl: FakeGL) => gl.sources[gl.sources.length - 1];

/** Makes draws write `values` as the output of type C. */
const renders = (values: number[], C: TypedArrayConstructor = Float32Array) => (gl: FakeGL) => {
  gl.render = (w, h) => encodePixels(values, C, w, h);
};

function quiet<T>(f: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return f();
  } finally {
    console.log = log;
  }
}

const gpu = { runtime: "gpu", safe: false } as const;

describe("fragment shader", () => {
  const inputs = [
    { name: "a", constructor: Float32Array, rank: 1 },
    { name: "b", constructor: Int8Array, rank: 3 },
    { name: "c", constructor: Uint16Array, rank: 6 },
    { name: "d", constructor: Int32Array, rank: 3 },
  ];
  const functions = [{ name: "twice", result: "float", code: "(float x) {\n  return x * 2.0;\n}" }];
  const source = fragmentShader(inputs, tensor(Float32Array, [4]), functions, "return 1.0;");
  const source2 = fragmentShader(inputs, tensor(Float32Array, [4]), functions, "return 1.0;", 2);

  it("asks for high precision, in GLSL ES 1.00 for WebGL and 3.00 for WebGL 2", () => {
    assert.ok(source.startsWith("#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\nprecision highp int;"));
    assert.ok(source2.startsWith("#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\nout vec4 o_color;"));
  });

  it("declares the struct vectors", () => {
    for (const name of ["ivec1", "ivec5", "ivec6", "ivec7", "ivec8", "vec1", "vec5", "vec6", "vec7", "vec8"]) {
      assert.ok(source.includes(`struct ${name} {`), name);
    }
    assert.ok(source.includes("struct ivec8 { int x; int y; int z; int w; int i; int i1; int i2; int i3; };"));
  });

  it("declares the uniforms of every input under names no two inputs share", () => {
    for (const { name, rank } of inputs) {
      for (const [prefix, type] of [["T", "sampler2D"], ["W", "int"], ["H", "int"], ["N", "int"], ["S", `ivec${rank}`], ["D", `ivec${rank}`]]) {
        assert.ok(source.includes(`uniform ${type} ${inputName(prefix, name)};`), `${prefix} ${name}`);
      }
    }
    assert.equal(inputName("T", "ab"), "T2_ab");
    assert.notEqual(inputName("V", "a_1"), inputName("V1_a", "1"));
  });

  it("defines the helpers of each rank once", () => {
    assert.equal(source.split("int coordsToIndex3(").length, 2);
    assert.ok(source.includes("int coordsToIndex1("));
    assert.ok(source.includes("ivec6 indexToCoords6("));
  });

  it("decodes each input from its packed bytes, with its sign", () => {
    assert.ok(source.includes("float V1_a(int index) {\n  index = clampIndex(index, N1_a);\n  vec4 color = texel(index / 1, T1_a, W1_a, H1_a);\n  return rgbaToFloat(color);"));
    assert.ok(source.includes("texel(index / 4, T1_b, W1_b, H1_b);\n  return rgbaToLowInt(color, (index - (index / 4) * 4), true);"));
    assert.ok(source.includes("return rgbaToMediumInt(color, (index - (index / 2) * 2), false);"));
    assert.ok(source.includes("return rgbaToHighInt(color);"));
    assert.ok(source2.includes("uint w = word(T1_a, index / 1, W1_a);\n  return uintBitsToFloat(w);"));
    assert.ok(source2.includes("int v = int(w >> uint((index - (index / 4) * 4) * 8)) & 255;\n  return (v ^ 128) - 128;"));
    assert.ok(source2.includes("int v = int(w >> uint((index - (index / 2) * 2) * 16)) & 65535;\n  return v;"));
    assert.ok(source2.includes("uint w = word(T1_d, index / 1, W1_d);\n  return int(w);"));
  });

  it("declares then defines the user functions", () => {
    assert.ok(source.includes("float twice(float x);"));
    assert.ok(source.includes("float twice(float x) {\n  return x * 2.0;\n}"));
  });

  it("packs the output: userCode runs once per item of the texel", () => {
    const main = (C: TypedArrayConstructor, version: 1 | 2) =>
      fragmentShader([], tensor(C, [1]), [], "", version).split("void main() {\n")[1].trim().split("\n").map((l) => l.trim());
    assert.deepEqual(main(Float32Array, 1), ["int t = (int(gl_FragCoord.x) + int(gl_FragCoord.y) * u_width) * 1;", "gl_FragColor = floatToRgba(userCode(t));", "}"]);
    assert.equal(main(Int32Array, 1)[1], "gl_FragColor = highIntToRgba(userCode(t));");
    assert.equal(main(Uint16Array, 1)[1], "gl_FragColor = vec4(mediumIntToBytes(userCode(t)), mediumIntToBytes(userCode(t + 1)));");
    assert.equal(main(Int8Array, 1)[0], "int t = (int(gl_FragCoord.x) + int(gl_FragCoord.y) * u_width) * 4;");
    assert.equal(main(Int8Array, 1)[1], "gl_FragColor = vec4(lowIntToByte(userCode(t)), lowIntToByte(userCode(t + 1)), lowIntToByte(userCode(t + 2)), lowIntToByte(userCode(t + 3)));");
    assert.equal(main(Float32Array, 2)[1], "o_color = bytes(floatBitsToUint(userCode(t)));");
    assert.equal(main(Uint32Array, 2)[1], "o_color = bytes(uint(userCode(t)));");
    assert.equal(main(Int16Array, 2)[1], "o_color = bytes((uint(userCode(t)) & 65535u) << 0 | (uint(userCode(t + 1)) & 65535u) << 16);");
    assert.ok(fragmentShader([], tensor(Int8Array, [1]), [], "").includes("int userCode(int thread)"));
  });

  it("uses no identifier reserved by GLSL", () => {
    for (const s of [source, source2]) {
      assert.ok(!/__/.test(s));
      assert.ok(!/\bgl_(?!FragCoord|FragColor|Position|FRAGMENT_PRECISION_HIGH)/.test(s));
    }
  });

  it("extracts function prototypes", () => {
    assert.equal(header("(float a, int b) {\n return a; }"), "(float a, int b)");
    assert.equal(header("  (float a) { return a; }"), "(float a)");
    assert.equal(header("(float a)"), "(float a)");
  });
});

describe("WebGL contexts", () => {
  afterEach(uninstall);

  it("creates none without a factory, a DOM or an OffscreenCanvas", () => {
    uninstall();
    assert.equal(getDevice(), null);
    const compute = new Compute().output(Float32Array, [2]).gpu("return 1.0;");
    assert.throws(() => compute.run(gpu), /WebGL is not available/);
    assert.throws(() => compute.run({ ...gpu, backend: "webgl2" }), /WebGL 2 is not available/);
    assert.throws(() => compute.run({ ...gpu, backend: "webgpu" }), /WebGPU runs with runAsync\(\)/);
  });

  it("creates none when the factory gives no context", () => {
    install(undefined, 0);
    assert.equal(getDevice(), null);
  });

  it("asks the factory for an exact, non antialiased context, once for every instance", () => {
    const f = install();
    new Compute().output(Float32Array, [1]).gpu("return 1.0;");
    new Compute().output(Float32Array, [1]).gpu("return 2.0;");
    assert.equal(f.contexts(), 1);
    assert.deepEqual(f.attributes(), {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    });
    // one triangle covering the viewport, tightly packed rows both ways
    assert.deepEqual(f.gl.calls.find((c) => c[0] === "bufferData"), ["bufferData", [-1, -1, 3, -1, -1, 3]]);
    assert.ok(f.gl.calls.some((c) => c[0] === "pixelStorei" && c[1] === f.gl.UNPACK_ALIGNMENT && c[2] === 1));
    assert.ok(f.gl.calls.some((c) => c[0] === "pixelStorei" && c[1] === f.gl.PACK_ALIGNMENT && c[2] === 1));
  });

  it("uses a WebGL 2 context as WebGL 2 only", () => {
    const f = install(undefined, 2);
    assert.equal(getDevice()?.version, 2);
    assert.equal(getDevice(1), null);
    new Compute().output(Float32Array, [1]).gpu("return 1.0;");
    assert.ok(f.gl.sources[0].startsWith("#version 300 es\nin vec2 p;"));
    assert.ok(lastFragment(f.gl).startsWith("#version 300 es\n"));
  });

  it("prefers an OffscreenCanvas, then a DOM canvas, of the version asked", () => {
    const g = globalThis as any;
    const gl = new FakeGL();
    const gl2 = new FakeGL2();
    const asked: string[] = [];
    g.OffscreenCanvas = class {
      getContext(type: string) {
        asked.push(type);
        return type === "webgl2" ? gl2 : gl;
      }
    };
    try {
      assert.equal(getDevice()?.gl, gl2);
      assert.equal(getDevice(1)?.gl, gl);
      assert.deepEqual(asked, ["webgl2", "webgl"]);
      Compute.release();
      g.OffscreenCanvas = class {
        getContext() {
          throw new Error("unsupported");
        }
      };
      g.document = { createElement: () => ({ getContext: (type: string) => (type === "webgl" ? gl : null) }) };
      assert.equal(getDevice()?.gl, gl);
      assert.equal(getDevice(2), null);
      Compute.release();
      // a "webgl2" request answered by a WebGL 1 context is no WebGL 2
      g.document = { createElement: () => ({ getContext: () => gl }) };
      assert.equal(getDevice(2), null);
    } finally {
      delete g.OffscreenCanvas;
      delete g.document;
    }
  });

  it("creates a new context when the previous one was lost", () => {
    const f = install();
    const compute = new Compute().output(Float32Array, [1]).gpu("return 1.0;");
    f.gl.lost = true;
    compute.run(gpu);
    assert.equal(f.contexts(), 2);
  });

  it("loses the contexts on Compute.release, and creates them again on the next run", () => {
    const f = install();
    const compute = new Compute().output(Float32Array, [1]).gpu("return 1.0;");
    const first = f.gl;
    Compute.release();
    assert.equal(first.lost, true);
    compute.run(gpu);
    assert.equal(f.contexts(), 2);
    assert.equal(f.gl.count("createProgram"), 1);
  });
});

describe("WebGL runs", () => {
  afterEach(uninstall);

  it("precompiles in gpu() and draws one texel per 4 bytes of output", () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const f = install(renders(values));
    const compute = new Compute().output(Float32Array, [10]).gpu("return float(thread);");
    assert.equal(f.gl.count("createProgram"), 1);
    const out = compute.run(gpu);
    assert.deepEqual([...out], values);
    assert.equal(out.constructor, Float32Array);
    assert.equal(f.gl.uniforms.u_width, 3);
    assert.deepEqual(f.gl.calls.find((c) => c[0] === "viewport"), ["viewport", 3, 4]);
    assert.deepEqual(f.gl.calls.find((c) => c[0] === "readPixels"), ["readPixels", 3, 4]);
    assert.deepEqual(f.gl.calls.find((c) => c[0] === "drawArrays"), ["drawArrays", 0, 3]);
    assert.deepEqual(f.gl.calls.find((c) => c[0] === "bindAttribLocation"), ["bindAttribLocation", 0, "p"]);
    assert.equal(f.gl.count("createProgram"), 1);
    assert.deepEqual(compute.profile && [compute.profile.runtime, compute.profile.backend], ["gpu", "webgl"]);
  });

  for (const [C, values] of [
    [Int8Array, [-128, -1, 0, 127, 5, 6]],
    [Uint8Array, [0, 255, 128, 1, 2]],
    [Int16Array, [-32768, -1, 32767]],
    [Uint16Array, [0, 1, 65535, 300]],
    [Int32Array, [-2147483648, -1, 1, 2147483647]],
    [Uint32Array, [0, 4294967295, 65536]],
  ] as Array<[TypedArrayConstructor, number[]]>) {
    it(`reads ${C.name} outputs back from packed texels`, () => {
      const f = install(renders(values, C));
      const out = new Compute().output(C, [values.length]).gpu("return thread;").run(gpu);
      assert.deepEqual([...out], values);
      assert.equal(out.constructor, C);
      const texels = Math.ceil(values.length / (4 / tensor(C, [1]).bytes));
      const [, w, h] = f.gl.calls.find((c) => c[0] === "readPixels") as [string, number, number];
      assert.ok(w * h >= texels && w * h < texels + w);
    });
  }

  it("shares programs across instances, keeps the failures, and evicts the least recently used", () => {
    const f = install();
    const a = new Compute().output(Float32Array, [2]).input("x", new Float32Array(2)).gpu("return $x;");
    const b = new Compute().output(Float32Array, [2]).input("x", new Float32Array([5, 6])).gpu("return $x;");
    a.run(gpu);
    b.run(gpu);
    assert.equal(f.gl.count("createProgram"), 1);
    b.gpu("return $x * 2.0;");
    assert.equal(f.gl.count("createProgram"), 2);
    b.output(Int8Array, [2]);
    b.run(gpu);
    assert.equal(f.gl.count("createProgram"), 3);
    assert.equal(f.gl.count("deleteProgram"), 0);
    for (let i = 0; i < 62; i++) {
      new Compute().output(Float32Array, [1]).gpu(`return ${i}.0;`);
    }
    assert.equal(f.gl.count("deleteProgram"), 1);
    assert.equal(f.contexts(), 1);
  });

  it("uploads each input as its bytes, with its uniforms, and reuses its texture", () => {
    const f = install();
    const data = new Float32Array([9, 9, 1, 2, 3, 4, 5, 6]).subarray(2);
    const compute = new Compute()
      .input("a", data, [2, 3])
      .input("b", new Int8Array([1, -2, 3]), [3])
      .input("c", new Uint16Array(32), [2, 2, 2, 2, 2])
      .output(Float32Array, [6])
      .gpu("return $a;");
    compute.run(gpu);
    const u = f.gl.uniforms;
    assert.deepEqual([u.T1_a, u.T1_b, u.T1_c], [0, 1, 2]);
    assert.deepEqual([u.W1_a, u.H1_a, u.N1_a], [2, 3, 6]);
    assert.deepEqual(u.S1_a, [2, 3]);
    assert.deepEqual(u.D1_a, [3, 1]);
    // rank 1 and rank 5 are structs: one uniform per field
    assert.equal(u["S1_b.x"], 3);
    assert.equal(u["D1_b.x"], 1);
    assert.deepEqual(["x", "y", "z", "w", "i"].map((k) => u[`S1_c.${k}`]), [2, 2, 2, 2, 2]);
    assert.deepEqual(["x", "y", "z", "w", "i"].map((k) => u[`D1_c.${k}`]), [16, 8, 4, 2, 1]);
    // the subarray's own bytes; 4 int8 or 2 int16 per texel, padded
    const [a, b, c] = f.gl.textures;
    assert.deepEqual([a.width, a.height], [2, 3]);
    assert.deepEqual([...new Float32Array(a.pixels!.slice().buffer)], [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([b.width, b.height], [1, 1]);
    assert.deepEqual([...b.pixels!], [1, 254, 3, 0]);
    assert.deepEqual([c.width, c.height], [4, 4]);
    // same sizes: the textures are written again; another size: replaced
    const created = f.gl.textures.length;
    compute.input("b", new Int8Array([7, 7, 7]), [3]).run(gpu);
    assert.equal(f.gl.textures.length, created);
    assert.deepEqual([...b.pixels!], [7, 7, 7, 0]);
    assert.equal(f.gl.count("getUniformLocation"), Object.keys(u).length);
    compute.input("b", new Int8Array(40), [40]).run(gpu);
    assert.equal(f.gl.textures.length, created + 1);
    assert.ok(f.gl.calls.some((c) => c[0] === "deleteTexture" && c[1] === b.id));
  });

  it("replaces the interpolates of the GPU code and functions, names that share a prefix included", () => {
    const f = install();
    new Compute()
      .input("a", Float32Array, [4])
      .input("ab", Float32Array, [2, 2])
      .output(Float32Array, [4])
      .function("f", "float", "(int thread) { return $ab + float($a__coords.x); }")
      .gpu(`return $a + $ab + $a__access_index(1) + $ab__access_coords(ivec2(0, 1))
        + float($ab__coords_index($ab__index_coords(2))) + float($ab__coords.y) + $zz + f(thread);`);
    const source = lastFragment(f.gl);
    const body = source.slice(source.indexOf("userCode(int thread) {"));
    assert.ok(body.includes("return V1_a(thread) + V2_ab(thread) + V1_a(1) + C2_ab(ivec2(0, 1))"));
    assert.ok(body.includes("float(Y2_ab(X2_ab(2))) + float(X2_ab(thread).y) + $zz + f(thread);"));
    assert.ok(source.includes("float f(int thread) { return V2_ab(thread) + float(X1_a(thread).x); }"));
  });

  it("needs the data of every input, of rank 1 at least", () => {
    install();
    const compute = new Compute().input("a", Float32Array, [2]).output(Float32Array, [2]).gpu("return $a;");
    assert.throws(() => compute.run(gpu), /Input "a" has no data/);
    assert.throws(() => compute.run({ runtime: "cpu", safe: false }), /Input "a" has no data/);
    const scalar = new Compute().input("a", Float32Array, 0).output(Float32Array, [1]);
    assert.throws(() => scalar.gpu("return 1.0;").run(gpu), /rank 0/);
  });

  it("falls back to the CPU when the shader does not compile, and remembers the failure for every instance", () => {
    const f = install((gl) => {
      gl.compiles = false;
    });
    const compute = quiet(() => new Compute().output(Float32Array, [2]).cpu(({ thread }) => thread + 1).gpu("broken"));
    assert.equal(f.gl.count("createShader"), 2);
    // the vertex shader of the failed attempt was released
    assert.equal(f.gl.count("deleteShader"), 2);
    assert.deepEqual([...compute.run({ runtime: "fallback" })], [1, 2]);
    assert.match(compute.profile!.reason, /^runtime "fallback"; the GPU failed \(WebGL fragment shader cannot be compiled: ERROR: 0:2/);
    assert.deepEqual([...compute.run({ runtime: "gpu" })], [0, 0]);
    assert.match(compute.profile!.reason, /; failed \(WebGL fragment shader/);
    assert.throws(() => compute.run(gpu), /WebGL fragment shader cannot be compiled: ERROR: 0:2/);
    assert.throws(() => new Compute().output(Float32Array, [2]).gpu("broken").run(gpu), /cannot be compiled/);
    assert.equal(f.gl.count("createShader"), 2);
  });

  it("falls back to the CPU when the program does not link", () => {
    install((gl) => {
      gl.links = false;
    });
    const compute = new Compute().output(Float32Array, [2]).cpu(({ thread }) => thread * 3).gpu("return 1.0;");
    assert.throws(() => compute.run(gpu), /cannot be linked: link error/);
    assert.deepEqual([...compute.run({ runtime: "fastest", threshold: 1 })], [0, 3]);
  });

  it("falls back to the CPU when a texture is too large or cannot be rendered into", () => {
    install((gl) => {
      gl.maxSize = 2;
    });
    const compute = new Compute().output(Float32Array, [100]).cpu(({ thread }) => thread).gpu("return 1.0;");
    assert.throws(() => compute.run(gpu), /A 10x10 texture exceeds the WebGL limit of 2/);
    assert.equal(compute.run({ runtime: "fallback" })[99], 99);
    install((gl) => {
      gl.complete = false;
    });
    assert.throws(() => compute.run(gpu), /WebGL cannot render into the output texture/);
  });

  it("releases its textures on destroy, keeping the shared context and programs", () => {
    const f = install();
    const compute = new Compute().input("a", new Float32Array(4)).output(Float32Array, [4]).gpu("return $a;");
    compute.run(gpu);
    assert.equal(compute.destroy(), compute);
    assert.equal(f.gl.lost, false);
    assert.equal(f.gl.count("deleteTexture"), 2);
    assert.equal(f.gl.count("deleteProgram"), 0);
    compute.run(gpu);
    assert.equal(f.contexts(), 1);
    assert.equal(f.gl.count("createProgram"), 1);
    assert.equal(f.gl.textures.length, 4);
    assert.equal(new Compute().destroy() instanceof Compute, true);
  });

  it("picks the GPU above the threshold and the CPU below it, and says why", () => {
    const f = install(renders([7, 7, 7, 7]));
    const compute = new Compute().output(Float32Array, [4]).cpu(() => 1).gpu("return 7.0;");
    assert.deepEqual([...compute.run()], [1, 1, 1, 1]);
    assert.equal(compute.profile!.reason, "no input or output is over the threshold of 4096 bytes");
    assert.deepEqual([...compute.run({ threshold: 15 })], [7, 7, 7, 7]);
    assert.equal(compute.profile!.reason, "the output has 16 bytes, over the threshold of 15");
    assert.deepEqual([...compute.run({ threshold: 16 })], [1, 1, 1, 1]);
    compute.input("big", new Float32Array(2000));
    assert.deepEqual([...compute.run()], [7, 7, 7, 7]);
    assert.equal(compute.profile!.reason, 'input "big" has 8000 bytes, over the threshold of 4096');
    assert.equal(f.gl.count("drawArrays"), 2);
  });

  it("falls back to the GPU when the CPU fails", () => {
    install(renders([5, 5]));
    const compute = new Compute().output(Float32Array, [2]).cpu(() => {
      throw new Error("cpu");
    }).gpu("return 5.0;");
    assert.deepEqual([...compute.run({ runtime: "fastest" })], [5, 5]);
    assert.equal(compute.profile!.reason, "no input or output is over the threshold of 4096 bytes; the CPU failed (cpu)");
  });

  it("runs transpiled programs through the GPU path", () => {
    const f = install(renders([2, 4, 6]));
    const compute = Compute.transpile("f32 twice(f32 x) { return x * 2.0; } f32[3] (f32[3] a) { return twice(@a); }");
    compute.input("a", new Float32Array([1, 2, 3]));
    assert.deepEqual([...compute.run(gpu)], [2, 4, 6]);
    const source = lastFragment(f.gl);
    assert.ok(source.includes("float user_func_twice(int thread, float x);"));
    assert.ok(source.includes("return user_func_twice(thread, V1_a(thread));"));
  });
});

describe("WebGL tensors", () => {
  afterEach(uninstall);

  it("keeps the output in its texture and feeds it to other instances without uploading it", async () => {
    const f = install(renders([1, 2, 3, 4]));
    const producer = new Compute().output(Float32Array, [4]).gpu("return float(thread + 1);");
    const kept = producer.run({ ...gpu, keep: true });
    assert.ok(kept instanceof Tensor);
    assert.equal(kept.location, "webgl");
    assert.equal(f.gl.count("readPixels"), 0);
    const texture = f.gl.textures[f.gl.textures.length - 1];
    // the next run renders into a new texture: the kept one belongs to its tensor
    producer.run({ ...gpu, keep: true });
    assert.notEqual(f.gl.textures[f.gl.textures.length - 1], texture);
    const consumer = new Compute().input("x", kept).output(Float32Array, [4]).gpu("return $x * 2.0;");
    const uploads = f.gl.count("texImage2D");
    consumer.run({ runtime: "fastest" });
    assert.equal(consumer.profile!.reason, 'input "x" is on the GPU');
    // only the consumer's output texture was created
    assert.equal(f.gl.count("texImage2D"), uploads + 1);
    assert.deepEqual([...kept.read()], [1, 2, 3, 4]);
    assert.deepEqual([...(await kept.readAsync())], [1, 2, 3, 4]);
    kept.destroy();
    assert.ok(f.gl.calls.some((c) => c[0] === "deleteTexture" && c[1] === texture.id));
    assert.throws(() => kept.read(), /The tensor was destroyed/);
    kept.destroy();
  });

  it("reads tensors of another context on the CPU, and runs the CPU on GPU tensors", () => {
    install(renders([3, 4]));
    const kept = new Compute().output(Float32Array, [2]).gpu("return 1.0;").run({ ...gpu, keep: true });
    const cpu = new Compute().input("x", kept).output(Float32Array, [2]).cpu(({ $x }: any) => $x + 1);
    assert.deepEqual([...cpu.run({ runtime: "cpu", safe: false })], [4, 5]);
  });

  it("keeps CPU outputs as CPU tensors, and safe failures as zeros", () => {
    install((gl) => {
      gl.compiles = false;
    });
    const kept = new Compute().output(Int16Array, [3]).cpu(({ thread }) => thread * 2).run({ runtime: "cpu", keep: true });
    assert.equal(kept.location, "cpu");
    assert.deepEqual([...kept.read()], [0, 2, 4]);
    const zeros = quiet(() => new Compute().output(Int16Array, [3]).gpu("broken;").run({ runtime: "gpu", keep: true }));
    assert.equal(zeros.location, "cpu");
    assert.deepEqual([...zeros.read()], [0, 0, 0]);
  });
});

describe("WebGL 2 runs", () => {
  afterEach(uninstall);

  it("reads asynchronously through a pixel buffer and a fence", async () => {
    const f = install(renders([1.5, 2.5, 3.5]), 2);
    const compute = new Compute().output(Float32Array, [3]).gpu("return 1.0;");
    const out = await compute.runAsync(gpu);
    assert.deepEqual([...out], [1.5, 2.5, 3.5]);
    const gl = f.gl as FakeGL2;
    assert.equal(gl.count("fenceSync"), 1);
    assert.equal(gl.count("clientWaitSync"), 3);
    assert.equal(gl.count("deleteSync"), 1);
    assert.deepEqual(compute.profile && [compute.profile.backend, compute.profile.reason], [
      "webgl2",
      'runtime "gpu"; WebGPU skipped (The program has no WGSL: transpile it, or give it with wgsl())',
    ]);
  });

  it("fails the read when the context is lost meanwhile", async () => {
    install((gl) => {
      gl.render = (w, h) => {
        gl.lost = true;
        return new Uint8Array(w * h * 4);
      };
    }, 2);
    const compute = new Compute().output(Float32Array, [3]).gpu("return 1.0;");
    await assert.rejects(compute.runAsync(gpu), /WebGL could not read the output/);
  });

  it("runs transpiled programs on WebGL 2 when WebGPU is missing, and says so", async () => {
    install(renders([2, 4], Int32Array), 2);
    const compute = Compute.transpile("i32[2] (i32[2] a) { return @a * 2; }").input("a", new Int32Array([1, 2]));
    assert.deepEqual([...(await compute.runAsync(gpu))], [2, 4]);
    assert.equal(compute.profile!.reason, 'runtime "gpu"; WebGPU failed (WebGPU is not available)');
    await assert.rejects(compute.runAsync({ ...gpu, backend: "webgpu" }), /WebGPU is not available/);
    assert.deepEqual([...(await compute.runAsync({ ...gpu, backend: "webgl2" }))], [2, 4]);
    assert.equal(compute.profile!.reason, 'runtime "gpu"');
  });
});

describe("logShaderSourceAndInfoLog", () => {
  function capture(f: () => void) {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      f();
    } finally {
      console.log = log;
    }
    return lines;
  }

  it("highlights the line of the error, every time", () => {
    for (let i = 0; i < 2; i++) {
      const lines = capture(() => logShaderSourceAndInfoLog("a\nb\nc", "ERROR: 0:2: 'b' : syntax error\nmore"));
      assert.deepEqual(lines, [
        "1  a",
        "ERROR: 0:2: 'b' : syntax error",
        "%c 2  b border:1px solid red; background-color:#e3d2d2; color:#a61717",
        "3  c",
      ]);
    }
  });

  it("prints the source when the log has no line", () => {
    assert.deepEqual(capture(() => logShaderSourceAndInfoLog("src", "weird")), ["Couldn't parse line number in error: weird", "src"]);
  });
});
