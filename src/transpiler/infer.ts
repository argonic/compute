import type { IAssign, ICall, IElement, IExpression, IFunction, INative, IPrimitive, IScript } from "./ast";

/** Loops are bounded (WebGL 1 requires it): this many iterations at most, on every backend. */
export const MAX_ITERATIONS = 8388608;

/** A GLSL type: float, int, bool, vecN, ivecN, or an array of one of them: `float[4]`. */
export type GType = string;

export interface IInputInfo {
  native: INative;
  rank: number;
}

const COMPONENT_INDEX: { [s: string]: number } = { x: 0, y: 1, z: 2, w: 3, i: 4, i1: 5, i2: 6, i3: 7 };

export const ARITHMETIC = ["plus", "minus", "mult", "div", "mod", "pow"];
export const COMPARISON = ["lt", "lte", "gt", "gte", "eq", "neq"];
export const STEPS = ["increment_post", "increment_pre", "decrement_post", "decrement_pre"];
/** Builtins whose result has the (float) type of their first argument, with their arity. */
export const FLOAT_SAME: { [name: string]: number | [number, number] } = {
  exp: 1, exp2: 1, log: 1, log2: 1, sqrt: 1, inversesqrt: 1, floor: 1, ceil: 1, fract: 1, round: 1, trunc: 1,
  abs: 1, sign: 1, normalize: 1, radians: 1, degrees: 1, sin: 1, cos: 1, tan: 1, asin: 1, acos: 1, atan: [1, 2],
  min: 2, max: 2, mod: 2, cross: 2, reflect: 2, clamp: 3, mix: 3,
};
/** Builtins returning a float, with their arity. */
export const FLOAT_SCALAR: { [name: string]: number } = { length: 1, distance: 2, dot: 2, color: 1 };

export const nativeType = (native: INative): GType => (native === "f32" ? "float" : "int");
export const isArray = (t: GType) => t.endsWith("]");
/** The item type and the length of an array type. */
export const itemOf = (t: GType): [GType, number] => [t.slice(0, t.indexOf("[")), +t.slice(t.indexOf("[") + 1, -1)];
/** Whether a component is a swizzle of several components (`xy`), not one (`x`, `i1`). */
export const isSwizzle = (component: string) => /^[xyzw]{2,4}$/.test(component);
/** The indexes of the components of a component or a swizzle. */
export const componentIndexes = (component: string) =>
  isSwizzle(component) ? component.split("").map((c) => COMPONENT_INDEX[c]) : [COMPONENT_INDEX[component]];
export const isVector = (t: GType) => t.indexOf("vec") !== -1;
export const sizeOf = (t: GType) => (isVector(t) ? +t.replace(/\D/g, "") : 1);
export const baseOf = (t: GType): GType => (t.startsWith("ivec") ? "int" : t.startsWith("vec") ? "float" : t);
/** The float version of a type: int → float, ivecN → vecN. */
export const floatify = (t: GType): GType => (t === "int" || t === "bool" ? "float" : t.startsWith("ivec") ? t.slice(1) : t);

export function primitiveType(primitive: IPrimitive): GType {
  if (primitive === "bool") {
    return "bool";
  }
  if (primitive.startsWith("vec")) {
    return (primitive.endsWith("<f32>") ? "vec" : "ivec") + primitive.slice(3, primitive.indexOf("<"));
  }
  return nativeType(primitive as INative);
}

export class Env {
  public vars = new Map<string, GType>();

  constructor(public inputs: Map<string, IInputInfo>, public functions: Map<string, IFunction>) {}

  public static of(script: IScript): Env {
    const inputs = new Map<string, IInputInfo>();
    script.inputs.forEach((i) => {
      inputs.set(i.name, { native: i.native, rank: typeof i.dimensions === "number" ? i.dimensions : i.dimensions.length });
    });
    const functions = new Map<string, IFunction>();
    script.functions.forEach((f) => {
      if (functions.has(f.value.name)) {
        throw new SyntaxError(`Duplicate function "${f.value.name}"`);
      }
      functions.set(f.value.name, f);
    });
    return new Env(inputs, functions);
  }

  /** An environment with the same inputs and functions and no variables. */
  public fresh(): Env {
    return new Env(this.inputs, this.functions);
  }

  public declare(name: string, type: GType) {
    if (name === "thread") {
      throw new SyntaxError(`"thread" cannot be redeclared`);
    }
    this.vars.set(name, type);
  }

  public input(name: string): IInputInfo {
    const info = this.inputs.get(name);
    if (!info) {
      throw new SyntaxError(`Unknown input "@${name}"`);
    }
    return info;
  }
}

/** Splits `name#component` into the name and the component's index. */
export function splitComponent(name: string): [string, string | undefined] {
  const at = name.indexOf("#");
  return at === -1 ? [name, undefined] : [name.slice(0, at), name.slice(at + 1)];
}

/** The type of a component or a swizzle of a value of the given type. */
function componentType(base: string, type: GType, component: string | undefined, write = false): GType {
  if (component === undefined) {
    return type;
  }
  const indexes = componentIndexes(component);
  if (!isVector(type) || indexes.some((i) => i >= sizeOf(type))) {
    throw new SyntaxError(`"${base}" (${type}) has no component "${component}"`);
  }
  if (write && new Set(indexes).size !== indexes.length) {
    throw new SyntaxError(`Cannot assign the swizzle "${component}" of "${base}": it repeats a component`);
  }
  return indexes.length === 1 ? baseOf(type) : (baseOf(type) === "int" ? "ivec" : "vec") + indexes.length;
}

