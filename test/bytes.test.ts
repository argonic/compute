import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fromBytes, littleEndian, toBytes } from "../src/bytes";
import { tensor } from "../src/tensor";

/** The little-endian bytes of each item, written with a DataView. */
function little(values: number[], bytes: 2 | 4, float = false): number[] {
  const view = new DataView(new ArrayBuffer(values.length * bytes));
  values.forEach((v, i) => {
    if (float) {
      view.setFloat32(i * bytes, v, true);
    } else if (bytes === 2) {
      view.setUint16(i * bytes, v & 0xffff, true);
    } else {
      view.setUint32(i * bytes, v >>> 0, true);
    }
  });
  return [...new Uint8Array(view.buffer)];
}

describe("tensor bytes", () => {
  it("detects this machine's byte order", () => {
    assert.equal(littleEndian, new Uint8Array(new Uint32Array([1]).buffer)[0] === 1);
  });

  it("gives the GPU little-endian bytes of the tensor's items only", () => {
    const data = new Float32Array([1.5, -2, 3, 99]);
    const bytes = toBytes(data, tensor(Float32Array, [3]));
    assert.deepEqual([...bytes], little([1.5, -2, 3], 4, true));
    // a view on little-endian machines: no copy
    if (littleEndian) {
      assert.equal(bytes.buffer, data.buffer);
    }
  });

  it("swaps the bytes of each item on big-endian machines, in a copy", () => {
    const data = new Int16Array([0x0102, -2, 0x7f00]);
    const swapped = toBytes(data, tensor(Int16Array, [3]), !littleEndian);
    assert.notEqual(swapped.buffer, data.buffer);
    const native = [...new Uint8Array(data.buffer)];
    assert.deepEqual([...swapped], [native[1], native[0], native[3], native[2], native[5], native[4]]);
    const words = new Uint32Array([0x01020304, 0xa0b0c0d0]);
    const four = [...toBytes(words, tensor(Uint32Array, [2]), !littleEndian)];
    const raw = [...new Uint8Array(words.buffer)];
    assert.deepEqual(four, [raw[3], raw[2], raw[1], raw[0], raw[7], raw[6], raw[5], raw[4]]);
    // single bytes have no order
    const small = new Int8Array([1, -1]);
    assert.equal(toBytes(small, tensor(Int8Array, [2]), false).buffer, small.buffer);
  });

  it("reads little-endian bytes back into typed arrays of either byte order", () => {
    for (const order of [littleEndian, !littleEndian]) {
      for (const [C, values] of [
        [Float32Array, [0.25, -1e30, 7]],
        [Int16Array, [-32768, 1, 300]],
        [Uint16Array, [65535, 2]],
        [Int32Array, [-5, 2147483647]],
        [Uint32Array, [4294967295, 9]],
        [Uint8Array, [255, 0, 7]],
      ] as const) {
        const meta = tensor(C, [values.length]);
        const data = new C(values as unknown as number[]);
        const back = fromBytes(toBytes(data, meta, order), meta, order);
        assert.equal(back.constructor, C);
        assert.deepEqual([...back], [...data], `${C.name} ${order}`);
      }
    }
    // padded GPU bytes: only the tensor's items
    const meta = tensor(Uint16Array, [3]);
    assert.deepEqual([...fromBytes(new Uint8Array([1, 0, 2, 0, 3, 0, 9, 9]), meta, true)], [1, 2, 3]);
    assert.deepEqual([...fromBytes(new Uint8Array([1, 0, 2, 0, 3, 0, 9, 9]), meta, false)], littleEndian ? [256, 512, 768] : [1, 2, 3]);
  });
});
