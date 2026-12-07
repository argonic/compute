import type { IAssign, IAssignable, ICall, IDeclaration, IExpression, IScript, IShaderFunction } from "./ast";
import {
  ARITHMETIC,
  arithmetic,
  baseOf,
  COMPARISON,
  componentIndexes,
  Env,
  FLOAT_SAME,
  FLOAT_SCALAR,
  floatify,
  GType,
  isSwizzle,
  isVector,
  itemOf,
  MAX_ITERATIONS,
  nativeType,
  primitiveType,
  sizeOf,
  splitComponent,
  STEPS,
  targetType,
  typeOf,
  variableType,
} from "./infer";

const TAB = "  ";
const SYMBOLS: { [name: string]: string } = {
  plus: "+", minus: "-", mult: "*", div: "/",
  lt: "<", lte: "<=", gt: ">", gte: ">=", eq: "==", neq: "!=", and: "&&", or: "||",
};
/** Builtin vectors are vec2 to vec4; the others are structs whose constructors need every field. */
const builtinVector = (t: GType) => isVector(t) && sizeOf(t) >= 2 && sizeOf(t) <= 4;

function zeroOf(t: GType): string {
  if (t === "bool") {
    return "false";
  }
  const base = baseOf(t) === "float" ? "0.0" : "0";
  return isVector(t) ? `${t}(${Array.from({ length: sizeOf(t) }, () => base).join(", ")})` : base;
}

interface ILoop {
  id: string;
  wrapped: boolean;
}

const COMPONENTS = ["x", "y", "z", "w", "i", "i1", "i2", "i3"];

/** The GLSL of a component or a swizzle of a value: built-in vectors swizzle, struct vectors are rebuilt. */
function emitComponent(code: string, type: GType, component: string | undefined): string {
  if (component === undefined) {
    return code;
  }
  if (!isSwizzle(component) || builtinVector(type)) {
    return `${code}.${component}`;
  }
  const fields = componentIndexes(component).map((i) => `${code}.${COMPONENTS[i]}`);
  return `${baseOf(type) === "int" ? "i" : ""}vec${fields.length}(${fields.join(", ")})`;
}

/**
 * Emits GLSL statements. `version` 1 (WebGL 1) reads and writes array items through loops: its shaders only index
 * arrays with constants and loop indexes. `helpers` collects the functions the code needs.
 */
