import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emitWGSL, parseCode } from "../src/transpiler";
import { wgslType } from "../src/transpiler/wgsl";

/** The WGSL of a script's body, trimmed and on one line per statement. */
function wgsl(body: string, header = "f32(1) (f32[4] a, i8[2, 2] b)", functions = "") {
  const { code } = emitWGSL(parseCode(`${functions} ${header} { ${body} }`));
  return code.split("\n").map((l) => l.trim()).filter(Boolean);
}

const ret = (expression: string, header?: string) => wgsl(`return ${expression};`, header)[0];

describe("WGSL: types and expressions", () => {
  it("maps GLSL types to WGSL types, struct vectors included", () => {
    assert.equal(wgslType("float"), "f32");
    assert.equal(wgslType("int"), "i32");
    assert.equal(wgslType("bool"), "bool");
    assert.equal(wgslType("vec3"), "vec3<f32>");
    assert.equal(wgslType("ivec2"), "vec2<i32>");
    assert.equal(wgslType("vec5"), "vec5");
    assert.equal(wgslType("ivec1"), "ivec1");
    assert.equal(wgslType("float[4]"), "array<f32, 4>");
  });

  it("converts with constructors and promotes int literals", () => {
    assert.equal(ret("1"), "return 1.0;");
    assert.equal(ret("thread + 0.5"), "return (f32(thread) + 0.5);");
    assert.equal(ret("2.5", "i32(1) ()"), "return i32(2.5);");
    assert.equal(ret("float(vec2(1.0))"), "return f32(vec2<f32>(1.0).x);");
  });

  it("computes GLSL's float mod with a helper and int mod with %", () => {
    const { code, functions } = emitWGSL(parseCode("f32(1) () { return -1.0 % 3.0 + mod(1.0, 2.0); }"));
    assert.ok(code.includes("return (_fmod_float(-1.0, 3.0) + _fmod_float(1.0, 2.0));"));
    assert.deepEqual(functions, ["fn _fmod_float(a: f32, b: f32) -> f32 {\n  return a - b * floor(a / b);\n}"]);
    assert.equal(ret("7 % 3", "i32(1) ()"), "return (7 % 3);");
  });

  it("emits ternaries as select, and refuses increments in their branches", () => {
    assert.equal(ret("thread > 1 ? 1.0 : 2.0"), "return select(2.0, 1.0, (thread > 1));");
    assert.throws(() => wgsl("i32 k = 0; return thread > 1 ? float(k++) : 2.0;"), /Increments in the branches of a ternary/);
  });

  it("compares vectors with all() and any()", () => {
    assert.equal(ret("vec2(1.0) == vec2(2.0) ? 1.0 : 0.0"), "return select(0.0, 1.0, all(vec2<f32>(1.0) == vec2<f32>(2.0)));");
    assert.equal(ret("vec2(1.0) != vec2(2.0) ? 1.0 : 0.0"), "return select(0.0, 1.0, any(vec2<f32>(1.0) != vec2<f32>(2.0)));");
  });

  it("renames builtins and keeps every argument of the result type", () => {
    assert.equal(ret("inversesqrt(4.0)"), "return inverseSqrt(4.0);");
    assert.equal(ret("atan(1.0, 2.0)"), "return atan2(1.0, 2.0);");
    assert.equal(ret("round(1.5)"), "return floor(1.5 + 0.5);");
    assert.equal(wgsl("vec3 v = min(vec3(1.0), 0.5); return 0.0;")[0], "var l_v: vec3<f32> = min(vec3<f32>(1.0), vec3<f32>(0.5));");
    assert.equal(ret("dot(2.0, 3.0)"), "return (2.0 * 3.0);");
    assert.equal(ret("color(vec4(0.5))"), "return bitcast<f32>(pack4x8unorm(vec4<f32>(0.5)));");
  });

  it("emits interpolates for the shader helpers", () => {
    assert.equal(ret("@a"), "return $a;");
    assert.equal(ret("float(@b.access_coords(ivec2(1, 0)))"), "return f32($b__access_coords(vec2<i32>(1, 0)));");
    assert.equal(ret("float(@b.coords.y)"), "return f32($b__coords.y);");
  });
});

