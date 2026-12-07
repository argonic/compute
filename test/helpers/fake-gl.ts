import Compute, { TypedArrayConstructor } from "../../src/compute";

type Texture = { id: number; width?: number; height?: number; pixels?: Uint8Array | null };

/** A WebGL 1 context that records calls, for testing the GPU path without a GPU. */
export class FakeGL {
  public VERTEX_SHADER = 35633;
  public FRAGMENT_SHADER = 35632;
  public COMPILE_STATUS = 35713;
  public LINK_STATUS = 35714;
  public ARRAY_BUFFER = 34962;
  public STATIC_DRAW = 35044;
  public TEXTURE0 = 33984;
  public TEXTURE_2D = 3553;
  public TEXTURE_WRAP_S = 10242;
  public TEXTURE_WRAP_T = 10243;
  public TEXTURE_MIN_FILTER = 10241;
  public TEXTURE_MAG_FILTER = 10240;
  public CLAMP_TO_EDGE = 33071;
  public NEAREST = 9728;
  public RGBA = 6408;
  public UNSIGNED_BYTE = 5121;
  public FLOAT = 5126;
  public TRIANGLES = 4;
  public UNPACK_ALIGNMENT = 3317;
  public PACK_ALIGNMENT = 3333;
  public MAX_TEXTURE_SIZE = 3379;
  public FRAMEBUFFER = 36160;
  public COLOR_ATTACHMENT0 = 36064;
  public FRAMEBUFFER_COMPLETE = 36053;

  public calls: Array<[string, ...any[]]> = [];
  /** Shader sources, in compilation order. */
  public sources: string[] = [];
  /** MAX_TEXTURE_SIZE */
  public maxSize = 4096;
  public compiles = true;
  public links = true;
  /** Whether the framebuffer accepts the output texture. */
  public complete = true;
  public lost = false;
  public uniforms: { [name: string]: any } = {};
  public textures: Texture[] = [];
  /** The bytes a draw writes into the output texture (zeros by default). */
  public render: (width: number, height: number) => Uint8Array = (w, h) => new Uint8Array(w * h * 4);
  protected ids = 0;
  protected bound: Texture | null = null;
  protected attached: Texture | null = null;

  public count(name: string) {
    return this.calls.filter((c) => c[0] === name).length;
  }

  protected record(name: string, ...args: any[]) {
    this.calls.push([name, ...args]);
  }

  public isContextLost() {
    return this.lost;
  }

  public getExtension(name: string) {
    this.record("getExtension", name);
    return name === "WEBGL_lose_context" ? { loseContext: () => { this.lost = true; this.record("loseContext"); } } : null;
  }

  public getParameter(name: number) {
    return name === this.MAX_TEXTURE_SIZE ? this.maxSize : null;
  }

  public createShader(type: number) {
    this.record("createShader", type);
    return { id: ++this.ids, type, source: "" };
  }

  public shaderSource(shader: any, source: string) {
    shader.source = source;
    this.sources.push(source);
  }

  public compileShader(shader: any) {
    this.record("compileShader", shader.type);
  }

  public getShaderParameter(shader: { type: number }) {
    return shader.type === this.VERTEX_SHADER || this.compiles;
  }

  public getShaderInfoLog() {
    return "ERROR: 0:2: 'x' : syntax error";
  }

  public deleteShader(shader: any) {
    this.record("deleteShader", shader && shader.id);
  }

  public createProgram() {
    this.record("createProgram");
    return { id: ++this.ids };
  }

  public attachShader() {}

  public bindAttribLocation(_: any, index: number, name: string) {
    this.record("bindAttribLocation", index, name);
  }

  public linkProgram() {}

  public getProgramParameter() {
    return this.links;
  }

  public getProgramInfoLog() {
    return "link error";
  }

  public deleteProgram(program: any) {
    this.record("deleteProgram", program && program.id);
  }

  public useProgram(program: any) {
    this.record("useProgram", program.id);
  }

  public createBuffer() {
    return { id: ++this.ids };
  }

  public bindBuffer(_target?: number, _buffer?: unknown) {}

  public bufferData(_: number, data: Float32Array | number) {
    this.record("bufferData", typeof data === "number" ? data : [...data]);
  }

  public deleteBuffer(buffer: any) {
    this.record("deleteBuffer", buffer && buffer.id);
  }

  public createFramebuffer() {
    return { id: ++this.ids };
  }

  public bindFramebuffer() {}

  public framebufferTexture2D(_: number, __: number, ___: number, texture: Texture) {
    this.attached = texture;
  }

  public checkFramebufferStatus() {
    this.record("checkFramebufferStatus");
    return this.complete ? this.FRAMEBUFFER_COMPLETE : 0;
  }

  public createTexture() {
    const texture = { id: ++this.ids };
    this.textures.push(texture);
    return texture;
  }

  public activeTexture(unit: number) {
    this.record("activeTexture", unit - this.TEXTURE0);
  }

  public bindTexture(_: number, texture: Texture) {
    this.bound = texture;
  }

