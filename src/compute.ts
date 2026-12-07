import { compileCPU, emitGLSL, parseCode, transpileNative } from "./transpiler";
import { clampIndex, constructorOf, getCoords, getIndex, MAX_RANK, ones, tensor } from "./tensor";
import {
  compileProgram,
  convertPixels,
  createContext,
  draw,
  fragmentShader,
  IProgram,
  logShaderSourceAndInfoLog as logShader,
  releaseProgram,
  uploadTensor,
} from "./webgl";

export type TypedArray =
  | Int8Array
  | Int16Array
  | Int32Array
  | Uint8Array
  | Uint16Array
  | Uint32Array
  | Float32Array;

export type TypedArrayConstructor =
  | Int8ArrayConstructor
  | Int16ArrayConstructor
  | Int32ArrayConstructor
  | Uint8ArrayConstructor
  | Uint16ArrayConstructor
  | Uint32ArrayConstructor
  | Float32ArrayConstructor;

/** Coordinates of a tensor of rank C: x, y, z, w, i, i1, i2, i3. */
export type Vector<C extends number> = C extends 1 ? { x: number }
  : C extends 2 ? { x: number; y: number }
  : C extends 3 ? { x: number; y: number; z: number }
  : C extends 4 ? { x: number; y: number; z: number; w: number }
  : C extends 5 ? { x: number; y: number; z: number; w: number; i: number }
  : C extends 6 ? { x: number; y: number; z: number; w: number; i: number; i1: number }
  : C extends 7 ? { x: number; y: number; z: number; w: number; i: number; i1: number; i2: number }
  : { x: number; y: number; z: number; w: number; i: number; i1: number; i2: number; i3: number };

/** Metadata of a tensor, as computed by `Compute.tensor`. */
export interface TensorMetadata {
  constructor: TypedArrayConstructor;
  typed: "float" | "int8" | "uint8" | "int16" | "uint16" | "int32" | "uint32";
  native: "int" | "uint" | "float";
  precision: "low" | "medium" | "high";
  shader: "float" | "int";
  /** Number of dimensions. */
  rank: number;
  /** Bytes per item: 1, 2 or 4. */
  bytes: 1 | 2 | 4;
  shape: number[];
  /** Number of items. */
  length: number;
  /** Texture width (a texel holds 4 bytes). */
  width: number;
  /** Texture height. */
  height: number;
  strides: number[];
}

/** The interpolates of one input named T of rank C, as the CPU closure receives them. */
export type IMethods<T extends string = string, C extends number = number> = {
  [P in `$${T}`]: number;
} & {
  [P in `$${T}__coords`]: Vector<C>;
} & {
  [P in `$${T}__access_index`]: (index: number) => number;
} & {
  [P in `$${T}__access_coords`]: (coords: Vector<C>) => number;
} & {
  [P in `$${T}__index_coords`]: (index: number) => Vector<C>;
} & {
  [P in `$${T}__coords_index`]: (coords: Vector<C>) => number;
};

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never;

/** The interpolates of every input of `T` (input name → rank). */
export type IMethodsMap<T extends { [s: string]: number }> = UnionToIntersection<
  { [P in keyof T & string]: IMethods<P, T[P]> }[keyof T & string]
>;

/** The argument of a CPU closure: the thread (output index) and the interpolates of every input. */
export type ICPUMap<T extends { [s: string]: number } = {}> = IMethodsMap<T> & { thread: number };

export type IOutput = [type: TypedArray | TypedArrayConstructor]
  | [shape: number | number[]]
  | [type: TypedArray | TypedArrayConstructor, shape: number | number[]]
  | [shape: number | number[], type: TypedArray | TypedArrayConstructor];

export type IInput = [name: string, type: TypedArray | TypedArrayConstructor]
  | [name: string, shape: number | number[]]
  | [name: string, type: TypedArray | TypedArrayConstructor, shape: number | number[]]
  | [name: string, shape: number | number[], type: TypedArray | TypedArrayConstructor];

