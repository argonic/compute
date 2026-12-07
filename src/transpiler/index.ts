import type { INative } from "./ast";

export type * from "./ast";
export { compileCPU } from "./cpu";
export { emitGLSL } from "./glsl";
export { parseCode, parseExpression } from "./parse";

/** The typed array of a native type. */
export function transpileNative(native: INative) {
  switch (native) {
    case "f32":
      return Float32Array;
    case "i8":
      return Int8Array;
    case "i16":
      return Int16Array;
    case "i32":
      return Int32Array;
    case "u8":
      return Uint8Array;
    case "u16":
      return Uint16Array;
    default:
      return Uint32Array;
  }
}
