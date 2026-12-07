import { MAX_ITERATIONS } from "../webgl";
import type { IAssignable, ICall, IDeclaration, IExpression, IFunction, IScript } from "./ast";
import {
  ARITHMETIC,
  arithmetic,
  baseOf,
  Env,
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

type Vec = { [component: string]: number };
type Value = number | boolean | Vec;

interface IFrame {
  vars: { [name: string]: Value };
  map: { [name: string]: any };
  ret: Value | undefined;
}

type Eval = (frame: IFrame) => any;
type Exec = (frame: IFrame) => symbol | undefined;

const BREAK = Symbol("break");
const CONTINUE = Symbol("continue");
const RETURN = Symbol("return");
const OPERATORS = { "+=": "plus", "-=": "minus", "*=": "mult", "/=": "div", "%=": "mod" } as const;
const KEYS = ["x", "y", "z", "w", "i", "i1", "i2", "i3"];

const isVec = (v: unknown): v is Vec => typeof v === "object" && v !== null;
const keysOf = (v: Vec) => Object.keys(v);

/** Applies `f` to every component of the vectors among the arguments (scalars are broadcast). */
function zip(f: (...args: number[]) => any) {
  return (...args: any[]): any => {
    const vector = args.find(isVec);
    if (!vector) {
      return f(...args);
    }
    const out: Vec = {};
    for (const k of keysOf(vector)) {
      out[k] = f(...args.map((a) => (isVec(a) ? a[k] : a)));
    }
    return out;
  };
}

const truncate = (v: number) => {
  const t = Math.trunc(v);
  return Number.isFinite(t) ? t : 0;
};
/** GLSL's `mod`: x - y * floor(x / y). */
const fmod = (x: number, y: number) => x - y * Math.floor(x / y);
const scalar = (v: Value): number => +(isVec(v) ? v.x : v);

/** Converts a value to a type, as assigning it in GLSL (ints truncate). */
export function cast(value: Value, type: GType): Value {
  if (type === "bool") {
    return isVec(value) ? !!value.x : !!value;
  }
  if (!isVector(type)) {
    return type === "int" ? truncate(scalar(value)) : scalar(value);
  }
  const size = sizeOf(type);
  const integer = baseOf(type) === "int";
  const out: Vec = {};
  for (let i = 0; i < size; i++) {
    const v = isVec(value) ? value[KEYS[i]] ?? 0 : +value;
    out[KEYS[i]] = integer ? truncate(v) : v;
  }
  return out;
}

function construct(type: GType, args: Value[]): Vec {
  const flat: number[] = [];
  args.forEach((a) => {
    if (isVec(a)) {
      flat.push(...keysOf(a).map((k) => a[k]));
    } else {
      flat.push(+a);
    }
  });
  const size = sizeOf(type);
  const out: Vec = {};
  for (let i = 0; i < size; i++) {
    const v = flat.length === 0 ? 0 : flat[Math.min(i, flat.length - 1)];
    out[KEYS[i]] = baseOf(type) === "int" ? truncate(v) : v;
  }
  return out;
}

function length(v: Value) {
  return isVec(v) ? Math.sqrt(keysOf(v).reduce((s, k) => s + v[k] * v[k], 0)) : Math.abs(+v);
}

function dot(a: Value, b: Value) {
  return isVec(a) && isVec(b) ? keysOf(a).reduce((s, k) => s + a[k] * (b[k] ?? 0), 0) : scalar(a) * scalar(b);
}

function equals(a: Value, b: Value): boolean {
  if (isVec(a) && isVec(b)) {
    return keysOf(a).every((k) => a[k] === b[k]);
  }
  return scalar(a) === scalar(b);
}

/** Float of the 4 bytes of a normalized RGBA color (the GPU's rgbaToFloat). */
function color(v: Value) {
  const c = isVec(v) ? v : { x: +v, y: +v, z: +v, w: +v };
  const bytes = new Uint8Array(["x", "y", "z", "w"].map((k) => Math.round((c[k] ?? 0) * 255)));
  return new Float32Array(bytes.buffer)[0];
}

const BUILTINS: { [name: string]: (...args: any[]) => any } = {
  exp: zip(Math.exp),
  exp2: zip((v) => Math.pow(2, v)),
  log: zip(Math.log),
  log2: zip(Math.log2),
  sqrt: zip(Math.sqrt),
  floor: zip(Math.floor),
  ceil: zip(Math.ceil),
  fract: zip((v) => v - Math.floor(v)),
  abs: zip(Math.abs),
  sign: zip(Math.sign),
  sin: zip(Math.sin),
  cos: zip(Math.cos),
  tan: zip(Math.tan),
  asin: zip(Math.asin),
  acos: zip(Math.acos),
  atan: zip((y, x) => (x === undefined ? Math.atan(y) : Math.atan2(y, x))),
  min: zip(Math.min),
  max: zip(Math.max),
  clamp: zip((v, lo, hi) => Math.min(Math.max(v, lo), hi)),
  mix: zip((a, b, t) => a * (1 - t) + b * t),
  step: zip((edge, v) => (v < edge ? 0 : 1)),
  normalize: (v: Value) => {
    const l = length(v);
    return isVec(v) ? zip((c) => c / l)(v) : Math.sign(+v);
  },
  length,
  distance: (a: Value, b: Value) => length(zip((x, y) => x - y)(a, b)),
  dot,
  color,
};

function compiler(root: Env) {
  const functions: { [name: string]: (frame: IFrame, args: Value[]) => Value } = {};

  function compileUserFunction(f: IFunction) {
    const env = root.fresh();
    const params = f.values.map((v) => ({ name: v.name, type: primitiveType(v.primitive) }));
    params.forEach((p) => env.declare(p.name, p.type));
    const ret = primitiveType(f.value.primitive);
    const body = compileBlock(f.declarations, env, ret);
    functions[f.value.name] = (frame, args) => {
      const inner: IFrame = { vars: {}, map: frame.map, ret: undefined };
      params.forEach((p, i) => {
        inner.vars[p.name] = cast(args[i], p.type);
      });
      body(inner);
      return inner.ret === undefined ? cast(0, ret) : inner.ret;
    };
  }

  function compileBlock(declarations: IDeclaration[], env: Env, ret: GType): Exec {
    const statements = declarations.map((d) => compileStatement(d, env, ret));
    return (frame) => {
      for (const s of statements) {
        const signal = s(frame);
        if (signal !== undefined) {
          return signal;
        }
      }
      return undefined;
    };
  }

  function compileStatement(d: IDeclaration, env: Env, ret: GType): Exec {
    switch (d.type) {
      case "keyword": {
        if (d.keyword === "break") {
          return () => BREAK;
        }
        if (d.keyword === "continue") {
          return () => CONTINUE;
        }
        const value = d.expression === null ? () => 0 : compileExpression(d.expression, env);
        return (frame) => {
          frame.ret = cast(value(frame), ret);
          return RETURN;
        };
      }
      case "condition": {
        const branches = [d.if, ...d.elseif].map((b) => ({
          condition: compileExpression(b.condition, env),
          body: compileBlock(b.declarations, env, ret),
        }));
        const otherwise = d.else === null ? undefined : compileBlock(d.else.declarations, env, ret);
        return (frame) => {
          for (const b of branches) {
            if (b.condition(frame)) {
              return b.body(frame);
            }
          }
          return otherwise ? otherwise(frame) : undefined;
        };
      }
      case "for": {
        const init = compileSimple(d.assignables[0], env);
        const condition = compileExpression(d.assignables[1], env);
        const body = compileBlock(d.declarations, env, ret);
        const step = compileSimple(d.assignables[2], env);
        return (frame) => {
          init(frame);
          for (let i = 0; i < MAX_ITERATIONS && condition(frame); i++) {
            const signal = body(frame);
            if (signal === BREAK) {
              break;
            }
            if (signal === RETURN) {
              return signal;
            }
            step(frame);
          }
          return undefined;
        };
      }
      default: {
        const run = compileSimple(d, env);
        return (frame) => {
          run(frame);
          return undefined;
        };
      }
    }
  }

  function compileSimple(d: IAssignable, env: Env): Eval {
    if (d.type === "type") {
      const type = primitiveType(d.primitive);
      const value = compileExpression(d.assign.expression, env);
      const name = d.assign.name;
      env.declare(name, type);
      return (frame) => {
        frame.vars[name] = cast(value(frame), type);
      };
    }
    if (d.type === "assign") {
      const target = variableType(d.name, env);
      let value = compileExpression(d.expression, env);
      if (d.operator) {
        const current = compileExpression({ type: "variable", name: d.name }, env);
        const operation = compileArithmetic(OPERATORS[d.operator], arithmetic([target, typeOf(d.expression, env)]));
        const right = value;
        value = (frame) => operation(current(frame), right(frame));
      }
      return compileStore(d.name, target, value);
    }
    return compileExpression(d, env);
  }

  /** Assigns a variable or a vector component (vectors are copied, never shared). */
  function compileStore(name: string, type: GType, value: Eval): Eval {
    const [base, component] = splitComponent(name);
    if (component === undefined) {
      return (frame) => {
        frame.vars[base] = cast(value(frame), type);
        return frame.vars[base];
      };
    }
    return (frame) => {
      const v = cast(value(frame), type) as number;
      frame.vars[base] = { ...(frame.vars[base] as Vec), [component]: v };
      return v;
    };
  }

  function compileArithmetic(name: string, type: GType): (a: any, b: any) => any {
    const integer = baseOf(type) === "int";
    switch (name) {
      case "plus":
        return zip((a, b) => a + b);
      case "minus":
        return zip((a, b) => a - b);
      case "mult":
        return zip((a, b) => a * b);
      case "div":
        return zip(integer ? (a, b) => truncate(a / b) : (a, b) => a / b);
      case "mod":
        return zip(integer ? (a, b) => (b === 0 ? 0 : a % b) : fmod);
      default:
        return integer ? (a, b) => truncate(Math.pow(+a, +b)) : zip(Math.pow);
    }
  }

  function compileCall(call: ICall, env: Env): Eval {
    const type = typeOf(call, env);
    const { name } = call;
    const args = call.arguments.map((a) => compileExpression(a, env));
    if (ARITHMETIC.includes(name)) {
      const operation = compileArithmetic(name, type);
      return (frame) => {
        let result = args[0](frame);
        for (let i = 1; i < args.length; i++) {
          result = operation(result, args[i](frame));
        }
        return result;
      };
    }
    const [a, b] = args;
    switch (name) {
      case "lt":
        return (f) => a(f) < b(f);
      case "lte":
        return (f) => a(f) <= b(f);
      case "gt":
        return (f) => a(f) > b(f);
      case "gte":
        return (f) => a(f) >= b(f);
      case "eq":
        return (f) => equals(a(f), b(f));
      case "neq":
        return (f) => !equals(a(f), b(f));
      case "and":
        return (f) => args.every((arg) => !!arg(f));
      case "or":
        return (f) => args.some((arg) => !!arg(f));
      case "not":
        return (f) => !a(f);
      case "unary_minus": {
        const negate = zip((v) => -v);
        return (f) => negate(a(f));
      }
      case "unary_plus":
        return (f) => cast(a(f), type);
      case "float":
      case "int":
      case "bool":
        return (f) => cast(a(f), name);
    }
    if (STEPS.includes(name)) {
      const target = (call.arguments[0] as { name: string }).name;
      const current = compileExpression(call.arguments[0], env);
      const delta = name.startsWith("increment") ? 1 : -1;
      const store = compileStore(target, type, (f) => zip((v) => v + delta)(current(f)));
      const post = name.endsWith("_post");
      return (f) => {
        const before = current(f);
        const after = store(f);
        return post ? before : after;
      };
    }
    if (/^i?vec[1-8]$/.test(name)) {
      return (f) => construct(name, args.map((arg) => arg(f)));
    }
    if (BUILTINS[name]) {
      const fn = BUILTINS[name];
      return (f) => fn(...args.map((arg) => arg(f)));
    }
    if (name.startsWith("@")) {
      const [input, kind] = name.slice(1).split(".");
      const key = `$${input}__${kind}`;
      return (f) => f.map[key](a(f));
    }
    return (f) => {
      const fn = functions[name];
      return fn(f, args.map((arg) => arg(f)));
    };
  }

  function compileExpression(e: IExpression, env: Env): Eval {
    switch (e.type) {
      case "scalar": {
        const value = e.value === "true" ? true : e.value === "false" ? false : +e.value;
        return () => value;
      }
      case "variable": {
        variableType(e.name, env);
        const [base, component] = splitComponent(e.name);
        if (base === "thread" || base.startsWith("@")) {
          const key = base === "thread" ? "thread" : "$" + base.slice(1).replace(".", "__");
          return component === undefined ? (f) => f.map[key] : (f) => f.map[key][component];
        }
        return component === undefined ? (f) => f.vars[base] : (f) => (f.vars[base] as Vec)[component];
      }
      case "ternary": {
        const type = typeOf(e, env);
        const condition = compileExpression(e.condition, env);
        const success = compileExpression(e.success, env);
        const failure = compileExpression(e.failure, env);
        return (f) => cast(condition(f) ? success(f) : failure(f), type);
      }
      case "call":
        return compileCall(e, env);
    }
  }
  return { userFunction: compileUserFunction, block: compileBlock };
}

/** A CPU closure computing the output item of `map.thread` with the semantics of the GPU shader. */
export function compileCPU(script: IScript): (map: { [name: string]: any }) => number {
  const root = Env.of(script);
  const compile = compiler(root);
  script.functions.forEach((f) => compile.userFunction(f));
  const ret = nativeType(script.native);
  const body = compile.block(script.declarations, root.fresh(), ret);
  return (map) => {
    const frame: IFrame = { vars: {}, map, ret: undefined };
    body(frame);
    return frame.ret === undefined ? 0 : (frame.ret as number);
  };
}
