import type { TensorMetadata, TypedArray, TypedArrayConstructor, Vector } from "./compute";

/** Highest tensor rank: vectors and GLSL structs go up to 8 components. */
export const MAX_RANK = 8;

const COORDS = ["x", "y", "z", "w", "i"];

/** Name of the vector component holding dimension `i`: x, y, z, w, i, i1, i2, i3. */
export function getCoord(i: number): string {
  return i < COORDS.length ? COORDS[i] : "i" + (i - COORDS.length + 1);
}

type Entry = readonly [
  TypedArrayConstructor,
  TensorMetadata["typed"],
  TensorMetadata["native"],
  1 | 2 | 4,
];

const ENTRIES: Entry[] = [
  [Float32Array, "float", "float", 4],
  [Int8Array, "int8", "int", 1],
  [Uint8Array, "uint8", "uint", 1],
  [Int16Array, "int16", "int", 2],
  [Uint16Array, "uint16", "uint", 2],
  [Int32Array, "int32", "int", 4],
  [Uint32Array, "uint32", "uint", 4],
];

/** The typed array constructor of a typed array or of a constructor, or a TypeError for anything else. */
export function constructorOf(type: TypedArray | TypedArrayConstructor): TypedArrayConstructor {
  const C = typeof type === "function" ? type : ArrayBuffer.isView(type) ? type.constructor : undefined;
  for (const entry of ENTRIES) {
    if (entry[0] === C) {
      return entry[0];
    }
  }
  const name = C && typeof C === "function" ? C.name : String(type);
  throw new TypeError(
    `Unsupported tensor type ${name}: use Float32Array, Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array or Uint32Array`,
  );
}

/** The 2D grid (one cell per item) holding `length` items, as square as possible. */
export function grid(length: number) {
  const cells = Math.max(1, length);
  const width = Math.max(1, Math.floor(Math.sqrt(cells)));
  return { width, height: Math.ceil(cells / width) };
}

export function tensor(type: TypedArray | TypedArrayConstructor, shape: number[]): TensorMetadata {
  const constructor = constructorOf(type);
  if (!Array.isArray(shape) || shape.some((d) => !Number.isInteger(d) || d < 0)) {
    throw new RangeError(`Invalid tensor shape ${JSON.stringify(shape)}: expected an array of non-negative integers`);
  }
  if (shape.length > MAX_RANK) {
    throw new RangeError(`Tensor rank ${shape.length} exceeds the maximum of ${MAX_RANK}`);
  }
  const [, typed, native, bytes] = ENTRIES.find((e) => e[0] === constructor) as Entry;
  const precision = bytes === 1 ? "low" : bytes === 2 ? "medium" : "high";
  const length = shape.reduce((p, c) => p * c, 1);
  // A texel holds 4 bytes: 4 int8, 2 int16 or 1 float / int32.
  const { width, height } = grid(Math.ceil(length / (4 / bytes)));
  const strides: number[] = [];
  for (let i = shape.length - 1; i >= 0; i--) {
    strides[i] = i === shape.length - 1 ? 1 : shape[i + 1] * strides[i + 1];
  }
  return {
    constructor,
    typed,
    native,
    precision,
    shader: native === "float" ? "float" : "int",
    rank: shape.length,
    bytes,
    shape: shape.slice(),
    length,
    width,
    height,
    strides,
  };
}

/** Shape of the given rank whose dimensions are all 1. */
export function ones(rank: number): number[] {
  return Array.from({ length: rank }, () => 1);
}

/** Coordinates of a flat index. */
export function getCoords(meta: TensorMetadata, index: number): Vector<number> {
  const vector: Record<string, number> = {};
  let rest = index;
  for (let i = 0; i < meta.rank; i++) {
    const div = meta.strides[i] === 0 ? 0 : Math.floor(rest / meta.strides[i]);
    rest -= div * meta.strides[i];
    vector[getCoord(i)] = div;
  }
  return vector as Vector<number>;
}

function clamp(value: number, max: number) {
  const v = Math.trunc(+value) || 0;
  return v < 0 ? 0 : v > max ? max : v;
}

/** Flat index of coordinates, each clamped into its dimension (like the GPU does). */
export function getIndex(meta: TensorMetadata, coords: Vector<number>): number {
  let index = 0;
  for (let i = 0; i < meta.rank; i++) {
    const c = (coords as unknown as Record<string, number>)[getCoord(i)];
    index += clamp(c, meta.shape[i] - 1) * meta.strides[i];
  }
  return index;
}

/** Flat index clamped into the tensor. */
export function clampIndex(meta: TensorMetadata, index: number): number {
  return clamp(index, meta.length - 1);
}
