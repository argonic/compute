import type {
  IAssign,
  IAssignable,
  ICondition,
  IDeclaration,
  IExpression,
  IFor,
  IFunction,
  IIf,
  IInput,
  INative,
  IPrimitive,
  IScript,
  IType,
  IValue,
} from "./ast";

interface IToken {
  kind: "number" | "name" | "punct" | "eof";
  value: string;
  start: number;
}

const PUNCTUATION = [
  "++", "--", "+=", "-=", "*=", "/=", "%=", "==", "!=", "<=", ">=", "&&", "||",
  "(", ")", "{", "}", "[", "]", ",", ";", "?", ":", "=", "<", ">", "+", "-", "*", "/", "%", "^", "!", "#", ".", "@",
];
const NUMBER = /(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?/y;
const NAME = /[A-Za-z_][A-Za-z0-9_]*/y;
const NATIVES: string[] = ["f32", "i8", "i16", "i32", "u8", "u16", "u32"];
const ASSIGNMENTS = ["=", "+=", "-=", "*=", "/=", "%="];
const KEYWORDS = ["if", "else", "for", "while", "return", "break", "continue", "true", "false"];
/** Components of a vector, with the GLSL aliases (rgba, stpq) of the first four. */
const COMPONENTS: { [s: string]: string } = {
  x: "x", y: "y", z: "z", w: "w", i: "i", i1: "i1", i2: "i2", i3: "i3",
  r: "x", g: "y", b: "z", a: "w", s: "x", t: "y", p: "z", q: "w",
};
/** A swizzle of 2 to 4 components: xyzw, rgba or stpq letters. */
const SWIZZLE = /^(?:[xyzw]{2,4}|[rgba]{2,4}|[stpq]{2,4})$/;
const VARIABLE_KINDS = ["", "coords"];
const CALL_KINDS = ["access_index", "access_coords", "index_coords", "coords_index"];

function position(source: string, index: number) {
  const before = source.slice(0, index).split("\n");
  return `line ${before.length}, column ${before[before.length - 1].length + 1}`;
}

function tokenize(source: string): IToken[] {
  const tokens: IToken[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) {
        throw new SyntaxError(`Unterminated comment at ${position(source, i)}`);
      }
      i = end + 2;
      continue;
    }
    const previous = tokens[tokens.length - 1];
    const afterValue = previous
      && ((previous.kind === "name" && !KEYWORDS.includes(previous.value)) || previous.kind === "number" || previous.value === ")");
    if (/\d/.test(c) || (c === "." && /\d/.test(source[i + 1] || "") && !afterValue)) {
      NUMBER.lastIndex = i;
      const match = NUMBER.exec(source) as RegExpExecArray;
      tokens.push({ kind: "number", value: match[0], start: i });
      i += match[0].length;
      continue;
    }
    NAME.lastIndex = i;
    const name = NAME.exec(source);
    if (name) {
      tokens.push({ kind: "name", value: name[0], start: i });
      i += name[0].length;
      continue;
    }
    const punct = PUNCTUATION.find((p) => source.startsWith(p, i));
    if (!punct) {
      throw new SyntaxError(`Unexpected character ${JSON.stringify(c)} at ${position(source, i)}`);
    }
    tokens.push({ kind: "punct", value: punct, start: i });
    i += punct.length;
  }
  tokens.push({ kind: "eof", value: "", start: source.length });
  return tokens;
}

const BINARY: Array<{ [operator: string]: string }> = [
  { "||": "or" },
  { "&&": "and" },
  { "==": "eq", "!=": "neq" },
  { "<": "lt", "<=": "lte", ">": "gt", ">=": "gte" },
  { "+": "plus", "-": "minus" },
  { "*": "mult", "/": "div", "%": "mod" },
];

