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

/**
 * The runtime of the generated code. Self-contained (it is stringified into the kernels, workers included): ES5
 * syntax only, no reference to anything outside. Vectors are arrays of numbers.
 */
export function helpers() {
  var isV = Array.isArray;
  /** GLSL's int(): truncates, non-finite values give 0. */
  var T = function (v) {
    v = Math.trunc(v);
    return v - v === 0 ? v : 0;
  };
  /** An index clamped into [0, m]. */
  var K = function (v, m) {
    v = Math.trunc(+v) || 0;
    return v < 0 ? 0 : v > m ? m : v;
  };
  /** Truncated int modulo, floored float modulo (GLSL's mod). */
  var M = function (a, b) {
    return b === 0 ? 0 : a % b;
  };
  var F = function (a, b) {
    return a - b * Math.floor(a / b);
  };
  /** Applies f to every component of the vectors among the arguments (scalars are broadcast). */
  var V = function (f, ...args: any[]) {
    var v = args.find(isV);
    if (!v) {
      return f.apply(null, args);
    }
    return v.map(function (_, k) {
      return f.apply(null, args.map(function (a) {
        return isV(a) ? a[k] : a;
      }));
    });
  };
  /** A copy of a value as a vector of n components (ints truncated). */
  var R = function (v, n, int) {
    var out: any[] = [];
    for (var k = 0; k < n; k++) {
      var x = isV(v) ? (v[k] === undefined ? 0 : v[k]) : +v;
      out.push(int ? T(x) : x);
    }
    return out;
  };
  /** The vector constructor: its arguments' components in order, the last one repeated. */
  var N = function (n, int) {
    var flat: number[] = [].concat.apply([], [].slice.call(arguments, 2)).map(Number);
    var out: any[] = [];
    for (var k = 0; k < n; k++) {
      var x = flat.length === 0 ? 0 : flat[Math.min(k, flat.length - 1)];
      out.push(int ? T(x) : x);
    }
    return out;
  };
  var P = function (a, b) {
    if (!isV(a)) {
      return +a * +b;
    }
    return a.reduce(function (s, x, k) {
      return s + x * (b[k] || 0);
    }, 0);
  };
  var L = function (v) {
    return isV(v) ? Math.sqrt(P(v, v)) : Math.abs(v);
  };
  var Q = function (a, b) {
    return isV(a) ? a.every(function (x, k) {
      return x === b[k];
    }) : +a === +b;
  };
  /** Coordinates of an index of an input. */
  var X = function (input, index) {
    var out: any[] = [];
    var rest = index;
    for (var r = 0; r < input.t.length; r++) {
      var stride = input.t[r];
      var c = stride === 0 ? 0 : Math.floor(rest / stride);
      rest -= c * stride;
      out.push(c);
    }
    return out;
  };
  /** Index of coordinates of an input, each clamped into its dimension. */
  var Y = function (input, coords) {
    var index = 0;
    for (var r = 0; r < input.t.length; r++) {
      index += K(coords[r], input.s[r] - 1) * input.t[r];
    }
    return index;
  };
  /** Builds an array of n items from the given ones, then zeros. */
  var Z = function (n, items, zero) {
    var out: any[] = [];
    for (var k = 0; k < n; k++) {
      out.push(k < items.length ? items[k] : isV(zero) ? zero.slice() : zero);
    }
    return out;
  };
  /** Reads, and writes in place, the components of a swizzle. */
  var S = function (v, indexes) {
    return indexes.map(function (k) {
      return v[k];
    });
  };
  var W = function (v, indexes, x) {
    indexes.forEach(function (k, j) {
      v[k] = isV(x) ? x[j] : x;
    });
    return x;
  };
  var sub = function (a, b) {
    return a - b;
  };
  var B: { [name: string]: any } = {
    exp: Math.exp,
    exp2: function (v) {
      return Math.pow(2, v);
    },
    log: Math.log,
    log2: Math.log2,
    sqrt: Math.sqrt,
    inversesqrt: function (v) {
      return 1 / Math.sqrt(v);
    },
    floor: Math.floor,
    ceil: Math.ceil,
    fract: function (v) {
      return v - Math.floor(v);
    },
    round: function (v) {
      return Math.floor(v + 0.5);
    },
    trunc: Math.trunc,
    abs: Math.abs,
    sign: Math.sign,
    radians: function (v) {
      return (v * Math.PI) / 180;
    },
    degrees: function (v) {
      return (v * 180) / Math.PI;
    },
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: function (y, x) {
      return x === undefined ? Math.atan(y) : Math.atan2(y, x);
    },
    min: Math.min,
    max: Math.max,
    mod: F,
    clamp: function (v, lo, hi) {
      return Math.min(Math.max(v, lo), hi);
    },
    mix: function (a, b, t) {
      return a * (1 - t) + b * t;
    },
    step: function (edge, v) {
      return v < edge ? 0 : 1;
    },
    smoothstep: function (e0, e1, v) {
      var t = Math.min(Math.max((v - e0) / (e1 - e0), 0), 1);
      return t * t * (3 - 2 * t);
    },
    normalize: function (v) {
      var l = L(v);
      return isV(v) ? v.map(function (x) {
        return x / l;
      }) : Math.sign(v);
    },
    length: L,
    distance: function (a, b) {
      return L(V(sub, a, b));
    },
    dot: P,
    cross: function (a, b) {
      return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    },
    reflect: function (i, n) {
      var d = 2 * P(n, i);
      return V(function (x, y) {
        return x - d * y;
      }, i, n);
    },
    /** The float whose 4 bytes are the given normalized color, red first (little-endian, as on the GPU). */
    color: function (v) {
      var c = isV(v) ? v : [v, v, v, v];
      var view = new DataView(new ArrayBuffer(4));
      for (var k = 0; k < 4; k++) {
        view.setUint8(k, Math.round((c[k] || 0) * 255));
      }
      return view.getFloat32(0, true);
    },
  };
  /** Operators applied component-wise by V. */
  var O: { [name: string]: any } = {
    add: function (a, b) {
      return a + b;
    },
    sub: sub,
    mul: function (a, b) {
      return a * b;
    },
    div: function (a, b) {
      return a / b;
    },
    idiv: function (a, b) {
      return T(a / b);
    },
    imod: M,
    fmod: F,
    neg: function (a) {
      return -a;
    },
  };
  return { T: T, K: K, M: M, F: F, V: V, R: R, N: N, P: P, Q: Q, X: X, Y: Y, Z: Z, S: S, W: W, B: B, O: O };
}

