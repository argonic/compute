# Compute.js

[![npm (scoped)](https://img.shields.io/npm/v/compute.js.svg)](https://www.npmjs.com/package/compute.js)  ![DUB](https://img.shields.io/dub/l/vibe-d.svg)   [![Prettier code style](https://img.shields.io/badge/code%20style-prettier-ff69b4.svg)](https://github.com/argonic/compute) [![JavaScript Style Guide](https://img.shields.io/badge/code_style-standard-brightgreen.svg)](https://standardjs.com) ![npm](https://img.shields.io/npm/dw/compute.js) [![contributions welcome](https://img.shields.io/badge/contributions-welcome-brightgreen.svg?style=flat)](https://github.com/dwyl/esta/issues)

## About the author
Made with ❤️ by Zakaria Chabihi [![Build Status](https://img.shields.io/badge/patreon-%24-green)](https://www.patreon.com/argonic) [![Build Status](https://img.shields.io/badge/buy%20me%20coffee-%24-green)](https://www.buymeacoffee.com/argonic) 

## Table of contents
1. [Introduction](#introduction)
1. [Tensors](#tensors)
1. [Features](#features)
1. [How does it work](#how-does-it-work)
1. [Installation](#installation)
1. [Get started](#get-started)
1. [Example](#example)
1. [Input interpolates](#input-interpolates)
1. [Backends, chaining and profiles](#backends-chaining-and-profiles)
1. [Using the transpiler](#using-the-transpiler)
1. [Methods](#methods)
1. [Tensor metadata](#tensor-metadata)
1. [API](#api)
1. [Development](#development)
1. [License](#license)
## Introduction
Compute.js is an open-source hardware accelerated Typescript library for tensor computation, it supports GPGPU (General purpose computing on GPUs) with fallback to regular javascript.

Compute.js allows you to parallelize computation on GPU and expose current thread tensor value and a bunch of helper methods, It also automaticallly computes tensor's metadata such as rank, stride, bytes length and texture matrix.

## Tensors
Tensors are multidimensional vector spaces that maps in a (multi-)linear manner to vectors, scalars, and other tensors to a resulting tensor.

## Features
- Zero dependency codebase, typed for TypeScript
- Lightweight: about 76 kB minified, 28 kB gzipped with every backend; `compute.js/lite` (no WebGPU, no CPU workers)
  is 62 kB minified, 23 kB gzipped
- Four backends: WebGPU, WebGL 2, WebGL 1 and the CPU (on several threads through web workers or `worker_threads`)
- Transpile one program to GLSL (WebGL 1 and 2), WGSL (WebGPU) and a JavaScript kernel
- Chain computations on the GPU: an output kept as a `Tensor` feeds other instances without leaving the GPU
- Asynchronous runs (`runAsync`) that do not block on the GPU or on the CPU
- Shaders compiled once and shared by every instance, failures included
- Profiles: what ran, why, and how long each step took
- GPU in Node.js through headless-gl and the `webgpu` package
- Compute tensor's metadata
- Efficient packing: 4 int8 or 2 int16 per texel or word, inputs and outputs alike
- Smartly fallback to CPU if data size threshold is faster on CPU
- Expose current tensor value and helper accessors on every backend
- Runs in web workers through `OffscreenCanvas`, and under a strict Content Security Policy (no eval needed)

## How does it work
Compute.js parallelize the work on gpu according the expected output shape. On WebGL each fragment (pixel) of the output
texture holds 4 bytes of the output: one float or 32 bit integer, 2 int16 or 4 int8. On WebGPU a compute shader writes
the output's words in a storage buffer. Inputs are uploaded the same way, as the little-endian bytes of their typed
arrays (big-endian machines swap the bytes of each item on the way in and out).

A `thread` variable is exposed on both CPU and GPU compute programs, which refers to the current output index which is within `0` and `output.length - 1`.

We also expose input interpolates for every input on both CPU and GPU programs so you can write your custom logic.

## Installation
To get started using Compute.js first install it
```
$ npm install compute.js
```
Import Compute.js
```typescript
import Compute from "compute.js"; // ES modules (or: import { Compute } from "compute.js")
const Compute = require("compute.js"); // CommonJS
```
or load the browser build, which defines the `Compute` global
```html
<script src="https://unpkg.com/compute.js"></script>
```

| File | Use |
|------|-----|
| `build/compute.mjs` | ES module (`import`, bundlers) |
| `build/compute.js` | CommonJS (`require`) |
| `build/compute.min.js` | Browser global `Compute` |
| `build/compute.d.ts`, `build/compute.d.mts` | Typings (CommonJS, ES module) |
| `build/lite.mjs`, `build/lite.js`, `build/lite.min.js`, `build/lite.d.ts`, `build/lite.d.mts` | The same for `compute.js/lite` |

Every file ships with its source map.

### Lite build
`compute.js/lite` has the same API without WebGPU and the CPU workers: WebGL 2, WebGL and the CPU on the calling thread.
It is about a fifth smaller.
```typescript
import Compute from "compute.js/lite";
```
```html
<script src="https://unpkg.com/compute.js/build/lite.min.js"></script>
```
`runAsync` skips WebGPU (the profile says why) and the `threads` option is ignored; `backend: "webgpu"` and
`Compute.configure({ webgpu })` throw.

### GPU in Node.js
Node.js has no GPU of its own: give Compute.js headless-gl (WebGL 1) and the `webgpu` package (Dawn), which are optional
and installed separately. Without them the CPU runs everything.
```
$ npm install gl webgpu
```
```typescript
import Compute from "compute.js";
import gl from "gl";
import { create, globals } from "webgpu";

Object.assign(globalThis, globals);
Compute.configure({ webgl: gl, webgpu: create([]) });
// ...
Compute.release(); // frees the contexts, the device and the workers
```

## Get started
Construct a Compute instance
```typescript
const instance = new Compute();
```
Define an input shape

You may add as many inputs as you want
```typescript
instance.input("input", Uint8Array, [2, 5, 3]); // this creates a tensor name "input" with a shape of [2, 5, 3] using an Uint8Array
```
Define the output shape
```typescript
instance.output(Uint8Array, [2, 5, 3]); // this defines the output tensor with a shape of [2, 5, 3] using an Uint8Array
```
Define the CPU fallback compute function
```typescript
instance.cpu<{ input: 3 }>(({ $input }) => {
    return $input;
});
```
Define the GPU compute function
```typescript
instance.gpu(`return $input;`);
```
Supply the input values
```typescript
const input = new Uint8Array(5 * 3 * 2).map((_, i) =>
    Math.floor(Math.random() * 100)
);
instance.input("input", input); // keeps the declared shape [2, 5, 3]
```
Execute the computation
```typescript
const output = instance.run(); // output would be the same as input
```

## Example
```typescript
const input = new Uint8Array(5 * 3 * 2).map((_, i) =>
    Math.floor(Math.random() * 100)
);
const result = new Compute()
    .input("input", Uint8Array, [5, 3, 2])
    .output(Float32Array, [5, 3, 2])
    .cpu<{ input: 3 }>(({ $input }) => {
        return $input;
    })
    .gpu(`return float($input);`)
    .input("input", input)
    .run(); // would return a Float32Array with the same values from input
```

## Input interpolates
| Interpolate | Explanation | Type |
|-----|----|----|
| $NAME | get value on current thread | `Int` or `Float` (Value) |
| $NAME__coords | get coordinates on current thread | `Vector` |
| $NAME__access_index | input accessor helper using array index | `(index) => Value` |
| $NAME__access_coords | input accessor helper using coordinates | `(coords) => Value` |
| $NAME__coords_index | coordinates to index helper | `(coords) => Int` |
| $NAME__index_coords | index to coordinates helper | `(index) => Vector` |

Vectors have the components `x`, `y`, `z`, `w`, `i`, `i1`, `i2` and `i3`, one per dimension (up to 8). Reads outside of
an input are clamped to its edges, on the GPU and on the CPU alike: `$NAME` on a thread beyond the input reads its last
item, `$NAME__access_coords` clamps each coordinate into its dimension.

## Backends, chaining and profiles
`run()` uses WebGL 2, else WebGL 1, else the CPU. `runAsync()` resolves with the output without blocking: it tries
WebGPU first for programs that have WGSL (transpiled programs, or WGSL given with `wgsl()`), then WebGL (WebGL 2 reads
through a pixel buffer and a fence), and runs transpiled programs on several CPU threads. The `backend` option forces one
GPU backend: `"webgpu"`, `"webgl2"` or `"webgl"`.
```typescript
// averages each pixel with the ones above and below it (coords.x is the row)
const blur = Compute.transpile(`f32[1024, 1024] (f32[1024, 1024] image) {
    ivec2 c = @image.coords;
    return (@image.access_coords(c - ivec2(1, 0)) + @image + @image.access_coords(c + ivec2(1, 0))) / 3.0;
}`);
const output = await blur.input("image", pixels).runAsync();
const cpu = await blur.runAsync({ runtime: "cpu", threads: 4 }); // 4 workers
```
### Chaining on the GPU
`keep: true` returns a `Tensor` that stays where it was computed: a WebGL texture, a WebGPU buffer or a CPU array. Given as
an input, it feeds the next instance directly, and the `fastest` runtime then picks the GPU.
```typescript
const a = Compute.transpile("f32[4096] (f32[4096] x) { return @x * 2.0; }").input("x", data);
const b = Compute.transpile("f32[4096] (f32[4096] y) { return sqrt(@y); }");
const tensor = await a.runAsync({ keep: true }); // stays on the GPU
const result = await b.input("y", tensor).runAsync();
tensor.destroy(); // frees the GPU memory now (garbage collection frees it otherwise)
```
`tensor.read()` (WebGL and CPU tensors) and `tensor.readAsync()` (every tensor) return its values. A tensor of another
backend is read back and uploaded again.
### Profiles
`instance.profile` tells how the last run went:
```typescript
blur.run({ threshold: 1024 });
blur.profile;
// { runtime: "gpu", backend: "webgl2", reason: 'input "image" has 4194304 bytes, over the threshold of 1024',
//   compile: 0, upload: 3.1, run: 0.2, read: 12.4, total: 15.9, threads: 1 }
```
`reason` gives the fallbacks too: `'runtime "fallback"; the GPU failed (WebGL is not available)'`. Durations are in
milliseconds; `compile` is 0 when the shader came from the cache shared by every instance.

## Using the transpiler
Compute.js ships with a lightweight transpile-only code parser which returns a `Compute` instance with its GLSL, WGSL and CPU kernel and input/output shapes configured
```typescript
const instance = Compute.transpile(`
f32(3) (f32(3) input) {
    i8 acc = 0;
    for (i8 a = 0; a < 10; a++) {
        acc = a % 2 < 1 ? 0 : acc + a;
    }
    return float(acc);
}
`);
// or, with interpolated values
const instance = Compute.Transpile`
f32[${size}] () {
    return float(thread) * ${factor};
}
`;
```
A program is made of optional functions, then a header and a body. The header gives the output type and its rank
`(3)` or shape `[5, 2, 3]`, then the inputs: `f32(3) input` or `input f32(3)`. Shapes given as a rank only are completed
later with `instance.output(shape)` and `instance.input(name, data)`.

Both programs follow GLSL semantics: integer divisions truncate, `%` of floats is `x - y * floor(x / y)`, values stored in
integer variables are truncated, and loops stop after 8388608 iterations.

### Using interpolates
Compute.js adopts a different sugar syntax on its transpiler, to refer to an interpolate simply remplace the `$` with an `@` and `__` with a `.` such as `$name__coords` will become `@name.coords`. Interpolates are usable in functions too.
### Supported primitives
| Primitive | Equivalent | WebGL | WebGPU |
|-----|----|----|----|
| f32 (or `float`) | Float32 | float | f32 |
| i32 (or `int`) | Int32 | int | i32 |
| i16 | Int16 | int | i32 |
| i8 | Int8 | int | i32 |
| u32 | Uint32 | int | i32 |
| u16 | Uint16 | int | i32 |
| u8 | Uint8 | int | i32 |
| bool | Boolean | bool | bool |
| vecN\<f32\> (or `vecN`) | VecN | vecN | vecN\<f32\> |
| vecN\<iN\> (or `ivecN`) | VecN | ivecN | vecN\<i32\> |

`N` goes from 1 to 8; `vec1` and `vec5` to `vec8` are structs on the GPU, where only their components can be computed.
Vector components are read and written with `.x` (or `#x`), and `.r`, `.g`, `.b`, `.a`, `.s`, `.t`, `.p`, `.q` for the
first four. Swizzles of 2 to 4 of these read several components at once (`v.zyx`, `c.rg`, repeats allowed) and write
them (`v.xy = vec2(1.0, 2.0);`, `v.zx += 1.0;`, no repeats), on `vec2` to `vec4` and `ivec2` to `ivec4`.

Arrays of a fixed size hold scalars or vectors: `f32 weights[4] = {0.1, 0.2, 0.3, 0.4};` (missing items are zeros),
`vec2 points[3];`. Their items are read and written with an index expression, `weights[i] += 1.0;`, clamped into the
array as input reads are; an array is read item by item only (no copies or comparisons of whole arrays).
### Supported functions
Compute.js transpiler support the following funcions:
`not`, `length`, `normalize`, `distance`, `dot`, `cross`, `reflect`, `pow`, `exp`, `exp2`, `log`, `log2`, `sqrt`, `inversesqrt`, `floor`, `ceil`, `fract`, `round`, `trunc`, `abs`, `sign`, `min`, `max`, `clamp`, `mix`, `step`, `smoothstep`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan` (`atan(y, x)` too), `radians`, `degrees`, `color`, `mult`, `div`, `mod`, `plus`, `minus`, `lt`, `lte`, `gt`, `gte`, `eq`, `neq`, `and`, `or`, `float`, `int`, `bool` in addition to `vecN` and `ivecN` constructors and your own functions.

`color(vec4)` reads the float whose 4 bytes are the given normalized color. `round` rounds halves up (`floor(x + 0.5)`)
on every backend.
### Supported expressions
Compute.js transpiler support the following expressions, from the lowest precedence to the highest:
- Ternary operator `a ? b : c`
- Logical `||` then `&&`
- Equality `==` and `!=`
- Comparison `<`, `<=`, `>` and `>=`
- Additive `+` and `-`, then multiplicative `*`, `/` and `%`
- Unary `!`, `-` and `+`
- Power `^`
- Increments `++` and `--` (prefix and postfix), calls and parentheses

Integers mixed with floats are converted to floats, as in JavaScript (the GLSL code gets the conversions it needs).
### Supported declarations
Compute.js transpiler support the following declarations:
- Variables, with or without a value: `f32 a = 1.0;`, `vec3 v;`, and arrays: `i32 counts[8];`
- Assignments: `=`, `+=`, `-=`, `*=`, `/=` and `%=`, to variables, components, swizzles and array items
- For loops (each part optional: `for (;;)`) and `while` loops
- Conditions with `else if` and `else` (braces are optional around a single statement)
- Break, continue and return statements
- `//` and `/* */` comments
### Not supported yet
Compute.js transpiler support a subset of the GLSL syntax, yet it doesn't support:
- Other builtin functions (matrices, derivatives, textures)
- Structs, matrices and arrays of arrays
- Swizzles of swizzles (`v.xy.x`) and swizzles of `vec5` to `vec8`
- `do ... while` loops and `switch`

The CPU kernel of a transpiled program is generated JavaScript, compiled with `new Function`. Where eval is forbidden
(a Content Security Policy without `'unsafe-eval'`), the same kernel is built from closures instead: it gives the same
results, more slowly, on the calling thread (the workers need eval too).

### Fully featured example
```c
f32 custom_add(f32 a, f32 b) {
    return a + b;
}
f32 custom_add_mult(f32 a, f32 b) {
    return custom_add(a, b) * custom_add(a, b);
}
f32[5, 2, 3] (f32[5, 2, 3] left, right i8[5, 2, 3]) {
    f32 acc = 0.0;
    f32 l = @left;
    vec3<i8> r = @right.coords;
    vec3<i8> r_s = r + ivec3(1);
    i8 r_v = @right.access_coords(r_s);
    for (i8 a = 0; a < 10; a++) {
        if (a % 3 == 0) {
            continue;
        }
        if (a > 5) {
            break;
        }
        acc = a % 2 < 1 ? acc : custom_add_mult(acc, a);
        acc += l + r.x;
    }
    return acc + l + float(r_v);
}
```
## Methods
### `Compute.prototype.input`
____
#### `Compute.prototype.input(name: string, type: TypedArray | TypedArrayConstructor, shape: number | number[]): Compute;`
#### `Compute.prototype.input(name: string, shape: number | number[], type: TypedArray | TypedArrayConstructor): Compute;`
#### `Compute.prototype.input(name: string, shape: number | number[]): Compute;`
#### `Compute.prototype.input(name: string, type: TypedArray | TypedArrayConstructor): Compute;`

Defines a input named `input` with a type `TypedArrayConstructor` with a shape of `shape`.

If `type` is a `TypedArray` or a `Tensor` then its data will be uploaded (a GPU tensor of the backend that runs is used in
place) otherwise it will be used to define the tensor type.

If `shape` is a `number` it will be used to infer tensor's dimensions otherwise it shape dimensions will be uploaded to the shader.

When the shape is missing it is the declared one; else a Tensor's own; else `[1, ..., data.length]` when only a rank was declared; else the
output's shape when the data has the output's length; else `[data.length]`. Data shorter than its shape is refused.

* `name`: input name: letters, digits and single underscores, starting with a letter (it is used in GLSL names).
* `type`: a typed array, a `Tensor` or a typed array constructor (`Float32Array`, `Int8Array`, `Uint8Array`, `Int16Array`, `Uint16Array`, `Int32Array` or `Uint32Array`).
* `shape`: a 1D array of dimensions shapes (up to 8 dimensions)

`return`: *this* object.

### `Compute.prototype.output`
____
#### `Compute.prototype.output(type: TypedArray | TypedArrayConstructor, shape: number | number[]): Compute;`
#### `Compute.prototype.output(shape: number | number[], type: TypedArray | TypedArrayConstructor): Compute;`
#### `Compute.prototype.output(type: TypedArray | TypedArrayConstructor): Compute;`
#### `Compute.prototype.output(shape: number | number[]): Compute;`

Defines the output a type `TypedArrayConstructor` with a shape of `shape`

A missing type or shape keeps the current one. If `shape` is a `number` it only sets the rank (every dimension is 1).

* `type`: a typed array or a typed array constructor.
* `shape`: a 1D array of dimensions shapes

`return`: *this* object.

### `Compute.prototype.function`
____
#### `Compute.prototype.function(name: string, result: string, code: string): Compute;`

Defines a custom shader function with `name` and a return value of `result` and a function body of `code`

* `name`: input name must be a compatible GLSL variable name.
* `result`: a valid GLSL function return type
* `code`: the GLSL parameters and body, `(float a, float b) { return a + b; }`; interpolates are replaced as in `gpu`

`return`: *this* object.

### `Compute.prototype.gpu`
____
#### `Compute.prototype.gpu(syntax: string): Compute;`

Defines the GPU compute shader of the current thread, the body of `float userCode(int thread)` (or `int userCode(int thread)`), and precompiles it when WebGL is available.

This shader must return a `float` if you were expecting a Float32Array output and must return an `int` value if otherwise.

* `syntax`: the compute shader syntax, interpolates *that starts with a dollar sign will be replaced automatically*

`return`: *this* object.

### `Compute.prototype.wgsl`
____
#### `Compute.prototype.wgsl(syntax: string): Compute;`

Defines the WebGPU compute code of the current thread, the body of `fn user_code(thread: i32) -> f32` (`-> i32` for
integer outputs). Interpolates are replaced as in `gpu`. Without it, `runAsync` runs the WGSL of transpiled programs,
and skips WebGPU for programs given with `gpu` only.

`return`: *this* object.

### `Compute.prototype.cpu`
____
#### `Compute.prototype.cpu<T extends {[s: string]: number} = {}>(closure: (map: IMethodsMap<T> & {thread: number}) => number): Compute;`

Defines the CPU compute closure of the current thread. `T` maps each input name to its rank, which types the interpolates.

* `map`: this object supplies the current thread in addition to the current input interpolate values

`return`: *this* object.

### `Compute.prototype.run`
____
#### `Compute.prototype.run(options?: IRunOptions): TypedArray;`
#### `Compute.prototype.run(options: IRunOptions & { keep: true }): Tensor;`

Execute the compute kernel (WebGL 2, WebGL or the CPU) and returns a TypedArray

* `runtime`: execution runtime, `"fastest"` by default
* `threshold`: slow GPU data size threshold, in bytes, 4096 by default
* `safe`: when `true` (default), a failure returns an output filled with zeros instead of throwing
* `keep`: returns a `Tensor` that stays where it was computed (see [chaining](#chaining-on-the-gpu))
* `backend`: the only GPU backend to use: `"webgl2"` or `"webgl"` (`"webgpu"` needs `runAsync`)
* `threads`: CPU threads of `runAsync` for transpiled programs; every core by default for outputs of 65536 items or
  more, else 1. Where workers cannot start (or eval is forbidden), the calling thread runs the kernel, and the profile
  says why. In Node.js (and cross-origin isolated pages) inputs and output go through shared memory that is reused from
  one run to the next; idle workers do not keep a Node.js process alive

| runtime | explanation |
|---------|-------|
| `gpu`     | Runs the kernel on GPU exclusively |
| `cpu`     | Runs the kernel on CPU exclusively |
| `fallback`| Runs the kernel on GPU then on CPU if GPU fails |
| `fastest`| if an input or the output is larger than threshold run the kernel on GPU otherwise run it on the CPU, then fall back to the other one |

`return`: TypedArray.

### `Compute.prototype.runAsync`
____
#### `Compute.prototype.runAsync(options?: IRunOptions): Promise<TypedArray>;`
#### `Compute.prototype.runAsync(options: IRunOptions & { keep: true }): Promise<Tensor>;`

As `run`, without blocking: WebGPU first (programs with WGSL), then WebGL, and the CPU on worker threads.

### `Compute.prototype.destroy`
____
#### `Compute.prototype.destroy(): Compute;`

Releases the textures and buffers of this instance. The contexts, the WebGPU device and the compiled shaders are shared by
every instance and stay: `Compute.release()` frees them.

### `Compute.configure`
____
#### `Compute.configure({ webgl?, webgpu? }: IConfiguration): void;`

Sets where the GPU comes from: `webgl` creates WebGL contexts (headless-gl's default export), `webgpu` is the WebGPU
entry point (the `webgpu` package's `create([])`). `undefined` restores the browser's (`OffscreenCanvas` or a canvas,
`navigator.gpu`). See [GPU in Node.js](#gpu-in-nodejs).

### `Compute.release`
____
#### `Compute.release(): void;`

Loses the shared WebGL contexts, destroys the WebGPU device, stops the workers (freeing their shared memory) and empties
the shader and kernel caches. Everything is created again when needed.

## Tensor metadata
A call with `Compute.tensor(Float32Array, [2, 3, 5])` would compute the following values :
1. `rank`: number of dimensions
2. `shape`: depth of each dimension
3. `strides`: each dimension stride
4. `length`: total elements in tensor
5. `width`: tensor 2D texture width
6. `height`: tensor 2D texture height
7. `bytes`: bytes per element, `4` for floats and 32 bit numbers, `2` for 16 bit numbers and `1` for 8 bits numbers

## API
```typescript
type TypedArray = Int8Array | Int16Array | Int32Array | Uint8Array | Uint16Array | Uint32Array | Float32Array;
type TypedArrayConstructor = Int8ArrayConstructor | Int16ArrayConstructor | Int32ArrayConstructor | Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor | Float32ArrayConstructor;
interface TensorMetadata {
    constructor: TypedArrayConstructor;
    typed: "float" | "int8" | "uint8" | "int16" | "uint16" | "int32" | "uint32";
    native: "int" | "uint" | "float";
    precision: "low" | "medium" | "high";
    shader: "float" | "int";
    rank: number;
    bytes: 1 | 2 | 4;
    shape: number[];
    length: number;
    width: number;
    height: number;
    strides: number[];
}

type IOutput = [type: TypedArray | TypedArrayConstructor]
    | [shape: number | number[]]
    | [type: TypedArray | TypedArrayConstructor, shape: number | number[]]
    | [shape: number | number[], type: TypedArray | TypedArrayConstructor];

type IInput = [name: string, type: TypedArray | TypedArrayConstructor | Tensor]
    | [name: string, shape: number | number[]]
    | [name: string, type: TypedArray | TypedArrayConstructor | Tensor, shape: number | number[]]
    | [name: string, shape: number | number[], type: TypedArray | TypedArrayConstructor | Tensor];

type IBackend = "webgpu" | "webgl2" | "webgl";

interface IRunOptions {
    runtime?: "gpu" | "cpu" | "fallback" | "fastest";
    threshold?: number;
    safe?: boolean;
    keep?: boolean;
    backend?: IBackend;
    threads?: number;
}

interface IProfile {
    runtime: "gpu" | "cpu";
    backend: IBackend | "cpu";
    reason: string;
    compile: number;
    upload: number;
    run: number;
    read: number;
    total: number;
    threads: number;
}

interface IConfiguration {
    webgl?: (width: number, height: number, attributes?: WebGLContextAttributes) => WebGLRenderingContext | null;
    webgpu?: { requestAdapter(options?: object): Promise<unknown> };
}

class Tensor {
    readonly meta: TensorMetadata;
    readonly location: "cpu" | IBackend;
    read(): TypedArray;
    readAsync(): Promise<TypedArray>;
    destroy(): void;
}

export default class Compute {
    static Transpile(strings: TemplateStringsArray, ...values: unknown[]): Compute;
    static transpile(code: string): Compute;
    static tensor(type: TypedArray | TypedArrayConstructor, shape: number[]): TensorMetadata;
    static configure(configuration: IConfiguration): void;
    static release(): void;

    profile: IProfile | null;
    output(...args: IOutput): this;
    input(...args: IInput): this;
    function(name: string, result: string, code: string): this;
    cpu<T extends { [s: string]: number } = {}>(closure: (map: IMethodsMap<T> & { thread: number }) => number): this;
    gpu(code: string): this;
    wgsl(code: string): this;
    run(options?: IRunOptions): TypedArray;
    run(options: IRunOptions & { keep: true }): Tensor;
    runAsync(options?: IRunOptions): Promise<TypedArray>;
    runAsync(options: IRunOptions & { keep: true }): Promise<Tensor>;
    destroy(): this;
}
```

## Development
| Script | Does |
|--------|------|
| `npm run build` | Builds `build/` with esbuild (bundles) and tsc (typings) |
| `npm test` | Type checks, runs the unit tests (Node's test runner) and the browser tests |
| `npm run test:unit [filter]` | Runs the unit tests, optionally only the files whose path contains `filter`; `COMPUTE_GPU_MODULES=<node_modules with gl and webgpu>` adds the Node.js GPU tests |
| `npm run test:browser` | Runs the GPU cases in headless Chrome (WebGL, WebGL 2 and WebGPU through SwiftShader, CPU workers), then again on a page whose Content Security Policy forbids eval; skipped without Chrome, `CHROME_BIN` picks one |
| `npm run test:package` | Builds, then checks the published files, `require`, `import`, TypeScript consumers and the browser builds, of `compute.js` and `compute.js/lite` |

## Licence
_____
This code is released under the MIT license.
