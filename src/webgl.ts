import type { TensorMetadata, TypedArray, TypedArrayConstructor } from "./compute";
import { getCoord, grid, ones, tensor } from "./tensor";

export const littleEndian = new Uint16Array(new Uint8Array([0xaa, 0xbb]).buffer)[0] === 0xbbaa;

/** Loops are bounded (WebGL 1 requires it): this many iterations at most, on the CPU too. */
export const MAX_ITERATIONS = 8388608;

export interface IShaderInput {
  name: string;
  constructor: TypedArrayConstructor;
  rank: number;
}

export interface IShaderFunction {
  name: string;
  result: string;
  code: string;
}

export interface IProgram {
  signature: string;
  program: WebGLProgram;
  vertex: WebGLShader;
  fragment: WebGLShader;
  textures: WebGLTexture[];
  buffer: WebGLBuffer;
}

function rightPad(a: string, size: number): string {
  return size <= a.length ? a : a + " ".repeat(size - a.length);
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
  const lines = shaderLines.map((line, n) => rightPad((n + 1).toString(), pad) + line);
  const maxLineLength = lines.reduce((max, line) => Math.max(max, line.length), 0);
  console.log(lines.slice(0, lineNumber - 1).join("\n"));
  console.log(shaderInfoLog.split("\n")[0]);
  console.log(
    `%c ${rightPad(lines[lineNumber - 1] || "", maxLineLength)}`,
    "border:1px solid red; background-color:#e3d2d2; color:#a61717",
  );
  console.log(lines.slice(lineNumber).join("\n"));
}

const CONTEXT_OPTIONS: WebGLContextAttributes = {
  alpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: false,
  preserveDrawingBuffer: true,
  powerPreference: "high-performance",
};

