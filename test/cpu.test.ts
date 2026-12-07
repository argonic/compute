import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Compute from "../src";
import { closureKernel, compileCPU, kernel, parseCode } from "../src/transpiler";
import { helpers } from "../src/transpiler/js";

/**
 * Runs the body of a script without inputs for one thread (the raw result, before an output array converts it), with
 * the generated kernel and with the closure kernel (the one used without eval), which must agree.
 */
function main(body: string, native = "f32", thread = 0, functions = ""): any {
  const script = parseCode(`${functions} ${native}(1) () { ${body} }`);
  const generated: number[] = [];
  const closures: number[] = [];
  kernel(compileCPU(script))({}, generated, thread, thread + 1);
  closureKernel(parseCode(`${functions} ${native}(1) () { ${body} }`))({}, closures, thread, thread + 1);
  assert.deepEqual(closures, generated, "the closure kernel agrees with the generated one");
  return generated[0];
}

const value = (expression: string, native = "f32") => main(`return ${expression};`, native);

describe("CPU: arithmetic", () => {
  it("computes float arithmetic", () => {
    assert.equal(value("1.5 + 2.25"), 3.75);
    assert.equal(value("7.0 / 2.0"), 3.5);
    assert.equal(value("2.0 * 3.0 - 1.0"), 5);
    assert.equal(value("2.0 ^ 10.0"), 1024);
    assert.equal(value("-2.0 ^ 2.0"), -4);
  });

  it("divides ints like GLSL: truncating", () => {
    assert.equal(value("7 / 2", "i32"), 3);
    assert.equal(value("-7 / 2", "i32"), -3);
    assert.equal(value("7 / 2 * 2", "i32"), 6);
    assert.equal(value("7.0 / 2.0 * 2.0"), 7);
    assert.equal(value("1 / 0", "i32"), 0);
  });

  it("promotes mixed ints and floats to floats", () => {
    assert.equal(value("7 / 2.0"), 3.5);
    assert.equal(value("1 + 0.5"), 1.5);
  });

  it("computes mod like GLSL: floored for floats, truncated for ints", () => {
    assert.equal(value("7.5 % 2.0"), 1.5);
    assert.equal(value("-1.0 % 3.0"), 2);
    assert.equal(value("-7 % 3", "i32"), -1);
    assert.equal(value("7 % 3", "i32"), 1);
    assert.equal(value("7 % 0", "i32"), 0);
  });

  it("computes powers of ints as ints", () => {
    assert.equal(value("2 ^ 3", "i32"), 8);
    assert.equal(main("i32 a = 2 ^ -1; return float(a);"), 0);
  });

  it("follows precedence and parentheses", () => {
    assert.equal(value("1.0 + 2.0 * 3.0"), 7);
    assert.equal(value("(1.0 + 2.0) * 3.0"), 9);
    assert.equal(value("8.0 / 4.0 / 2.0"), 1);
    assert.equal(value("8.0 / 4.0 * 2.0"), 4);
    assert.equal(value("10.0 - 4.0 - 3.0"), 3);
  });

  it("negates", () => {
    assert.equal(main("f32 a = 2.0; return -a;"), -2);
    assert.equal(main("f32 a = 2.0; return +a;"), 2);
    assert.equal(main("vec2<f32> v = vec2(1.0, -2.0); v = -v; return v.y;"), 2);
  });

  it("compares and combines booleans", () => {
    assert.equal(value("1 < 2 ? 1.0 : 0.0"), 1);
    assert.equal(value("2 <= 2 ? 1.0 : 0.0"), 1);
    assert.equal(value("3 > 2 && 2 >= 3 ? 1.0 : 0.0"), 0);
    assert.equal(value("3 > 2 || 2 >= 3 ? 1.0 : 0.0"), 1);
    assert.equal(value("1 == 1 && 1 != 2 ? 1.0 : 0.0"), 1);
    assert.equal(value("!(1 == 1) ? 1.0 : 0.0"), 0);
    assert.equal(value("and(true, true, false) ? 1.0 : 0.0"), 0);
    assert.equal(value("or(false, false, true) ? 1.0 : 0.0"), 1);
  });

  it("short-circuits && and ||", () => {
    assert.equal(main("i32 a = 0; bool b = false && a++ > 0; bool c = true || a++ > 0; return float(a);"), 0);
  });

  it("calls operators by name", () => {
    assert.equal(value("plus(1.0, 2.0, 3.0)"), 6);
    assert.equal(value("minus(10.0, 2.0, 3.0)"), 5);
    assert.equal(value("mult(2.0, 3.0, 4.0)"), 24);
    assert.equal(value("div(24.0, 2.0, 3.0)"), 4);
    assert.equal(value("mod(10.0, 4.0)"), 2);
    assert.equal(value("pow(2.0, 3.0)"), 8);
    assert.equal(value("lt(1.0, 2.0) ? 1.0 : 0.0"), 1);
  });
});

