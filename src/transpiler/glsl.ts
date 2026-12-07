import type { IShaderFunction } from "../webgl";
import { MAX_ITERATIONS } from "../webgl";
import type { IAssignable, ICall, IDeclaration, IExpression, IScript } from "./ast";
import {
  ARITHMETIC,
  arithmetic,
  baseOf,
  COMPARISON,
  Env,
  FLOAT_SAME,
  FLOAT_SCALAR,
  floatify,
  GType,
  isVector,
  nativeType,
  primitiveType,
  sizeOf,
  splitComponent,
  STEPS,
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

function emitter(env: Env, ret: GType) {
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
        const [init, condition, step] = d.assignables;
        const loop: ILoop = { id: `_loop${counter++}`, wrapped: hasContinue(d.declarations) };
        const inner = TAB.repeat(level + 1);
        let code = `${pad}${emitSimple(init)};\n`;
        code += `${pad}for (int ${loop.id} = 0; ${loop.id} < ${MAX_ITERATIONS}; ${loop.id}++) {\n`;
        code += `${inner}if (!${emitAs(condition, "bool")}) {\n${inner}${TAB}break;\n${inner}}\n`;
        loops.push(loop);
        if (loop.wrapped) {
          code += `${inner}bool ${loop.id}_break = false;\n`;
          code += `${inner}for (int ${loop.id}_once = 0; ${loop.id}_once < 1; ${loop.id}_once++) {\n`;
          code += emitBlock(d.declarations, level + 2);
          code += `${inner}}\n${inner}if (${loop.id}_break) {\n${inner}${TAB}break;\n${inner}}\n`;
        } else {
          code += emitBlock(d.declarations, level + 1);
        }
        loops.pop();
        return `${code}${inner}${emitSimple(step)};\n${pad}}\n`;
      }
      default:
        return `${pad}${emitSimple(d)};\n`;
    }
  }

  /** A declaration, an assignment or an expression, without its semicolon. */
  function emitSimple(d: IAssignable): string {
    if (d.type === "type") {
      const type = primitiveType(d.primitive);
      const value = emitAs(d.assign.expression, type);
      env.declare(d.assign.name, type);
      return `${type} ${d.assign.name} = ${value}`;
    }
    if (d.type === "assign") {
      const target = variableType(d.name, env);
      const lhs = emitVariable(d.name);
      const want = (e: IExpression) => (isVector(typeOf(e, env)) ? target : baseOf(target));
      if (!d.operator) {
        return `${lhs} = ${emitAs(d.expression, target)}`;
      }
      const operator = d.operator[0];
      const value = typeOf(d.expression, env);
      if (target === "int" && value !== "int") {
        const right = emitAs(d.expression, "float");
        return operator === "%"
          ? `${lhs} = int(mod(float(${lhs}), ${right}))`
          : `${lhs} = int(float(${lhs}) ${operator} ${right})`;
      }
      if (operator === "%") {
        return `${lhs} = ${target === "int" ? "imod" : "mod"}(${lhs}, ${emitAs(d.expression, want(d.expression))})`;
      }
      return `${lhs} ${d.operator} ${emitAs(d.expression, want(d.expression))}`;
    }
    return emitExpression(d);
  }

  function emitVariable(name: string): string {
    const [base, component] = splitComponent(name);
    const code = base.startsWith("@") ? "$" + base.slice(1).replace(".", "__") : base;
    return component === undefined ? code : `${code}.${component}`;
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
      return `(${name === "unary_minus" ? "-" : "+"}${emitExpression(args[0])})`;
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
    if (FLOAT_SAME[name] !== undefined || FLOAT_SCALAR[name] !== undefined || name === "step") {
      return `${name}(${args.map((a) => emitFloatArgument(a)).join(", ")})`;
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

/** The GLSL body of `userCode` and the user functions of a script. */
export function emitGLSL(script: IScript): { code: string; functions: IShaderFunction[] } {
  const root = Env.of(script);
  const functions = script.functions.map((f) => {
    const env = root.fresh();
    f.values.forEach((v) => env.declare(v.name, primitiveType(v.primitive)));
    const ret = primitiveType(f.value.primitive);
    const params = ["int thread", ...f.values.map((v) => `${primitiveType(v.primitive)} ${v.name}`)];
    return {
      name: "user_func_" + f.value.name,
      result: ret,
      code: `(${params.join(", ")}) {\n${emitter(env, ret)(f.declarations)}}`,
    };
  });
  const code = emitter(root.fresh(), nativeType(script.native))(script.declarations);
  return { code, functions };
}