function arrayType(base: string, env: Env, index: IExpression): GType {
  const type = env.vars.get(base);
  if (type === undefined || !isArray(type)) {
    throw new SyntaxError(type === undefined ? `Unknown variable "${base}"` : `"${base}" (${type}) is not an array`);
  }
  if (isVector(typeOf(index, env))) {
    throw new SyntaxError(`The index of "${base}" must be a scalar`);
  }
  return itemOf(type)[0];
}

/** The type of an array item, or of a component of it. */
export function elementType(e: IElement, env: Env): GType {
  const [base, component] = splitComponent(e.name);
  return componentType(base, arrayType(base, env, e.index), component);
}

/** The type of the target of an assignment. */
export function targetType(assign: IAssign, env: Env): GType {
  const [base, component] = splitComponent(assign.name);
  if (assign.index) {
    return componentType(base, arrayType(base, env, assign.index), component, true);
  }
  const type = variableType(base, env);
  return componentType(base, type, component, true);
}

export function variableType(name: string, env: Env): GType {
  const [base, component] = splitComponent(name);
  let type: GType | undefined;
  if (base === "thread") {
    type = "int";
  } else if (base.startsWith("@")) {
    const [input, kind] = base.slice(1).split(".");
    const info = env.input(input);
    type = kind === "coords" ? `ivec${info.rank}` : nativeType(info.native);
  } else {
    type = env.vars.get(base);
    if (type === undefined) {
      throw new SyntaxError(`Unknown variable "${base}"`);
    }
    if (isArray(type)) {
      throw new SyntaxError(`The array "${base}" can only be read item by item: ${base}[index]`);
    }
  }
  return componentType(base, type, component);
}

export function arithmetic(types: GType[]): GType {
  const vector = types.find((t) => t.startsWith("vec")) || types.find(isVector);
  if (vector) {
    return vector;
  }
  return types.some((t) => t === "float") ? "float" : "int";
}

function arity(call: ICall, expected: number | [number, number]) {
  const [min, max] = typeof expected === "number" ? [expected, expected] : expected;
  if (call.arguments.length < min || call.arguments.length > max) {
    throw new SyntaxError(
      `${call.name}() expects ${min === max ? min : max === Infinity ? `at least ${min}` : `${min} to ${max}`} argument${max === 1 ? "" : "s"}, got ${call.arguments.length}`,
    );
  }
}

export function callType(call: ICall, env: Env): GType {
  const { name } = call;
  const args = () => call.arguments.map((a) => typeOf(a, env));
  if (ARITHMETIC.includes(name)) {
    arity(call, name === "pow" ? 2 : [2, Infinity]);
    return arithmetic(args());
  }
  if (COMPARISON.includes(name) || name === "and" || name === "or") {
    arity(call, COMPARISON.includes(name) ? 2 : [2, Infinity]);
    args();
    return "bool";
  }
  if (name === "not") {
    arity(call, 1);
    args();
    return "bool";
  }
  if (name === "unary_minus" || name === "unary_plus" || STEPS.includes(name)) {
    arity(call, 1);
    return typeOf(call.arguments[0], env);
  }
  if (name === "float" || name === "int" || name === "bool") {
    arity(call, 1);
    args();
    return name;
  }
  if (/^i?vec[1-8]$/.test(name)) {
    arity(call, [1, 8]);
    args();
    return name;
  }
  if (FLOAT_SAME[name] !== undefined) {
    arity(call, FLOAT_SAME[name]);
    const type = floatify(args()[0]);
    if (name === "cross" && type !== "vec3") {
      throw new SyntaxError(`cross() expects vec3 arguments, got ${type}`);
    }
    return type;
  }
  if (name === "step" || name === "smoothstep") {
    arity(call, name === "step" ? 2 : 3);
    return floatify(args()[call.arguments.length - 1]);
  }
  if (FLOAT_SCALAR[name] !== undefined) {
    arity(call, FLOAT_SCALAR[name]);
    args();
    return "float";
  }
  if (name.startsWith("@")) {
    const [input, kind] = name.slice(1).split(".");
    const info = env.input(input);
    arity(call, 1);
    args();
    return kind === "index_coords" ? `ivec${info.rank}` : kind === "coords_index" ? "int" : nativeType(info.native);
  }
  const user = env.functions.get(name);
  if (user) {
    arity(call, user.values.length);
    args();
    return primitiveType(user.value.primitive);
  }
  throw new SyntaxError(`Unknown function "${name}"`);
}

export function typeOf(expression: IExpression, env: Env): GType {
  switch (expression.type) {
    case "scalar":
      return expression.value === "true" || expression.value === "false"
        ? "bool"
        : /[.eE]/.test(expression.value) ? "float" : "int";
    case "variable":
      return variableType(expression.name, env);
    case "ternary": {
      typeOf(expression.condition, env);
      const success = typeOf(expression.success, env);
      const failure = typeOf(expression.failure, env);
      return success === failure ? success : arithmetic([success, failure]);
    }
    case "call":
      return callType(expression, env);
    case "element":
      return elementType(expression, env);
  }
}
