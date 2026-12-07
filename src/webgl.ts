import type { TensorMetadata, TypedArrayConstructor } from "./compute";
import type { IShaderFunction } from "./transpiler/ast";
import { getCoord, ones, tensor } from "./tensor";

export interface IShaderInput {
  name: string;
  constructor: TypedArrayConstructor;
  rank: number;
}

export interface IProgram {
  program: WebGLProgram;
  uniforms: { [name: string]: WebGLUniformLocation | null };
}

/** A WebGL context shared by every instance: one per WebGL version. */
export interface IDevice {
  gl: WebGLRenderingContext;
  version: 1 | 2;
  /** Compiled programs by fragment shader source (most recently used last), and the sources that failed. */
  programs: Map<string, IProgram>;
  failures: Map<string, unknown>;
  quad: WebGLBuffer;
  fbo: WebGLFramebuffer;
  /** MAX_TEXTURE_SIZE */
  max: number;
}

/** A texture holding the bytes of a tensor, 4 per texel. */
export interface ITexture {
  texture: WebGLTexture;
  width: number;
  height: number;
}

/** Creates a WebGL context of the given size, as headless-gl's default export does. */
export type WebGLFactory = (width: number, height: number, attributes?: WebGLContextAttributes) => WebGLRenderingContext | null;

/** Programs kept per context. */
const CACHE = 64;

const CONTEXT_OPTIONS: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: false,
  preserveDrawingBuffer: false,
  powerPreference: "high-performance",
};

let factory: WebGLFactory | undefined;
/** Contexts by version: undefined when not created yet, null when unavailable. */
let devices: Array<IDevice | null | undefined> = [];

const isWebGL2 = (gl: WebGLRenderingContext) => typeof (gl as unknown as WebGL2RenderingContext).texStorage2D === "function";

/** headless-gl in Node.js (20.16 and later), when it is installed. */
function nodeFactory(): WebGLFactory | undefined {
  const p = (globalThis as { process?: { getBuiltinModule?: (name: string) => any; cwd: () => string } }).process;
  try {
    return p && p.getBuiltinModule ? p.getBuiltinModule("module").createRequire(p.cwd() + "/")("gl") : undefined;
  } catch (e) {
    return undefined;
  }
}

function canvasContext(type: "webgl" | "webgl2"): WebGLRenderingContext | null {
  const g = globalThis as { OffscreenCanvas?: new (w: number, h: number) => OffscreenCanvas; document?: Document };
  if (typeof g.OffscreenCanvas === "function") {
    try {
      const gl = new g.OffscreenCanvas(1, 1).getContext(type, CONTEXT_OPTIONS);
      if (gl) {
        return gl as WebGLRenderingContext;
      }
    } catch (e) {
      // fall back to a DOM canvas
    }
  }
  if (g.document && typeof g.document.createElement === "function") {
    return g.document.createElement("canvas").getContext(type, CONTEXT_OPTIONS) as WebGLRenderingContext | null;
  }
  return null;
}

/** Uses `create` (headless-gl in Node.js) for the WebGL contexts, or the browser's when undefined. */
export function configureWebGL(create: WebGLFactory | undefined) {
  releaseWebGL();
  factory = create;
}

/** Loses every context: the next GPU run creates them again. */
export function releaseWebGL() {
  for (const device of devices) {
    if (device) {
      const lose = device.gl.getExtension("WEBGL_lose_context");
      const destroy = device.gl.getExtension("STACKGL_destroy_context");
      if (lose) {
        lose.loseContext();
      } else if (destroy) {
        destroy.destroy();
      }
    }
  }
  devices = [];
}