function emitter(env: Env, ret: GType, version: 1 | 2, helpers: Map<string, IShaderFunction>) {
  const loops: ILoop[] = [];
  let counter = 0;

  function emitBody(declarations: IDeclaration[]): string {
    return emitBlock(declarations, 1) + `${TAB}return ${zeroOf(ret)};\n`;
  }

  function emitBlock(declarations: IDeclaration[], level: number): string {
    return declarations.map((d) => emitStatement(d, level)).join("");
  }

  function emitStatement(d: IDeclaration, level: number): string {
    const pad = TAB.repeat(level);
    switch (d.type) {
      case "keyword": {
        if (d.keyword === "return") {
          return `${pad}return ${d.expression === null ? zeroOf(ret) : emitAs(d.expression, ret)};\n`;
        }
        const loop = loops[loops.length - 1];
        if (!loop) {
          throw new SyntaxError(`"${d.keyword}" outside of a loop`);
        }
        if (loop.wrapped && d.keyword === "break") {
          return `${pad}${loop.id}_break = true;\n${pad}break;\n`;
        }
        // In a wrapped loop, `continue` leaves the inner single-iteration loop, then runs the step.
        return `${pad}${loop.wrapped ? "break" : d.keyword};\n`;
      }
      case "condition": {
        const branch = (condition: IExpression, body: IDeclaration[]) =>
          `if (${emitAs(condition, "bool")}) {\n${emitBlock(body, level + 1)}${pad}}`;
        let code = pad + branch(d.if.condition, d.if.declarations);
        d.elseif.forEach((e) => {
          code += " else " + branch(e.condition, e.declarations);
        });
        if (d.else !== null) {
          code += ` else {\n${emitBlock(d.else.declarations, level + 1)}${pad}}`;
        }
        return code + "\n";
      }
      case "for": {
        // In its own block: the variables of its initialization belong to the loop.
        const [init, condition, step] = d.assignables;
        const loop: ILoop = { id: `_loop${counter++}`, wrapped: hasContinue(d.declarations) };
        const inner = TAB.repeat(level + 2);
        const body = TAB.repeat(level + 1);
        let code = `${pad}{\n${init ? `${body}${emitSimple(init)};\n` : ""}`;
        code += `${body}for (int ${loop.id} = 0; ${loop.id} < ${MAX_ITERATIONS}; ${loop.id}++) {\n`;
        if (condition) {
          code += `${inner}if (!${emitAs(condition, "bool")}) {\n${inner}${TAB}break;\n${inner}}\n`;
        }
        loops.push(loop);
        if (loop.wrapped) {
          code += `${inner}bool ${loop.id}_break = false;\n`;
          code += `${inner}for (int ${loop.id}_once = 0; ${loop.id}_once < 1; ${loop.id}_once++) {\n`;
          code += emitBlock(d.declarations, level + 3);
          code += `${inner}}\n${inner}if (${loop.id}_break) {\n${inner}${TAB}break;\n${inner}}\n`;
        } else {
          code += emitBlock(d.declarations, level + 2);
        }
        loops.pop();
        return `${code}${step ? `${inner}${emitSimple(step)};\n` : ""}${body}}\n${pad}}\n`;
      }
      default:
        return `${pad}${emitSimple(d)};\n`;
    }
  }

  /** A declaration, an assignment or an expression, without its semicolon. */
  function emitSimple(d: IAssignable): string {
    if (d.type === "type") {
      const type = primitiveType(d.primitive);
      const name = d.assign.name;
      if (d.size !== undefined) {
        // GLSL ES 1.00 has no array initializers: the items are assigned one by one, the others zeroed in a loop.
        const items = (d.items || []).map((e, i) => `${name}[${i}] = ${emitAs(e, type)}`);
        env.declare(name, `${type}[${d.size}]`);
        const k = `_k${counter++}`;
        const zeros = items.length < d.size
          ? [`for (int ${k} = ${items.length}; ${k} < ${d.size}; ${k}++) { ${name}[${k}] = ${zeroOf(type)}; }`]
          : [];
        return [`${type} ${name}[${d.size}]`, ...zeros, ...items].join("; ");
      }
      const value = emitAs(d.assign.expression, type);
      env.declare(name, type);
      return `${type} ${name} = ${value}`;
    }
    if (d.type === "assign") {
      const target = targetType(d, env);
      const [base, component] = splitComponent(d.name);
      if (component !== undefined && isSwizzle(component) && !builtinVector(itemType(base, !!d.index))) {
        throw new SyntaxError(`Cannot assign the swizzle "${component}" of "${base}": only vec2 to vec4 swizzles can be assigned`);
      }
      if (d.index && version === 1) {
        // WebGL 1 writes the item whose loop index is the clamped index.
        const size = itemOf(env.vars.get(base) as GType)[1];
        const id = `_k${counter++}`;
        const value = `${id}_v`;
        const assign = emitAssign(`${base}[${id}]${component === undefined ? "" : "." + component}`, target, d, value);
        return `{ int ${id}_i = clampIndex(${emitAs(d.index, "int")}, ${size}); ${assign.declaration}for (int ${id} = 0; ${id} < ${size}; ${id}++) { if (${id} == ${id}_i) { ${assign.code}; } } }`;
      }
      const lhs = d.index ? `${base}[${emitIndex(base, d.index)}]${component === undefined ? "" : "." + component}` : emitVariable(d.name);
      const assign = emitAssign(lhs, target, d);
      return assign.declaration + assign.code;
    }
    return emitExpression(d);
  }

  /** The type of a variable, or of the items of an array. */
  function itemType(base: string, item: boolean): GType {
    return item ? itemOf(env.vars.get(base) as GType)[0] : variableType(base, env);
  }

  function emitIndex(base: string, index: IExpression): string {
    return `clampIndex(${emitAs(index, "int")}, ${itemOf(env.vars.get(base) as GType)[1]})`;
  }

  /**
   * `lhs = value` or the compound assignment `d` asks for. With `temporary`, the value is first stored into a
   * variable of that name, which `declaration` declares.
   */
  function emitAssign(lhs: string, target: GType, d: IAssign, temporary?: string): { declaration: string; code: string } {
    const e = d.expression;
    const value = typeOf(e, env);
    const store = (type: GType, right: string) => {
      const declaration = temporary ? `${type} ${temporary} = ${right}; ` : "";
      return { declaration, right: temporary || right };
    };
    if (!d.operator) {
      const { declaration, right } = store(target, emitAs(e, target));
      return { declaration, code: `${lhs} = ${right}` };
    }
    const operator = d.operator[0];
    if (target === "int" && value !== "int") {
      const { declaration, right } = store("float", emitAs(e, "float"));
      return { declaration, code: operator === "%" ? `${lhs} = int(mod(float(${lhs}), ${right}))` : `${lhs} = int(float(${lhs}) ${operator} ${right})` };
    }
    const want = isVector(value) ? target : baseOf(target);
    const { declaration, right } = store(want, emitAs(e, want));
    if (operator === "%") {
      return { declaration, code: `${lhs} = ${target === "int" ? "imod" : "mod"}(${lhs}, ${right})` };
    }
    return { declaration, code: `${lhs} ${d.operator} ${right}` };
  }

  function emitVariable(name: string): string {
    const [base, component] = splitComponent(name);
    if (base.startsWith("@")) {
      const code = "$" + base.slice(1).replace(".", "__");
      return emitComponent(code, variableType(base, env), component);
    }
    return emitComponent(base, variableType(base, env), component);
  }

  /** The expression converted to `want`. */
  function emitAs(e: IExpression, want: GType): string {
    const type = typeOf(e, env);
    const code = emitExpression(e);
    if (type === want) {
      return code;
    }
    if (e.type === "scalar" && type === "int" && want === "float") {
      return code + ".0";
    }
    if (!isVector(type) && !isVector(want)) {
      return `${want}(${code})`;
    }
    if (isVector(type) && builtinVector(type) && builtinVector(want) && sizeOf(type) === sizeOf(want)) {
      return `${want}(${code})`;
    }
    if (!isVector(type) && isVector(want)) {
      const scalar = emitAs(e, baseOf(want));
      return builtinVector(want) ? `${want}(${scalar})` : `${want}(${Array.from({ length: sizeOf(want) }, () => scalar).join(", ")})`;
    }
    return code;
  }

  /** An argument of a float builtin: a float, or a float vector. */
  function emitFloatArgument(e: IExpression): string {
    const type = typeOf(e, env);
    return emitAs(e, isVector(type) ? floatify(type) : "float");
  }

  function emitCall(call: ICall): string {
    const { name } = call;
    const args = call.arguments;
    const type = typeOf(call, env);
    if (ARITHMETIC.includes(name)) {
      const operand = (e: IExpression) => emitAs(e, isVector(type) && isVector(typeOf(e, env)) ? type : baseOf(type));
      if (name === "pow") {
        return type === "int"
          ? `int(pow(${emitAs(args[0], "float")}, ${emitAs(args[1], "float")}))`
          : `pow(${emitAs(args[0], floatify(type))}, ${emitAs(args[1], floatify(type))})`;
      }
      if (name === "mod") {
        const fn = type === "int" ? "imod" : "mod";
        return args.slice(1).reduce((left, right) => `${fn}(${left}, ${operand(right)})`, operand(args[0]));
      }
      return `(${args.map(operand).join(` ${SYMBOLS[name]} `)})`;
    }
    if (COMPARISON.includes(name)) {
      const types = args.map((a) => typeOf(a, env));
      const want = types.every((t) => t === "bool") ? "bool" : arithmetic(types);
      return `(${emitAs(args[0], want)} ${SYMBOLS[name]} ${emitAs(args[1], want)})`;
    }
    if (name === "and" || name === "or") {
      return `(${args.map((a) => emitAs(a, "bool")).join(` ${SYMBOLS[name]} `)})`;
    }
    if (name === "not") {
      return `(!${emitAs(args[0], "bool")})`;
    }
    if (name === "unary_minus" || name === "unary_plus") {
      return `(${name === "unary_minus" ? "-" : "+"} ${emitExpression(args[0])})`;
    }
    if (STEPS.includes(name)) {
      const variable = emitVariable((args[0] as { name: string }).name);
      const operator = name.startsWith("increment") ? "++" : "--";
      return name.endsWith("_pre") ? operator + variable : variable + operator;
    }
    if (name === "float" || name === "int" || name === "bool") {
      return `${name}(${emitExpression(args[0])})`;
    }
    if (/^i?vec[1-8]$/.test(name)) {
      if (builtinVector(name)) {
        return `${name}(${args.map((a) => emitExpression(a)).join(", ")})`;
      }
      const scalars = args.map((a) => emitAs(a, baseOf(name)));
      const fields = scalars.length === 1 ? Array.from({ length: sizeOf(name) }, () => scalars[0]) : scalars;
      return `${name}(${fields.join(", ")})`;
    }
    if (name === "color") {
      return `rgbaToFloat(${emitAs(args[0], "vec4")})`;
    }
    if (name === "round") {
      return `floor(${emitFloatArgument(args[0])} + 0.5)`;
    }
    if (FLOAT_SAME[name] !== undefined || FLOAT_SCALAR[name] !== undefined || name === "step" || name === "smoothstep") {
      // GLSL ES 1.00 has no trunc: the WebGL 1 shader defines ftrunc.
      return `${name === "trunc" && version === 1 ? "ftrunc" : name}(${args.map((a) => emitFloatArgument(a)).join(", ")})`;
    }
    if (name.startsWith("@")) {
      const [input, kind] = name.slice(1).split(".");
      const rank = env.input(input).rank;
      const want = kind === "access_index" || kind === "index_coords" ? "int" : `ivec${rank}`;
      return `$${input}__${kind}(${emitAs(args[0], want)})`;
    }
    const user = env.functions.get(name);
    if (!user) {
      throw new SyntaxError(`Unknown function "${name}"`);
    }
    const params = user.values.map((v, i) => emitAs(args[i], primitiveType(v.primitive)));
    return `user_func_${name}(${["thread", ...params].join(", ")})`;
  }

  function emitExpression(e: IExpression): string {
    switch (e.type) {
      case "scalar":
        return e.value;
      case "variable":
        variableType(e.name, env);
        return emitVariable(e.name);
      case "element": {
        typeOf(e, env);
        const [base, component] = splitComponent(e.name);
        const [item, size] = itemOf(env.vars.get(base) as GType);
        if (version === 2) {
          return emitComponent(`${base}[${emitIndex(base, e.index)}]`, item, component);
        }
        const name = `get_${item}_${size}`;
        helpers.set(name, {
          name,
          result: item,
          code: `(${item} a[${size}], int i) {\n  for (int k = 0; k < ${size}; k++) {\n    if (k == i) {\n      return a[k];\n    }\n  }\n  return a[0];\n}`,
        });
        return emitComponent(`${name}(${base}, ${emitIndex(base, e.index)})`, item, component);
      }
      case "ternary": {
        const type = typeOf(e, env);
        return `(${emitAs(e.condition, "bool")} ? ${emitAs(e.success, type)} : ${emitAs(e.failure, type)})`;
      }
      case "call":
        return emitCall(e);
    }
  }
  return emitBody;
}

