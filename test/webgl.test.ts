import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import Compute, { logShaderSourceAndInfoLog, TypedArrayConstructor } from "../src/compute";
import { grid, tensor } from "../src/tensor";
import { convertPixels, createContext, fragmentShader, header, littleEndian } from "../src/webgl";
import { encodePixels, FakeGL, IFakeWebGL, installFakeWebGL } from "./helpers/fake-gl";

let fake: IFakeWebGL | null = null;

function uninstall() {
  if (fake) {
    fake.restore();
    fake = null;
  }
}

function install(setup?: (gl: FakeGL) => void, available = true) {
  uninstall();
  fake = installFakeWebGL(setup, available);
  return fake;
}

/** The fragment shader of the last compilation. */
const lastFragment = (gl: FakeGL) => gl.sources[gl.sources.length - 1];

function quiet<T>(f: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return f();
  } finally {
    console.log = log;
  }
}

describe("fragment shader", () => {
  const source = fragmentShader(
    [
      { name: "a", constructor: Float32Array, rank: 1 },
      { name: "b", constructor: Int8Array, rank: 3 },
      { name: "c", constructor: Uint16Array, rank: 6 },
      { name: "d", constructor: Int32Array, rank: 3 },
    ],
    tensor(Float32Array, [4]),
    [{ name: "twice", result: "float", code: "(float x) {\n  return x * 2.0;\n}" }],
    "return 1.0;",
  );

  it("asks for high precision", () => {
    assert.ok(source.startsWith("#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\nprecision highp int;"));
  });

  it("bakes the machine's endianness", () => {
    assert.ok(source.includes(`const bool littleEndian = ${littleEndian};`));
  });

  it("declares the struct vectors", () => {
    for (const name of ["ivec1", "ivec5", "ivec6", "ivec7", "ivec8", "vec1", "vec5", "vec6", "vec7", "vec8"]) {
      assert.ok(source.includes(`struct ${name} {`), name);
    }
    assert.ok(source.includes("struct ivec8 { int x; int y; int z; int w; int i; int i1; int i2; int i3; };"));
  });

  it("declares the uniforms of every input", () => {
    for (const [name, rank] of [["a", 1], ["b", 3], ["c", 6]] as const) {
      assert.ok(source.includes(`uniform sampler2D u_${name};`));
      assert.ok(source.includes(`uniform int u_${name}_length;`));
      assert.ok(source.includes(`uniform ivec${rank} u_${name}_shape;`));
      assert.ok(source.includes(`uniform ivec${rank} u_${name}_strides;`));
    }
  });

  it("defines the helpers of each rank once", () => {
    assert.equal(source.split("int coordsToIndex3(").length, 2);
    assert.ok(source.includes("int coordsToIndex1("));
    assert.ok(source.includes("ivec6 indexToCoords6("));
  });

  it("decodes each input by type, with its sign", () => {
    assert.ok(source.includes("float aSampleIndex(int index)"));
    assert.ok(source.includes("return rgbaToFloat(color);"));
    assert.ok(source.includes("int bSampleIndex(int index)"));
    assert.ok(source.includes("rgbaToLowInt(color, index - (index / 4) * 4, true)"));
    assert.ok(source.includes("rgbaToMediumInt(color, index - (index / 2) * 2, false)"));
    assert.ok(source.includes("int dSampleIndex(int index)"));
    assert.ok(source.includes("return rgbaToHighInt(color);"));
  });

  it("declares then defines the user functions", () => {
    assert.ok(source.includes("float twice(float x);"));
    assert.ok(source.includes("float twice(float x) {\n  return x * 2.0;\n}"));
  });

  it("encodes the output by type", () => {
    const encode = (C: TypedArrayConstructor) => /gl_FragColor = (\w+)\(userCode/.exec(fragmentShader([], tensor(C, [1]), [], ""))?.[1];
    assert.equal(encode(Float32Array), "floatToRgba");
    assert.equal(encode(Int8Array), "lowIntToRgba");
    assert.equal(encode(Uint8Array), "lowIntToRgba");
    assert.equal(encode(Int16Array), "mediumIntToRgba");
    assert.equal(encode(Uint16Array), "mediumIntToRgba");
    assert.equal(encode(Int32Array), "highIntToRgba");
    assert.equal(encode(Uint32Array), "highIntToRgba");
    assert.ok(fragmentShader([], tensor(Int8Array, [1]), [], "").includes("int userCode(int thread)"));
  });

  it("uses no identifier reserved by GLSL", () => {
    assert.ok(!/__/.test(source));
    assert.ok(!/\bgl_(?!FragCoord|FragColor|Position|FRAGMENT_PRECISION_HIGH)/.test(source));
  });

  it("extracts function prototypes", () => {
    assert.equal(header("(float a, int b) {\n return a; }"), "(float a, int b)");
    assert.equal(header("  (float a) { return a; }"), "(float a)");
    assert.equal(header("(float a)"), "(float a)");
  });
});

describe("pixels", () => {
  const types: Array<[TypedArrayConstructor, number[]]> = [
    [Float32Array, [0, 1, -1, 0.5, 1e-30, 3.4e38, -123.456, 16777216]],
    [Int8Array, [0, 1, -1, 127, -128]],
    [Uint8Array, [0, 1, 255, 128]],
    [Int16Array, [0, 1, -1, 32767, -32768, 256]],
    [Uint16Array, [0, 65535, 256, 1]],
    [Int32Array, [0, 1, -1, 2147483647, -2147483648, 65536, -65537]],
    [Uint32Array, [0, 1, 4294967295, 2147483648, 65536]],
  ];
  for (const [C, values] of types) {
    it(`decodes ${C.name} outputs`, () => {
      const meta = tensor(C, [values.length]);
      const { width, height } = grid(values.length);
      const out = convertPixels(encodePixels(values, meta.typed, width, height), meta);
      assert.equal(out.constructor, C);
      assert.deepEqual([...out], [...new C(values)]);
    });
  }

  it("returns exactly the output's length", () => {
    const meta = tensor(Float32Array, [3]);
    assert.equal(convertPixels(new Uint8Array(16), meta).length, 3);
  });
});

describe("GPU runs", () => {
  afterEach(uninstall);

  it("creates no context without a DOM or OffscreenCanvas", () => {
    assert.equal(createContext(), null);
    const compute = new Compute().output(Float32Array, [2]).gpu("return 1.0;");
    assert.throws(() => compute.run({ runtime: "gpu", safe: false }), /WebGL context cannot be created/);
  });

  it("returns null when the canvas has no WebGL", () => {
    install(undefined, false);
    assert.equal(createContext(), null);
  });

  it("asks for an exact, non antialiased context", () => {
    const f = install();
    new Compute().output(Float32Array, [1]).gpu("return 1.0;");
    assert.deepEqual(f.attributes(), {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    });
  });

  it("prefers an OffscreenCanvas", () => {
    const g = globalThis as any;
    const gl = new FakeGL();
    g.OffscreenCanvas = class {
      getContext() {
        return gl;
      }
    };
    try {
      assert.equal(createContext(), gl);
      g.OffscreenCanvas = class {
        getContext() {
          throw new Error("unsupported");
        }
      };
      assert.equal(createContext(), null);
    } finally {
      delete g.OffscreenCanvas;
    }
  });

  it("precompiles in gpu() and draws one pixel per output item", () => {
    const f = install((gl) => {
      gl.pixels = (w, h) => encodePixels([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "float", w, h);
    });
    const compute = new Compute().output(Float32Array, [10]).gpu("return float(thread);");
    assert.equal(f.gl.count("createProgram"), 1);
    const out = compute.run({ runtime: "gpu", safe: false });
    assert.deepEqual([...out], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual([f.gl.canvas.width, f.gl.canvas.height], [3, 4]);
    assert.deepEqual(f.gl.uniforms.u_resolution, [3, 4]);
    assert.deepEqual(f.gl.calls.find((c) => c[0] === "readPixels"), ["readPixels", 3, 4]);
    assert.deepEqual(f.gl.calls.find((c) => c[0] === "drawArrays"), ["drawArrays", 0, 6]);
    assert.equal(f.gl.count("createProgram"), 1);
  });

  it("reuses the program while nothing changes, and recompiles when the code or the types change", () => {
    const f = install();
    const compute = new Compute().output(Float32Array, [2]).input("a", new Float32Array(2)).gpu("return $a;");
    compute.run({ runtime: "gpu", safe: false });
    compute.input("a", new Float32Array([5, 6]));
    compute.run({ runtime: "gpu", safe: false });
    assert.equal(f.gl.count("createProgram"), 1);
    compute.gpu("return $a * 2.0;");
    assert.equal(f.gl.count("createProgram"), 2);
    compute.output(Int8Array, [2]);
    compute.run({ runtime: "gpu", safe: false });
    assert.equal(f.gl.count("createProgram"), 3);
    assert.equal(f.contexts(), 1);
    // the previous programs were released
    assert.equal(f.gl.count("deleteProgram"), 2);
  });

  it("uploads each input with its uniforms", () => {
    const f = install();
    const data = new Float32Array([9, 9, 1, 2, 3, 4, 5, 6]).subarray(2);
    const compute = new Compute()
      .input("a", data, [2, 3])
      .input("b", new Int8Array([1, -2, 3]), [3])
      .input("c", new Uint16Array(32), [2, 2, 2, 2, 2])
      .output(Float32Array, [6])
      .gpu("return $a;");
    compute.run({ runtime: "gpu", safe: false });
    const u = f.gl.uniforms;
    assert.deepEqual([u.u_a, u.u_b, u.u_c], [0, 1, 2]);
    assert.deepEqual([u.u_a_width, u.u_a_height, u.u_a_length], [2, 3, 6]);
    assert.deepEqual(u.u_a_shape, [2, 3]);
    assert.deepEqual(u.u_a_strides, [3, 1]);
    // rank 1 and rank 5 are structs: one uniform per field
    assert.equal(u["u_b_shape.x"], 3);
    assert.equal(u["u_b_strides.x"], 1);
    assert.deepEqual(["x", "y", "z", "w", "i"].map((k) => u[`u_c_shape.${k}`]), [2, 2, 2, 2, 2]);
    assert.deepEqual(["x", "y", "z", "w", "i"].map((k) => u[`u_c_strides.${k}`]), [16, 8, 4, 2, 1]);
    // the subarray's own bytes, padded to the texture
    const [a, b] = f.gl.textures;
    assert.deepEqual([a.width, a.height], [2, 3]);
    assert.deepEqual([...new Float32Array(a.pixels!.slice().buffer)], [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([b.width, b.height], [1, 1]);
    assert.deepEqual([...b.pixels!], [1, 254, 3, 0]);
    assert.ok(f.gl.calls.some((c) => c[0] === "pixelStorei" && c[1] === f.gl.UNPACK_ALIGNMENT && c[2] === 1));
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
    assert.ok(body.includes("return aSampleIndex(thread) + abSampleIndex(thread) + aSampleIndex(1) + abSampleCoords(ivec2(0, 1))"));
    assert.ok(body.includes("float(abCoordsToIndex(abIndexToCoords(2))) + float(abIndexToCoords(thread).y) + $zz + f(thread);"));
    assert.ok(source.includes("float f(int thread) { return abSampleIndex(thread) + float(aIndexToCoords(thread).x); }"));
  });

  for (const [C, values] of [
    [Int8Array, [-128, -1, 0, 127]],
    [Uint16Array, [0, 1, 65535, 300]],
    [Int32Array, [-2147483648, -1, 1, 2147483647]],
  ] as Array<[TypedArrayConstructor, number[]]>) {
    it(`reads ${C.name} outputs back`, () => {
      install((gl) => {
        gl.pixels = (w, h) => encodePixels(values, tensor(C, [1]).typed, w, h);
      });
      const out = new Compute().output(C, [4]).gpu("return thread;").run({ runtime: "gpu", safe: false });
      assert.deepEqual([...out], values);
      assert.equal(out.constructor, C);
    });
  }

  it("needs the data of every input", () => {
    install();
    const compute = new Compute().input("a", Float32Array, [2]).output(Float32Array, [2]).gpu("return $a;");
    assert.throws(() => compute.run({ runtime: "gpu", safe: false }), /Input "a" has no data/);
    assert.throws(() => compute.run({ runtime: "cpu", safe: false }), /Input "a" has no data/);
  });

  it("refuses inputs of rank 0 on the GPU", () => {
    install();
    const compute = new Compute().input("a", Float32Array, 0).output(Float32Array, [1]);
    assert.throws(() => compute.gpu("return 1.0;").run({ runtime: "gpu", safe: false }), /rank 0/);
  });

  it("falls back to the CPU when the shader does not compile, and remembers the failure", () => {
    const f = install((gl) => {
      gl.compiles = false;
    });
    const compute = quiet(() => new Compute().output(Float32Array, [2]).cpu(({ thread }) => thread + 1).gpu("broken"));
    assert.equal(f.gl.count("createShader"), 2);
    assert.deepEqual([...compute.run({ runtime: "fallback" })], [1, 2]);
    assert.deepEqual([...compute.run({ runtime: "gpu" })], [0, 0]);
    assert.throws(() => compute.run({ runtime: "gpu", safe: false }), /WebGL fragment shader cannot be compiled: ERROR: 0:2/);
    assert.equal(f.gl.count("createShader"), 2);
    // the vertex shader of the failed attempt was released
    assert.equal(f.gl.count("deleteShader"), 2);
  });

  it("falls back to the CPU when the program does not link", () => {
    install((gl) => {
      gl.links = false;
    });
    const compute = new Compute().output(Float32Array, [2]).cpu(({ thread }) => thread * 3).gpu("return 1.0;");
    assert.throws(() => compute.run({ runtime: "gpu", safe: false }), /cannot be linked: link error/);
    assert.deepEqual([...compute.run({ runtime: "fastest", threshold: 1 })], [0, 3]);
  });

  it("falls back to the CPU when the drawing buffer is too small", () => {
    install((gl) => {
      gl.maxSize = 2;
    });
    const compute = new Compute().output(Float32Array, [100]).cpu(({ thread }) => thread).gpu("return 1.0;");
    assert.throws(() => compute.run({ runtime: "gpu", safe: false }), /cannot allocate a 10x10 drawing buffer/);
    assert.equal(compute.run({ runtime: "fallback" })[99], 99);
  });

  it("releases everything on destroy and starts again on the next run", () => {
    const f = install();
    const compute = new Compute().input("a", new Float32Array(4)).output(Float32Array, [4]).gpu("return $a;");
    compute.run({ runtime: "gpu", safe: false });
    const first = f.gl;
    assert.equal(compute.destroy(), compute);
    assert.equal(first.lost, true);
    assert.equal(first.count("deleteProgram"), 1);
    assert.equal(first.count("deleteTexture"), 1);
    assert.equal(first.count("deleteBuffer"), 1);
    compute.run({ runtime: "gpu", safe: false });
    assert.equal(f.contexts(), 2);
    assert.notEqual(f.gl, first);
    assert.equal(new Compute().destroy() instanceof Compute, true);
  });

  it("creates a new context when the previous one was lost", () => {
    const f = install();
    const compute = new Compute().output(Float32Array, [1]).gpu("return 1.0;");
    f.gl.lost = true;
    compute.run({ runtime: "gpu", safe: false });
    assert.equal(f.contexts(), 2);
  });

  it("picks the GPU above the threshold and the CPU below it", () => {
    const f = install((gl) => {
      gl.pixels = (w, h) => encodePixels(Array.from({ length: w * h }, () => 7), "float", w, h);
    });
    const compute = new Compute().output(Float32Array, [4]).cpu(() => 1).gpu("return 7.0;");
    assert.deepEqual([...compute.run()], [1, 1, 1, 1]);
    assert.deepEqual([...compute.run({ threshold: 15 })], [7, 7, 7, 7]);
    assert.deepEqual([...compute.run({ threshold: 16 })], [1, 1, 1, 1]);
    compute.input("big", new Float32Array(2000));
    assert.deepEqual([...compute.run()], [7, 7, 7, 7]);
    assert.ok(f.gl.count("drawArrays") >= 2);
  });

  it("falls back to the GPU when the CPU fails", () => {
    install((gl) => {
      gl.pixels = (w, h) => encodePixels([5, 5], "float", w, h);
    });
    const compute = new Compute().output(Float32Array, [2]).cpu(() => {
      throw new Error("cpu");
    }).gpu("return 5.0;");
    assert.deepEqual([...compute.run({ runtime: "fastest" })], [5, 5]);
  });

  it("runs transpiled programs through the GPU path", () => {
    const f = install((gl) => {
      gl.pixels = (w, h) => encodePixels([2, 4, 6], "float", w, h);
    });
    const compute = Compute.transpile("f32 twice(f32 x) { return x * 2.0; } f32[3] (f32[3] a) { return twice(@a); }");
    compute.input("a", new Float32Array([1, 2, 3]));
    assert.deepEqual([...compute.run({ runtime: "gpu", safe: false })], [2, 4, 6]);
    const source = lastFragment(f.gl);
    assert.ok(source.includes("float user_func_twice(int thread, float x);"));
    assert.ok(source.includes("return user_func_twice(thread, aSampleIndex(thread));"));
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
