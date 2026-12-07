import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { IExpression } from "../src/transpiler";
import { parseCode, parseExpression } from "../src/transpiler";

/** A compact, readable form of an expression tree. */
function show(e: IExpression): string {
  switch (e.type) {
    case "scalar":
      return e.value;
    case "variable":
      return e.name;
    case "ternary":
      return `(${show(e.condition)} ? ${show(e.success)} : ${show(e.failure)})`;
    case "call":
      return `${e.name}(${e.arguments.map(show).join(", ")})`;
  }
}

const expr = (code: string) => show(parseExpression(code));

describe("parser: expressions", () => {
  it("parses scalars", () => {
    assert.equal(expr("42"), "42");
    assert.equal(expr("1.5"), "1.5");
    assert.equal(expr("1."), "1.");
    assert.equal(expr(".25"), ".25");
    assert.equal(expr("2e3"), "2e3");
    assert.equal(expr("1.5E-2"), "1.5E-2");
    assert.equal(expr("true"), "true");
    assert.equal(expr("false"), "false");
  });

  it("folds a minus sign into a number", () => {
    assert.equal(expr("-3"), "-3");
    assert.equal(expr("-1.5"), "-1.5");
    assert.equal(expr("- 2"), "-2");
    assert.equal(expr("-x"), "unary_minus(x)");
    assert.equal(expr("- -2"), "unary_minus(-2)");
    assert.equal(expr("+x"), "unary_plus(x)");
  });

  it("follows the C precedence of operators", () => {
    assert.equal(expr("a + b * c"), "plus(a, mult(b, c))");
    assert.equal(expr("a * b + c"), "plus(mult(a, b), c)");
    assert.equal(expr("a < b + 1"), "lt(a, plus(b, 1))");
    assert.equal(expr("a == b < c"), "eq(a, lt(b, c))");
    assert.equal(expr("a || b && c"), "or(a, and(b, c))");
    assert.equal(expr("a && b == c"), "and(a, eq(b, c))");
    assert.equal(expr("!a && b"), "and(not(a), b)");
    assert.equal(expr("a % b * c"), "mult(mod(a, b), c)");
  });

  it("associates binary operators to the left", () => {
    assert.equal(expr("a - b - c"), "minus(minus(a, b), c)");
    assert.equal(expr("a / b / c"), "div(div(a, b), c)");
    assert.equal(expr("a / b * c"), "mult(div(a, b), c)");
    assert.equal(expr("a - b + c"), "plus(minus(a, b), c)");
    assert.equal(expr("a % b % c"), "mod(mod(a, b), c)");
    assert.equal(expr("a < b < c"), "lt(lt(a, b), c)");
  });

  it("parses powers to the right, tighter than unary operators", () => {
    assert.equal(expr("a ^ b ^ c"), "pow(a, pow(b, c))");
    assert.equal(expr("-a ^ 2"), "unary_minus(pow(a, 2))");
    assert.equal(expr("2 ^ -1"), "pow(2, -1)");
    assert.equal(expr("a * b ^ 2"), "mult(a, pow(b, 2))");
  });

  it("parses parentheses anywhere", () => {
    assert.equal(expr("(a + b) * c"), "mult(plus(a, b), c)");
    assert.equal(expr("a * (b + c)"), "mult(a, plus(b, c))");
    assert.equal(expr("((a))"), "a");
    assert.equal(expr("-(a + b)"), "unary_minus(plus(a, b))");
    assert.equal(expr("((a + b) * (c - d)) / 2"), "div(mult(plus(a, b), minus(c, d)), 2)");
  });

  it("parses deeply nested parentheses quickly", () => {
    const depth = 200;
    const code = "(".repeat(depth) + "a" + ")".repeat(depth);
    const started = Date.now();
    assert.equal(expr(code), "a");
    assert.ok(Date.now() - started < 1000);
  });

  it("parses ternaries, right-associative", () => {
    assert.equal(expr("a ? b : c"), "(a ? b : c)");
    assert.equal(expr("a < 1 ? b + 1 : c * 2"), "(lt(a, 1) ? plus(b, 1) : mult(c, 2))");
    assert.equal(expr("a ? b : c ? d : e"), "(a ? b : (c ? d : e))");
    assert.equal(expr("a ? b ? c : d : e"), "(a ? (b ? c : d) : e)");
  });

  it("parses calls", () => {
    assert.equal(expr("f()"), "f()");
    assert.equal(expr("max(a, b + 1)"), "max(a, plus(b, 1))");
    assert.equal(expr("sin(cos(x))"), "sin(cos(x))");
    assert.equal(expr("vec3(1, 2, 3)"), "vec3(1, 2, 3)");
  });

  it("parses increments and decrements", () => {
    assert.equal(expr("a++"), "increment_post(a)");
    assert.equal(expr("a--"), "decrement_post(a)");
    assert.equal(expr("++a"), "increment_pre(a)");
    assert.equal(expr("--a"), "decrement_pre(a)");
    assert.equal(expr("a++ + 1"), "plus(increment_post(a), 1)");
    assert.equal(expr("v.x++"), "increment_post(v#x)");
  });

  it("refuses to increment what is not a local variable", () => {
    assert.throws(() => parseExpression("@a++"), /expected an operator/);
    assert.throws(() => parseExpression("++thread"), /expected a local variable/);
    assert.equal(expr("(a)++"), "increment_post(a)");
  });

  it("parses vector components with # or .", () => {
    assert.equal(expr("v#x"), "v#x");
    assert.equal(expr("v.y"), "v#y");
    assert.equal(expr("v.i2"), "v#i2");
    assert.equal(expr("c.r + c.a"), "plus(c#x, c#w)");
    assert.equal(expr("v.s + v.q"), "plus(v#x, v#w)");
    assert.throws(() => parseExpression("v.k"), /expected a vector component/);
  });

  it("parses interpolates", () => {
    assert.equal(expr("@a"), "@a");
    assert.equal(expr("@a.coords"), "@a.coords");
    assert.equal(expr("@a.coords#x"), "@a.coords#x");
    assert.equal(expr("@a.coords.y"), "@a.coords#y");
    assert.equal(expr("@a.access_index(3)"), "@a.access_index(3)");
    assert.equal(expr("@a.access_coords(c)"), "@a.access_coords(c)");
    assert.equal(expr("@a.index_coords(3)"), "@a.index_coords(3)");
    assert.equal(expr("@a.coords_index(c)"), "@a.coords_index(c)");
    assert.equal(expr("thread"), "thread");
  });

  it("refuses unknown interpolates", () => {
    assert.throws(() => parseExpression("@a.foo"), /expected "coords" or a call/);
    assert.throws(() => parseExpression("@a.coords(1)"), /expected access_index, access_coords/);
    assert.throws(() => parseExpression("@a.access_index"), /expected "coords" or a call/);
  });

  it("reports errors with a line and a column", () => {
    assert.throws(() => parseExpression("a +"), /Unexpected ";", expected an expression at line 1, column 20/);
    assert.throws(() => parseExpression("a $ b"), /Unexpected character "\$" at line 1, column 19/);
    assert.throws(() => parseExpression("(a"), /expected "\)"/);
    assert.throws(() => parseExpression("if"), /expected an expression/);
  });
});

