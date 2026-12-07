import type { TensorMetadata } from "./compute";
import { getCoord } from "./tensor";
import { inputName, structs } from "./webgl";

/** A WebGPU device shared by every instance. */
export interface IGPUDevice {
  device: GPUDevice;
  layouts: Map<number, GPUBindGroupLayout>;
  /** Pipelines by shader source (most recently used last); rejected promises stand for failures. */
  pipelines: Map<string, Promise<GPUComputePipeline>>;
  lost: boolean;
}

/** GPUBufferUsage and GPUMapMode values (their globals may be missing in Node.js). */
const MAP_READ = 1;
const COPY_SRC = 4;
const COPY_DST = 8;
const STORAGE = 128;
const CACHE = 64;

let override: GPU | undefined;
let current: Promise<IGPUDevice | null> | null = null;

/** Uses `gpu` (the `webgpu` package's `create([])` in Node.js) instead of `navigator.gpu`. */
export function configureWebGPU(gpu: GPU | undefined) {
  releaseWebGPU();
  override = gpu;
}

/** Destroys the device: the next WebGPU run creates it again. */
export function releaseWebGPU() {
  const previous = current;
  current = null;
  if (previous) {
    previous.then((d) => d && d.device.destroy(), () => undefined);
  }
}

async function create(): Promise<IGPUDevice | null> {
  const nav = (globalThis as { navigator?: { gpu?: GPU } }).navigator;
  const gpu = override || (nav && nav.gpu);
  if (!gpu) {
    return null;
  }
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) {
      return null;
    }
    const { maxStorageBuffersPerShaderStage, maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
    const device = await adapter.requestDevice({
      requiredLimits: { maxStorageBuffersPerShaderStage, maxStorageBufferBindingSize, maxBufferSize },
    });
    const result: IGPUDevice = { device, layouts: new Map(), pipelines: new Map(), lost: false };
    device.lost.then(() => {
      result.lost = true;
    });
    return result;
  } catch (e) {
    return null;
  }
}

/** The shared WebGPU device, or null without WebGPU. */
export async function getGPU(): Promise<IGPUDevice | null> {
  if (!current) {
    current = create();
  }
  const device = await current;
  if (device && device.lost) {
    current = null;
    return getGPU();
  }
  return device;
}

/** Storage bindings 0 to inputs - 1 read the inputs, binding `inputs` writes the output. */
function layout(gpu: IGPUDevice, inputs: number): GPUBindGroupLayout {
  let result = gpu.layouts.get(inputs);
  if (!result) {
    const entries: GPUBindGroupLayoutEntry[] = Array.from({ length: inputs + 1 }, (_, binding) => ({
      binding,
      visibility: 4, // GPUShaderStage.COMPUTE
      buffer: { type: binding < inputs ? "read-only-storage" : "storage" },
    }));
    result = gpu.device.createBindGroupLayout({ entries });
    gpu.layouts.set(inputs, result);
  }
  return result;
}

/** The pipeline of a compute shader, from the device's cache when it is there. */
export function getPipeline(gpu: IGPUDevice, source: string, inputs: number): Promise<GPUComputePipeline> {
  const { pipelines, device } = gpu;
  let pipeline = pipelines.get(source);
  if (pipeline) {
    pipelines.delete(source);
  } else {
    const module = device.createShaderModule({ code: source });
    pipeline = device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout(gpu, inputs)] }),
      compute: { module, entryPoint: "main" },
    }).catch(async (error) => {
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === "error").map((m) => `${m.lineNum}:${m.linePos}: ${m.message}`);
      throw new Error(`WebGPU shader cannot be compiled: ${errors.join("; ") || (error as Error).message}`);
    });
    if (pipelines.size >= CACHE) {
      pipelines.delete(pipelines.keys().next().value as string);
    }
  }
  pipelines.set(source, pipeline);
  return pipeline;
}

/** A storage buffer of at least `bytes` bytes (padded to 4), holding `data` when given. */
export function createBuffer(gpu: IGPUDevice, bytes: number, data?: Uint8Array): GPUBuffer {
  const size = Math.max(4, Math.ceil(bytes / 4) * 4);
  const buffer = gpu.device.createBuffer({ size, usage: STORAGE | COPY_SRC | COPY_DST });
  if (data) {
    writeBuffer(gpu, buffer, data);
  }
  return buffer;
}

export function writeBuffer(gpu: IGPUDevice, buffer: GPUBuffer, data: Uint8Array) {
  const size = Math.ceil(data.byteLength / 4) * 4;
  let bytes = data;
  if (size !== data.byteLength) {
    bytes = new Uint8Array(size);
    bytes.set(data);
  }
  if (size > 0) {
    gpu.device.queue.writeBuffer(buffer, 0, bytes);
  }
}

