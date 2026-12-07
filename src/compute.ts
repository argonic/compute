import { fromBytes, toBytes } from "./bytes";
import { extensions } from "./extensions";
import { closureKernel } from "./transpiler/closure";
import { emitGLSL } from "./transpiler/glsl";
import { compileCPU, Kernel, kernel } from "./transpiler/js";
import { parseCode } from "./transpiler/parse";
import { transpileNative } from "./transpiler";
import type { IScript, IShaderFunction } from "./transpiler/ast";
import { clampIndex, constructorOf, getCoords, getIndex, MAX_RANK, ones, tensor } from "./tensor";
import {
  configureWebGL,
  createTexture,
  draw,
  fragmentShader,
  getDevice,
  getProgram,
  IDevice,
  inputName,
  ITexture,
  logShaderSourceAndInfoLog as logShader,
  readTexture,
  readTextureAsync,
  releaseWebGL,
  writeTexture,
} from "./webgl";
import type { IGPUDevice } from "./webgpu";
import type { IKernelInput } from "./workers";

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

export type IInput = [name: string, type: TypedArray | TypedArrayConstructor | Tensor]
  | [name: string, shape: number | number[]]
  | [name: string, type: TypedArray | TypedArrayConstructor | Tensor, shape: number | number[]]
  | [name: string, shape: number | number[], type: TypedArray | TypedArrayConstructor | Tensor];

export type IBackend = "webgpu" | "webgl2" | "webgl";

export interface IRunOptions {
  /**
   * `gpu` or `cpu` only, `fallback` tries the GPU then the CPU, `fastest` (default) picks the GPU when an input is
   * on the GPU or when an input or the output is larger than `threshold` bytes, the CPU otherwise, and falls back to
   * the other one.
   */
  runtime?: "gpu" | "cpu" | "fallback" | "fastest";
  /** Size in bytes above which `fastest` uses the GPU. Default 4096. */
  threshold?: number;
  /** When true (default), a failure returns an output filled with zeros instead of throwing. */
  safe?: boolean;
  /** Returns the output as a Tensor that stays where it was computed (a GPU tensor feeds other instances directly). */
  keep?: boolean;
  /**
   * The only GPU backend to use. By default `run` uses WebGL 2, else WebGL; `runAsync` uses WebGPU first, for
   * programs with WGSL (transpiled ones, or given with `wgsl`).
   */
  backend?: IBackend;
  /**
   * CPU threads of `runAsync` for transpiled programs (1 runs on the calling thread). Default: every core when the
   * output has at least 65536 items, else 1.
   */
  threads?: number;
}

/** How the last run went. Durations are in milliseconds. */
export interface IProfile {
  runtime: "gpu" | "cpu";
  backend: IBackend | "cpu";
  /** Why this runtime ran (the runtime option, the size that decided `fastest`, the failure that caused a fallback). */
  reason: string;
  /** Compiling the shader (0 when it came from the cache). */
  compile: number;
  /** Uploading the inputs to the GPU. */
  upload: number;
  /** Computing on the CPU; submitting the work on the GPU (WebGL computes while reading). */
  run: number;
  /** Reading the output back from the GPU. */
  read: number;
  total: number;
  /** CPU threads used. */
  threads: number;
}

/** The environment's GPU, mainly for Node.js. */
export interface IConfiguration {
  /** Creates WebGL contexts: headless-gl's default export (`require("gl")`); undefined restores the browser's. */
  webgl?: (width: number, height: number, attributes?: WebGLContextAttributes) => WebGLRenderingContext | null;
  /** The WebGPU entry point: the `webgpu` package's `create([])`; undefined restores `navigator.gpu`. */
  webgpu?: { requestAdapter(options?: object): Promise<unknown> };
}

/** Prints a shader source with line numbers, highlighting the line of the first error of the info log. */
export function logShaderSourceAndInfoLog(shaderSource: string, shaderInfoLog: string): void {
  logShader(shaderSource, shaderInfoLog);
}

type Store =
  | { kind: "cpu"; data: TypedArray }
  | { kind: "webgl"; device: IDevice; texture: ITexture }
  | { kind: "webgpu"; device: IGPUDevice; buffer: GPUBuffer };

