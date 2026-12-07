import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emitGLSL, parseCode } from "../src/transpiler";

/** The GLSL of a script's body, trimmed and on one line per statement. */
function glsl(body: string, header = "f32(1) (f32[4] a, i8[2, 2] b)", functions = "") {
  const { code } = emitGLSL(parseCode(`${functions} ${header} { ${body} }`));
  return code.split("\n").map((l) => l.trim()).filter(Boolean);
}

const ret = (expression: string, header?: string) => glsl(`return ${expression};`, header)[0];

describe("GLSL: expressions", () => {
  it("emits operators with parentheses", () => {
    assert.equal(ret("1.0 + 2.0 * 3.0"), "return (1.0 + (2.0 * 3.0));");
    assert.equal(ret("(1.0 + 2.0) * 3.0"), "return ((1.0 + 2.0) * 3.0);");
    assert.equal(ret("1.0 / 2.0 / 3.0"), "return ((1.0 / 2.0) / 3.0);");
  });

  it("promotes int literals in float contexts", () => {
    assert.equal(ret("1"), "return 1.0;");
    assert.equal(ret("-1"), "return -1.0;");
    assert.equal(ret("1 + 2"), "return float((1 + 2));");
    assert.equal(ret("1 + 2.5"), "return (1.0 + 2.5);");
    assert.equal(ret("thread + 0.5"), "return (float(thread) + 0.5);");
  });

  it("converts to the integer output type", () => {
    assert.equal(ret("2.5", "i32(1) ()"), "return int(2.5);");
    assert.equal(ret("thread", "u8(1) ()"), "return thread;");
  });

  it("emits mod and pow as functions", () => {
    assert.equal(ret("5.0 % 2.0"), "return mod(5.0, 2.0);");
    assert.equal(ret("5 % 2", "i32(1) ()"), "return imod(5, 2);");
    assert.equal(ret("5 % 2 % 3", "i32(1) ()"), "return imod(imod(5, 2), 3);");
    assert.equal(ret("2.0 ^ 3.0"), "return pow(2.0, 3.0);");
    assert.equal(ret("2 ^ 3", "i32(1) ()"), "return int(pow(2.0, 3.0));");
  });

  it("emits comparisons and logic as booleans", () => {
    assert.equal(ret("1 < 2.0 ? 1.0 : 0.0"), "return ((1.0 < 2.0) ? 1.0 : 0.0);");
    assert.equal(ret("thread == 1 ? 1.0 : 0.0"), "return ((thread == 1) ? 1.0 : 0.0);");
    assert.equal(ret("!(thread > 0) || thread < 3 && true ? 1.0 : 0.0"), "return (((!(thread > 0)) || ((thread < 3) && true)) ? 1.0 : 0.0);");
    assert.equal(ret("thread ? 1.0 : 0.0"), "return (bool(thread) ? 1.0 : 0.0);");
  });

  it("emits unary operators", () => {
    assert.equal(glsl("f32 x = 1.0; return -x;")[1], "return (-x);");
    assert.equal(glsl("f32 x = 1.0; return +x;")[1], "return (+x);");
  });

  it("emits interpolates for the shader helpers", () => {
    assert.equal(ret("@a"), "return $a;");
    assert.equal(ret("@b"), "return float($b);");
    assert.equal(ret("float(@b.coords.y)"), "return float($b__coords.y);");
    assert.equal(ret("@a.access_index(2)"), "return $a__access_index(2);");
    assert.equal(ret("@a.access_index(2.5)"), "return $a__access_index(int(2.5));");
    assert.equal(ret("float(@b.access_coords(ivec2(1, 0)))"), "return float($b__access_coords(ivec2(1, 0)));");
    assert.equal(ret("float(@b.coords_index(@b.index_coords(3)))"), "return float($b__coords_index($b__index_coords(3)));");
  });

  it("emits builtins with float arguments", () => {
    assert.equal(ret("sin(1)"), "return sin(1.0);");
    assert.equal(ret("max(thread, 2)"), "return max(float(thread), 2.0);");
    assert.equal(ret("clamp(0.5, 0, 1)"), "return clamp(0.5, 0.0, 1.0);");
    assert.equal(ret("length(vec2(3, 4))"), "return length(vec2(3, 4));");
    assert.equal(ret("color(vec4(0.0))"), "return rgbaToFloat(vec4(0.0));");
    assert.equal(glsl("ivec2 v = ivec2(1); return length(v);")[1], "return length(vec2(v));");
  });

  it("emits casts", () => {
    assert.equal(ret("float(thread)"), "return float(thread);");
    assert.equal(ret("int(2.5)", "i32(1) ()"), "return int(2.5);");
    assert.equal(ret("bool(1) ? 1.0 : 0.0"), "return (bool(1) ? 1.0 : 0.0);");
  });

  it("emits builtin vectors and struct vectors", () => {
    assert.equal(glsl("vec3 v = vec3(1, 2, 3);")[0], "vec3 v = vec3(1, 2, 3);");
    assert.equal(glsl("vec5<f32> v = vec5(1);")[0], "vec5 v = vec5(1.0, 1.0, 1.0, 1.0, 1.0);");
    assert.equal(glsl("vec1<i8> v = ivec1(2.5);")[0], "ivec1 v = ivec1(int(2.5));");
    assert.equal(glsl("vec3 v;")[0], "vec3 v = vec3(0);");
    assert.equal(glsl("vec2 v = 1.0;")[0], "vec2 v = vec2(1.0);");
    assert.equal(glsl("vec6<f32> v = 2.0;")[0], "vec6 v = vec6(2.0, 2.0, 2.0, 2.0, 2.0, 2.0);");
    assert.equal(glsl("ivec3 i = ivec3(1); vec3 v = i;")[1], "vec3 v = vec3(i);");
  });

  it("emits vector arithmetic with scalar operands of the vector's base", () => {
    assert.equal(glsl("vec3 v = vec3(1.0); v = v * 2;")[1], "v = (v * 2.0);");
    assert.equal(glsl("ivec3 v = ivec3(1); v = v * 2;")[1], "v = (v * 2);");
    assert.equal(glsl("ivec3 i = ivec3(1); vec3 v = vec3(1.0); v = v + i;")[2], "v = (v + vec3(i));");
  });
});

