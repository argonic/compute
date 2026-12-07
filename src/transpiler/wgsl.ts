import type { IAssign, IAssignable, ICall, IDeclaration, IExpression, IScript } from "./ast";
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
  isArray,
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
const COMPONENTS = ["x", "y", "z", "w", "i", "i1", "i2", "i3"];
/** Builtins whose WGSL name differs. */
const NAMES: { [name: string]: string } = { inversesqrt: "inverseSqrt" };
/** Builtins whose arguments all take the type of the result. */
const SAME = ["min", "max", "clamp", "mix", "step", "smoothstep", "atan"];

const builtinVector = (t: GType) => isVector(t) && sizeOf(t) >= 2 && sizeOf(t) <= 4;

/** The WGSL type of a GLSL type; vec1 and vec5 to vec8 (int versions too) are structs of the WebGPU shader. */
export function wgslType(t: GType): string {
  if (isArray(t)) {
    const [item, size] = itemOf(t);
    return `array<${wgslType(item)}, ${size}>`;
  }
  if (!isVector(t)) {
    return t === "float" ? "f32" : t === "int" ? "i32" : "bool";
  }
  return builtinVector(t) ? `vec${sizeOf(t)}<${baseOf(t) === "int" ? "i32" : "f32"}>` : t;
}

const zeroOf = (t: GType) => `${wgslType(t)}()`;

/** Whether a block returns on every path. */
function returns(declarations: IDeclaration[]): boolean {
  const last = declarations[declarations.length - 1];
  if (!last) {
    return false;
  }
  if (last.type === "keyword") {
    return last.keyword === "return";
  }
  return last.type === "condition" && last.else !== null
    && [last.if, ...last.elseif, last.else].every((branch) => returns(branch.declarations));
}

/** Whether an expression increments or decrements a variable (WGSL's select evaluates both branches). */
function hasStep(e: IExpression): boolean {
  switch (e.type) {
    case "call":
      return STEPS.includes(e.name) || e.arguments.some(hasStep);
    case "ternary":
      return hasStep(e.condition) || hasStep(e.success) || hasStep(e.failure);
    case "element":
      return hasStep(e.index);
    default:
      return false;
  }
}