describe("CPU: variables", () => {
  it("declares, reads and assigns locals", () => {
    assert.equal(main("f32 a = 1.5; f32 b = a * 2.0; a = b + a; return a;"), 4.5);
  });

  it("truncates values assigned to ints", () => {
    assert.equal(main("i32 a = 2.9; return float(a);"), 2);
    assert.equal(main("i8 a = -2.9; return float(a);"), -2);
    assert.equal(main("i32 a = 1; a = 7.8; return float(a);"), 7);
  });

  it("applies compound assignments", () => {
    assert.equal(main("f32 a = 10.0; a += 2.0; a -= 1.0; a *= 3.0; a /= 2.0; return a;"), 16.5);
    assert.equal(main("i32 a = 10; a /= 4; return float(a);"), 2);
    assert.equal(main("i32 a = 10; a %= 4; return float(a);"), 2);
    assert.equal(main("f32 a = 10.5; a %= 4.0; return a;"), 2.5);
    assert.equal(main("i32 a = 1; a += 1.5; return float(a);"), 2);
    assert.equal(main("i32 a = -3; a += 1.5; return float(a);"), -1);
  });

  it("increments and decrements", () => {
    assert.equal(main("i32 a = 1; i32 b = a++; return float(a * 10 + b);"), 21);
    assert.equal(main("i32 a = 1; i32 b = ++a; return float(a * 10 + b);"), 22);
    assert.equal(main("i32 a = 1; i32 b = a--; return float(a * 10 + b);"), 1);
    assert.equal(main("i32 a = 1; i32 b = --a; return float(a * 10 + b);"), 0);
  });

  it("defaults declarations without a value to zero", () => {
    assert.equal(main("f32 a; i32 b; return a + float(b);"), 0);
    assert.equal(main("bool b; return b ? 1.0 : 2.0;"), 2);
    assert.equal(main("vec3 v; return v.x + v.y + v.z;"), 0);
  });

  it("reads the thread", () => {
    assert.equal(main("return float(thread * 2);", "f32", 21), 42);
  });

  it("refuses unknown variables and redeclaring thread", () => {
    assert.throws(() => main("return b;"), /Unknown variable "b"/);
    assert.throws(() => main("b = 1;"), /Unknown variable "b"/);
    assert.throws(() => main("i32 thread = 1;"), /"thread" cannot be redeclared/);
  });

  it("casts with float(), int() and bool()", () => {
    assert.equal(value("float(3) / float(2)"), 1.5);
    assert.equal(value("int(3.9)", "i32"), 3);
    assert.equal(value("int(-3.9)", "i32"), -3);
    assert.equal(value("bool(0) ? 1.0 : 2.0"), 2);
    assert.equal(value("float(true)"), 1);
  });

  it("casts values to GLSL types", () => {
    const { T, R } = helpers();
    assert.equal(T(2.7), 2);
    assert.equal(T(-2.7), -2);
    assert.equal(T(Infinity), 0);
    assert.equal(T(NaN), 0);
    assert.equal(value("float(vec2(3.5, 1.0))"), 3.5);
    assert.deepEqual(R(1.5, 2, 1), [1, 1]);
    assert.deepEqual(R([1.5], 3, 0), [1.5, 0, 0]);
    assert.equal(main("bool b = 2; return b ? 1.0 : 0.0;"), 1);
  });
});