function free(store: Store) {
  if (store.kind === "webgl") {
    if (!store.device.gl.isContextLost()) {
      store.device.gl.deleteTexture(store.texture.texture);
    }
  } else if (store.kind === "webgpu") {
    store.buffer.destroy();
  }
}

/** Frees the GPU memory of the tensors that were not destroyed when they are garbage collected. */
const registry: { register(target: object, held: Store, token: object): void; unregister(token: object): void } | null =
  typeof (globalThis as any).FinalizationRegistry === "function" ? new (globalThis as any).FinalizationRegistry(free) : null;

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Whether `new Function` works here (a Content Security Policy without 'unsafe-eval' forbids it). */
let evaluates: boolean | undefined;
function canEvaluate(): boolean {
  if (evaluates === undefined) {
    try {
      evaluates = new Function("return 1")() === 1;
    } catch (e) {
      evaluates = false;
    }
  }
  return evaluates;
}

/** The WebGPU extension, or an error naming the build that lacks it. */
function webgpuExtension() {
  if (!extensions.webgpu) {
    throw new Error("WebGPU is not part of compute.js/lite: import compute.js");
  }
  return extensions.webgpu;
}

/**
 * A computed output kept where it was computed: on the CPU, or on the GPU (a WebGL texture or a WebGPU buffer),
 * where it feeds other instances without a round trip: `b.input("x", a.run({ keep: true }))`.
 */
export class Tensor {
  /** Type, shape and size of the tensor. */
  public readonly meta: TensorMetadata;
  /** Where the tensor lives. */
  public readonly location: "cpu" | IBackend;
  private store: Store | null;

  /** Tensors are made by `run({ keep: true })` and `runAsync({ keep: true })`. */
  constructor(meta: TensorMetadata, store: unknown) {
    this.meta = meta;
    this.store = store as Store;
    const s = store as Store;
    this.location = s.kind === "webgl" ? (s.device.version === 2 ? "webgl2" : "webgl") : s.kind;
    if (registry && s.kind !== "cpu") {
      registry.register(this, s, this);
    }
  }

  /** The values (a WebGPU tensor is read with readAsync). */
  public read(): TypedArray {
    const store = this.current();
    if (store.kind === "cpu") {
      return store.data;
    }
    if (store.kind === "webgpu") {
      throw new Error("A WebGPU tensor is read with readAsync()");
    }
    return fromBytes(readTexture(store.device, store.texture), this.meta);
  }

  /** The values, read without blocking where the backend allows it. */
  public async readAsync(): Promise<TypedArray> {
    const store = this.current();
    if (store.kind === "cpu") {
      return store.data;
    }
    const bytes = store.kind === "webgl"
      ? await readTextureAsync(store.device, store.texture)
      : await webgpuExtension().readBuffer(store.device, store.buffer, this.meta.length * this.meta.bytes);
    return fromBytes(bytes, this.meta);
  }

  /** Frees the GPU memory of the tensor, which cannot be used afterwards. */
  public destroy(): void {
    if (this.store) {
      free(this.store);
      if (registry) {
        registry.unregister(this);
      }
      this.store = null;
    }
  }

  private current(): Store {
    if (!this.store) {
      throw new Error("The tensor was destroyed");
    }
    return this.store;
  }
}

/** The backing store of a tensor, for the backends. */
const storeOf = (t: Tensor) => (t as unknown as { current(): Store }).current();

interface IDeclaredInput {
  type: TypedArrayConstructor;
  rank: number;
  /** Undefined when only the rank was given. */
  shape?: number[];
  data?: TypedArray | Tensor;
  meta?: TensorMetadata;
}

interface ICompiled {
  script: IScript;
  /** Emitted on demand: GLSL by WebGL version, WGSL, the CPU kernel source. */
  glsl: { [version: number]: { code: string; functions: IShaderFunction[] } };
  wgsl?: { code: string; functions: string[] } | Error;
  js?: string;
}

