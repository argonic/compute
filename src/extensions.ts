import type { emitWGSL } from "./transpiler/wgsl";
import type * as webgpu from "./webgpu";
import type * as workers from "./workers";

/**
 * The optional parts of Compute.js: the full build (src/index.ts) registers WebGPU and the CPU workers, the lite
 * build (src/lite.ts) leaves them out.
 */
export const extensions: {
  webgpu?: typeof webgpu & { emitWGSL: typeof emitWGSL };
  workers?: typeof workers;
} = {};