describe("CPU: vectors", () => {
  it("constructs vectors", () => {
    assert.deepEqual(main("vec3 v = vec3(1.0, 2.0, 3.0); return v.x * 100.0 + v.y * 10.0 + v.z;"), 123);
    assert.deepEqual(main("vec3 v = vec3(2.0); return v.x + v.y + v.z;"), 6);
    assert.deepEqual(main("vec2 a = vec2(1.0, 2.0); vec4 v = vec4(a, 3.0, 4.0); return v.w * 1000.0 + v.z * 100.0 + v.y * 10.0 + v.x;"), 4321);
    assert.deepEqual(main("ivec3 v = ivec3(1.7, 2.2, -3.9); return float(v.x + v.y + v.z);"), 0);
    assert.deepEqual(main("vec8<f32> v = vec8(1.0); return v.i3;"), 1);
  });

  it("computes component-wise with broadcasting", () => {
    assert.equal(main("vec3 a = vec3(1.0, 2.0, 3.0); vec3 b = a * 2.0 + a; return b.z;"), 9);
    assert.equal(main("vec3 a = vec3(1.0, 2.0, 3.0); vec3 b = 10.0 - a; return b.x;"), 9);
    assert.equal(main("ivec3 a = ivec3(7, 8, 9); ivec3 b = a / 2; return float(b.x + b.y + b.z);"), 11);
    assert.equal(main("vec3 a = vec3(1.0, 2.0, 3.0); vec3 b = a + a; return b.y;"), 4);
  });

  it("assigns components without changing copies", () => {
    assert.equal(main("vec2 a = vec2(1.0, 2.0); vec2 b = a; b.x = 5.0; return a.x * 10.0 + b.x;"), 15);
    assert.equal(main("vec2 a = vec2(1.0, 2.0); a#y += 3.0; return a.y;"), 5);
    assert.equal(main("ivec2 a = ivec2(1, 2); a.x = 2.9; return float(a.x);"), 2);
    assert.equal(main("ivec2 a = ivec2(1, 2); a.x++; return float(a.x);"), 2);
  });

  it("compares vectors for equality", () => {
    assert.equal(main("vec2 a = vec2(1.0, 2.0); vec2 b = vec2(1.0, 2.0); return a == b ? 1.0 : 0.0;"), 1);
    assert.equal(main("vec2 a = vec2(1.0, 2.0); vec2 b = vec2(1.0, 3.0); return a != b ? 1.0 : 0.0;"), 1);
  });

  it("refuses components a vector does not have", () => {
    assert.throws(() => main("vec2 a = vec2(1.0); return a.z;"), /"a" \(vec2\) has no component "z"/);
    assert.throws(() => main("f32 a = 1.0; return a.x;"), /"a" \(float\) has no component "x"/);
  });

  it("computes vector builtins", () => {
    assert.equal(value("length(vec2(3.0, 4.0))"), 5);
    assert.equal(value("distance(vec2(1.0, 1.0), vec2(4.0, 5.0))"), 5);
    assert.equal(value("dot(vec3(1.0, 2.0, 3.0), vec3(4.0, 5.0, 6.0))"), 32);
    assert.equal(main("vec2 n = normalize(vec2(3.0, 4.0)); return n.x;"), 0.6);
    assert.equal(value("normalize(-5.0)"), -1);
    assert.equal(main("vec2 v = floor(vec2(1.5, -1.5)); return v.y;"), -2);
    assert.equal(main("vec2 v = max(vec2(1.0, 5.0), 3.0); return v.x + v.y;"), 8);
  });
});