/** Whether a `continue` targets this loop (nested loops excluded). */
function hasContinue(declarations: IDeclaration[]): boolean {
  return declarations.some((d) => {
    if (d.type === "keyword") {
      return d.keyword === "continue";
    }
    if (d.type === "condition") {
      return [d.if, ...d.elseif].some((b) => hasContinue(b.declarations)) || (d.else !== null && hasContinue(d.else.declarations));
    }
    return false;
  });
}

/** The GLSL body of `userCode` and the functions of a script, for WebGL 1 (`version` 1) or WebGL 2. */
export function emitGLSL(script: IScript, version: 1 | 2 = 1): { code: string; functions: IShaderFunction[] } {
  const root = Env.of(script);
  const helpers = new Map<string, IShaderFunction>();
  const functions = script.functions.map((f) => {
    const env = root.fresh();
    f.values.forEach((v) => env.declare(v.name, primitiveType(v.primitive)));
    const ret = primitiveType(f.value.primitive);
    const params = ["int thread", ...f.values.map((v) => `${primitiveType(v.primitive)} ${v.name}`)];
    return {
      name: "user_func_" + f.value.name,
      result: ret,
      code: `(${params.join(", ")}) {\n${emitter(env, ret, version, helpers)(f.declarations)}}`,
    };
  });
  const code = emitter(root.fresh(), nativeType(script.native), version, helpers)(script.declarations);
  return { code, functions: [...helpers.values(), ...functions] };
}