const SYMBOLS: { [name: string]: string } = { plus: "+", minus: "-", mult: "*", lt: "<", lte: "<=", gt: ">", gte: ">=" };
const OPERATORS = { "+=": "plus", "-=": "minus", "*=": "mult", "/=": "div", "%=": "mod" } as const;
/** Builtins that handle vectors themselves; the others are applied component-wise. */
const WHOLE = ["normalize", "length", "distance", "dot", "cross", "reflect", "color"];

const intFlag = (t: GType) => (baseOf(t) === "int" ? 1 : 0);

function zeroOf(t: GType): string {
  if (isArray(t)) {
    const [item, size] = itemOf(t);
    return `Z(${size}, [], ${zeroOf(item)})`;
  }
  if (t === "bool") {
    return "false";
  }
  return isVector(t) ? `[${Array.from({ length: sizeOf(t) }, () => "0").join(", ")}]` : "0";
}

/** The code of a value of type `from` converted to `to`; vectors are copied when `copy` is set. */
function convert(code: string, from: GType, to: GType, copy = false): string {
  if (isVector(to)) {
    return from === to && !copy ? code : `R(${code}, ${sizeOf(to)}, ${intFlag(to)})`;
  }
  if (from === to) {
    return code;
  }
  const scalar = isVector(from) ? `${code}[0]` : code;
  if (to === "bool") {
    return `!!(${scalar})`;
  }
  if (to === "int") {
    return from === "int" ? scalar : `T(${scalar})`;
  }
  return from === "bool" ? `(+${scalar})` : scalar;
}

