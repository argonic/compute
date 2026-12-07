import type { TensorMetadata, TypedArray } from "./compute";

/** Whether typed arrays hold their items little-endian on this machine (nearly every one does). */
export const littleEndian = new Uint16Array(new Uint8Array([0xaa, 0xbb]).buffer)[0] === 0xbbaa;

/** Reverses the bytes of every item of `size` bytes, in place. */
function swap(bytes: Uint8Array, size: number) {
  for (let i = 0; i + size <= bytes.length; i += size) {
    for (let a = i, b = i + size - 1; a < b; a++, b--) {
      const t = bytes[a];
      bytes[a] = bytes[b];
      bytes[b] = t;
    }
  }
}

/**
 * The bytes the GPU backends read for the first `meta.length` items of `data`: little-endian, as the shaders decode
 * them. A view of the data on little-endian machines, a swapped copy on the others.
 */
export function toBytes(data: TypedArray, meta: TensorMetadata, little = littleEndian): Uint8Array {
  const view = new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, meta.length * meta.bytes));
  if (little || meta.bytes === 1) {
    return view;
  }
  const copy = view.slice();
  swap(copy, meta.bytes);
  return copy;
}

/** The typed array of the first `meta.length` items of little-endian tensor bytes (as the GPU backends write them). */
export function fromBytes(bytes: Uint8Array, meta: TensorMetadata, little = littleEndian): TypedArray {
  const size = meta.length * meta.bytes;
  const copy = new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + size) as ArrayBuffer);
  if (!little && meta.bytes > 1) {
    swap(copy, meta.bytes);
  }
  return new meta.constructor(copy.buffer);
}