describe("GLSL: statements", () => {
  it("declares and assigns with conversions", () => {
    assert.deepEqual(glsl("i8 a = 1.5; f32 b = a; a = b; bool c = 1;"), [
      "int a = int(1.5);",
      "float b = float(a);",
      "a = int(b);",
      "bool c = bool(1);",
      "return 0.0;",
    ]);
  });

  it("emits compound assignments", () => {
    assert.deepEqual(glsl("f32 a = 1.0; i32 b = 1; a += 1; b *= 2; b += 1.5; b %= 2; a %= 2.0; b %= 1.5;").slice(2, 8), [
      "a += 1.0;",
      "b *= 2;",
      "b = int(float(b) + 1.5);",
      "b = imod(b, 2);",
      "a = mod(a, 2.0);",
      "b = int(mod(float(b), 1.5));",
    ]);
  });

  it("emits vector component assignments", () => {
    assert.deepEqual(glsl("vec2 v = vec2(0.0); v.x = 1; v#y += 2;").slice(1, 3), ["v.x = 1.0;", "v.y += 2.0;"]);
  });

  it("emits increments", () => {
    assert.deepEqual(glsl("i32 a = 0; a++; ++a; a--; --a;").slice(1, 5), ["a++;", "++a;", "a--;", "--a;"]);
  });

  it("emits conditions", () => {
    assert.deepEqual(glsl("if (thread == 0) { return 1.0; } else if (thread == 1) { return 2.0; } else { return 3.0; }"), [
      "if ((thread == 0)) {",
      "return 1.0;",
      "} else if ((thread == 1)) {",
      "return 2.0;",
      "} else {",
      "return 3.0;",
      "}",
      "return 0.0;",
    ]);
  });

  it("emits bounded loops whose break stops them", () => {
    assert.deepEqual(glsl("i32 s = 0; for (i32 i = 0; i < 10; i++) { if (i == 5) { break; } s += i; }").slice(1, 11), [
      "int i = 0;",
      "for (int _loop0 = 0; _loop0 < 8388608; _loop0++) {",
      "if (!(i < 10)) {",
      "break;",
      "}",
      "if ((i == 5)) {",
      "break;",
      "}",
      "s += i;",
      "i++;",
    ]);
  });

  it("wraps loops using continue so that the step still runs", () => {
    const code = glsl("for (i32 i = 0; i < 10; i++) { if (i == 5) { continue; } if (i == 7) { break; } }");
    assert.deepEqual(code.slice(0, 19), [
      "int i = 0;",
      "for (int _loop0 = 0; _loop0 < 8388608; _loop0++) {",
      "if (!(i < 10)) {",
      "break;",
      "}",
      "bool _loop0_break = false;",
      "for (int _loop0_once = 0; _loop0_once < 1; _loop0_once++) {",
      "if ((i == 5)) {",
      "break;",
      "}",
      "if ((i == 7)) {",
      "_loop0_break = true;",
      "break;",
      "}",
      "}",
      "if (_loop0_break) {",
      "break;",
      "}",
      "i++;",
    ]);
  });

  it("names nested loops apart", () => {
    const code = glsl("for (i32 i = 0; i < 2; i++) { for (i32 j = 0; j < 2; j++) { continue; } }").join("\n");
    assert.ok(code.includes("_loop0 < 8388608"));
    assert.ok(code.includes("_loop1 < 8388608"));
    assert.ok(code.includes("_loop1_once"));
    assert.ok(!code.includes("_loop0_once"));
  });

  it("refuses break and continue outside loops", () => {
    assert.throws(() => glsl("break;"), /"break" outside of a loop/);
    assert.throws(() => glsl("continue;"), /"continue" outside of a loop/);
  });

  it("returns a zero of the output type by default", () => {
    assert.equal(glsl("", "i8(1) ()")[0], "return 0;");
    assert.equal(glsl("return;", "f32(1) ()")[0], "return 0.0;");
  });
});

describe("GLSL: functions", () => {
  it("passes the thread to user functions", () => {
    const { functions, code } = emitGLSL(parseCode(`
      f32 add(f32 x, i8 y) { return x + y + @a; }
      vec2<f32> pair() { return vec2(1.0); }
      f32(1) (f32[4] a) { return add(1, 2); }`));
    assert.deepEqual(functions.map((f) => [f.name, f.result]), [["user_func_add", "float"], ["user_func_pair", "vec2"]]);
    assert.ok(functions[0].code.startsWith("(int thread, float x, int y) {\n"));
    assert.ok(functions[0].code.includes("return ((x + float(y)) + $a);"));
    assert.ok(functions[1].code.includes("return vec2(0.0, 0.0);"));
    assert.ok(code.includes("return user_func_add(thread, 1.0, 2);"));
  });

  it("refuses unknown functions", () => {
    assert.throws(() => glsl("return nope(1.0);"), /Unknown function "nope"/);
  });
});
