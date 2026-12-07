import type { IAssignable, ICall, IDeclaration, IExpression, IFunction, IScript } from "./ast";
import {
  ARITHMETIC,
  arithmetic,
  baseOf,
  componentIndexes,
  Env,
  FLOAT_SAME,
  FLOAT_SCALAR,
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
import { helpers } from "./js";
import type { Kernel } from "./js";

/**
 * The CPU kernel of a script built from closures, for environments that forbid `new Function` (a Content Security
 * Policy without 'unsafe-eval'). It mirrors the code compileCPU generates, with the same runtime (`helpers`), so both
 * kernels compute the same values; this one is slower.
 */

/** Locals of a call: `$name` keys, and `thread`. */
type Frame = { [key: string]: any };
type Run = (f: Frame) => any;
/** A statement: 0 goes on, 1 breaks, 2 continues, 3 returns (the value is in `f.r`). */
type Step = (f: Frame) => number;
/** The object and key of an assignable place. */
type Ref = (f: Frame) => [any, string | number];

const H = helpers();
const { T, K, M, F, V, R, N, Q, X, Y, Z, S, W, B, O } = H;
const WHOLE = ["normalize", "length", "distance", "dot", "cross", "reflect", "color"];
const OPERATORS = { "+=": "plus", "-=": "minus", "*=": "mult", "/=": "div", "%=": "mod" } as const;
const COMPARE: { [name: string]: (a: any, b: any) => boolean } = {
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
};
const SCALAR: { [name: string]: (a: any, b: any) => any } = {
  plus: (a, b) => a + b,
  minus: (a, b) => a - b,
  mult: (a, b) => a * b,
};

const intFlag = (t: GType) => (baseOf(t) === "int" ? 1 : 0);

/** A fresh zero of a type. */
function zeroOf(t: GType): () => any {
  if (isArray(t)) {
    const [item, size] = itemOf(t);
    const zero = zeroOf(item);
    return () => Z(size, [], zero());
  }
  if (t === "bool") {
    return () => false;
  }
  const size = isVector(t) ? sizeOf(t) : 0;
  return size ? () => Array.from({ length: size }, () => 0) : () => 0;
}

function convert(run: Run, from: GType, to: GType, copy = false): Run {
  if (isVector(to)) {
    const n = sizeOf(to);
    const int = intFlag(to);
    return from === to && !copy ? run : (f) => R(run(f), n, int);
  }
  if (from === to) {
    return run;
  }
  const scalar: Run = isVector(from) ? (f) => run(f)[0] : run;
  if (to === "bool") {
    return (f) => !!scalar(f);
  }
  if (to === "int") {
    return from === "int" ? scalar : (f) => T(scalar(f));
  }
  return from === "bool" ? (f) => +scalar(f) : scalar;
}

/**
 * Reads the component(s) `name` of the place `ref` (the whole place when undefined), and binds a writer to it: the
 * object written into is taken before the value is computed, as in JavaScript.
 */
function component(ref: Ref, name: string | undefined): { read: Run; bind: (f: Frame) => (v: any) => any } {
  const whole = (f: Frame) => {
    const [o, k] = ref(f);
    return o[k];
  };
  if (name === undefined) {
    return {
      read: whole,
      bind: (f) => {
        const [o, k] = ref(f);
        return (v) => (o[k] = v);
      },
    };
  }
  const indexes = componentIndexes(name);
  if (isSwizzle(name)) {
    return {
      read: (f) => S(whole(f), indexes),
      bind: (f) => {
        const holder = whole(f);
        return (v) => W(holder, indexes, v);
      },
    };
  }
  const i = indexes[0];
  return {
    read: (f) => whole(f)[i],
    bind: (f) => {
      const holder = whole(f);
      return (v) => (holder[i] = v);
    },
  };
}

/** Reads the component(s) `name` of a value. */
function pick(run: Run, name: string | undefined): Run {
  return component((f) => [[run(f)], 0], name).read;
}

function compiler(env: Env, ret: GType, fns: { [name: string]: (thread: number, ...args: any[]) => any }, inputs: () => any) {
  const zero = zeroOf(ret);
  let loops = 0;

  function body(declarations: IDeclaration[]): Run {
    const run = block(declarations);
    return (f) => (run(f) === 3 ? f.r : zero());
  }

  function block(declarations: IDeclaration[]): Step {
    const steps = declarations.map(statement);
    return (f) => {
      for (let i = 0; i < steps.length; i++) {
        const signal = steps[i](f);
        if (signal) {
          return signal;
        }
      }
      return 0;
    };
  }

  /** Ends the function with a value. */
  const returns = (value: Run): Step => (f) => {
    f.r = value(f);
    return 3;
  };

  function statement(d: IDeclaration): Step {
    switch (d.type) {
      case "keyword":
        if (d.keyword === "return") {
          return returns(d.expression === null ? zero : store(d.expression, ret));
        }
        // Outside of a loop, break and continue end the function (with a zero result).
        return loops === 0 ? returns(zero) : d.keyword === "break" ? () => 1 : () => 2;
      case "condition": {
        const branches = [d.if, ...d.elseif].map((b) => [emit(b.condition), block(b.declarations)] as const);
        const otherwise = d.else === null ? null : block(d.else.declarations);
        return (f) => {
          for (const [condition, run] of branches) {
            if (condition(f)) {
              return run(f);
            }
          }
          return otherwise ? otherwise(f) : 0;
        };
      }
      case "for": {
        const [init, condition, step] = d.assignables;
        const start = init ? simple(init) : null;
        const test = condition ? emit(condition) : null;
        loops++;
        const run = block(d.declarations);
        loops--;
        const next = step ? simple(step) : null;
        return (f) => {
          if (start) {
            start(f);
          }
          for (let k = 0; k < MAX_ITERATIONS && (!test || test(f)); k++, next && next(f)) {
            const signal = run(f);
            if (signal === 1) {
              break;
            }
            if (signal === 3) {
              return 3;
            }
          }
          return 0;
        };
      }
      default: {
        const run = simple(d);
        return (f) => {
          run(f);
          return 0;
        };
      }
    }
  }

  function simple(d: IAssignable): Run {
    if (d.type === "type") {
      const type = primitiveType(d.primitive);
      const key = "$" + d.assign.name;
      if (d.size !== undefined) {
        const size = d.size;
        const items = (d.items || []).map((e) => store(e, type));
        const itemZero = zeroOf(type);
        env.declare(d.assign.name, `${type}[${size}]`);
        return (f) => (f[key] = Z(size, items.map((item) => item(f)), itemZero()));
      }
      const value = store(d.assign.expression, type);
      env.declare(d.assign.name, type);
      return (f) => (f[key] = value(f));
    }
    if (d.type === "assign") {
      const target = targetType(d, env);
      const [base, part] = splitComponent(d.name);
      const key = local(base);
      let ref: Ref = (f) => [f, key];
      let prepare: ((f: Frame) => void) | null = null;
      if (d.index) {
        // The index is computed first, once.
        const size = itemOf(env.vars.get(base) as GType)[1];
        const index = emitAs(d.index, "int");
        prepare = (f) => {
          f.i = K(index(f), size - 1);
        };
        ref = (f) => [f[key], f.i];
      }
      const place = component(ref, part);
      const valueType = typeOf(d.expression, env);
      let value = emit(d.expression);
      let type = valueType;
      if (d.operator) {
        type = arithmetic([target, valueType]);
        value = arith(OPERATORS[d.operator], type, [place.read, value]);
      }
      const stored = convert(value, type, target, true);
      return (f) => {
        if (prepare) {
          prepare(f);
        }
        return place.bind(f)(stored(f));
      };
    }
    return emit(d);
  }

  function local(name: string): string {
    return name === "thread" ? "thread" : "$" + name;
  }

  function store(e: IExpression, type: GType): Run {
    return convert(emit(e), typeOf(e, env), type, true);
  }

  function emitAs(e: IExpression, want: GType): Run {
    return convert(emit(e), typeOf(e, env), want);
  }

  function arith(name: string, type: GType, args: Run[]): Run {
    const vector = isVector(type);
    const integer = baseOf(type) === "int";
    if (name === "pow") {
      const [a, b] = args;
      return integer && !vector ? (f) => T(Math.pow(a(f), b(f))) : vector ? (f) => V(Math.pow, a(f), b(f)) : (f) => Math.pow(a(f), b(f));
    }
    let op: (a: any, b: any) => any;
    if (name === "div") {
      op = vector ? (a, b) => V(integer ? O.idiv : O.div, a, b) : integer ? (a, b) => T(a / b) : (a, b) => a / b;
    } else if (name === "mod") {
      op = vector ? (a, b) => V(integer ? O.imod : O.fmod, a, b) : integer ? M : F;
    } else {
      op = vector ? (a, b) => V(O[name === "plus" ? "add" : name === "minus" ? "sub" : "mul"], a, b) : SCALAR[name];
    }
    return args.reduce((left, right) => (f) => op(left(f), right(f)));
  }

  function interpolate(name: string, kind: string | undefined, arg: Run): Run {
    switch (kind) {
      case "coords":
      case "index_coords":
        return (f) => X(inputs()[name], arg(f));
      case "coords_index":
        return (f) => Y(inputs()[name], arg(f));
      case "access_coords":
        return (f) => {
          const input = inputs()[name];
          return input.d[Y(input, arg(f))];
        };
      default:
        return (f) => {
          const input = inputs()[name];
          return input.d[K(arg(f), input.m)];
        };
    }
  }

  function call(c: ICall): Run {
    const { name } = c;
    const type = typeOf(c, env);
    const types = c.arguments.map((a) => typeOf(a, env));
    const args = c.arguments.map((a) => emit(a));
    if (ARITHMETIC.includes(name)) {
      return arith(name, type, args);
    }
    const [a, b] = args;
    switch (name) {
      case "lt":
      case "lte":
      case "gt":
      case "gte": {
        const compare = COMPARE[name];
        return (f) => compare(a(f), b(f));
      }
      case "eq":
      case "neq": {
        const equal: (x: any, y: any) => boolean = isVector(types[0]) ? Q : types[0] === types[1] ? (x, y) => x === y : (x, y) => +x === +y;
        return name === "eq" ? (f) => equal(a(f), b(f)) : (f) => !equal(a(f), b(f));
      }
      case "and":
      case "or": {
        const bools = args.map((arg, i) => convert(arg, types[i], "bool"));
        const and = name === "and";
        return (f) => {
          for (const bool of bools) {
            if (bool(f) !== and) {
              return !and;
            }
          }
          return and;
        };
      }
      case "not": {
        const bool = convert(a, types[0], "bool");
        return (f) => !bool(f);
      }
      case "unary_minus":
        return isVector(type) ? (f) => V(O.neg, a(f)) : (f) => -a(f);
      case "unary_plus":
        return convert(a, types[0], type, true);
      case "float":
      case "int":
      case "bool":
        return convert(a, types[0], name);
    }
    if (STEPS.includes(name)) {
      const [base, part] = splitComponent((c.arguments[0] as { name: string }).name);
      const key = local(base);
      const place = component((f) => [f, key], part);
      const delta = name.startsWith("increment") ? 1 : -1;
      const pre = name.endsWith("_pre");
      const add = isVector(type) ? (v: any) => V(O.add, v, delta) : (v: any) => +v + delta;
      return (f) => {
        const set = place.bind(f);
        const old = place.read(f);
        const next = set(add(old));
        return pre ? next : isVector(type) ? old : +old;
      };
    }
    if (/^i?vec[1-8]$/.test(name)) {
      const n = sizeOf(name);
      const int = intFlag(name);
      return (f) => (N as (...values: any[]) => any[])(n, int, ...args.map((arg) => arg(f)));
    }
    if (FLOAT_SAME[name] !== undefined || FLOAT_SCALAR[name] !== undefined || name === "step" || name === "smoothstep") {
      const fn = B[name];
      return !WHOLE.includes(name) && types.some(isVector)
        ? (f) => V(fn, ...args.map((arg) => arg(f)))
        : (f) => fn(...args.map((arg) => arg(f)));
    }
    if (name.startsWith("@")) {
      const [input, kind] = name.slice(1).split(".");
      env.input(input);
      const arg = kind === "access_index" || kind === "index_coords" ? emitAs(c.arguments[0], "int") : a;
      return interpolate(input, kind, arg);
    }
    const user = env.functions.get(name) as IFunction;
    const params = user.values.map((v, i) => emitAs(c.arguments[i], primitiveType(v.primitive)));
    return (f) => fns[name](f.thread, ...params.map((p) => p(f)));
  }

  function emit(e: IExpression): Run {
    switch (e.type) {
      case "scalar": {
        const value = e.value === "true" ? true : e.value === "false" ? false : Number(e.value);
        return () => value;
      }
      case "variable": {
        variableType(e.name, env);
        const [base, part] = splitComponent(e.name);
        if (base.startsWith("@")) {
          const [input, kind] = base.slice(1).split(".");
          return pick(interpolate(input, kind, (f) => f.thread), part);
        }
        const key = local(base);
        return component((f) => [f, key], part).read;
      }
      case "element": {
        typeOf(e, env);
        const [base, part] = splitComponent(e.name);
        const size = itemOf(env.vars.get(base) as GType)[1];
        const index = emitAs(e.index, "int");
        const key = local(base);
        return component((f) => [f[key], K(index(f), size - 1)], part).read;
      }
      case "ternary": {
        const type = typeOf(e, env);
        const condition = emit(e.condition);
        const success = emitAs(e.success, type);
        const failure = emitAs(e.failure, type);
        return (f) => (condition(f) ? success(f) : failure(f));
      }
      case "call":
        return call(e);
    }
  }
  return body;
}

/** The kernel of a script, as `kernel(compileCPU(script))` gives it, without generating code. */
export function closureKernel(script: IScript): Kernel {
  const root = Env.of(script);
  let current: any = {};
  const inputs = () => current;
  const fns: { [name: string]: (thread: number, ...args: any[]) => any } = {};
  script.functions.forEach((fn) => {
    const env = root.fresh();
    const params = fn.values.map((v) => ({ key: "$" + v.name, type: primitiveType(v.primitive) }));
    fn.values.forEach((v, i) => env.declare(v.name, params[i].type));
    const run = compiler(env, primitiveType(fn.value.primitive), fns, inputs)(fn.declarations);
    fns[fn.value.name] = (thread, ...args) => {
      const f: Frame = { thread };
      params.forEach((p, i) => {
        f[p.key] = isVector(p.type) ? R(args[i], sizeOf(p.type), intFlag(p.type)) : args[i];
      });
      return run(f);
    };
  });
  const main = compiler(root.fresh(), nativeType(script.native), fns, inputs)(script.declarations);
  return (I, out, start, end) => {
    current = I;
    for (let t = start; t < end; t++) {
      out[t - start] = main({ thread: t });
    }
  };
}