function emitter(env: Env, ret: GType, helpers: Map<string, string>) {
  let loops = 0;
  let counter = 0;

  function emitBody(declarations: IDeclaration[]): string {
    // WGSL warns about unreachable code: the default return only follows a body that may end without one.
    return emitBlock(declarations, 1) + (returns(declarations) ? "" : `${TAB}return ${zeroOf(ret)};\n`);
  }

  function emitBlock(declarations: IDeclaration[], level: number): string {
    return declarations.map((d) => emitStatement(d, level)).join("");
  }

  function emitStatement(d: IDeclaration, level: number): string {
    const pad = TAB.repeat(level);
    switch (d.type) {
      case "keyword":
        if (d.keyword === "return") {
          return `${pad}return ${d.expression === null ? zeroOf(ret) : emitAs(d.expression, ret)};\n`;
        }
        if (loops === 0) {
          throw new SyntaxError(`"${d.keyword}" outside of a loop`);
        }
        return `${pad}${d.keyword};\n`;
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
        // `continue` jumps to the continuing block, which runs the step.
        const [init, condition, step] = d.assignables;
        const id = `_loop${counter++}`;
        const body = TAB.repeat(level + 1);
        const inner = TAB.repeat(level + 2);
        let code = `${pad}{\n${init ? body + emitSimple(init) + "\n" : ""}`;
        const test = condition ? ` || !${emitAs(condition, "bool")}` : "";
        code += `${body}var ${id}: i32 = 0;\n${body}loop {\n`;
        code += `${inner}if (${id} >= ${MAX_ITERATIONS}${test}) {\n${inner}${TAB}break;\n${inner}}\n`;
        loops++;
        code += emitBlock(d.declarations, level + 2);
        loops--;
        code += `${inner}continuing {\n${step ? inner + TAB + emitSimple(step) + "\n" : ""}${inner}${TAB}${id}++;\n${inner}}\n`;
        return `${code}${body}}\n${pad}}\n`;
      }
      default:
        return `${pad}${emitSimple(d)}\n`;
    }
  }

  /** A declaration, an assignment or an expression, as a statement. */
  function emitSimple(d: IAssignable): string {
    if (d.type === "type") {
      const type = primitiveType(d.primitive);
      const name = d.assign.name;
      if (d.size !== undefined) {
        const array = `${type}[${d.size}]`;
        const items = (d.items || []).map((e) => emitAs(e, type));
        env.declare(name, array);
        return items.length === 0
          ? `var l_${name}: ${wgslType(array)};`
          : `var l_${name} = ${wgslType(array)}(${[...items, ...Array.from({ length: d.size - items.length }, () => zeroOf(type))].join(", ")});`;
      }
      const value = emitAs(d.assign.expression, type);
      env.declare(name, type);
      return `var l_${name}: ${wgslType(type)} = ${value};`;
    }
    if (d.type === "assign") {
      return emitAssign(d);
    }
    if (d.type === "call" && STEPS.includes(d.name)) {
      const type = typeOf(d, env);
      const variable = emitVariable((d.arguments[0] as { name: string }).name);
      const one = baseOf(type) === "int" ? "1" : "1.0";
      return `${variable} ${d.name.startsWith("increment") ? "+" : "-"}= ${one};`;
    }
    return `_ = ${emitExpression(d)};`;
  }

  function emitAssign(d: IAssign): string {
    const target = targetType(d, env);
    const [base, component] = splitComponent(d.name);
    if (base === "thread") {
      throw new SyntaxError(`"thread" cannot be assigned on WebGPU`);
    }
    let prefix = "";
    let holder = `l_${base}`;
    if (d.index) {
      const size = itemOf(env.vars.get(base) as GType)[1];
      const id = `_i${counter++}`;
      prefix = `let ${id} = clamp(${emitAs(d.index, "int")}, 0, ${size - 1}); `;
      holder += `[${id}]`;
    }
    const value = typeOf(d.expression, env);
    // An int target computes `int op float` in floats, as GLSL does.
    const float = !!d.operator && baseOf(target) === "int" && baseOf(value) !== "int";
    const want = !d.operator ? target : float ? (isVector(value) ? floatify(target) : "float") : isVector(value) ? target : baseOf(target);
    let code: string;
    if (component !== undefined && isSwizzle(component)) {
      // Swizzles cannot be assigned: each of their components is.
      const id = `_t${counter++}`;
      const fields = componentIndexes(component).map((i) => COMPONENTS[i]);
      const part = (i: number) => (isVector(want) ? `${id}.${"xyzw"[i]}` : id);
      code = `let ${id} = ${emitAs(d.expression, want)}; ${fields.map((f, i) => assign(`${holder}.${f}`, baseOf(target), part(i), baseOf(want))).join(" ")}`;
    } else {
      code = assign(component === undefined ? holder : `${holder}.${component}`, target, emitAs(d.expression, want), want);
    }
    return prefix ? `{ ${prefix}${code} }` : code;

    /** `lhs op= right` for the operator of the assignment (`=` when it has none). */
    function assign(lhs: string, type: GType, right: string, rightType: GType): string {
      if (!d.operator) {
        return `${lhs} = ${right};`;
      }
      const operator = d.operator[0];
      if (baseOf(type) === "int" && baseOf(rightType) === "float") {
        const t = floatify(type);
        const left = `${wgslType(t)}(${lhs})`;
        return `${lhs} = ${wgslType(type)}(${operator === "%" ? fmod(t, left, splat(t, right, rightType)) : `${left} ${operator} ${right}`});`;
      }
      if (operator === "%" && baseOf(type) === "float") {
        return `${lhs} = ${fmod(type, lhs, splat(type, right, rightType))};`;
      }
      return `${lhs} ${d.operator} ${right};`;
    }
  }

  /** A scalar converted to a vector type. */
  function splat(type: GType, code: string, from: GType): string {
    return isVector(type) && !isVector(from) ? `${wgslType(type)}(${code})` : code;
  }

  /** GLSL's mod of floats (WGSL's % truncates). */
  function fmod(type: GType, a: string, b: string): string {
    const name = `_fmod_${type}`;
    const t = wgslType(type);
    helpers.set(name, `fn ${name}(a: ${t}, b: ${t}) -> ${t} {\n  return a - b * floor(a / b);\n}`);
    return `${name}(${a}, ${b})`;
  }

  function emitVariable(name: string): string {
    const [base, component] = splitComponent(name);
    const type = variableType(base, env);
    const code = base === "thread" ? "thread" : base.startsWith("@") ? "$" + base.slice(1).replace(".", "__") : `l_${base}`;
    return emitComponent(code, type, component);
  }

  function emitComponent(code: string, type: GType, component: string | undefined): string {
    if (component === undefined) {
      return code;
    }
    if (!isSwizzle(component) || builtinVector(type)) {
      return `${code}.${component}`;
    }
    const fields = componentIndexes(component).map((i) => `${code}.${COMPONENTS[i]}`);
    return `${wgslType((baseOf(type) === "int" ? "ivec" : "vec") + fields.length)}(${fields.join(", ")})`;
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
    if (isVector(type) && !isVector(want)) {
      return `${wgslType(want)}(${code}.x)`;
    }
    if (!isVector(want)) {
      return `${wgslType(want)}(${code})`;
    }
    if (builtinVector(want) && (!isVector(type) || sizeOf(type) === sizeOf(want))) {
      return `${wgslType(want)}(${isVector(type) ? code : emitAs(e, baseOf(want))})`;
    }
    if (!isVector(type)) {
      const scalar = emitAs(e, baseOf(want));
      return `${want}(${Array.from({ length: sizeOf(want) }, () => scalar).join(", ")})`;
    }
    return code;
  }

  function emitCall(call: ICall): string {
    const { name } = call;
    const args = call.arguments;
    const type = typeOf(call, env);
    if (ARITHMETIC.includes(name)) {
      const operand = (e: IExpression) => emitAs(e, isVector(type) && isVector(typeOf(e, env)) ? type : baseOf(type));
      if (name === "pow") {
        return type === "int"
          ? `i32(pow(${emitAs(args[0], "float")}, ${emitAs(args[1], "float")}))`
          : `pow(${emitAs(args[0], floatify(type))}, ${emitAs(args[1], floatify(type))})`;
      }
      if (name === "mod") {
        return baseOf(type) === "int"
          ? args.slice(1).reduce((left, right) => `(${left} % ${operand(right)})`, operand(args[0]))
          : args.slice(1).reduce((left, right) => fmod(type, left, emitAs(right, type)), emitAs(args[0], type));
      }
      return `(${args.map(operand).join(` ${SYMBOLS[name]} `)})`;
    }
    if (COMPARISON.includes(name)) {
      const types = args.map((a) => typeOf(a, env));
      const want = types.every((t) => t === "bool") ? "bool" : arithmetic(types);
      const code = `(${emitAs(args[0], want)} ${SYMBOLS[name]} ${emitAs(args[1], want)})`;
      if (!isVector(want)) {
        return code;
      }
      if (!builtinVector(want)) {
        throw new SyntaxError(`${want} values cannot be compared on WebGPU`);
      }
      return `${name === "neq" ? "any" : "all"}${code}`;
    }
    if (name === "and" || name === "or") {
      return `(${args.map((a) => emitAs(a, "bool")).join(` ${SYMBOLS[name]} `)})`;
    }
    if (name === "not") {
      return `(!${emitAs(args[0], "bool")})`;
    }
    if (name === "unary_minus" || name === "unary_plus") {
      return `(${name === "unary_minus" ? "- " : ""}${emitExpression(args[0])})`;
    }
    if (STEPS.includes(name)) {
      const variable = (args[0] as { name: string }).name;
      if (variable.includes("#") || isVector(type) || variable === "thread") {
        throw new SyntaxError("Only scalar variables can be incremented inside expressions on WebGPU");
      }
      const t = wgslType(type);
      const helper = `_step_${t}`;
      helpers.set(helper, `fn ${helper}(p: ptr<function, ${t}>, d: ${t}, post: bool) -> ${t} {\n  let v = *p;\n  *p = v + d;\n  return select(v + d, v, post);\n}`);
      const delta = `${name.startsWith("increment") ? "" : "-"}1${t === "f32" ? ".0" : ""}`;
      return `${helper}(&l_${variable}, ${delta}, ${name.endsWith("_post")})`;
    }
    if (name === "float" || name === "int" || name === "bool") {
      const arg = typeOf(args[0], env);
      return `${wgslType(name)}(${emitExpression(args[0])}${isVector(arg) ? ".x" : ""})`;
    }
    if (/^i?vec[1-8]$/.test(name)) {
      const base = baseOf(name);
      if (builtinVector(name)) {
        const parts = args.map((a) => {
          const t = typeOf(a, env);
          return emitAs(a, isVector(t) ? (base === "int" ? "ivec" : "vec") + sizeOf(t) : base);
        });
        return `${wgslType(name)}(${parts.join(", ")})`;
      }
      const scalars = args.map((a) => emitAs(a, base));
      const fields = scalars.length === 1 ? Array.from({ length: sizeOf(name) }, () => scalars[0]) : scalars;
      return `${name}(${fields.join(", ")})`;
    }
    if (name === "color") {
      return `bitcast<f32>(pack4x8unorm(${emitAs(args[0], "vec4")}))`;
    }
    if (name === "round") {
      return `floor(${emitAs(args[0], floatify(type))} + 0.5)`;
    }
    if (name === "mod") {
      return fmod(type, emitAs(args[0], type), emitAs(args[1], type));
    }
    if (FLOAT_SAME[name] !== undefined || FLOAT_SCALAR[name] !== undefined || name === "step" || name === "smoothstep") {
      const types = args.map((a) => floatify(typeOf(a, env)));
      if (name === "dot" && !isVector(types[0])) {
        return `(${emitAs(args[0], "float")} * ${emitAs(args[1], "float")})`;
      }
      if (name === "normalize" && !isVector(types[0])) {
        return `sign(${emitAs(args[0], "float")})`;
      }
      const same = SAME.includes(name) || name === "atan";
      const parts = args.map((a, i) => emitAs(a, same ? floatify(type) : types[i]));
      const fn = name === "atan" && args.length === 2 ? "atan2" : NAMES[name] || name;
      return `${fn}(${parts.join(", ")})`;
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
        return emitVariable(e.name);
      case "element": {
        typeOf(e, env);
        const [base, component] = splitComponent(e.name);
        const [item, size] = itemOf(env.vars.get(base) as GType);
        return emitComponent(`l_${base}[clamp(${emitAs(e.index, "int")}, 0, ${size - 1})]`, item, component);
      }
      case "ternary": {
        if (hasStep(e.success) || hasStep(e.failure)) {
          throw new SyntaxError("Increments in the branches of a ternary are not supported on WebGPU");
        }
        const type = typeOf(e, env);
        return `select(${emitAs(e.failure, type)}, ${emitAs(e.success, type)}, ${emitAs(e.condition, "bool")})`;
      }
      case "call":
        return emitCall(e);
    }
  }
  return emitBody;
}

/**
 * The WGSL body of `user_code(thread: i32)` and the functions of a script (user functions, then the helpers they
 * need). Locals are prefixed with `l_`: WGSL reserves many names.
 */
export function emitWGSL(script: IScript): { code: string; functions: string[] } {
  const root = Env.of(script);
  const helpers = new Map<string, string>();
  const functions = script.functions.map((f) => {
    const env = root.fresh();
    f.values.forEach((v) => env.declare(v.name, primitiveType(v.primitive)));
    const ret = primitiveType(f.value.primitive);
    const params = ["thread: i32", ...f.values.map((v) => `p_${v.name}: ${wgslType(primitiveType(v.primitive))}`)];
    const copies = f.values.map((v) => `${TAB}var l_${v.name} = p_${v.name};\n`).join("");
    const body = emitter(env, ret, helpers)(f.declarations);
    return `fn user_func_${f.value.name}(${params.join(", ")}) -> ${wgslType(ret)} {\n${copies}${body}}`;
  });
  const code = emitter(root.fresh(), nativeType(script.native), helpers)(script.declarations);
  return { code, functions: [...functions, ...helpers.values()] };
}