describe("parser: scripts", () => {
  it("parses the header: output and inputs", () => {
    const script = parseCode("f32[2, 3] (i8(2) a, b u16[4,5], f32[6] c) { return 1.0; }");
    assert.equal(script.native, "f32");
    assert.deepEqual(script.dimensions, [2, 3]);
    assert.deepEqual(script.inputs, [
      { type: "input", name: "a", native: "i8", dimensions: 2 },
      { type: "input", name: "b", native: "u16", dimensions: [4, 5] },
      { type: "input", name: "c", native: "f32", dimensions: [6] },
    ]);
  });

  it("accepts every native type", () => {
    for (const native of ["f32", "i8", "i16", "i32", "u8", "u16", "u32"]) {
      assert.equal(parseCode(`${native}(1) (${native}(1) a) { return 0; }`).native, native);
    }
  });

  it("accepts scripts without inputs", () => {
    assert.deepEqual(parseCode("f32[4] () { return float(thread); }").inputs, []);
  });

  it("rejects invalid headers", () => {
    assert.throws(() => parseCode("f64(1) () {}"), /expected a native type/);
    assert.throws(() => parseCode("f32(0) () {}"), /Invalid rank 0/);
    assert.throws(() => parseCode("f32(9) () {}"), /Invalid rank 9/);
    assert.throws(() => parseCode("f32[1,1,1,1,1,1,1,1,1] () {}"), /more than 8 dimensions/);
    assert.throws(() => parseCode("f32[1.5] () {}"), /expected a dimension/);
    assert.throws(() => parseCode("f32 () {}"), /Unexpected "\)", expected a rank/);
    assert.throws(() => parseCode("f32 {}"), /expected "\(rank\)" or "\[shape\]"/);
    assert.throws(() => parseCode("f32(1) (f32(1) a, f32(2) a) {}"), /Duplicate input "a"/);
    assert.throws(() => parseCode("f32(1) () {} extra"), /expected end of input/);
    assert.throws(() => parseCode("f32(1) () { return 1;"), /expected "}"/);
  });

  it("parses functions", () => {
    const script = parseCode(`
      f32 add(f32 a, f32 b) { return a + b; }
      vec3<i8> none() { return ivec3(0); }
      f32(1) () { return add(1.0, 2.0); }
    `);
    assert.equal(script.functions.length, 2);
    assert.deepEqual(script.functions[0].value, { type: "value", primitive: "f32", name: "add" });
    assert.deepEqual(script.functions[0].values.map((v) => v.name), ["a", "b"]);
    assert.equal(script.functions[1].value.primitive, "vec3<i8>");
    assert.deepEqual(script.functions[1].values, []);
  });

  it("parses declarations, with GLSL type aliases and default values", () => {
    const script = parseCode(`f32(1) () {
      i8 a = 1;
      vec3<f32> v = vec3(1.0);
      float f;
      int i;
      bool b;
      vec2 v2;
      ivec4 i4;
      vec5<i16> big;
    }`);
    const decls = script.declarations.map((d) => (d.type === "type" ? [d.primitive, d.assign.name, show(d.assign.expression)] : d.type));
    assert.deepEqual(decls, [
      ["i8", "a", "1"],
      ["vec3<f32>", "v", "vec3(1.0)"],
      ["f32", "f", "0.0"],
      ["i32", "i", "0"],
      ["bool", "b", "false"],
      ["vec2<f32>", "v2", "vec2(0)"],
      ["vec4<i32>", "i4", "ivec4(0)"],
      ["vec5<i16>", "big", "ivec5(0)"],
    ]);
  });

  it("parses assignments and compound assignments", () => {
    const script = parseCode("f32(1) () { a = 1; a += 2; a -= 3; a *= 4; a /= 5; a %= 6; v.x = 1; v#y += 2; }");
    assert.deepEqual(
      script.declarations.map((d) => (d.type === "assign" ? [d.name, d.operator || "=", show(d.expression)] : d.type)),
      [["a", "=", "1"], ["a", "+=", "2"], ["a", "-=", "3"], ["a", "*=", "4"], ["a", "/=", "5"], ["a", "%=", "6"], ["v#x", "=", "1"], ["v#y", "+=", "2"]],
    );
  });

  it("parses expression statements", () => {
    const script = parseCode("f32(1) () { a++; f(1); }");
    assert.deepEqual(script.declarations.map((d) => show(d as IExpression)), ["increment_post(a)", "f(1)"]);
  });

  it("parses conditions with else if chains and bodies without braces", () => {
    const script = parseCode(`f32(1) () {
      if (a) { return 1.0; } else if (b) return 2.0; else if (c) { } else return 3.0;
      if (d) return 4.0;
    }`);
    const [first, second] = script.declarations;
    assert.equal(first.type, "condition");
    if (first.type === "condition") {
      assert.equal(show(first.if.condition), "a");
      assert.deepEqual(first.elseif.map((e) => show(e.condition)), ["b", "c"]);
      assert.equal(first.elseif[1].declarations.length, 0);
      assert.ok(first.else);
      assert.equal(first.else?.declarations.length, 1);
    }
    assert.equal(second.type === "condition" && second.else, null);
  });

  it("parses for loops", () => {
    const script = parseCode("f32(1) () { for (i8 a = 0; a < 10; a++) { break; continue; } for (b = 1; b < 3; b += 1) b++; }");
    const [first, second] = script.declarations;
    assert.equal(first.type, "for");
    if (first.type === "for" && second.type === "for") {
      assert.equal(first.assignables[0].type, "type");
      assert.equal(show(first.assignables[1]), "lt(a, 10)");
      assert.equal(show(first.assignables[2] as IExpression), "increment_post(a)");
      assert.deepEqual(first.declarations, [
        { type: "keyword", keyword: "break", expression: null },
        { type: "keyword", keyword: "continue", expression: null },
      ]);
      assert.equal(second.assignables[0].type, "assign");
      assert.equal(second.declarations.length, 1);
    }
    assert.throws(() => parseCode("f32(1) () { for (;;) {} }"), /expected an expression/);
  });

  it("parses returns with and without a value", () => {
    const script = parseCode("f32(1) () { return; return 1 + 2; }");
    assert.deepEqual(script.declarations.map((d) => d.type === "keyword" && d.expression && show(d.expression)), [null, "plus(1, 2)"]);
  });

  it("flattens nested blocks and skips empty statements", () => {
    const script = parseCode("f32(1) () { ; { i8 a = 1; { a = 2; } } ;; }");
    assert.equal(script.declarations.length, 2);
  });

  it("skips comments", () => {
    const script = parseCode(`
      // a line comment
      f32(1) (/* inline */ f32(1) a) {
        /* a block
           comment */
        return @a; // trailing
      }`);
    assert.equal(script.declarations.length, 1);
    assert.throws(() => parseCode("f32(1) () { /* never closed }"), /Unterminated comment at line 1, column 13/);
  });

  it("refuses keywords as names", () => {
    assert.throws(() => parseCode("f32(1) (f32(1) for) {}"), /expected an input name/);
    assert.throws(() => parseCode("f32(1) () { i8 if = 1; }"), /expected a variable name/);
  });

  it("parses the README's example", () => {
    const script = parseCode(`
      f32 custom_add(f32 a, f32 b) {
        return a + b;
      }
      f32 custom_add_mult(f32 a, f32 b) {
        return custom_add(a, b) * custom_add(a, b);
      }
      f32(3) (f32(3) left, right i8[5,2,3]) {
        i8 acc = 0;
        f32 l = @left;
        vec3<i8> r = @right.coords;
        vec3<i8> r_s = r + ivec3(1);
        i8 r_v = @right.access_coords(r_s);
        for (i8 a=0; a < 10; a++) {
          if (a % 3 == 0) {
            continue;
          }
          if (a < 5) {
            break;
          }
          acc = a % 2 < 1 ? 0 : custom_add_mult(acc, a);
          acc += l + r#x;
        }
        return float(acc) + l + float(r_v);
      }`);
    assert.equal(script.functions.length, 2);
    assert.equal(script.inputs[1].name, "right");
    assert.deepEqual(script.inputs[1].dimensions, [5, 2, 3]);
    assert.equal(script.declarations.length, 7);
  });
});