export interface IRunOptions {
  /**
   * `gpu` or `cpu` only, `fallback` tries the GPU then the CPU, `fastest` (default) picks the GPU when an input or
   * the output is larger than `threshold` bytes, the CPU otherwise, and falls back to the other one.
   */
  runtime?: "gpu" | "cpu" | "fallback" | "fastest";
  /** Size in bytes above which `fastest` uses the GPU. Default 4096. */
  threshold?: number;
  /** When true (default), a failure returns an output filled with zeros instead of throwing. */
  safe?: boolean;
}

/** Prints a shader source with line numbers, highlighting the line of the first error of the info log. */
export function logShaderSourceAndInfoLog(shaderSource: string, shaderInfoLog: string): void {
  logShader(shaderSource, shaderInfoLog);
}

interface IDeclaredInput {
  type: TypedArrayConstructor;
  rank: number;
  /** Undefined when only the rank was given. */
  shape?: number[];
  data?: TypedArray;
  meta?: TensorMetadata;
}

const NAME = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/;
const INTERPOLATE = /\$([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*?)(__(?:coords_index|coords|access_index|access_coords|index_coords))?(?![A-Za-z0-9_])/g;

function isType(value: unknown): value is TypedArray | TypedArrayConstructor {
  return typeof value === "function" || ArrayBuffer.isView(value);
}

function toShape(shape: number | number[]): { shape?: number[]; rank: number } {
  if (Array.isArray(shape)) {
    return { shape: shape.slice(), rank: shape.length };
  }
  if (!Number.isInteger(shape) || shape < 0 || shape > MAX_RANK) {
    throw new RangeError(`Invalid rank ${shape}: expected an integer from 0 to ${MAX_RANK}`);
  }
  return { rank: shape };
}

export class Compute {
  /** Tagged template version of `transpile`. */
  public static Transpile(strings: TemplateStringsArray, ...values: unknown[]): Compute {
    return Compute.transpile(String.raw(strings, ...values));
  }

  /** Builds a Compute instance (inputs, output, GPU shader and CPU closure) from the transpiler's syntax. */
  public static transpile(code: string): Compute {
    const script = parseCode(code);
    const compute = new Compute();
    script.inputs.forEach(({ name, native, dimensions }) => {
      compute.input(name, transpileNative(native), dimensions);
    });
    compute.output(transpileNative(script.native), script.dimensions);
    const glsl = emitGLSL(script);
    glsl.functions.forEach((f) => compute.function(f.name, f.result, f.code));
    compute.cpu(compileCPU(script) as (map: ICPUMap) => number);
    compute.gpu(glsl.code);
    return compute;
  }

  /** Metadata of a tensor of the given type and shape. */
  public static tensor(type: TypedArray | TypedArrayConstructor, shape: number[]): TensorMetadata {
    return tensor(type, shape);
  }

  private code = "return float(thread);";
  private closure: (map: any) => number = () => 0;
  private functions: { [name: string]: { result: string; code: string } } = {};
  private inputs: { [name: string]: IDeclaredInput } = {};
  private result: TensorMetadata = { ...tensor(Float32Array, []), length: 0 };
  private context: WebGLRenderingContext | null = null;
  private state: IProgram | null = null;
  private failure: { signature: string; error: unknown } | null = null;

  /** Releases the WebGL context and its resources; the next GPU run creates them again. */
  public destroy(): this {
    const gl = this.context;
    if (gl) {
      releaseProgram(gl, this.state);
      const lose = gl.getExtension("WEBGL_lose_context");
      if (lose) {
        lose.loseContext();
      }
    }
    this.state = null;
    this.context = null;
    this.failure = null;
    return this;
  }

  /** Adds a GLSL function `result name(params) { body }` usable by the GPU code; `code` is `(params) { body }`. */
  public function(name: string, result: string, code: string): this {
    this.functions[name] = { result, code };
    return this;
  }

  /** Sets the output type and/or shape (a number sets the rank only). */
  public output(...args: IOutput): this {
    let type: TypedArray | TypedArrayConstructor = this.result.constructor;
    let shape: number | number[] = this.result.shape;
    for (const arg of args.slice(0, 2)) {
      if (isType(arg)) {
        type = arg;
      } else {
        shape = arg as number | number[];
      }
    }
    const parsed = toShape(shape);
    this.result = tensor(constructorOf(type), parsed.shape || ones(parsed.rank));
    return this;
  }

  /**
   * Declares an input, or supplies its data. A typed array gives the type and the data, a constructor the type only;
   * an array gives the shape, a number the rank only. When the shape is missing it is the declared one, else
   * `[1, ..., data.length]` for a declared rank, else the output's shape when the data has its length, else
   * `[data.length]`.
   */
  public input(...args: IInput): this {
    const [name, ...rest] = args;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new TypeError(
        `Invalid input name ${JSON.stringify(name)}: use letters, digits and single underscores, starting with a letter`,
      );
    }
    const declared = this.inputs[name];
    let type: TypedArray | TypedArrayConstructor | undefined;
    let shape: number | number[] | undefined;
    for (const arg of rest.slice(0, 2)) {
      if (isType(arg)) {
        type = arg;
      } else {
        shape = arg as number | number[];
      }
    }
    const constructor = constructorOf(type || (declared && declared.type) || this.result.constructor);
    const data = type && typeof type !== "function" ? type : undefined;
    let parsed: { shape?: number[]; rank: number };
    if (shape !== undefined) {
      parsed = toShape(shape);
    } else if (declared) {
      parsed = { shape: declared.shape, rank: declared.rank };
    } else if (data) {
      parsed = data.length === this.result.length && this.result.rank > 0
        ? { shape: this.result.shape, rank: this.result.rank }
        : { shape: [data.length], rank: 1 };
    } else {
      parsed = { shape: this.result.shape, rank: this.result.rank };
    }
    const input: IDeclaredInput = { type: constructor, rank: parsed.rank, shape: parsed.shape };
    const source = data || (declared && declared.type === constructor ? declared.data : undefined);
    if (source) {
      const dataShape = parsed.shape || (parsed.rank === 0 ? [] : [...ones(parsed.rank - 1), source.length]);
      const meta = tensor(constructor, dataShape);
      if (source.length < meta.length) {
        if (data) {
          throw new RangeError(
            `Input "${name}" has ${source.length} items, its shape ${JSON.stringify(dataShape)} needs ${meta.length}`,
          );
        }
      } else {
        input.data = source;
        input.meta = meta;
      }
    }
    this.inputs[name] = input;
    return this;
  }

  /** Sets the CPU closure computing the output item of `map.thread`. */
  public cpu<T extends { [s: string]: number } = {}>(closure: (map: ICPUMap<T>) => number): this {
    this.closure = closure;
    return this;
  }

  /** Sets the GLSL body of `float userCode(int thread)` (`int` for integer outputs) and precompiles it. */
  public gpu(code: string): this {
    this.code = code;
    try {
      this.program();
    } catch (e) {
      // compiled again (and the error thrown) when the GPU runs
    }
    return this;
  }

  /** Runs the computation and returns the output. */
  public run({ runtime = "fastest", threshold = 4096, safe = true }: IRunOptions = {}): TypedArray {
    try {
      if (runtime === "gpu") {
        return this.runGPU();
      }
      if (runtime === "cpu") {
        return this.runCPU();
      }
      let first: "gpu" | "cpu" = "gpu";
      if (runtime !== "fallback") {
        const T = threshold || 4096;
        const sizes = Object.keys(this.inputs).map((name) => {
          const meta = this.inputs[name].meta;
          return meta ? meta.length * meta.bytes : 0;
        });
        sizes.push(this.result.length * this.result.bytes);
        first = sizes.some((size) => size > T) ? "gpu" : "cpu";
      }
      try {
        return first === "gpu" ? this.runGPU() : this.runCPU();
      } catch (e) {
        return first === "gpu" ? this.runCPU() : this.runGPU();
      }
    } catch (e) {
      if (safe !== false) {
        return new this.result.constructor(this.result.length);
      }
      throw e;
    }
  }

  private names() {
    return Object.keys(this.inputs);
  }

  private data(name: string) {
    const input = this.inputs[name];
    if (!input.data || !input.meta) {
      throw new Error(`Input "${name}" has no data`);
    }
    return { data: input.data, meta: input.meta };
  }

  /** Replaces the `$name...` interpolates of the GLSL code by the input helpers. */
  private parse(code: string): string {
    return code.replace(INTERPOLATE, (match: string, name: string, kind?: string) => {
      if (!Object.prototype.hasOwnProperty.call(this.inputs, name)) {
        return match;
      }
      switch (kind) {
        case "__coords":
          return `${name}IndexToCoords(thread)`;
        case "__access_index":
          return `${name}SampleIndex`;
        case "__access_coords":
          return `${name}SampleCoords`;
        case "__index_coords":
          return `${name}IndexToCoords`;
        case "__coords_index":
          return `${name}CoordsToIndex`;
        default:
          return `${name}SampleIndex(thread)`;
      }
    });
  }

  private program(): IProgram {
    const inputs = this.names().map((name) => {
      const { type, rank } = this.inputs[name];
      if (rank < 1) {
        throw new Error(`Input "${name}" has rank 0: the GPU needs a rank of at least 1`);
      }
      return { name, constructor: type, rank };
    });
    const functions = Object.keys(this.functions).map((name) => ({
      name,
      result: this.functions[name].result,
      code: this.parse(this.functions[name].code),
    }));
    const source = fragmentShader(inputs, this.result, functions, this.parse(this.code));
    if (this.context && this.context.isContextLost()) {
      this.context = null;
      this.state = null;
    }
    if (this.state && this.state.signature === source) {
      return this.state;
    }
    if (this.failure && this.failure.signature === source) {
      throw this.failure.error;
    }
    try {
      if (this.context === null) {
        this.context = createContext();
        this.state = null;
      }
      if (this.context === null) {
        throw new Error("WebGL context cannot be created");
      }
      releaseProgram(this.context, this.state);
      this.state = null;
      this.state = compileProgram(this.context, source, inputs, source);
      this.failure = null;
      return this.state;
    } catch (error) {
      this.failure = { signature: source, error };
      throw error;
    }
  }

  private runGPU(): TypedArray {
    const state = this.program();
    const gl = this.context as WebGLRenderingContext;
    this.names().forEach((name, index) => {
      const { data, meta } = this.data(name);
      uploadTensor(gl, state, name, index, data, meta);
    });
    return convertPixels(draw(gl, state, this.result), this.result);
  }

  private runCPU(): TypedArray {
    const names = this.names();
    const inputs = names.map((name) => {
      const { data, meta } = this.data(name);
      const value = (index: number) => data[clampIndex(meta, index)];
      return {
        name: "$" + name,
        data,
        meta,
        statics: {
          ["$" + name + "__access_index"]: value,
          ["$" + name + "__access_coords"]: (coords: any) => data[getIndex(meta, coords)],
          ["$" + name + "__index_coords"]: (index: number) => getCoords(meta, index),
          ["$" + name + "__coords_index"]: (coords: any) => getIndex(meta, coords),
        },
        value,
      };
    });
    const statics = Object.assign({}, ...inputs.map((i) => i.statics));
    const output = new this.result.constructor(this.result.length);
    for (let thread = 0; thread < output.length; thread++) {
      const map: Record<string, unknown> = { ...statics, thread };
      for (const input of inputs) {
        map[input.name] = input.value(thread);
        map[input.name + "__coords"] = getCoords(input.meta, thread);
      }
      output[thread] = this.closure(map);
    }
    return output;
  }
}

export default Compute;