function setup(gl: WebGLRenderingContext): IDevice {
  const quad = gl.createBuffer();
  const fbo = gl.createFramebuffer();
  if (!quad || !fbo) {
    throw new Error("WebGL buffers cannot be created");
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  // One triangle covering the viewport.
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
  return {
    gl,
    version: isWebGL2(gl) ? 2 : 1,
    programs: new Map(),
    failures: new Map(),
    quad,
    fbo,
    max: gl.getParameter(gl.MAX_TEXTURE_SIZE),
  };
}

/** The shared context of a WebGL version (WebGL 2, else 1, when undefined), or null without one. */
export function getDevice(version?: 1 | 2): IDevice | null {
  if (version === undefined) {
    return getDevice(2) || getDevice(1);
  }
  const current = devices[version];
  if (current && current.gl.isContextLost()) {
    devices = [];
  } else if (current !== undefined) {
    return current;
  }
  const create = factory || nodeFactory();
  if (create) {
    // One context, of whatever version the factory gives.
    const gl = create(1, 1, CONTEXT_OPTIONS);
    const device = gl ? setup(gl) : null;
    devices = [undefined, null, null];
    if (device) {
      devices[device.version] = device;
    }
    return devices[version] as IDevice | null;
  }
  const gl = canvasContext(version === 2 ? "webgl2" : "webgl");
  devices[version] = gl && isWebGL2(gl) === (version === 2) ? setup(gl) : null;
  return devices[version] as IDevice | null;
}

export function logShaderSourceAndInfoLog(shaderSource: string, shaderInfoLog: string): void {
  const match = /ERROR: [0-9]+:([0-9]+):/.exec(shaderInfoLog);
  if (match === null) {
    console.log(`Couldn't parse line number in error: ${shaderInfoLog}`);
    console.log(shaderSource);
    return;
  }
  const lineNumber = +match[1];
  const shaderLines = shaderSource.split("\n");
  const pad = shaderLines.length.toString().length + 2;
  const lines = shaderLines.map((line, n) => (n + 1).toString().padEnd(pad) + line);
  const maxLineLength = lines.reduce((max, line) => Math.max(max, line.length), 0);
  console.log(lines.slice(0, lineNumber - 1).join("\n"));
  console.log(shaderInfoLog.split("\n")[0]);
  console.log(`%c ${(lines[lineNumber - 1] || "").padEnd(maxLineLength)}`, "border:1px solid red; background-color:#e3d2d2; color:#a61717");
  console.log(lines.slice(lineNumber).join("\n"));
}

function compileShader(gl: WebGLRenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (shader === null) {
    throw new Error("WebGL shader cannot be created");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) + "";
    gl.deleteShader(shader);
    logShaderSourceAndInfoLog(source, log);
    throw new Error(`WebGL ${type === gl.VERTEX_SHADER ? "vertex" : "fragment"} shader cannot be compiled: ${log}`);
  }
  return shader;
}

/** The compiled program of a fragment shader source, from the context's cache when it is there. */
export function getProgram(device: IDevice, source: string): IProgram {
  const { gl, programs, failures } = device;
  const cached = programs.get(source);
  if (cached) {
    programs.delete(source);
    programs.set(source, cached);
    return cached;
  }
  if (failures.has(source)) {
    throw failures.get(source);
  }
  try {
    const head = device.version === 2 ? "#version 300 es\nin" : "attribute";
    const vertex = compileShader(gl, gl.VERTEX_SHADER, `${head} vec2 p;\nvoid main() {\n  gl_Position = vec4(p, 0.0, 1.0);\n}`);
    let fragment: WebGLShader;
    try {
      fragment = compileShader(gl, gl.FRAGMENT_SHADER, source);
    } catch (e) {
      gl.deleteShader(vertex);
      throw e;
    }
    const program = gl.createProgram();
    if (program === null) {
      throw new Error("WebGL program cannot be created");
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, "p");
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`WebGL program cannot be linked: ${log}`);
    }
    const compiled: IProgram = { program, uniforms: {} };
    programs.set(source, compiled);
    if (programs.size > CACHE) {
      const [oldest, evicted] = programs.entries().next().value as [string, IProgram];
      gl.deleteProgram(evicted.program);
      programs.delete(oldest);
    }
    return compiled;
  } catch (error) {
    failures.set(source, error);
    throw error;
  }
}