/** A WebGL context on an OffscreenCanvas (workers included) or a DOM canvas, or null. */
export function createContext(): WebGLRenderingContext | null {
  const g = globalThis as { OffscreenCanvas?: new (w: number, h: number) => OffscreenCanvas; document?: Document };
  if (typeof g.OffscreenCanvas === "function") {
    try {
      const gl = new g.OffscreenCanvas(1, 1).getContext("webgl", CONTEXT_OPTIONS);
      if (gl) {
        return gl as WebGLRenderingContext;
      }
    } catch (e) {
      // fall back to a DOM canvas
    }
  }
  if (g.document && typeof g.document.createElement === "function") {
    return g.document.createElement("canvas").getContext("webgl", CONTEXT_OPTIONS);
  }
  return null;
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

const VERTEX = `attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position * 2.0 - 1.0, 0.0, 1.0);
}`;

const STRUCT_SIZES = [1, 5, 6, 7, 8];

function structs() {
  const out: string[] = [];
  for (const prefix of ["ivec", "vec"]) {
    const type = prefix === "ivec" ? "int" : "float";
    for (const size of STRUCT_SIZES) {
      const fields = Array.from({ length: size }, (_, i) => `${type} ${getCoord(i)};`).join(" ");
      out.push(`struct ${prefix}${size} { ${fields} };`);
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

function inputHelpers({ name, constructor, rank }: IShaderInput) {
  const meta = tensor(constructor, ones(rank));
  const signed = meta.native === "int" ? "true" : "false";
  const decode = meta.native === "float"
    ? "rgbaToFloat(color)"
    : meta.bytes === 1
      ? `rgbaToLowInt(color, index - (index / 4) * 4, ${signed})`
      : meta.bytes === 2
        ? `rgbaToMediumInt(color, index - (index / 2) * 2, ${signed})`
        : "rgbaToHighInt(color)";
  return {
    uniforms: [
      `uniform sampler2D u_${name};`,
      `uniform int u_${name}_width;`,
      `uniform int u_${name}_height;`,
      `uniform int u_${name}_length;`,
      `uniform ivec${rank} u_${name}_shape;`,
      `uniform ivec${rank} u_${name}_strides;`,
    ],
    functions: `${meta.shader} ${name}SampleIndex(int index) {
  index = clampIndex(index, u_${name}_length);
  vec4 color = texel(index / ${4 / meta.bytes}, u_${name}, u_${name}_width, u_${name}_height);
  return ${decode};
}
int ${name}CoordsToIndex(ivec${rank} coords) {
  return coordsToIndex${rank}(coords, u_${name}_strides, u_${name}_shape);
}
ivec${rank} ${name}IndexToCoords(int index) {
  return indexToCoords${rank}(index, u_${name}_strides);
}
${meta.shader} ${name}SampleCoords(ivec${rank} coords) {
  return ${name}SampleIndex(${name}CoordsToIndex(coords));
}`,
  };
}

const ENCODE_DECODE = `int clampIndex(int i, int length) {
  return i < 0 ? 0 : i >= length ? length - 1 : i;
}
int imod(int x, int y) {
  return x - y * (x / y);
}
int wrapMod(int v, int m) {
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
  int lo = byteAt(c, littleEndian ? z * 2 : z * 2 + 1);
  int hi = byteAt(c, littleEndian ? z * 2 + 1 : z * 2);
  int v = lo + hi * 256;
  return (s && v >= 32768) ? v - 65536 : v;
}
int rgbaToHighInt(vec4 c) {
  vec4 b = floor(c * 255.0 + 0.5);
  if (!littleEndian) {
    b = b.abgr;
  }
  float hi = b.a >= 128.0 ? b.a - 256.0 : b.a;
  return int(b.r) + int(b.g) * 256 + int(b.b) * 65536 + int(hi) * 16777216;
}
float rgbaToFloat(vec4 c) {
  vec4 b = floor(c * 255.0 + 0.5);
  if (!littleEndian) {
    b = b.abgr;
  }
  float s = b.a >= 128.0 ? -1.0 : 1.0;
  float e = mod(b.a, 128.0) * 2.0 + floor(b.b / 128.0);
  float m = mod(b.b, 128.0) * 65536.0 + b.g * 256.0 + b.r;
  if (e == 0.0) {
    return s * m * exp2(-149.0);
  }
  return s * (1.0 + m / 8388608.0) * exp2(e - 127.0);
}
vec4 lowIntToRgba(int v) {
  return vec4(0.0, 0.0, 0.0, float(wrapMod(v, 256))) / 255.0;
}
vec4 mediumIntToRgba(int v) {
  int m = wrapMod(v, 65536);
  int hi = m / 256;
  return vec4(0.0, 0.0, float(hi), float(m - hi * 256)) / 255.0;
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
  return vec4(float(b3), float(hi - b3 * 256), float(b1), float(lo - b1 * 256)) / 255.0;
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
  return (littleEndian ? b : b.abgr) / 255.0;
}`;

/** Prototype of a function from its `(params) { body }` code. */
export function header(code: string): string {
  const trimmed = code.trim();
  const brace = trimmed.indexOf("{");
  return (brace === -1 ? trimmed : trimmed.slice(0, brace)).trim();
}

export function fragmentShader(
  inputs: IShaderInput[],
  output: TensorMetadata,
  functions: IShaderFunction[],
  code: string,
): string {
  const ranks = [...new Set(inputs.map((i) => i.rank))].sort();
  const helpers = inputs.map(inputHelpers);
  const encode = output.shader === "float"
    ? "floatToRgba"
    : output.precision === "low"
      ? "lowIntToRgba"
      : output.precision === "medium"
        ? "mediumIntToRgba"
        : "highIntToRgba";
  return `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
precision highp int;
#else
precision mediump float;
precision mediump int;
#endif
const bool littleEndian = ${littleEndian};
uniform vec2 u_resolution;
${structs()}
${helpers.map((h) => h.uniforms.join("\n")).join("\n")}
${ENCODE_DECODE}
${ranks.map(rankHelpers).join("\n")}
${helpers.map((h) => h.functions).join("\n")}
${functions.map((f) => `${f.result} ${f.name}${header(f.code)};`).join("\n")}
${functions.map((f) => `${f.result} ${f.name}${f.code.trim()}`).join("\n")}
${output.shader} userCode(int thread) {
${code}
}
void main() {
  int thread = int(floor(gl_FragCoord.x)) + int(floor(gl_FragCoord.y)) * int(u_resolution.x);
  gl_FragColor = ${encode}(userCode(thread));
}
`;
}

export function releaseProgram(gl: WebGLRenderingContext, state: IProgram | null) {
  if (state === null) {
    return;
  }
  state.textures.forEach((t) => gl.deleteTexture(t));
  gl.deleteBuffer(state.buffer);
  gl.deleteShader(state.vertex);
  gl.deleteShader(state.fragment);
  gl.deleteProgram(state.program);
}

export function compileProgram(
  gl: WebGLRenderingContext,
  signature: string,
  inputs: IShaderInput[],
  source: string,
): IProgram {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX);
  let fragment: WebGLShader;
  try {
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, source);
  } catch (e) {
    gl.deleteShader(vertex);
    throw e;
  }
  const program = gl.createProgram();
  if (program === null) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    throw new Error("WebGL program cannot be created");
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  const buffer = gl.createBuffer();
  const state: IProgram = { signature, program, vertex, fragment, textures: [], buffer: buffer as WebGLBuffer };
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    releaseProgram(gl, state);
    throw new Error(`WebGL program cannot be linked: ${log}`);
  }
  if (buffer === null) {
    releaseProgram(gl, state);
    throw new Error("WebGL buffer cannot be created");
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
  for (let index = 0; index < inputs.length; index++) {
    const texture = gl.createTexture();
    if (texture === null) {
      releaseProgram(gl, state);
      throw new Error(`WebGL texture #${index} cannot be created`);
    }
    state.textures.push(texture);
    gl.activeTexture(gl.TEXTURE0 + index);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.uniform1i(gl.getUniformLocation(program, `u_${inputs[index].name}`), index);
  }
  return state;
}

function uniformIvec(gl: WebGLRenderingContext, program: WebGLProgram, name: string, values: number[]) {
  if (values.length >= 2 && values.length <= 4) {
    const location = gl.getUniformLocation(program, name);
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
  values.forEach((v, i) => gl.uniform1i(gl.getUniformLocation(program, `${name}.${getCoord(i)}`), v));
}

/** Uploads an input's data (padded to its texture) and shape. */
export function uploadTensor(
  gl: WebGLRenderingContext,
  state: IProgram,
  name: string,
  index: number,
  data: TypedArray,
  meta: TensorMetadata,
) {
  const { program } = state;
  gl.uniform1i(gl.getUniformLocation(program, `u_${name}_width`), meta.width);
  gl.uniform1i(gl.getUniformLocation(program, `u_${name}_height`), meta.height);
  gl.uniform1i(gl.getUniformLocation(program, `u_${name}_length`), meta.length);
  uniformIvec(gl, program, `u_${name}_shape`, meta.shape);
  uniformIvec(gl, program, `u_${name}_strides`, meta.strides);
  const size = meta.width * meta.height * 4;
  const bytes = new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, meta.length * meta.bytes));
  let pixels = bytes;
  if (bytes.length !== size) {
    pixels = new Uint8Array(size);
    pixels.set(bytes.subarray(0, size));
  }
  gl.activeTexture(gl.TEXTURE0 + index);
  gl.bindTexture(gl.TEXTURE_2D, state.textures[index]);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, meta.width, meta.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
}

/** Draws one pixel per output item and reads them back. */
export function draw(gl: WebGLRenderingContext, state: IProgram, output: TensorMetadata): Uint8Array {
  const { width, height } = grid(output.length);
  const canvas = gl.canvas;
  canvas.width = width;
  canvas.height = height;
  if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) {
    throw new Error(`WebGL cannot allocate a ${width}x${height} drawing buffer`);
  }
  const { program } = state;
  gl.useProgram(program);
  gl.viewport(0, 0, width, height);
  gl.bindBuffer(gl.ARRAY_BUFFER, state.buffer);
  const position = gl.getAttribLocation(program, "a_position");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.uniform2f(gl.getUniformLocation(program, "u_resolution"), width, height);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return pixels;
}

/** Decodes the pixels written by the fragment shader (one item per pixel). */
export function convertPixels(pixels: Uint8Array, meta: TensorMetadata): TypedArray {
  const { length } = meta;
  if (meta.shader === "float") {
    return new Float32Array(pixels.buffer, pixels.byteOffset, length).slice();
  }
  const out = new meta.constructor(length);
  for (let i = 0; i < length; i++) {
    const p = i * 4;
    out[i] = meta.bytes === 1
      ? pixels[p + 3]
      : meta.bytes === 2
        ? pixels[p + 3] | (pixels[p + 2] << 8)
        : pixels[p + 3] | (pixels[p + 2] << 8) | (pixels[p + 1] << 16) | (pixels[p] << 24);
  }
  return out;
}
