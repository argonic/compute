import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Compute from "../src/compute";
import { clampIndex, constructorOf, getCoord, getCoords, getIndex, grid, ones, tensor } from "../src/tensor";

describe("tensor", () => {
  it("computes the metadata of a float tensor", () => {
    assert.deepEqual(tensor(Float32Array, [2, 3, 5]), {
      constructor: Float32Array,
      typed: "float",
      native: "float",
      precision: "high",
      shader: "float",
      rank: 3,
      bytes: 4,
      shape: [2, 3, 5],
      length: 30,
      width: 5,
      height: 6,
      strides: [15, 5, 1],
    });
  });

  const cases: Array<[any, string, string, string, number]> = [
    [Int8Array, "int8", "int", "low", 1],
    [Uint8Array, "uint8", "uint", "low", 1],
    [Int16Array, "int16", "int", "medium", 2],
    [Uint16Array, "uint16", "uint", "medium", 2],
    [Int32Array, "int32", "int", "high", 4],
    [Uint32Array, "uint32", "uint", "high", 4],
    [Float32Array, "float", "float", "high", 4],
  ];
  for (const [C, typed, native, precision, bytes] of cases) {
    it(`maps ${C.name} to ${typed}`, () => {
      const meta = tensor(C, [10]);
      assert.equal(meta.typed, typed);
      assert.equal(meta.native, native);
      assert.equal(meta.precision, precision);
      assert.equal(meta.bytes, bytes);
      assert.equal(meta.shader, native === "float" ? "float" : "int");
      assert.equal(meta.constructor, C);
    });
    it(`accepts a ${C.name} instance`, () => {
      assert.equal(tensor(new C(3), [3]).constructor, C);
    });
  }

  it("packs 4 int8 or 2 int16 items per texel", () => {
    // 100 int8 items: 25 texels in a 5x5 texture
    assert.deepEqual([tensor(Int8Array, [100]).width, tensor(Int8Array, [100]).height], [5, 5]);
    // 100 int16 items: 50 texels in a 7x8 texture
    assert.deepEqual([tensor(Int16Array, [100]).width, tensor(Int16Array, [100]).height], [7, 8]);
    // 100 floats: 100 texels in a 10x10 texture
    assert.deepEqual([tensor(Float32Array, [100]).width, tensor(Float32Array, [100]).height], [10, 10]);
  });

  it("always has room for every item", () => {
    for (const C of [Int8Array, Int16Array, Float32Array]) {
      for (let length = 0; length < 300; length++) {
        const meta = tensor(C, [length]);
        assert.ok(meta.width * meta.height * (4 / meta.bytes) >= length, `${C.name} ${length}`);
        assert.ok(meta.width >= 1 && meta.height >= 1);
      }
    }
  });

  it("handles empty and scalar shapes", () => {
    const empty = tensor(Float32Array, [0]);
    assert.equal(empty.length, 0);
    assert.deepEqual([empty.width, empty.height], [1, 1]);
    const scalar = tensor(Float32Array, []);
    assert.equal(scalar.length, 1);
    assert.equal(scalar.rank, 0);
    assert.deepEqual(scalar.strides, []);
  });

  it("computes row-major strides", () => {
    assert.deepEqual(tensor(Float32Array, [4]).strides, [1]);
    assert.deepEqual(tensor(Float32Array, [2, 3]).strides, [3, 1]);
    assert.deepEqual(tensor(Float32Array, [2, 3, 4, 5, 6, 7, 8, 9]).strides, [181440, 60480, 15120, 3024, 504, 72, 9, 1]);
  });

  it("copies the shape", () => {
    const shape = [2, 2];
    const meta = tensor(Float32Array, shape);
    shape[0] = 5;
    assert.deepEqual(meta.shape, [2, 2]);
  });

  it("rejects unsupported types", () => {
    assert.throws(() => tensor(Float64Array as any, [1]), /Unsupported tensor type Float64Array/);
    assert.throws(() => tensor(Uint8ClampedArray as any, [1]), /Unsupported tensor type Uint8ClampedArray/);
    assert.throws(() => tensor([1, 2] as any, [1]), TypeError);
    assert.throws(() => constructorOf(Array as any), /Unsupported tensor type Array/);
  });

  it("rejects invalid shapes", () => {
    assert.throws(() => tensor(Float32Array, [-1]), RangeError);
    assert.throws(() => tensor(Float32Array, [1.5]), RangeError);
    assert.throws(() => tensor(Float32Array, [NaN]), RangeError);
    assert.throws(() => tensor(Float32Array, 3 as any), RangeError);
    assert.throws(() => tensor(Float32Array, ones(9)), /rank 9 exceeds/);
  });

  it("is exposed as Compute.tensor", () => {
    assert.deepEqual(Compute.tensor(Uint8Array, [3, 3]), tensor(Uint8Array, [3, 3]));
  });
});

describe("coordinates", () => {
  it("names the components x, y, z, w, i, i1, i2, i3", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(getCoord), ["x", "y", "z", "w", "i", "i1", "i2", "i3"]);
  });

  it("converts indexes to coordinates and back for every rank", () => {
    for (let rank = 1; rank <= 8; rank++) {
      const shape = Array.from({ length: rank }, (_, i) => (i % 3) + 2);
      const meta = tensor(Float32Array, shape);
      for (let index = 0; index < meta.length; index++) {
        const coords = getCoords(meta, index);
        assert.equal(Object.keys(coords).length, rank);
        assert.equal(getIndex(meta, coords), index);
      }
    }
  });

  it("gives the coordinates of an index", () => {
    const meta = tensor(Float32Array, [2, 3, 4]);
    assert.deepEqual(getCoords(meta, 0), { x: 0, y: 0, z: 0 });
    assert.deepEqual(getCoords(meta, 23), { x: 1, y: 2, z: 3 });
    assert.deepEqual(getCoords(meta, 13), { x: 1, y: 0, z: 1 });
  });

  it("clamps coordinates into each dimension", () => {
    const meta = tensor(Float32Array, [2, 3]);
    assert.equal(getIndex(meta, { x: -5, y: 1 } as any), 1);
    assert.equal(getIndex(meta, { x: 9, y: 9 } as any), 5);
    assert.equal(getIndex(meta, { x: 1.9, y: 0.5 } as any), 3);
    assert.equal(getIndex(meta, { x: NaN } as any), 0);
  });

  it("uses every dimension of a rank 1 tensor longer than 1", () => {
    const meta = tensor(Float32Array, [10]);
    assert.equal(getIndex(meta, { x: 7 } as any), 7);
  });

  it("clamps flat indexes", () => {
    const meta = tensor(Float32Array, [4]);
    assert.deepEqual([-1, 0, 3, 4, 100].map((i) => clampIndex(meta, i)), [0, 0, 3, 3, 3]);
  });

  it("makes square grids", () => {
    assert.deepEqual(grid(0), { width: 1, height: 1 });
    assert.deepEqual(grid(1), { width: 1, height: 1 });
    assert.deepEqual(grid(10), { width: 3, height: 4 });
    assert.deepEqual(grid(16), { width: 4, height: 4 });
  });
});