/** Runs the pipeline over `words` output words (64 per workgroup). */
export function dispatch(gpu: IGPUDevice, pipeline: GPUComputePipeline, buffers: GPUBuffer[], words: number) {
  const { device } = gpu;
  const group = device.createBindGroup({
    layout: layout(gpu, buffers.length - 1),
    entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
  });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  const groups = Math.max(1, Math.ceil(words / 64));
  const x = Math.min(groups, 65535);
  pass.dispatchWorkgroups(x, Math.ceil(groups / x));
  pass.end();
  device.queue.submit([encoder.finish()]);
}

/** The first `bytes` bytes of a buffer. */
export async function readBuffer(gpu: IGPUDevice, buffer: GPUBuffer, bytes: number): Promise<Uint8Array> {
  const size = Math.max(4, Math.ceil(bytes / 4) * 4);
  const staging = gpu.device.createBuffer({ size, usage: MAP_READ | COPY_DST });
  const encoder = gpu.device.createCommandEncoder();
  encoder.copyBufferToBuffer(buffer, 0, staging, 0, size);
  gpu.device.queue.submit([encoder.finish()]);
  await staging.mapAsync(MAP_READ);
  const data = new Uint8Array(staging.getMappedRange().slice(0, bytes));
  staging.unmap();
  staging.destroy();
  return data;
}

/** The WGSL type of the coordinates of a rank: vecN<i32>, or the ivecN struct. */
const coordsType = (rank: number) => (rank >= 2 && rank <= 4 ? `vec${rank}<i32>` : `ivec${rank}`);

function inputHelpers(name: string, meta: TensorMetadata, binding: number): string {
  const n = (prefix: string) => inputName(prefix, name);
  const per = 4 / meta.bytes;
  const type = meta.shader === "float" ? "f32" : "i32";
  const coords = coordsType(meta.rank);
  const offset = `u(i % ${per}) * ${meta.bytes * 8}u, ${meta.bytes * 8}u`;
  const decode = meta.native === "float"
    ? "bitcast<f32>(w)"
    : meta.bytes === 4
      ? "bitcast<i32>(w)"
      : meta.native === "int"
        ? `extractBits(bitcast<i32>(w), ${offset})`
        : `i32(extractBits(w, ${offset}))`;
  const dims = meta.shape.map((size, r) => ({ c: `c.${getCoord(r)}`, size, stride: meta.strides[r] }));
  const index = dims.map((d) => `min(max(${d.c}, 0), ${d.size - 1}) * ${d.stride}`).join(" + ");
  const split = dims.map((d) => (d.stride === 0 ? `  ${d.c} = 0;` : `  ${d.c} = r / ${d.stride};\n  r -= ${d.c} * ${d.stride};`));
  return `@group(0) @binding(${binding}) var<storage, read> ${n("B")}: array<u32>;
fn ${n("V")}(index: i32) -> ${type} {
  let i = min(max(index, 0), ${meta.length - 1});
  let w = ${n("B")}[i / ${per}];
  return ${decode};
}
fn ${n("Y")}(c: ${coords}) -> i32 {
  return ${index};
}
fn ${n("X")}(index: i32) -> ${coords} {
  var c: ${coords};
  var r = index;
${split.join("\n")}
  return c;
}
fn ${n("C")}(c: ${coords}) -> ${type} {
  return ${n("V")}(${n("Y")}(c));
}`;
}

/** Writes the word of output items `t` to `t + 3 / bytes`: user_code is called once per item. */
function encode(output: TensorMetadata): string {
  const call = (k: number) => `bitcast<u32>(user_code(t${k ? " + " + k : ""}))`;
  if (output.bytes === 4) {
    return call(0);
  }
  const mask = output.bytes === 1 ? "255u" : "65535u";
  return Array.from({ length: 4 / output.bytes }, (_, k) => `((${call(k)} & ${mask}) << ${k * output.bytes * 8}u)`).join(" | ");
}

/**
 * The compute shader of a program: one invocation per output word. The shapes are constants of the shader (it is
 * compiled again when they change).
 */
export function computeShader(inputs: Array<{ name: string; meta: TensorMetadata }>, output: TensorMetadata, functions: string[], code: string): string {
  const type = output.shader === "float" ? "f32" : "i32";
  const per = 4 / output.bytes;
  const words = Math.max(1, Math.ceil(output.length / per));
  return `fn u(v: i32) -> u32 {
  return u32(v);
}
${structs((t, name) => `${name}: ${t === "int" ? "i32" : "f32"}`, ", ")}
${inputs.map((input, binding) => inputHelpers(input.name, input.meta, binding)).join("\n")}
@group(0) @binding(${inputs.length}) var<storage, read_write> output_words: array<u32>;
${functions.join("\n")}
fn user_code(thread: i32) -> ${type} {
${code}
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>, @builtin(num_workgroups) n: vec3<u32>) {
  let w = g.x + g.y * n.x * 64u;
  if (w >= ${words}u) {
    return;
  }
  let t = i32(w) * ${per};
  output_words[w] = ${encode(output)};
}
`;
}