function emitter(env: Env, ret: GType) {
  const declared = new Set<string>();
  let loops = 0;
  let counter = 0;

  function body(declarations: IDeclaration[]): string {
    const code = declarations.map(statement).join("\n");
    const vars = ["_t", "_i", ...[...declared].map((n) => "$" + n), ...Array.from({ length: counter }, (_, i) => `_k${i}`)];
    return `var ${vars.join(", ")};\n${code}\nreturn ${zeroOf(ret)};`;
  }

  function statement(d: IDeclaration): string {
    switch (d.type) {
      case "keyword":
        if (d.keyword === "return") {
          return `return ${d.expression === null ? zeroOf(ret) : store(d.expression, ret)};`;
        }
        // Outside of a loop, break and continue end the function (with a zero result).
        return loops === 0 ? `return ${zeroOf(ret)};` : `${d.keyword};`;
      case "condition": {
        let code = `if (${emit(d.if.condition)}) {\n${block(d.if.declarations)}\n}`;
        d.elseif.forEach((e) => {
          code += ` else if (${emit(e.condition)}) {\n${block(e.declarations)}\n}`;
        });
        return d.else === null ? code : `${code} else {\n${block(d.else.declarations)}\n}`;
      }
      case "for": {
        const [init, condition, step] = d.assignables;
        const k = `_k${counter++}`;
        const head = `${init ? simple(init) + ";\n" : ""}for (${k} = 0; ${k} < ${MAX_ITERATIONS}`;
        const test = condition ? ` && ${emit(condition)}` : "";
        loops++;
        const inner = block(d.declarations);
        loops--;
        return `${head}${test}; ${k}++${step ? ", " + simple(step) : ""}) {\n${inner}\n}`;
      }
      default:
        return simple(d) + ";";
    }
  }

  function block(declarations: IDeclaration[]): string {
    return declarations.map(statement).join("\n");
  }

  /** A declaration, an assignment or an expression, as an expression (variables are declared at the top). */
  function simple(d: IAssignable): string {
    if (d.type === "type") {
      const type = primitiveType(d.primitive);
      const name = d.assign.name;
      if (d.size !== undefined) {
        const items = (d.items || []).map((e) => store(e, type));
        env.declare(name, `${type}[${d.size}]`);
        declared.add(name);
        return `($${name} = Z(${d.size}, [${items.join(", ")}], ${zeroOf(type)}))`;
      }
      const value = store(d.assign.expression, type);
      env.declare(name, type);
      declared.add(name);
      return `($${name} = ${value})`;
    }
    if (d.type === "assign") {
      const target = targetType(d, env);
      const [base, component] = splitComponent(d.name);
      let holder = local(base);
      let prefix = "";
      if (d.index) {
        const size = itemOf(env.vars.get(base) as GType)[1];
        prefix = `_i = K(${emitAs(d.index, "int")}, ${size - 1}), `;
        holder += "[_i]";
      }
      const indexes = component === undefined ? [] : componentIndexes(component);
      const read = component === undefined ? holder : isSwizzle(component) ? `S(${holder}, [${indexes}])` : `${holder}[${indexes[0]}]`;
      const valueType = typeOf(d.expression, env);
      let value = emit(d.expression);
      let type = valueType;
      if (d.operator) {
        type = arithmetic([target, valueType]);
        value = arith(OPERATORS[d.operator], type, [read, value]);
      }
      const stored = convert(value, type, target, true);
      if (component === undefined || !isSwizzle(component)) {
        return `(${prefix}${component === undefined ? holder : read} = ${stored})`;
      }
      return `(${prefix}W(${holder}, [${indexes}], ${stored}))`;
    }
    return emit(d);
  }

  function local(name: string): string {
    return name === "thread" ? "thread" : "$" + name;
  }

  /** A value stored into a variable of the given type: converted, and vectors copied. */
  function store(e: IExpression, type: GType): string {
    return convert(emit(e), typeOf(e, env), type, true);
  }

  function emitAs(e: IExpression, want: GType): string {
    return convert(emit(e), typeOf(e, env), want);
  }

  /** `a op b op c ...` of the given result type. */
  function arith(name: string, type: GType, args: string[]): string {
    const vector = isVector(type);
    const integer = baseOf(type) === "int";
    if (name === "pow") {
      return integer && !vector ? `T(Math.pow(${args[0]}, ${args[1]}))` : vector ? `V(Math.pow, ${args[0]}, ${args[1]})` : `Math.pow(${args[0]}, ${args[1]})`;
    }
    return args.reduce((left, right) => {
      if (name === "div") {
        return vector ? `V(O.${integer ? "idiv" : "div"}, ${left}, ${right})` : integer ? `T(${left} / ${right})` : `(${left} / ${right})`;
      }
      if (name === "mod") {
        return vector ? `V(O.${integer ? "imod" : "fmod"}, ${left}, ${right})` : `${integer ? "M" : "F"}(${left}, ${right})`;
      }
      return vector ? `V(O.${name === "plus" ? "add" : name === "minus" ? "sub" : "mul"}, ${left}, ${right})` : `(${left} ${SYMBOLS[name]} ${right})`;
    });
  }

  function interpolate(name: string, kind: string | undefined, arg: string): string {
    const input = `I$${name}`;
    switch (kind) {
      case "coords":
      case "index_coords":
        return `X(${input}, ${arg})`;
      case "coords_index":
        return `Y(${input}, ${arg})`;
      case "access_coords":
        return `${input}.d[Y(${input}, ${arg})]`;
      default:
        return `${input}.d[K(${arg}, ${input}.m)]`;
    }
  }

  function component(code: string, name: string | undefined): string {
    if (name === undefined) {
      return code;
    }
    const indexes = componentIndexes(name);
    return isSwizzle(name) ? `S(${code}, [${indexes}])` : `${code}[${indexes[0]}]`;
  }

  function call(c: ICall): string {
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
      case "gte":
        return `(${a} ${SYMBOLS[name]} ${b})`;
      case "eq":
      case "neq": {
        const test = isVector(types[0]) ? `Q(${a}, ${b})` : types[0] === types[1] ? `(${a} === ${b})` : `(+${a} === +${b})`;
        return name === "eq" ? test : `!${test}`;
      }
      case "and":
      case "or":
        return `(${args.map((arg, i) => convert(arg, types[i], "bool")).join(name === "and" ? " && " : " || ")})`;
      case "not":
        return `!${convert(a, types[0], "bool")}`;
      case "unary_minus":
        return isVector(type) ? `V(O.neg, ${a})` : `(- ${a})`;
      case "unary_plus":
        return convert(a, types[0], type, true);
      case "float":
      case "int":
      case "bool":
        return convert(a, types[0], name);
    }
    if (STEPS.includes(name)) {
      const [base, part] = splitComponent((c.arguments[0] as { name: string }).name);
      const target = component(local(base), part);
      const operator = name.startsWith("increment") ? "++" : "--";
      if (!isVector(type)) {
        return name.endsWith("_pre") ? `(${operator}${target})` : `(${target}${operator})`;
      }
      const next = `V(O.add, ${target}, ${operator === "++" ? 1 : -1})`;
      return name.endsWith("_pre") ? `(${target} = ${next})` : `(_t = ${target}, ${target} = V(O.add, _t, ${operator === "++" ? 1 : -1}), _t)`;
    }
    if (/^i?vec[1-8]$/.test(name)) {
      return `N(${[sizeOf(name), intFlag(name), ...args].join(", ")})`;
    }
    if (FLOAT_SAME[name] !== undefined || FLOAT_SCALAR[name] !== undefined || name === "step" || name === "smoothstep") {
      const vector = !WHOLE.includes(name) && types.some(isVector);
      return vector ? `V(${["B." + name, ...args].join(", ")})` : `B.${name}(${args.join(", ")})`;
    }
    if (name.startsWith("@")) {
      const [input, kind] = name.slice(1).split(".");
      env.input(input);
      const arg = kind === "access_index" || kind === "index_coords" ? emitAs(c.arguments[0], "int") : a;
      return interpolate(input, kind, arg);
    }
    const user = env.functions.get(name) as IFunction;
    const params = user.values.map((v, i) => emitAs(c.arguments[i], primitiveType(v.primitive)));
    return `${name}$(${["thread", ...params].join(", ")})`;
  }

  function emit(e: IExpression): string {
    switch (e.type) {
      case "scalar":
        return e.value;
      case "variable": {
        variableType(e.name, env);
        const [base, part] = splitComponent(e.name);
        if (base.startsWith("@")) {
          const [input, kind] = base.slice(1).split(".");
          return component(interpolate(input, kind, "thread"), part);
        }
        return component(local(base), part);
      }
      case "element": {
        typeOf(e, env);
        const [base, part] = splitComponent(e.name);
        const size = itemOf(env.vars.get(base) as GType)[1];
        return component(`$${base}[K(${emitAs(e.index, "int")}, ${size - 1})]`, part);
      }
      case "ternary": {
        const type = typeOf(e, env);
        return `(${emit(e.condition)} ? ${emitAs(e.success, type)} : ${emitAs(e.failure, type)})`;
      }
      case "call":
        return call(e);
    }
  }
  return body;
}