describe("CPU: builtins", () => {
  const cases: Array<[string, number]> = [
    ["exp(0.0)", 1],
    ["exp2(3.0)", 8],
    ["log(1.0)", 0],
    ["log2(8.0)", 3],
    ["sqrt(16.0)", 4],
    ["floor(2.7)", 2],
    ["floor(-2.5)", -3],
    ["ceil(2.1)", 3],
    ["ceil(-2.5)", -2],
    ["fract(2.25)", 0.25],
    ["fract(-0.25)", 0.75],
    ["abs(-3.0)", 3],
    ["sign(-3.0)", -1],
    ["sin(0.0)", 0],
    ["cos(0.0)", 1],
    ["tan(0.0)", 0],
    ["asin(0.0)", 0],
    ["acos(1.0)", 0],
    ["atan(0.0)", 0],
    ["atan(1.0, 1.0)", Math.PI / 4],
    ["min(2.0, 3.0)", 2],
    ["max(2.0, 3.0)", 3],
    ["clamp(5.0, 0.0, 1.0)", 1],
    ["clamp(-5.0, 0.0, 1.0)", 0],
    ["mix(0.0, 10.0, 0.25)", 2.5],
    ["step(0.5, 0.4)", 0],
    ["step(0.5, 0.5)", 1],
    ["length(-3.0)", 3],
    ["distance(1.0, 4.0)", 3],
  ];
  for (const [expression, expected] of cases) {
    it(expression, () => {
      assert.ok(Math.abs(value(expression) - expected) < 1e-12, `${expression} = ${value(expression)}`);
    });
  }

  it("decodes a color into the float of its bytes", () => {
    const bytes = new Uint8Array(new Float32Array([1.5]).buffer);
    const [r, g, b, a] = [...bytes].map((x) => (x / 255).toFixed(10));
    assert.equal(value(`color(vec4(${r}, ${g}, ${b}, ${a}))`), 1.5);
  });

  it("refuses unknown functions and wrong arities", () => {
    assert.throws(() => value("foo(1.0)"), /Unknown function "foo"/);
    assert.throws(() => value("sin(1.0, 2.0)"), /sin\(\) expects 1 argument, got 2/);
    assert.throws(() => value("clamp(1.0)"), /clamp\(\) expects 3 arguments, got 1/);
    assert.throws(() => value("atan()"), /atan\(\) expects 1 to 2 arguments/);
    assert.throws(() => value("plus(1.0)"), /plus\(\) expects at least 2 arguments/);
    assert.throws(() => value("lt(1.0, 2.0, 3.0) ? 1.0 : 0.0"), /lt\(\) expects 2 arguments/);
    assert.throws(() => value("vec3()"), /vec3\(\) expects 1 to 8 arguments/);
  });
});

describe("CPU: control flow", () => {
  it("runs conditions with else if and else", () => {
    const code = "if (thread == 0) { return 10.0; } else if (thread == 1) { return 11.0; } else { return 12.0; }";
    assert.deepEqual([0, 1, 2].map((t) => main(code, "f32", t)), [10, 11, 12]);
    assert.equal(main("if (thread == 5) return 1.0; return 2.0;", "f32", 5), 1);
  });

  it("runs for loops", () => {
    assert.equal(main("i32 s = 0; for (i32 i = 0; i < 10; i++) { s += i; } return float(s);"), 45);
    assert.equal(main("i32 s = 0; for (i32 i = 10; i > 0; i -= 2) s += i; return float(s);"), 30);
  });

  it("breaks out of loops", () => {
    assert.equal(main("i32 s = 0; for (i32 i = 0; i < 10; i++) { if (i == 4) { break; } s += i; } return float(s);"), 6);
  });

  it("runs the step after continue", () => {
    assert.equal(main("i32 s = 0; for (i32 i = 0; i < 10; i++) { if (i % 2 == 0) { continue; } s += i; } return float(s);"), 25);
  });

  it("returns from inside loops", () => {
    assert.equal(main("for (i32 i = 0; i < 10; i++) { if (i == 3) { return float(i); } } return -1.0;"), 3);
  });

  it("scopes break and continue to the innermost loop", () => {
    const code = `i32 s = 0;
      for (i32 i = 0; i < 3; i++) {
        for (i32 j = 0; j < 3; j++) {
          if (j == 1) { continue; }
          if (j == 2) { break; }
          s += 1;
        }
        s += 10;
      }
      return float(s);`;
    assert.equal(main(code), 33);
  });

  it("stops runaway loops", () => {
    assert.equal(main("i32 s = 0; for (i32 i = 0; i >= 0; i += 0) { s++; } return float(s);"), 8388608);
  });

  it("returns zero without a return", () => {
    assert.equal(main("f32 a = 1.0;"), 0);
    assert.equal(main("return;"), 0);
  });

  it("casts the returned value to the output type", () => {
    assert.equal(main("return 2.7;", "i32"), 2);
    assert.equal(main("return 2;", "f32"), 2);
  });

  it("evaluates ternaries lazily", () => {
    assert.equal(main("i32 a = 0; f32 b = true ? 1.0 : float(a++); return float(a) + b;"), 1);
  });
});