/** A texture of the given size, holding `bytes` (padded) when given. */
export function createTexture(device: IDevice, width: number, height: number, bytes?: Uint8Array): ITexture {
  const { gl } = device;
  if (width > device.max || height > device.max) {
    throw new Error(`A ${width}x${height} texture exceeds the WebGL limit of ${device.max}`);
  }
  const texture = gl.createTexture();
  if (texture === null) {
    throw new Error("WebGL texture cannot be created");
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  for (const parameter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) {
    gl.texParameteri(gl.TEXTURE_2D, parameter, gl.NEAREST);
  }
  for (const parameter of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) {
    gl.texParameteri(gl.TEXTURE_2D, parameter, gl.CLAMP_TO_EDGE);
  }
  const result = { texture, width, height };
  writeTexture(device, result, bytes || null);
  return result;
}

/** Replaces the bytes of a texture (padded to its size). */
export function writeTexture(device: IDevice, target: ITexture, bytes: Uint8Array | null) {
  const { gl } = device;
  const size = target.width * target.height * 4;
  let pixels = bytes;
  if (bytes && bytes.length !== size) {
    pixels = new Uint8Array(size);
    pixels.set(bytes.subarray(0, size));
  }
  gl.bindTexture(gl.TEXTURE_2D, target.texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, target.width, target.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
}

function uniform(device: IDevice, program: IProgram, name: string) {
  if (!(name in program.uniforms)) {
    program.uniforms[name] = device.gl.getUniformLocation(program.program, name);
  }
  return program.uniforms[name];
}

function uniformIvec(device: IDevice, program: IProgram, name: string, values: number[]) {
  const { gl } = device;
  if (values.length >= 2 && values.length <= 4) {
    const location = uniform(device, program, name);
    const data = new Int32Array(values);
    if (values.length === 2) {
      gl.uniform2iv(location, data);
    } else if (values.length === 3) {
      gl.uniform3iv(location, data);
    } else {
      gl.uniform4iv(location, data);
    }
    return;
  }
  // ivec1 and ivec5+ are structs: one location per field.
  values.forEach((v, i) => gl.uniform1i(uniform(device, program, `${name}.${getCoord(i)}`), v));
}

/** The GLSL names of an input: `<prefix><length>_<name>`, so that no two inputs share one. */
export const inputName = (prefix: string, name: string) => `${prefix}${name.length}_${name}`;

export interface IBoundInput {
  name: string;
  meta: TensorMetadata;
  texture: ITexture;
}

/** Binds the fbo to a texture (checking it is complete when asked). */
function attach(device: IDevice, target: ITexture, check: boolean) {
  const { gl } = device;
  gl.bindFramebuffer(gl.FRAMEBUFFER, device.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
  if (check && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error("WebGL cannot render into the output texture");
  }
}

/** Renders the program into the output texture: one texel per 4 output bytes. */
export function draw(device: IDevice, program: IProgram, inputs: IBoundInput[], output: ITexture, check: boolean) {
  const { gl } = device;
  attach(device, output, check);
  gl.viewport(0, 0, output.width, output.height);
  gl.useProgram(program.program);
  inputs.forEach(({ name, meta, texture }, unit) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture.texture);
    gl.uniform1i(uniform(device, program, inputName("T", name)), unit);
    gl.uniform1i(uniform(device, program, inputName("W", name)), texture.width);
    gl.uniform1i(uniform(device, program, inputName("H", name)), texture.height);
    gl.uniform1i(uniform(device, program, inputName("N", name)), meta.length);
    uniformIvec(device, program, inputName("S", name), meta.shape);
    uniformIvec(device, program, inputName("D", name), meta.strides);
  });
  gl.uniform1i(uniform(device, program, "u_width"), output.width);
  gl.bindBuffer(gl.ARRAY_BUFFER, device.quad);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

/** The bytes of a texture. */
export function readTexture(device: IDevice, source: ITexture): Uint8Array {
  const { gl } = device;
  attach(device, source, false);
  const pixels = new Uint8Array(source.width * source.height * 4);
  gl.readPixels(0, 0, source.width, source.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return pixels;
}

/** The bytes of a texture, read without blocking on WebGL 2 (a pixel buffer and a fence), else as readTexture. */
export function readTextureAsync(device: IDevice, source: ITexture): Promise<Uint8Array> {
  if (device.version === 1) {
    return Promise.resolve().then(() => readTexture(device, source));
  }
  const gl = device.gl as unknown as WebGL2RenderingContext;
  const size = source.width * source.height * 4;
  const buffer = gl.createBuffer();
  attach(device, source, false);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
  gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
  gl.readPixels(0, 0, source.width, source.height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) as WebGLSync;
  gl.flush();
  return new Promise((resolve, reject) => {
    const poll = () => {
      const status = gl.isContextLost() ? gl.WAIT_FAILED : gl.clientWaitSync(sync, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) {
        setTimeout(poll, 1);
        return;
      }
      gl.deleteSync(sync);
      if (status === gl.WAIT_FAILED) {
        gl.deleteBuffer(buffer);
        reject(new Error("WebGL could not read the output"));
        return;
      }
      const pixels = new Uint8Array(size);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.deleteBuffer(buffer);
      resolve(pixels);
    };
    poll();
  });
}

const STRUCT_SIZES = [1, 5, 6, 7, 8];

/** The struct vectors: vec1, vec5 to vec8 and their int versions (`fields` writes one field). */
export function structs(fields: (type: "int" | "float", name: string) => string, separator: string) {
  const out: string[] = [];
  for (const prefix of ["ivec", "vec"]) {
    for (const size of STRUCT_SIZES) {
      const list = Array.from({ length: size }, (_, i) => fields(prefix === "ivec" ? "int" : "float", getCoord(i))).join(separator);
      out.push(`struct ${prefix}${size} { ${list} };`);
    }
  }
  return out.join("\n");
}

/** `ivecN(0, ...)` */
function zero(rank: number) {
  return `ivec${rank}(${ones(rank).map(() => "0").join(", ")})`;
}

function rankHelpers(rank: number) {
  const dims = ones(rank).map((_, i) => getCoord(i));
  return `int coordsToIndex${rank}(ivec${rank} c, ivec${rank} strides, ivec${rank} shape) {
  return ${dims.map((d) => `clampIndex(c.${d}, shape.${d}) * strides.${d}`).join(" + ")};
}
ivec${rank} indexToCoords${rank}(int index, ivec${rank} strides) {
  ivec${rank} c = ${zero(rank)};
  int rest = index;
${dims.map((d) => `  c.${d} = strides.${d} == 0 ? 0 : rest / strides.${d};\n  rest -= c.${d} * strides.${d};`).join("\n")}
  return c;
}`;
}

function inputHelpers({ name, constructor, rank }: IShaderInput, version: 1 | 2) {
  const meta = tensor(constructor, ones(rank));
  const per = 4 / meta.bytes;
  const n = (prefix: string) => inputName(prefix, name);
  const signed = meta.native === "int";
  // The position of the item in its texel.
  const z = `(index - (index / ${per}) * ${per})`;
  let decode: string;
  if (version === 2) {
    const mask = meta.bytes === 1 ? 255 : 65535;
    const sign = meta.bytes === 1 ? 128 : 32768;
    decode = `uint w = word(${n("T")}, index / ${per}, ${n("W")});\n  `;
    decode += meta.native === "float"
      ? "return uintBitsToFloat(w);"
      : meta.bytes === 4
        ? "return int(w);"
        : `int v = int(w >> uint(${z} * ${meta.bytes * 8})) & ${mask};\n  return ${signed ? `(v ^ ${sign}) - ${sign}` : "v"};`;
  } else {
    decode = `vec4 color = texel(index / ${per}, ${n("T")}, ${n("W")}, ${n("H")});\n  return `;
    decode += meta.native === "float"
      ? "rgbaToFloat(color);"
      : meta.bytes === 1
        ? `rgbaToLowInt(color, ${z}, ${signed});`
        : meta.bytes === 2
          ? `rgbaToMediumInt(color, ${z}, ${signed});`
          : "rgbaToHighInt(color);";
  }
  return {
    uniforms: [
      `uniform sampler2D ${n("T")};`,
      `uniform int ${n("W")};`,
      `uniform int ${n("H")};`,
      `uniform int ${n("N")};`,
      `uniform ivec${rank} ${n("S")};`,
      `uniform ivec${rank} ${n("D")};`,
    ],
    functions: `${meta.shader} ${n("V")}(int index) {
  index = clampIndex(index, ${n("N")});
  ${decode}
}
int ${n("Y")}(ivec${rank} coords) {
  return coordsToIndex${rank}(coords, ${n("D")}, ${n("S")});
}
ivec${rank} ${n("X")}(int index) {
  return indexToCoords${rank}(index, ${n("D")});
}
${meta.shader} ${n("C")}(ivec${rank} coords) {
  return ${n("V")}(${n("Y")}(coords));
}`,
  };
}

const COMMON = `int clampIndex(int i, int length) {
  return i < 0 ? 0 : i >= length ? length - 1 : i;
}
int imod(int x, int y) {
  return x - y * (x / y);
}`;

/** WebGL 2: exact bit casts. */
const GLSL3 = `uint pack(vec4 c) {
  uvec4 b = uvec4(c * 255.0 + 0.5);
  return b.r | (b.g << 8) | (b.b << 16) | (b.a << 24);
}
uint word(sampler2D s, int i, int width) {
  return pack(texelFetch(s, ivec2(i - (i / width) * width, i / width), 0));
}
vec4 bytes(uint u) {
  return vec4(uvec4(u, u >> 8, u >> 16, u >> 24) & 255u) / 255.0;
}
float rgbaToFloat(vec4 c) {
  return uintBitsToFloat(pack(c));
}`;

/** WebGL 1: integers and floats rebuilt from their bytes with float arithmetic. */
const GLSL1 = `int wrapMod(int v, int m) {
  if (v >= 0) {
    return v - (v / m) * m;
  }
  int n = -(v + 1);
  return m - 1 - (n - (n / m) * m);
}
vec4 texel(int i, sampler2D tex, int width, int height) {
  int y = i / width;
  int x = i - y * width;
  return texture2D(tex, vec2((float(x) + 0.5) / float(width), (float(y) + 0.5) / float(height)));
}
int byteAt(vec4 c, int i) {
  float v = i == 0 ? c.r : i == 1 ? c.g : i == 2 ? c.b : c.a;
  return int(floor(v * 255.0 + 0.5));
}
int rgbaToLowInt(vec4 c, int z, bool s) {
  int v = byteAt(c, z);
  return (s && v >= 128) ? v - 256 : v;
}
int rgbaToMediumInt(vec4 c, int z, bool s) {
  int v = byteAt(c, z * 2) + byteAt(c, z * 2 + 1) * 256;
  return (s && v >= 32768) ? v - 65536 : v;
}
int rgbaToHighInt(vec4 c) {
  vec4 b = floor(c * 255.0 + 0.5);
  float hi = b.a >= 128.0 ? b.a - 256.0 : b.a;
  return int(b.r) + int(b.g) * 256 + int(b.b) * 65536 + int(hi) * 16777216;
}
float rgbaToFloat(vec4 c) {
  vec4 b = floor(c * 255.0 + 0.5);
  float s = b.a >= 128.0 ? -1.0 : 1.0;
  float e = mod(b.a, 128.0) * 2.0 + floor(b.b / 128.0);
  float m = mod(b.b, 128.0) * 65536.0 + b.g * 256.0 + b.r;
  if (e == 0.0) {
    return s * m * exp2(-149.0);
  }
  return s * (1.0 + m / 8388608.0) * exp2(e - 127.0);
}
float lowIntToByte(int v) {
  return float(wrapMod(v, 256)) / 255.0;
}
vec2 mediumIntToBytes(int v) {
  int m = wrapMod(v, 65536);
  int hi = m / 256;
  return vec2(float(m - hi * 256), float(hi)) / 255.0;
}
vec4 highIntToRgba(int v) {
  int hi;
  int lo;
  if (v >= 0) {
    hi = v / 65536;
    lo = v - hi * 65536;
  } else {
    int n = -(v + 1);
    int nh = n / 65536;
    hi = 65535 - nh;
    lo = 65535 - (n - nh * 65536);
  }
  int b3 = hi / 256;
  int b1 = lo / 256;
  return vec4(float(lo - b1 * 256), float(b1), float(hi - b3 * 256), float(b3)) / 255.0;
}
vec4 floatToRgba(float f) {
  float s = f < 0.0 ? 128.0 : 0.0;
  float a = abs(f);
  vec4 b = vec4(0.0, 0.0, 0.0, s);
  if (a > 3.4028234e38) {
    b = vec4(0.0, 0.0, 128.0, s + 127.0);
  } else if (a >= 1.1754944e-38) {
    float e = floor(log2(a));
    float m = a / exp2(e);
    if (m < 1.0) {
      e -= 1.0;
      m *= 2.0;
    }
    if (m >= 2.0) {
      e += 1.0;
      m /= 2.0;
    }
    float be = e + 127.0;
    float frac = floor((m - 1.0) * 8388608.0 + 0.5);
    float b0 = mod(frac, 256.0);
    frac = floor(frac / 256.0);
    float b1 = mod(frac, 256.0);
    frac = floor(frac / 256.0);
    b = vec4(b0, b1, frac + mod(be, 2.0) * 128.0, s + floor(be / 2.0));
  }
  return b / 255.0;
}
${["float", "vec2", "vec3", "vec4"].map((t) => `${t} ftrunc(${t} x) {\n  return sign(x) * floor(abs(x));\n}`).join("\n")}`;

/** Prototype of a function from its `(params) { body }` code. */
export function header(code: string): string {
  const trimmed = code.trim();
  const brace = trimmed.indexOf("{");
  return (brace === -1 ? trimmed : trimmed.slice(0, brace)).trim();
}

/** The code writing the texel of output items `t` to `t + 3 / bytes`: `userCode` is called once per item. */
function encode(output: TensorMetadata, version: 1 | 2) {
  const call = (k: number) => `userCode(t${k ? " + " + k : ""})`;
  if (version === 2) {
    if (output.shader === "float") {
      return `bytes(floatBitsToUint(${call(0)}))`;
    }
    if (output.bytes === 4) {
      return `bytes(uint(${call(0)}))`;
    }
    const per = 4 / output.bytes;
    const mask = output.bytes === 1 ? "255u" : "65535u";
    return `bytes(${Array.from({ length: per }, (_, k) => `(uint(${call(k)}) & ${mask}) << ${k * output.bytes * 8}`).join(" | ")})`;
  }
  if (output.shader === "float") {
    return `floatToRgba(${call(0)})`;
  }
  if (output.bytes === 4) {
    return `highIntToRgba(${call(0)})`;
  }
  return output.bytes === 2
    ? `vec4(mediumIntToBytes(${call(0)}), mediumIntToBytes(${call(1)}))`
    : `vec4(${[0, 1, 2, 3].map((k) => `lowIntToByte(${call(k)})`).join(", ")})`;
}

/** The fragment shader computing the output, for WebGL 1 (GLSL ES 1.00) or WebGL 2 (GLSL ES 3.00). */
export function fragmentShader(
  inputs: IShaderInput[],
  output: TensorMetadata,
  functions: IShaderFunction[],
  code: string,
  version: 1 | 2 = 1,
): string {
  const ranks = [...new Set(inputs.map((i) => i.rank))].sort();
  const helpers = inputs.map((i) => inputHelpers(i, version));
  const precision = version === 2
    ? "#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\nout vec4 o_color;"
    : "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\nprecision highp int;\n#else\nprecision mediump float;\nprecision mediump int;\n#endif";
  return `${precision}
uniform int u_width;
${structs((type, name) => `${type} ${name};`, " ")}
${helpers.map((h) => h.uniforms.join("\n")).join("\n")}
${COMMON}
${version === 2 ? GLSL3 : GLSL1}
${ranks.map(rankHelpers).join("\n")}
${helpers.map((h) => h.functions).join("\n")}
${functions.map((f) => `${f.result} ${f.name}${header(f.code)};`).join("\n")}
${functions.map((f) => `${f.result} ${f.name}${f.code.trim()}`).join("\n")}
${output.shader} userCode(int thread) {
${code}
}
void main() {
  int t = (int(gl_FragCoord.x) + int(gl_FragCoord.y) * u_width) * ${4 / output.bytes};
  ${version === 2 ? "o_color" : "gl_FragColor"} = ${encode(output, version)};
}
`;
}