const NAME = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/;
const INTERPOLATE = /\$([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*?)(__(?:coords_index|coords|access_index|access_coords|index_coords))?(?![A-Za-z0-9_])/g;
/** Transpiled programs and compiled CPU kernels kept, by source. */
const CACHE = 64;
const transpiled = new Map<string, ICompiled>();
const kernels = new Map<string, Kernel>();

function remember<T>(cache: Map<string, T>, key: string, make: () => T): T {
  let value = cache.get(key);
  if (value === undefined) {
    value = make();
    if (cache.size >= CACHE) {
      cache.delete(cache.keys().next().value as string);
    }
  } else {
    cache.delete(key);
  }
  cache.set(key, value);
  return value;
}

function isType(value: unknown): value is TypedArray | TypedArrayConstructor | Tensor {
  return typeof value === "function" || ArrayBuffer.isView(value) || value instanceof Tensor;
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

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 120);

/** The GPU resources of an instance on one device. */
interface IState<T> {
  inputs: { [name: string]: T };
  output?: T;
}

export class Compute {
  /** Tagged template version of `transpile`. */
  public static Transpile(strings: TemplateStringsArray, ...values: unknown[]): Compute {
    return Compute.transpile(String.raw(strings, ...values));
  }

  /** Builds a Compute instance (inputs, output, GPU shaders and CPU kernel) from the transpiler's syntax. */
  public static transpile(code: string): Compute {
    // Emitting the CPU kernel type-checks the program: its errors are thrown here.
    const compiled = remember(transpiled, code, (): ICompiled => {
      const script = parseCode(code);
      return { script, glsl: {}, js: compileCPU(script) };
    });
    const { script } = compiled;
    const compute = new Compute();
    script.inputs.forEach(({ name, native, dimensions }) => {
      compute.input(name, transpileNative(native), dimensions);
    });
    compute.output(transpileNative(script.native), script.dimensions);
    compute.compiled = compiled;
    compute.precompile();
    return compute;
  }

  /** Metadata of a tensor of the given type and shape. */
  public static tensor(type: TypedArray | TypedArrayConstructor, shape: number[]): TensorMetadata {
    return tensor(type, shape);
  }

  /** Sets where the GPU backends come from (headless-gl and the `webgpu` package in Node.js). */
  public static configure(configuration: IConfiguration): void {
    if ("webgl" in configuration) {
      configureWebGL(configuration.webgl);
    }
    if ("webgpu" in configuration && (configuration.webgpu || extensions.webgpu)) {
      webgpuExtension().configureWebGPU(configuration.webgpu as GPU | undefined);
    }
  }

  /** Releases the shared GPU contexts, the compiled shaders and the workers; they are created again when needed. */
  public static release(): void {
    releaseWebGL();
    if (extensions.webgpu) {
      extensions.webgpu.releaseWebGPU();
    }
    if (extensions.workers) {
      extensions.workers.terminateWorkers();
    }
    transpiled.clear();
    kernels.clear();
  }

  /** How the last run went, or null before the first one. */
  public profile: IProfile | null = null;
  private glsl?: string;
  private wgslCode?: string;
  private closure?: (map: any) => number;
  private compiled?: ICompiled;
  private functions: { [name: string]: { result: string; code: string } } = {};
  private inputs: { [name: string]: IDeclaredInput } = {};
  private result: TensorMetadata = { ...tensor(Float32Array, []), length: 0 };
  /** Fragment shaders by WebGL version, until the inputs, output or code change. */
  private fragments: { [version: number]: string } = {};
  private textures = new Map<IDevice, IState<ITexture>>();
  private buffers = new Map<IGPUDevice, IState<GPUBuffer>>();
  /** Data of GPU tensors read for the current asynchronous run. */
  private resolved: { [name: string]: TypedArray } = {};

  /** Releases the textures and buffers of this instance (the shared contexts stay, see `Compute.release`). */
  public destroy(): this {
    this.textures.forEach((state, device) => {
      if (!device.gl.isContextLost()) {
        [...Object.values(state.inputs), state.output].forEach((t) => t && device.gl.deleteTexture(t.texture));
      }
    });
    this.buffers.forEach((state) => [...Object.values(state.inputs), state.output].forEach((b) => b && b.destroy()));
    this.textures.clear();
    this.buffers.clear();
    return this;
  }

  /** Adds a GLSL function `result name(params) { body }` usable by the GPU code; `code` is `(params) { body }`. */
  public function(name: string, result: string, code: string): this {
    this.functions[name] = { result, code };
    this.fragments = {};
    return this;
  }

  /** Sets the output type and/or shape (a number sets the rank only). */
  public output(...args: IOutput): this {
    let type: TypedArray | TypedArrayConstructor = this.result.constructor;
    let shape: number | number[] = this.result.shape;
    for (const arg of args.slice(0, 2)) {
      if (isType(arg)) {
        type = arg as TypedArray | TypedArrayConstructor;
      } else {
        shape = arg as number | number[];
      }
    }
    const parsed = toShape(shape);
    this.result = tensor(constructorOf(type), parsed.shape || ones(parsed.rank));
    this.fragments = {};
    return this;
  }

  /**
   * Declares an input, or supplies its data. A typed array or a Tensor gives the type and the data, a constructor the
   * type only; an array gives the shape, a number the rank only. When the shape is missing it is the declared one,
   * else a Tensor's own, else `[1, ..., data.length]` for a declared rank, else the output's shape when the data has
   * its length, else `[data.length]`.
   */
  public input(...args: IInput): this {
    const [name, ...rest] = args;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new TypeError(
        `Invalid input name ${JSON.stringify(name)}: use letters, digits and single underscores, starting with a letter`,
      );
    }
    const declared = this.inputs[name];
    let type: TypedArray | TypedArrayConstructor | Tensor | undefined;
    let shape: number | number[] | undefined;
    for (const arg of rest.slice(0, 2)) {
      if (isType(arg)) {
        type = arg;
      } else {
        shape = arg as number | number[];
      }
    }
    const fromTensor = type instanceof Tensor ? type : undefined;
    const constructor = fromTensor
      ? fromTensor.meta.constructor
      : constructorOf((type as TypedArray | TypedArrayConstructor | undefined) || (declared && declared.type) || this.result.constructor);
    const data = type && typeof type !== "function" ? type : undefined;
    const length = fromTensor ? fromTensor.meta.length : data ? (data as TypedArray).length : 0;
    let parsed: { shape?: number[]; rank: number };
    if (shape !== undefined) {
      parsed = toShape(shape);
    } else if (declared && (declared.shape || !fromTensor || declared.rank !== fromTensor.meta.rank)) {
      parsed = { shape: declared.shape, rank: declared.rank };
    } else if (fromTensor) {
      parsed = { shape: fromTensor.meta.shape, rank: fromTensor.meta.rank };
    } else if (data) {
      parsed = length === this.result.length && this.result.rank > 0
        ? { shape: this.result.shape, rank: this.result.rank }
        : { shape: [length], rank: 1 };
    } else {
      parsed = { shape: this.result.shape, rank: this.result.rank };
    }
    const input: IDeclaredInput = { type: constructor, rank: parsed.rank, shape: parsed.shape };
    const source = data || (declared && declared.type === constructor ? declared.data : undefined);
    if (source) {
      const size = source instanceof Tensor ? source.meta.length : source.length;
      const dataShape = parsed.shape || (parsed.rank === 0 ? [] : [...ones(parsed.rank - 1), size]);
      const meta = tensor(constructor, dataShape);
      if (size < meta.length) {
        if (data) {
          throw new RangeError(`Input "${name}" has ${size} items, its shape ${JSON.stringify(dataShape)} needs ${meta.length}`);
        }
      } else {
        input.data = source;
        input.meta = meta;
      }
    }
    if (!declared || declared.type !== input.type || declared.rank !== input.rank) {
      this.fragments = {};
    }
    this.inputs[name] = input;
    return this;
  }

  /** Sets the CPU closure computing the output item of `map.thread` (in place of a transpiled program's). */
  public cpu<T extends { [s: string]: number } = {}>(closure: (map: ICPUMap<T>) => number): this {
    this.closure = closure;
    return this;
  }

  /**
   * Sets the GLSL body of `float userCode(int thread)` (`int` for integer outputs) and precompiles it. It replaces a
   * transpiled program's GLSL, and its WGSL unless `wgsl` gives one.
   */
  public gpu(code: string): this {
    this.glsl = code;
    this.fragments = {};
    this.precompile();
    return this;
  }

  /** Sets the WGSL body of `fn user_code(thread: i32) -> f32` (`i32` for integer outputs), for WebGPU. */
  public wgsl(code: string): this {
    this.wgslCode = code;
    return this;
  }

  /** Runs the computation and returns the output, or a Tensor with `keep`. WebGPU needs `runAsync`. */
  public run(options: IRunOptions & { keep: true }): Tensor;
  public run(options?: IRunOptions): TypedArray;
  public run(options: IRunOptions = {}): TypedArray | Tensor {
    const started = now();
    const profile = this.start(options);
    const order = this.plan(options, profile);
    try {
      for (let i = 0; ; i++) {
        try {
          return this.finish(profile, started, order[i] === "gpu" ? this.runWebGL(options, profile) : this.runCPU(options, profile));
        } catch (e) {
          if (i === order.length - 1) {
            throw e;
          }
          profile.reason += `; the ${order[i].toUpperCase()} failed (${message(e)})`;
        }
      }
    } catch (e) {
      return this.failed(options, profile, started, e);
    }
  }

  /** Runs the computation without blocking (WebGPU, WebGL 2 reads, CPU workers) and resolves with the output. */
  public runAsync(options: IRunOptions & { keep: true }): Promise<Tensor>;
  public runAsync(options?: IRunOptions): Promise<TypedArray>;
  public async runAsync(options: IRunOptions = {}): Promise<TypedArray | Tensor> {
    const started = now();
    const profile = this.start(options);
    const order = this.plan(options, profile);
    try {
      for (let i = 0; ; i++) {
        try {
          const result = order[i] === "gpu" ? await this.runGPUAsync(options, profile) : await this.runCPUAsync(options, profile);
          return this.finish(profile, started, result);
        } catch (e) {
          if (i === order.length - 1) {
            throw e;
          }
          profile.reason += `; the ${order[i].toUpperCase()} failed (${message(e)})`;
        }
      }
    } catch (e) {
      return this.failed(options, profile, started, e);
    } finally {
      this.resolved = {};
    }
  }

  private start(options: IRunOptions): IProfile {
    return { runtime: "cpu", backend: "cpu", reason: `runtime "${options.runtime || "fastest"}"`, compile: 0, upload: 0, run: 0, read: 0, total: 0, threads: 1 };
  }

  private finish<T>(profile: IProfile, started: number, result: T): T {
    profile.total = now() - started;
    this.profile = profile;
    return result;
  }

  private failed(options: IRunOptions, profile: IProfile, started: number, error: unknown): TypedArray | Tensor {
    profile.reason += `; failed (${message(error)})`;
    this.finish(profile, started, null);
    if (options.safe === false) {
      throw error;
    }
    const zeros = new this.result.constructor(this.result.length);
    return options.keep ? new Tensor(this.result, { kind: "cpu", data: zeros }) : zeros;
  }

  /** The runtimes to try, in order; records why in the profile. */
  private plan(options: IRunOptions, profile: IProfile): Array<"gpu" | "cpu"> {
    const runtime = options.runtime || "fastest";
    if (runtime === "gpu" || runtime === "cpu") {
      return [runtime];
    }
    if (runtime === "fallback") {
      return ["gpu", "cpu"];
    }
    const names = Object.keys(this.inputs);
    const resident = names.find((name) => {
      const data = this.inputs[name].data;
      return data instanceof Tensor && data.location !== "cpu";
    });
    if (resident) {
      profile.reason = `input "${resident}" is on the GPU`;
      return ["gpu", "cpu"];
    }
    const threshold = options.threshold || 4096;
    const sizes = names.map((name): [string, number] => {
      const meta = this.inputs[name].meta;
      return [`input "${name}"`, meta ? meta.length * meta.bytes : 0];
    });
    sizes.push(["the output", this.result.length * this.result.bytes]);
    const large = sizes.find(([, size]) => size > threshold);
    profile.reason = large
      ? `${large[0]} has ${large[1]} bytes, over the threshold of ${threshold}`
      : `no input or output is over the threshold of ${threshold} bytes`;
    return large ? ["gpu", "cpu"] : ["cpu", "gpu"];
  }

  private names() {
    return Object.keys(this.inputs);
  }

  private data(name: string): { data: TypedArray | Tensor; meta: TensorMetadata } {
    const input = this.inputs[name];
    if (!input.data || !input.meta) {
      throw new Error(`Input "${name}" has no data`);
    }
    return { data: this.resolved[name] || input.data, meta: input.meta };
  }

  /** The values of an input on the CPU. */
  private values(name: string): TypedArray {
    const { data } = this.data(name);
    return data instanceof Tensor ? data.read() : data;
  }

  /** Reads the GPU tensors among the inputs that `keep` (a location) cannot use directly. */
  private async resolve(keep: (location: Tensor["location"]) => boolean) {
    for (const name of this.names()) {
      const data = this.inputs[name].data;
      if (data instanceof Tensor && data.location !== "cpu" && !keep(data.location)) {
        this.resolved[name] = await data.readAsync();
      }
    }
  }

  /** Replaces the `$name...` interpolates of GPU code by the input helpers. */
  private parse(code: string): string {
    return code.replace(INTERPOLATE, (match: string, name: string, kind?: string) => {
      if (!Object.prototype.hasOwnProperty.call(this.inputs, name)) {
        return match;
      }
      const helper = (prefix: string) => inputName(prefix, name);
      switch (kind) {
        case "__coords":
          return `${helper("X")}(thread)`;
        case "__access_index":
          return helper("V");
        case "__access_coords":
          return helper("C");
        case "__index_coords":
          return helper("X");
        case "__coords_index":
          return helper("Y");
        default:
          return `${helper("V")}(thread)`;
      }
    });
  }

  /** Compiles the GPU code on the default WebGL context, when there is one (errors are thrown by the runs). */
  private precompile() {
    try {
      const device = getDevice();
      if (device) {
        getProgram(device, this.fragment(device.version));
      }
    } catch (e) {
      // compiled again (and the error thrown) when the GPU runs
    }
  }

  private shaderInputs() {
    return this.names().map((name) => {
      const { type, rank } = this.inputs[name];
      if (rank < 1) {
        throw new Error(`Input "${name}" has rank 0: the GPU needs a rank of at least 1`);
      }
      return { name, constructor: type, rank };
    });
  }

  /** The fragment shader for a WebGL version. */
  private fragment(version: 1 | 2): string {
    if (!this.fragments[version]) {
      const compiled = this.compiled;
      let emitted = { code: "return float(thread);", functions: [] as IShaderFunction[] };
      if (this.glsl !== undefined) {
        emitted = { code: this.glsl, functions: [] };
      } else if (compiled) {
        emitted = compiled.glsl[version] || (compiled.glsl[version] = emitGLSL(compiled.script, version));
      }
      const functions = [
        ...emitted.functions.map((f) => ({ ...f, code: this.parse(f.code) })),
        ...Object.keys(this.functions).map((name) => ({ name, result: this.functions[name].result, code: this.parse(this.functions[name].code) })),
      ];
      this.fragments[version] = fragmentShader(this.shaderInputs(), this.result, functions, this.parse(emitted.code), version);
    }
    return this.fragments[version];
  }

  private runWebGL(options: IRunOptions, profile: IProfile): TypedArray | Tensor {
    const { device, output } = this.drawWebGL(options, profile);
    if (options.keep) {
      return new Tensor(this.result, { kind: "webgl", device, texture: output });
    }
    const started = now();
    const result = fromBytes(readTexture(device, output), this.result);
    profile.read = now() - started;
    return result;
  }

  /** Renders the output on the WebGL context of the backend option. */
  private drawWebGL(options: IRunOptions, profile: IProfile): { device: IDevice; output: ITexture } {
    if (options.backend === "webgpu") {
      throw new Error("WebGPU runs with runAsync()");
    }
    const version = options.backend === "webgl" ? 1 : options.backend === "webgl2" ? 2 : undefined;
    const device = getDevice(version);
    if (!device) {
      throw new Error(`${options.backend === "webgl2" ? "WebGL 2" : "WebGL"} is not available`);
    }
    profile.runtime = "gpu";
    profile.backend = device.version === 2 ? "webgl2" : "webgl";
    let started = now();
    const program = getProgram(device, this.fragment(device.version));
    profile.compile = now() - started;
    started = now();
    let state = this.textures.get(device);
    if (!state) {
      state = { inputs: {} };
      this.textures.set(device, state);
    }
    const textures = state.inputs;
    const bound = this.names().map((name) => {
      const { data, meta } = this.data(name);
      if (data instanceof Tensor) {
        const store = storeOf(data);
        if (store.kind === "webgl" && store.device === device) {
          return { name, meta, texture: store.texture };
        }
      }
      const bytes = toBytes(this.values(name), meta);
      let texture = textures[name];
      if (texture && texture.width === meta.width && texture.height === meta.height) {
        writeTexture(device, texture, bytes);
      } else {
        if (texture) {
          device.gl.deleteTexture(texture.texture);
        }
        texture = textures[name] = createTexture(device, meta.width, meta.height, bytes);
      }
      return { name, meta, texture };
    });
    profile.upload = now() - started;
    started = now();
    const { width, height } = this.result;
    let output = state.output;
    const fresh = !output || output.width !== width || output.height !== height;
    if (fresh) {
      if (output) {
        device.gl.deleteTexture(output.texture);
      }
      output = createTexture(device, width, height);
    }
    // A kept output belongs to its tensor: the next run renders into a new texture.
    state.output = options.keep ? undefined : output;
    draw(device, program, bound, output as ITexture, fresh);
    profile.run = now() - started;
    return { device, output: output as ITexture };
  }

  /** WebGPU (with WGSL, unless another backend is asked), else WebGL. */
  private async runGPUAsync(options: IRunOptions, profile: IProfile): Promise<TypedArray | Tensor> {
    const wgsl = this.wgslBody();
    const backend = options.backend;
    let reason = backend === undefined && wgsl instanceof Error ? `; WebGPU skipped (${wgsl.message})` : "";
    if (backend === "webgpu" || (backend === undefined && !(wgsl instanceof Error))) {
      try {
        if (wgsl instanceof Error) {
          throw wgsl;
        }
        const gpu = await webgpuExtension().getGPU();
        if (!gpu) {
          throw new Error("WebGPU is not available");
        }
        return await this.runWebGPU(gpu, wgsl, options, profile);
      } catch (e) {
        if (backend === "webgpu") {
          throw e;
        }
        reason = `; WebGPU failed (${message(e)})`;
      }
    }
    await this.resolve((location) => location === "webgl" || location === "webgl2");
    const { device, output } = this.drawWebGL(options, profile);
    profile.reason += reason;
    if (options.keep) {
      return new Tensor(this.result, { kind: "webgl", device, texture: output });
    }
    const started = now();
    const result = fromBytes(await readTextureAsync(device, output), this.result);
    profile.read = now() - started;
    return result;
  }

  /** The WGSL of the program, or the reason it has none. */
  private wgslBody(): { code: string; functions: string[] } | Error {
    const extension = extensions.webgpu;
    if (!extension) {
      return new Error("WebGPU is not part of compute.js/lite");
    }
    if (this.wgslCode !== undefined) {
      return { code: this.wgslCode, functions: [] };
    }
    const compiled = this.compiled;
    if (!compiled || this.glsl !== undefined) {
      return new Error("The program has no WGSL: transpile it, or give it with wgsl()");
    }
    if (!compiled.wgsl) {
      try {
        compiled.wgsl = extension.emitWGSL(compiled.script);
      } catch (e) {
        compiled.wgsl = e instanceof Error ? e : new Error(String(e));
      }
    }
    return compiled.wgsl;
  }

  private async runWebGPU(gpu: IGPUDevice, wgsl: { code: string; functions: string[] }, options: IRunOptions, profile: IProfile) {
    const { computeShader, getPipeline, createBuffer, writeBuffer, dispatch, readBuffer } = webgpuExtension();
    await this.resolve((location) => location === "webgpu");
    profile.runtime = "gpu";
    profile.backend = "webgpu";
    let started = now();
    const inputs = this.shaderInputs().map(({ name }) => ({ name, meta: this.data(name).meta }));
    const source = computeShader(inputs, this.result, wgsl.functions.map((f) => this.parse(f)), this.parse(wgsl.code));
    const pipeline = await getPipeline(gpu, source, inputs.length);
    profile.compile = now() - started;
    started = now();
    let state = this.buffers.get(gpu);
    if (!state) {
      state = { inputs: {} };
      this.buffers.set(gpu, state);
    }
    const owned = state.inputs;
    const buffers = inputs.map(({ name, meta }) => {
      const { data } = this.data(name);
      if (data instanceof Tensor) {
        const store = storeOf(data);
        if (store.kind === "webgpu" && store.device === gpu) {
          return store.buffer;
        }
      }
      const bytes = toBytes(this.values(name), meta);
      let buffer = owned[name];
      if (!buffer || buffer.size < bytes.byteLength) {
        if (buffer) {
          buffer.destroy();
        }
        buffer = owned[name] = createBuffer(gpu, bytes.byteLength);
      }
      writeBuffer(gpu, buffer, bytes);
      return buffer;
    });
    profile.upload = now() - started;
    started = now();
    const size = this.result.length * this.result.bytes;
    let output = state.output;
    if (!output || output.size < Math.max(4, Math.ceil(size / 4) * 4)) {
      if (output) {
        output.destroy();
      }
      output = createBuffer(gpu, size);
    }
    state.output = options.keep ? undefined : output;
    dispatch(gpu, pipeline, [...buffers, output], Math.ceil(this.result.length / (4 / this.result.bytes)));
    profile.run = now() - started;
    if (options.keep) {
      return new Tensor(this.result, { kind: "webgpu", device: gpu, buffer: output });
    }
    started = now();
    const result = fromBytes(await readBuffer(gpu, output, size), this.result);
    profile.read = now() - started;
    return result;
  }

  /** The source of the CPU kernel of a transpiled program, unless a closure replaces it. */
  private kernelSource(): string | undefined {
    const compiled = this.compiled;
    if (this.closure || !compiled) {
      return undefined;
    }
    return compiled.js || (compiled.js = compileCPU(compiled.script));
  }

  /** The inputs of a CPU kernel. */
  private kernelInputs(): { [name: string]: IKernelInput } {
    const inputs: { [name: string]: IKernelInput } = {};
    this.names().forEach((name) => {
      const { meta } = this.data(name);
      inputs[name] = { d: this.values(name), m: meta.length - 1, s: meta.shape, t: meta.strides };
    });
    return inputs;
  }

  private runCPU(options: IRunOptions, profile: IProfile): TypedArray | Tensor {
    profile.runtime = "cpu";
    profile.backend = "cpu";
    profile.threads = 1;
    const started = now();
    const source = this.kernelSource();
    const output = new this.result.constructor(this.result.length);
    if (source) {
      const script = (this.compiled as ICompiled).script;
      // Without eval (a strict Content Security Policy), the same kernel built from closures.
      remember(kernels, source, () => (canEvaluate() ? kernel(source) : closureKernel(script)))(this.kernelInputs(), output, 0, output.length);
    } else {
      this.runClosure(output);
    }
    profile.run = now() - started;
    return options.keep ? new Tensor(this.result, { kind: "cpu", data: output }) : output;
  }

  private async runCPUAsync(options: IRunOptions, profile: IProfile): Promise<TypedArray | Tensor> {
    await this.resolve(() => false);
    const source = this.kernelSource();
    const { length } = this.result;
    const workers = extensions.workers;
    // The workers compile the kernel source: they need eval too.
    const threads = source && workers && canEvaluate() ? options.threads || (length >= 65536 ? await workers.cores() : 1) : 1;
    if (threads <= 1 || !source || !workers) {
      return this.runCPU(options, profile);
    }
    profile.runtime = "cpu";
    profile.backend = "cpu";
    profile.threads = Math.min(threads, length);
    const started = now();
    let output: TypedArray;
    try {
      output = await workers.parallel(source, this.kernelInputs(), this.result.constructor, length, profile.threads);
    } catch (e) {
      // Workers may be forbidden (a Content Security Policy without blob: workers) or fail to start.
      profile.reason += `; the workers failed (${message(e)})`;
      return this.runCPU(options, profile);
    }
    profile.run = now() - started;
    return options.keep ? new Tensor(this.result, { kind: "cpu", data: output }) : output;
  }

  /** Runs the closure of `cpu()` for every output item. */
  private runClosure(output: TypedArray) {
    const closure = this.closure || (() => 0);
    const inputs = this.names().map((name) => {
      const { meta } = this.data(name);
      const data = this.values(name);
      const value = (index: number) => data[clampIndex(meta, index)];
      return {
        name: "$" + name,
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
    for (let thread = 0; thread < output.length; thread++) {
      const map: Record<string, unknown> = { ...statics, thread };
      for (const input of inputs) {
        map[input.name] = input.value(thread);
        map[input.name + "__coords"] = getCoords(input.meta, thread);
      }
      output[thread] = closure(map);
    }
  }
}

export default Compute;