describe("CPU: functions", () => {
  it("calls user functions, which may call each other in any order", () => {
    const functions = `
      f32 twice(f32 a) { return add(a, a); }
      f32 add(f32 a, f32 b) { return a + b; }`;
    assert.equal(main("return twice(2.5);", "f32", 0, functions), 5);
  });

  it("casts arguments and results to the declared types", () => {
    const functions = "i32 half(i32 a) { return a / 2; }";
    assert.equal(main("return float(half(7.9));", "f32", 0, functions), 3);
  });

  it("returns zero from a function without return", () => {
    assert.equal(main("return f();", "f32", 0, "f32 f() { f32 a = 1.0; }"), 0);
  });

  it("isolates the variables of each call", () => {
    const functions = "f32 f(f32 a) { f32 b = a * 2.0; return b; }";
    assert.equal(main("f32 b = 1.0; f32 c = f(5.0); return b + c;", "f32", 0, functions), 11);
  });

  it("refuses duplicate functions and wrong arities", () => {
    assert.throws(() => main("return f(1.0);", "f32", 0, "f32 f(f32 a) { return a; } f32 f(f32 a) { return a; }"), /Duplicate function "f"/);
    assert.throws(() => main("return f();", "f32", 0, "f32 f(f32 a) { return a; }"), /f\(\) expects 1 argument, got 0/);
  });

  it("refuses break outside loops on the GPU but ignores it on the CPU", () => {
    assert.equal(main("break; return 1.0;"), 0);
  });
});

describe("CPU: interpolates", () => {
  const input = new Float32Array([1, 2, 3, 4, 5, 6]);

  function transpile(body: string, functions = "") {
    return Compute.transpile(`${functions} f32[6] (f32[2, 3] a) { ${body} }`).input("a", input);
  }

  const cpu = (c: Compute) => [...c.run({ runtime: "cpu", safe: false })];

  it("reads the input at the thread", () => {
    assert.deepEqual(cpu(transpile("return @a * 2.0;")), [2, 4, 6, 8, 10, 12]);
  });

  it("reads the coordinates of the thread", () => {
    assert.deepEqual(cpu(transpile("return float(@a.coords#x * 10 + @a.coords.y);")), [0, 1, 2, 10, 11, 12]);
    assert.deepEqual(cpu(transpile("ivec2 c = @a.coords; return float(c.x);")), [0, 0, 0, 1, 1, 1]);
  });

  it("calls the accessors", () => {
    assert.deepEqual(cpu(transpile("return @a.access_index(5 - thread);")), [6, 5, 4, 3, 2, 1]);
    assert.deepEqual(cpu(transpile("return @a.access_coords(ivec2(1, 0));")), [4, 4, 4, 4, 4, 4]);
    assert.deepEqual(cpu(transpile("return float(@a.coords_index(@a.index_coords(thread)));")), [0, 1, 2, 3, 4, 5]);
  });

  it("clamps out of range accesses", () => {
    assert.deepEqual(cpu(transpile("return @a.access_index(thread * 10 - 5);")), [1, 6, 6, 6, 6, 6]);
    assert.deepEqual(cpu(transpile("return @a.access_coords(ivec2(-1, 7));")), [3, 3, 3, 3, 3, 3]);
  });

  it("gives functions access to the interpolates", () => {
    assert.deepEqual(cpu(transpile("return scaled(10.0);", "f32 scaled(f32 k) { return @a * k; }")), [10, 20, 30, 40, 50, 60]);
  });

  it("refuses unknown inputs", () => {
    assert.throws(() => transpile("return @b;"), /Unknown input "@b"/);
    assert.throws(() => transpile("return @b.access_index(1);"), /Unknown input "@b"/);
  });
});