/**
 * The source of a kernel factory for a script: `new Function(source)()` gives `(inputs, out, start, end)`, which
 * writes the items `start` to `end - 1` of the output into `out` (from its index 0). `inputs` maps each input name to
 * `{ d: data, m: length - 1, s: shape, t: strides }`. The source is self-contained: workers run it as it is.
 */
export function compileCPU(script: IScript): string {
  const root = Env.of(script);
  const functions = script.functions.map((f) => {
    const env = root.fresh();
    const params = f.values.map((v) => ({ name: v.name, type: primitiveType(v.primitive) }));
    params.forEach((p) => env.declare(p.name, p.type));
    const copies = params.filter((p) => isVector(p.type)).map((p) => `$${p.name} = R($${p.name}, ${sizeOf(p.type)}, ${intFlag(p.type)});\n`);
    const code = emitter(env, primitiveType(f.value.primitive))(f.declarations);
    return `function ${f.value.name}$(${["thread", ...params.map((p) => "$" + p.name)].join(", ")}) {\n${copies.join("")}${code}\n}`;
  });
  const main = emitter(root.fresh(), nativeType(script.native))(script.declarations);
  const inputs = script.inputs.map((i) => `I$${i.name} = I[${JSON.stringify(i.name)}]`);
  const names = ["T", "K", "M", "F", "V", "R", "N", "P", "Q", "X", "Y", "Z", "S", "W", "B", "O"];
  return `"use strict";
var H = (${helpers})(), ${names.map((n) => `${n} = H.${n}`).join(", ")};
return function (I, out, start, end) {
${inputs.length ? `var ${inputs.join(", ")};\n` : ""}${functions.join("\n")}
function $main$(thread) {
${main}
}
for (var t = start; t < end; t++) out[t - start] = $main$(t);
};`;
}

/** A CPU kernel: writes the output items `start` to `end - 1` into `out`, from its index 0. */
export type Kernel = (inputs: object, out: { [i: number]: number }, start: number, end: number) => void;

/** The kernel of a source given by compileCPU. */
export function kernel(source: string): Kernel {
  return new Function(source)();
}
