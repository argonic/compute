// The full build: every backend (WebGPU, WebGL 2, WebGL, CPU workers).
import Compute from "./compute";
import { extensions } from "./extensions";
import { emitWGSL } from "./transpiler/wgsl";
import * as webgpu from "./webgpu";
import * as workers from "./workers";

extensions.webgpu = { ...webgpu, emitWGSL };
extensions.workers = workers;

export * from "./compute";
export default Compute;