describe("CPU: arrays, swizzles, while loops and the new builtins", () => {
  it("declares arrays with zeros after the given items, and clamps their indexes", () => {
    assert.equal(main("f32 a[4] = {1.5, 2.5}; return a[0] + a[1] + a[2] + a[3];"), 4);
    assert.equal(main("f32 a[3] = {1.0, 2.0, 3.0}; return a[-5] * 10.0 + a[99];"), 13);
    assert.equal(main("i32 a[3]; a[1] = 7.9; return float(a[1]);"), 7);
  });

  it("assigns array items, compound assignments and components included", () => {
    assert.equal(main("f32 a[3]; for (i32 i = 0; i < 3; i++) { a[i] += float(i) * 2.0; } a[2] %= 3.0; return a[1] * 10.0 + a[2];"), 21);
    assert.equal(main("vec2 v[2]; v[1].y = 3.0; v[0] = v[1]; v[1].x += 1.0; return v[0].y + v[1].x * 10.0;"), 13);
  });

  it("keeps array items apart", () => {
    assert.equal(main("vec2 v[2]; v[0].x = 1.0; return v[1].x;"), 0);
  });

  it("refuses to read an array without an index, or to index a non-array", () => {
    assert.throws(() => main("f32 a[2]; return a;"), /can only be read item by item/);
    assert.throws(() => main("f32 a = 1.0; return a[0];"), /"a" \(float\) is not an array/);
    assert.throws(() => main("f32 a[2]; return a[vec2(1.0)];"), /index of "a" must be a scalar/);
  });

  it("reads and writes swizzles", () => {
    assert.equal(main("vec4 c = vec4(1.0, 2.0, 3.0, 4.0); vec3 v = c.wzy; return v.x * 100.0 + v.y * 10.0 + v.z;"), 432);
    assert.equal(main("vec3 v = vec3(1.0, 2.0, 3.0); v.zx = vec2(7.0, 8.0); return v.x * 100.0 + v.y * 10.0 + v.z;"), 827);
    assert.equal(main("vec3 v = vec3(1.0); v.xy += vec2(1.0, 2.0); return v.x * 10.0 + v.y;"), 23);
    assert.equal(main("vec5<f32> s = vec5(1.0, 2.0, 3.0, 4.0, 5.0); vec2 t = s.wx; return t.x * 10.0 + t.y;"), 41);
  });

  it("runs while loops and for loops with empty parts", () => {
    assert.equal(main("i32 n = 27; i32 steps = 0; while (n > 1) { n = n % 2 == 0 ? n / 2 : n * 3 + 1; steps++; } return float(steps);"), 111);
    assert.equal(main("i32 i = 0; for (;;) { i++; if (i == 5) { break; } } for (; i < 8;) { i++; } return float(i);"), 8);
    assert.equal(main("i32 s = 0; while (true) { s++; } return float(s);"), 8388608);
  });

  it("computes the new builtins", () => {
    assert.equal(value("round(2.5) + round(-2.5) + round(0.4)"), 1);
    assert.equal(value("trunc(-1.7) + trunc(1.7)"), 0);
    assert.equal(value("mod(-1.0, 3.0)"), 2);
    assert.equal(value("smoothstep(0.0, 2.0, 1.0)"), 0.5);
    assert.equal(value("inversesqrt(4.0)"), 0.5);
    assert.equal(value("degrees(radians(90.0))"), 90);
    assert.equal(main("vec3 c = cross(vec3(1.0, 0.0, 0.0), vec3(0.0, 1.0, 0.0)); return c.z;"), 1);
    assert.equal(main("vec2 r = reflect(vec2(1.0, -1.0), vec2(0.0, 1.0)); return r.x * 10.0 + r.y;"), 11);
    assert.equal(main("vec2 r = round(vec2(1.4, 1.6)); return r.x * 10.0 + r.y;"), 12);
  });
});

describe("CPU: closure kernel", () => {
  it("agrees with the generated kernel on inputs, interpolates, functions and every output item", () => {
    const script = parseCode(`
      vec2 spin(vec2 p, i32 n) { for (i32 k = 0; k < n; k++) { p = p.yx * vec2(-1.0, 1.0); } return p; }
      f32[4, 3] (f32[4, 3] a, u16[6] b) {
        ivec2 c = @a.coords;
        vec2 p = spin(vec2(@a, float(c.y)), c.x);
        i32 seen[2];
        seen[thread % 2] += 1;
        i32 j = @a.coords_index(ivec2(c.y, c.x));
        ivec1 q = @b.index_coords(5);
        return p.x + p.y * 10.0 + float(@b.access_index(thread)) + float(seen[0] - seen[1]) + float(j) + float(q.x);
      }`);
    const inputs = {
      a: { d: new Float32Array(12).map((_, i) => i * 1.5), m: 11, s: [4, 3], t: [3, 1] },
      b: { d: new Uint16Array([1, 2, 65535, 4, 5, 6]), m: 5, s: [6], t: [1] },
    };
    const generated: number[] = [];
    const closures: number[] = [];
    kernel(compileCPU(script))(inputs, generated, 0, 12);
    closureKernel(script)(inputs, closures, 0, 12);
    assert.equal(generated.length, 12);
    assert.deepEqual(closures, generated);
    // a range of items, as a worker computes it
    const part: number[] = [];
    closureKernel(script)(inputs, part, 5, 9);
    assert.deepEqual(part, generated.slice(5, 9));
  });
});