function parser(source: string) {
  let index = 0;
  const tokens = tokenize(source);

  function peek(offset = 0): IToken {
    return tokens[Math.min(index + offset, tokens.length - 1)];
  }

  function next(): IToken {
    const token = peek();
    if (token.kind !== "eof") {
      index++;
    }
    return token;
  }

  function is(value: string, offset = 0): boolean {
    const token = peek(offset);
    return token.kind !== "number" && token.kind !== "eof" && token.value === value;
  }

  function accept(value: string): boolean {
    if (is(value)) {
      index++;
      return true;
    }
    return false;
  }

  function fail(expected: string, token = peek()): never {
    const found = token.kind === "eof" ? "end of input" : JSON.stringify(token.value);
    throw new SyntaxError(`Unexpected ${found}, expected ${expected} at ${position(source, token.start)}`);
  }

  function expect(value: string): IToken {
    if (!is(value)) {
      fail(JSON.stringify(value));
    }
    return next();
  }

  function readIdentifier(what = "a name"): string {
    const token = peek();
    if (token.kind !== "name" || KEYWORDS.includes(token.value)) {
      fail(what);
    }
    return next().value;
  }

  function readInteger(what: string): number {
    const token = peek();
    if (token.kind !== "number" || !/^\d+$/.test(token.value)) {
      fail(what);
    }
    return +next().value;
  }

  /** Length of the type at the given offset (0 when there is none). */
  function readTypeLength(offset = 0): number {
    const token = peek(offset);
    if (token.kind !== "name") {
      return 0;
    }
    if (/^vec[1-8]$/.test(token.value) && is("<", offset + 1)) {
      return 4;
    }
    return NATIVES.includes(token.value) || /^(bool|float|int|i?vec[1-8])$/.test(token.value) ? 1 : 0;
  }

  /** Parses a type: the transpiler's (f32, vec3<i8> ...) or its GLSL alias (float, int, vec3, ivec3). */
  function readPrimitive(): IPrimitive {
    const name = next().value;
    if (/^vec[1-8]$/.test(name) && accept("<")) {
      const native = readIdentifier("a native type (f32, i8, i16, i32, u8, u16, u32)");
      if (!NATIVES.includes(native)) {
        fail("a native type (f32, i8, i16, i32, u8, u16, u32)", peek(-1));
      }
      expect(">");
      return `${name}<${native}>` as IPrimitive;
    }
    if (name === "float") {
      return "f32";
    }
    if (name === "int") {
      return "i32";
    }
    if (/^vec[1-8]$/.test(name)) {
      return `${name}<f32>` as IPrimitive;
    }
    if (/^ivec[1-8]$/.test(name)) {
      return `${name.slice(1)}<i32>` as IPrimitive;
    }
    return name as IPrimitive;
  }

  function readNative(): INative {
    const token = peek();
    if (token.kind !== "name" || !NATIVES.includes(token.value)) {
      fail("a native type (f32, i8, i16, i32, u8, u16, u32)");
    }
    return next().value as INative;
  }

  function readDimensions(): number | number[] {
    if (accept("(")) {
      const rank = readInteger("a rank");
      if (rank < 1 || rank > 8) {
        throw new SyntaxError(`Invalid rank ${rank}: expected 1 to 8 at ${position(source, peek(-1).start)}`);
      }
      expect(")");
      return rank;
    }
    if (accept("[")) {
      const shape = [readInteger("a dimension")];
      while (accept(",")) {
        shape.push(readInteger("a dimension"));
      }
      if (shape.length > 8) {
        throw new SyntaxError(`Invalid shape: more than 8 dimensions at ${position(source, peek().start)}`);
      }
      expect("]");
      return shape;
    }
    return fail(`"(rank)" or "[shape]"`);
  }

  function readScript(): IScript {
    const functions: IFunction[] = [];
    // A function starts with `type name (`, the header with `native (` or `native [`.
    while (readTypeLength() > 0 && peek(readTypeLength()).kind === "name" && is("(", readTypeLength() + 1)) {
      functions.push(readUserFunction());
    }
    const native = readNative();
    const dimensions = readDimensions();
    expect("(");
    const inputs: IInput[] = [];
    if (!is(")")) {
      do {
        inputs.push(readInput());
      } while (accept(","));
    }
    expect(")");
    const names = new Set<string>();
    for (const input of inputs) {
      if (names.has(input.name)) {
        throw new SyntaxError(`Duplicate input "${input.name}"`);
      }
      names.add(input.name);
    }
    const declarations = readBlock();
    if (peek().kind !== "eof") {
      fail("end of input");
    }
    return { type: "script", functions, declarations, inputs, native, dimensions };
  }

  function readInput(): IInput {
    if (peek().kind === "name" && NATIVES.includes(peek().value)) {
      const native = readNative();
      const dimensions = readDimensions();
      return { type: "input", name: readIdentifier("an input name"), native, dimensions };
    }
    const name = readIdentifier("an input");
    const native = readNative();
    return { type: "input", name, native, dimensions: readDimensions() };
  }

  function readValue(): IValue {
    const primitive = readPrimitive();
    return { type: "value", primitive, name: readIdentifier("a parameter name") };
  }

  function readUserFunction(): IFunction {
    const value = readValue();
    expect("(");
    const values: IValue[] = [];
    if (!is(")")) {
      do {
        if (readTypeLength() === 0) {
          fail("a parameter type");
        }
        values.push(readValue());
      } while (accept(","));
    }
    expect(")");
    return { type: "function", value, values, declarations: readBlock() };
  }

  /** `{ statements }` */
  function readBlock(): IDeclaration[] {
    expect("{");
    const declarations: IDeclaration[] = [];
    while (!is("}")) {
      if (peek().kind === "eof") {
        fail(`"}"`);
      }
      declarations.push(...readStatement());
    }
    expect("}");
    return declarations;
  }

  /** A block, or a single statement. */
  function readBody(): IDeclaration[] {
    return is("{") ? readBlock() : readStatement();
  }

  function readStatement(): IDeclaration[] {
    if (is("{")) {
      return readBlock();
    }
    if (accept(";")) {
      return [];
    }
    if (is("if")) {
      return [readCondition()];
    }
    if (is("for")) {
      return [readLoop()];
    }
    if (accept("while")) {
      expect("(");
      const condition = readExpression();
      expect(")");
      return [{ type: "for", assignables: [null, condition, null], declarations: readBody() }];
    }
    if (accept("return")) {
      const expression = is(";") ? null : readExpression();
      expect(";");
      return [{ type: "keyword", keyword: "return", expression }];
    }
    if (is("break") || is("continue")) {
      const keyword = next().value as "break" | "continue";
      expect(";");
      return [{ type: "keyword", keyword, expression: null }];
    }
    const simple = readSimple();
    expect(";");
    return [simple];
  }

  function readCondition(): ICondition {
    const branch = (): IIf => {
      expect("if");
      expect("(");
      const condition = readExpression();
      expect(")");
      return { type: "if", condition, declarations: readBody() };
    };
    const result: ICondition = { type: "condition", if: branch(), elseif: [], else: null };
    while (is("else")) {
      next();
      if (is("if")) {
        result.elseif.push(branch());
      } else {
        result.else = { type: "else", declarations: readBody() };
        break;
      }
    }
    return result;
  }

  function readLoop(): IFor {
    expect("for");
    expect("(");
    const init = is(";") ? null : readSimple();
    expect(";");
    const condition = is(";") ? null : readExpression();
    expect(";");
    const step = is(")") ? null : readSimple();
    expect(")");
    return { type: "for", assignables: [init, condition, step], declarations: readBody() };
  }

  /** A declaration, an assignment or an expression. */
  function readSimple(): IAssignable {
    const length = readTypeLength();
    if (length > 0 && peek(length).kind === "name" && !is("(", length + 1)) {
      const primitive = readPrimitive();
      const name = readIdentifier("a variable name");
      if (accept("[")) {
        const size = readInteger("an array size");
        expect("]");
        if (size < 1) {
          throw new SyntaxError(`Invalid array size ${size} at ${position(source, peek(-1).start)}`);
        }
        const items: IExpression[] = [];
        if (accept("=")) {
          expect("{");
          if (!is("}")) {
            do {
              items.push(readExpression());
            } while (accept(","));
          }
          expect("}");
          if (items.length > size) {
            throw new SyntaxError(`Array "${name}" has ${size} items, got ${items.length} at ${position(source, peek(-1).start)}`);
          }
        }
        return { type: "type", primitive, size, items, assign: { type: "assign", name, expression: defaultValue(primitive) } };
      }
      const expression = accept("=") ? readExpression() : defaultValue(primitive);
      const declaration: IType = { type: "type", primitive, assign: { type: "assign", name, expression } };
      return declaration;
    }
    const assignment = readAssignment();
    return assignment || readExpression();
  }

  /** `name`, `name.x`, `name[i]` or `name[i].xy` followed by an assignment operator, else null (nothing read). */
  function readAssignment(): IAssign | null {
    const token = peek();
    if (token.kind !== "name" || KEYWORDS.includes(token.value) || is("(", 1)) {
      return null;
    }
    const start = index;
    next();
    let item: IExpression | undefined;
    if (accept("[")) {
      item = readExpression();
      expect("]");
    }
    const name = readWithComponent(token.value);
    const operator = peek();
    if (operator.kind !== "punct" || !ASSIGNMENTS.includes(operator.value)) {
      index = start;
      return null;
    }
    next();
    const assign: IAssign = { type: "assign", name, expression: readExpression() };
    if (item) {
      assign.index = item;
    }
    if (operator.value !== "=") {
      assign.operator = operator.value as IAssign["operator"];
    }
    return assign;
  }

  /** A component (`x`, `r` ...) or a swizzle (`xy`, `rgb` ...), as xyzw letters. */
  function readComponent(): string {
    const token = peek();
    if (token.kind === "name" && COMPONENTS[token.value]) {
      return COMPONENTS[next().value];
    }
    if (token.kind === "name" && SWIZZLE.test(token.value)) {
      return next().value.split("").map((c) => COMPONENTS[c]).join("");
    }
    return fail("a vector component (x, y, z, w, i, i1, i2, i3) or a swizzle (xy, rgb ...)");
  }

  function readExpression(): IExpression {
    const condition = readBinary(0);
    if (accept("?")) {
      const success = readExpression();
      expect(":");
      const failure = readExpression();
      return { type: "ternary", condition, success, failure };
    }
    return condition;
  }

  function readBinary(level: number): IExpression {
    if (level === BINARY.length) {
      return readPower();
    }
    let left = readBinary(level + 1);
    for (;;) {
      const token = peek();
      const name = token.kind === "punct" ? BINARY[level][token.value] : undefined;
      if (!name) {
        return left;
      }
      next();
      left = { type: "call", name, arguments: [left, readBinary(level + 1)] };
    }
  }

  /** `a ^ b` binds tighter than unary operators and associates to the right: `-a ^ b ^ c` is `-(a ^ (b ^ c))`. */
  function readPower(): IExpression {
    if (is("!") || is("-") || is("+")) {
      const operator = next().value;
      const argument = readPower();
      if (operator === "-" && argument.type === "scalar" && /^\d|^\./.test(argument.value)) {
        return { type: "scalar", value: "-" + argument.value };
      }
      return { type: "call", name: operator === "!" ? "not" : operator === "-" ? "unary_minus" : "unary_plus", arguments: [argument] };
    }
    const base = readPostfix();
    if (accept("^")) {
      return { type: "call", name: "pow", arguments: [base, readPower()] };
    }
    return base;
  }

  function readPostfix(): IExpression {
    if (is("++") || is("--")) {
      const operator = next().value;
      const variable = readPrimary();
      if (variable.type !== "variable" || !isLocal(variable.name)) {
        fail("a local variable", peek(-1));
      }
      return { type: "call", name: operator === "++" ? "increment_pre" : "decrement_pre", arguments: [variable] };
    }
    const expression = readPrimary();
    if (is("++") || is("--")) {
      if (expression.type !== "variable" || !isLocal(expression.name)) {
        fail("an operator");
      }
      const operator = next().value;
      return { type: "call", name: operator === "++" ? "increment_post" : "decrement_post", arguments: [expression] };
    }
    return expression;
  }

  function readCallArguments(): IExpression[] {
    expect("(");
    const args: IExpression[] = [];
    if (!is(")")) {
      do {
        args.push(readExpression());
      } while (accept(","));
    }
    expect(")");
    return args;
  }

  function readWithComponent(name: string): string {
    if ((is("#") || is(".")) && peek(1).kind === "name") {
      next();
      return name + "#" + readComponent();
    }
    return name;
  }

  function readPrimary(): IExpression {
    const token = peek();
    if (token.kind === "number") {
      return { type: "scalar", value: next().value };
    }
    if (is("true") || is("false")) {
      return { type: "scalar", value: next().value };
    }
    if (accept("(")) {
      const expression = readExpression();
      expect(")");
      return expression;
    }
    if (accept("@")) {
      let name = "@" + readIdentifier("an input name");
      if (is(".") && peek(1).kind === "name" && !COMPONENTS[peek(1).value] && !SWIZZLE.test(peek(1).value)) {
        next();
        const kindToken = peek();
        const kind = readIdentifier("an interpolate");
        if (is("(")) {
          if (!CALL_KINDS.includes(kind)) {
            fail(CALL_KINDS.join(", "), kindToken);
          }
          return { type: "call", name: `${name}.${kind}`, arguments: readCallArguments() };
        }
        if (!VARIABLE_KINDS.includes(kind)) {
          fail(`"coords" or a call to ${CALL_KINDS.join(", ")}`, kindToken);
        }
        name += "." + kind;
      }
      return { type: "variable", name: readWithComponent(name) };
    }
    if (token.kind === "name" && !KEYWORDS.includes(token.value)) {
      const name = next().value;
      if (is("(")) {
        return { type: "call", name, arguments: readCallArguments() };
      }
      if (accept("[")) {
        const item = readExpression();
        expect("]");
        return { type: "element", name: readWithComponent(name), index: item };
      }
      return { type: "variable", name: readWithComponent(name) };
    }
    return fail("an expression");
  }
  return { script: readScript, expression: readExpression };
}

function isLocal(name: string) {
  return !name.startsWith("@") && name !== "thread";
}

function defaultValue(primitive: IPrimitive): IExpression {
  if (primitive === "bool") {
    return { type: "scalar", value: "false" };
  }
  if (primitive.startsWith("vec")) {
    const name = (primitive.endsWith("<f32>") ? "" : "i") + primitive.slice(0, primitive.indexOf("<"));
    return { type: "call", name, arguments: [{ type: "scalar", value: "0" }] };
  }
  return { type: "scalar", value: primitive === "f32" ? "0.0" : "0" };
}

export function parseCode(code: string): IScript {
  return parser(code).script();
}

/** Parses a single expression (used by tests and tools). */
export function parseExpression(code: string): IExpression {
  const script = parser(`f32(1)(){return ${code};}`).script();
  const statement = script.declarations[0];
  if (script.declarations.length !== 1 || statement.type !== "keyword" || statement.expression === null) {
    throw new SyntaxError(`Invalid expression ${JSON.stringify(code)}`);
  }
  return statement.expression;
}