describe("WGSL: statements", () => {
  it("declares locals with the l_ prefix", () => {
    assert.deepEqual(wgsl("f32 x = 1; vec5<f32> s = vec5(1.0); return x;"), [
      "var l_x: f32 = 1.0;",
      "var l_s: vec5 = vec5(1.0, 1.0, 1.0, 1.0, 1.0);",
      "return l_x;",
    ]);
  });

  it("emits compound assignments, int targets computing in floats", () => {
    assert.deepEqual(wgsl("i32 n = 1; n += 1.5; n %= 2; f32 x = 1.0; x %= 2.0; return 0.0;").slice(1, 5), [
      "l_n = i32(f32(l_n) + 1.5);",
      "l_n %= 2;",
      "var l_x: f32 = 1.0;",
      "l_x = _fmod_float(l_x, 2.0);",
    ]);
  });

  it("assigns swizzles component by component", () => {
    assert.equal(wgsl("vec3 v = vec3(1.0); v.zx = vec2(2.0, 3.0); return 0.0;")[1], "let _t0 = vec2<f32>(2.0, 3.0); l_v.z = _t0.x; l_v.x = _t0.y;");
    assert.equal(wgsl("vec3 v = vec3(1.0); v.xy += 1.0; return 0.0;")[1], "let _t0 = 1.0; l_v.x += _t0; l_v.y += _t0;");
  });

  it("declares, reads and writes arrays with clamped indexes", () => {
    assert.deepEqual(wgsl("f32 x[3] = {1.0}; f32 y[2]; x[thread] *= 2.0; return x[thread];"), [
      "var l_x = array<f32, 3>(1.0, f32(), f32());",
      "var l_y: array<f32, 2>;",
      "{ let _i0 = clamp(thread, 0, 2); l_x[_i0] *= 2.0; }",
      "return l_x[clamp(thread, 0, 2)];",
    ]);
  });

  it("emits increments as statements, and through pointers inside expressions", () => {
    assert.deepEqual(wgsl("i32 k = 0; f32 f = 0.0; k++; f--; i32 j = k++; return 0.0;").slice(2, 5), [
      "l_k += 1;",
      "l_f -= 1.0;",
      "var l_j: i32 = _step_i32(&l_k, 1, true);",
    ]);
    assert.throws(() => wgsl("vec2 v = vec2(1.0); f32 x = v.x++; return x;"), /Only scalar variables can be incremented/);
  });

  it("emits loops whose continue runs the step, and expression statements", () => {
    assert.deepEqual(wgsl("for (i32 i = 0; i < 4; i++) { if (i == 1) { continue; } } sin(1.0);").slice(0, 16), [
      "{",
      "var l_i: i32 = 0;",
      "var _loop0: i32 = 0;",
      "loop {",
      "if (_loop0 >= 8388608 || !(l_i < 4)) {",
      "break;",
      "}",
      "if ((l_i == 1)) {",
      "continue;",
      "}",
      "continuing {",
      "l_i += 1;",
      "_loop0++;",
      "}",
      "}",
      "}",
    ]);
    assert.equal(wgsl("sin(1.0);")[0], "_ = sin(1.0);");
  });

  it("returns by default only when the body may end without a return", () => {
    assert.deepEqual(wgsl("return 1.0;"), ["return 1.0;"]);
    assert.deepEqual(wgsl("if (thread > 0) { return 1.0; } else { return 2.0; }").slice(-1), ["}"]);
    assert.deepEqual(wgsl("if (thread > 0) { return 1.0; }").slice(-1), ["return f32();"]);
  });

  it("refuses what WebGPU cannot do", () => {
    assert.throws(() => wgsl("break;"), /"break" outside of a loop/);
    assert.throws(() => wgsl("thread = 1; return 0.0;"), /"thread" cannot be assigned on WebGPU/);
    assert.throws(() => wgsl("vec5<f32> a = vec5(1.0); return a == a ? 1.0 : 0.0;"), /vec5 values cannot be compared on WebGPU/);
  });
});

describe("WGSL: functions", () => {
  it("copies the parameters into variables (WGSL parameters are immutable)", () => {
    const { functions, code } = emitWGSL(parseCode(`
      f32 add(f32 x, i8 y) { x += 1.0; return x + y + @a; }
      f32(1) (f32[4] a) { return add(1, 2); }`));
    assert.equal(functions[0], [
      "fn user_func_add(thread: i32, p_x: f32, p_y: i32) -> f32 {",
      "  var l_x = p_x;",
      "  var l_y = p_y;",
      "  l_x += 1.0;",
      "  return ((l_x + f32(l_y)) + $a);",
      "}",
    ].join("\n"));
    assert.ok(code.includes("return user_func_add(thread, 1.0, 2);"));
  });
});