  public texParameteri() {}

  public pixelStorei(name: number, value: number) {
    this.record("pixelStorei", name, value);
  }

  public texImage2D(_: number, __: number, ___: number, width: number, height: number, ____: number, _____: number, ______: number, pixels: Uint8Array | null) {
    this.record("texImage2D", width, height);
    Object.assign(this.bound as Texture, { width, height, pixels: pixels && pixels.slice() });
  }

  public deleteTexture(texture: Texture) {
    this.record("deleteTexture", texture && texture.id);
  }

  public getUniformLocation(_: any, name: string) {
    this.record("getUniformLocation", name);
    return { name };
  }

  public uniform1i(location: { name: string }, value: number) {
    this.uniforms[location.name] = value;
  }

  public uniform2iv(location: { name: string }, value: Int32Array) {
    this.uniforms[location.name] = [...value];
  }

  public uniform3iv(location: { name: string }, value: Int32Array) {
    this.uniforms[location.name] = [...value];
  }

  public uniform4iv(location: { name: string }, value: Int32Array) {
    this.uniforms[location.name] = [...value];
  }

  public enableVertexAttribArray() {}

  public vertexAttribPointer() {}

  public viewport(x: number, y: number, width: number, height: number) {
    this.record("viewport", width, height);
  }

  public drawArrays(_: number, first: number, count: number) {
    this.record("drawArrays", first, count);
    const target = this.attached as Texture;
    target.pixels = this.render(target.width as number, target.height as number);
  }

  public readPixels(x: number, y: number, width: number, height: number, _: number, __: number, out: Uint8Array) {
    this.record("readPixels", width, height);
    const pixels = (this.attached && this.attached.pixels) || new Uint8Array(width * height * 4);
    out.set(pixels.subarray(0, out.length));
  }
}

/** A WebGL 2 context: FakeGL plus pixel buffers and fences (reads complete after `pending` polls). */
export class FakeGL2 extends FakeGL {
  public PIXEL_PACK_BUFFER = 35051;
  public STREAM_READ = 35041;
  public SYNC_GPU_COMMANDS_COMPLETE = 37143;
  public TIMEOUT_EXPIRED = 37147;
  public CONDITION_SATISFIED = 37148;
  public WAIT_FAILED = 37149;
  /** Polls answering TIMEOUT_EXPIRED before the fence completes. */
  public pending = 2;
  private packed: Uint8Array | null = null;
  private packing = false;

  public texStorage2D() {}

  public bindBuffer(target: number, buffer: unknown) {
    this.packing = target === this.PIXEL_PACK_BUFFER && buffer !== null;
  }

  public readPixels(x: number, y: number, width: number, height: number, a: number, b: number, out: Uint8Array | number) {
    if (typeof out === "number") {
      this.record("readPixels", width, height);
      this.packed = new Uint8Array(width * height * 4);
      super.readPixels(x, y, width, height, a, b, this.packed);
      this.calls.pop();
      return;
    }
    super.readPixels(x, y, width, height, a, b, out);
  }

  public fenceSync() {
    this.record("fenceSync");
    return { id: ++this.ids };
  }

  public flush() {}

  public clientWaitSync() {
    this.record("clientWaitSync");
    return this.pending-- > 0 ? this.TIMEOUT_EXPIRED : this.CONDITION_SATISFIED;
  }

  public deleteSync() {
    this.record("deleteSync");
  }

  public getBufferSubData(_: number, __: number, out: Uint8Array) {
    if (this.packing && this.packed) {
      out.set(this.packed.subarray(0, out.length));
    }
  }
}

export interface IFakeWebGL {
  /** The last context created. */
  gl: FakeGL;
  /** Contexts created. */
  contexts: () => number;
  attributes: () => any;
  restore: () => void;
}

/**
 * Makes `Compute.configure({ webgl })` create fake contexts (WebGL 2 ones with `version` 2, none with 0), each
 * passed to `setup` first. `restore` releases them and the configuration.
 */
export function installFakeWebGL(setup: (gl: FakeGL) => void = () => {}, version: 0 | 1 | 2 = 1): IFakeWebGL {
  let created = 0;
  let attributes: any;
  const state: IFakeWebGL = {
    gl: version === 2 ? new FakeGL2() : new FakeGL(),
    contexts: () => created,
    attributes: () => attributes,
    restore: () => Compute.configure({ webgl: undefined }),
  };
  Compute.configure({
    webgl: (width, height, attrs) => {
      if (version === 0) {
        return null;
      }
      attributes = attrs;
      if (created > 0) {
        state.gl = version === 2 ? new FakeGL2() : new FakeGL();
      }
      setup(state.gl);
      created++;
      return state.gl as unknown as WebGLRenderingContext;
    },
  });
  return state;
}

/** The texture bytes of output values: the typed array's own bytes (little-endian), padded to `width x height`. */
export function encodePixels(values: number[], C: TypedArrayConstructor, width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  pixels.set(new Uint8Array(new C(values).buffer));
  return pixels;
}
