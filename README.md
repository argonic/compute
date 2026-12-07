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
- Lightweight: about 39 kB minified, 15 kB gzipped
- Transpile one program to both a WebGL shader and a CPU function
- Compute tensor's metadata
- Parallelize output computations on GPU
- Efficient input compaction (4 int8 or 2 int16 per texel)
- Fallback to CPU computation, in Node.js too
- GPU kernel precompilation
- Smartly fallback to CPU if data size threshold is faster on CPU
- Expose current tensor value both on CPU and GPU backends
- Expose helper accessors both on CPU and GPU backends
- Runs in web workers through `OffscreenCanvas`

## How does it work
Compute.js parallelize the work on gpu according the expected output shape: one fragment (pixel) per output item.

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

Every file ships with its source map.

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

## Using the transpiler
Compute.js ships with a lightweight transpile-only code parser which returns a `Compute` instance with both CPU/GPU code and input/output shapes configured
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
| Primitive | Equivalent | WebGL |
|-----|----|----|
| f32 (or `float`) | Float32 | float |
| i32 (or `int`) | Int32 | int |
| i16 | Int16 | int |
| i8 | Int8 | int |
| u32 | Uint32 | int |
| u16 | Uint16 | int |
| u8 | Uint8 | int |
| bool | Boolean | bool |
| vecN\<f32\> (or `vecN`) | VecN | vecN |
| vecN\<iN\> (or `ivecN`) | VecN | ivecN |

`N` goes from 1 to 8; `vec1` and `vec5` to `vec8` are structs on the GPU, where only their components can be computed.
Vector components are read and written with `.x` (or `#x`), and `.r`, `.g`, `.b`, `.a`, `.s`, `.t`, `.p`, `.q` for the
first four.
### Supported functions
Compute.js transpiler support the following funcions:
`not`, `length`, `normalize`, `distance`, `dot`, `pow`, `exp`, `exp2`, `log`, `log2`, `sqrt`, `floor`, `ceil`, `fract`, `abs`, `sign`, `min`, `max`, `clamp`, `mix`, `step`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `color`, `mult`, `div`, `mod`, `plus`, `minus`, `lt`, `lte`, `gt`, `gte`, `eq`, `neq`, `and`, `or`, `float`, `int`, `bool` in addition to `vecN` and `ivecN` constructors and your own functions.

`color(vec4)` reads the float whose 4 bytes are the given normalized color.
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
- Variables, with or without a value: `f32 a = 1.0;`, `vec3 v;`
- Assignments: `=`, `+=`, `-=`, `*=`, `/=` and `%=`
- For loops
- Conditions with `else if` and `else` (braces are optional around a single statement)
- Break, continue and return statements
- `//` and `/* */` comments
### Not supported yet
Compute.js transpiler support a subset of the GLSL syntax, yet it doesn't support:
- Other builtin functions
- Arrays and structs
- Swizzles of several components (`v.xy`)
- `while` loops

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

If `type` is a `TypedArray` then its data will be uploaded otherwise it will be used to define the tensor type.

If `shape` is a `number` it will be used to infer tensor's dimensions otherwise it shape dimensions will be uploaded to the shader.

When the shape is missing it is the declared one; else `[1, ..., data.length]` when only a rank was declared; else the
output's shape when the data has the output's length; else `[data.length]`. Data shorter than its shape is refused.

* `name`: input name: letters, digits and single underscores, starting with a letter (it is used in GLSL names).
* `type`: a typed array or a typed array constructor (`Float32Array`, `Int8Array`, `Uint8Array`, `Int16Array`, `Uint16Array`, `Int32Array` or `Uint32Array`).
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

### `Compute.prototype.cpu`
____
#### `Compute.prototype.cpu<T extends {[s: string]: number} = {}>(closure: (map: IMethodsMap<T> & {thread: number}) => number): Compute;`

Defines the CPU compute closure of the current thread. `T` maps each input name to its rank, which types the interpolates.

* `map`: this object supplies the current thread in addition to the current input interpolate values

`return`: *this* object.

### `Compute.prototype.run`
____
#### `Compute.prototype.run({ runtime = "fastest", threshold = 4096, safe = true }: { runtime?: "gpu" | "cpu" | "fallback" | "fastest"; threshold?: number; safe?: boolean } = {}): TypedArray;`

Execute the compute kernel and returns a TypedArray

* `runtime`: execution runtime
* `threshold`: slow GPU data size threshold, in bytes
* `safe`: when `true`, a failure returns an output filled with zeros instead of throwing

| runtime | explanation |
|---------|-------|
| `gpu`     | Runs the kernel on GPU exclusively |
| `cpu`     | Runs the kernel on CPU exclusively |
| `fallback`| Runs the kernel on GPU then on CPU if GPU fails |
| `fastest`| if an input or the output is larger than threshold run the kernel on GPU otherwise run it on the CPU, then fall back to the other one |

`return`: TypedArray.

### `Compute.prototype.destroy`
____
#### `Compute.prototype.destroy(): Compute;`

Releases the WebGL context and its resources. The next GPU run creates them again.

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

type IInput = [name: string, type: TypedArray | TypedArrayConstructor]
    | [name: string, shape: number | number[]]
    | [name: string, type: TypedArray | TypedArrayConstructor, shape: number | number[]]
    | [name: string, shape: number | number[], type: TypedArray | TypedArrayConstructor];

interface IRunOptions {
    runtime?: "gpu" | "cpu" | "fallback" | "fastest";
    threshold?: number;
    safe?: boolean;
}

export default class Compute {
    static Transpile(strings: TemplateStringsArray, ...values: unknown[]): Compute;
    static transpile(code: string): Compute;
    static tensor(type: TypedArray | TypedArrayConstructor, shape: number[]): TensorMetadata;

    output(...args: IOutput): this;
    input(...args: IInput): this;
    function(name: string, result: string, code: string): this;
    cpu<T extends { [s: string]: number } = {}>(closure: (map: IMethodsMap<T> & { thread: number }) => number): this;
    gpu(code: string): this;
    run(options?: IRunOptions): TypedArray;
    destroy(): this;
}
```

## Development
| Script | Does |
|--------|------|
| `npm run build` | Builds `build/` with esbuild (bundles) and tsc (typings) |
| `npm test` | Type checks, runs the unit tests (Node's test runner) and the browser tests |
| `npm run test:unit [filter]` | Runs the unit tests, optionally only the files whose path contains `filter` |
| `npm run test:browser` | Runs the GPU cases in headless Chrome (WebGL through SwiftShader); skipped without Chrome, `CHROME_BIN` picks one |
| `npm run test:package` | Builds, then checks the published files, `require`, `import`, TypeScript consumers and the browser build |

## Licence
_____
This code is released under the MIT license.
