/** A WebGL context that records calls, for testing the GPU path without a GPU. */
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

  public calls: Array<[string, ...any[]]> = [];
  public sources: string[] = [];
  public canvas = { width: 300, height: 150 };
  /** Largest drawing buffer side, to simulate limits. */
  public maxSize = Infinity;
  public compiles = true;
  public links = true;
  public lost = false;
  public uniforms: { [name: string]: any } = {};
  public textures: Array<{ id: number; width?: number; height?: number; pixels?: Uint8Array }> = [];
  /** The pixels readPixels returns. */
  public pixels: (width: number, height: number) => Uint8Array = (w, h) => new Uint8Array(w * h * 4);
  private ids = 0;
  private bound: any = null;

  get drawingBufferWidth() {
    return Math.min(this.canvas.width, this.maxSize);
  }

  get drawingBufferHeight() {
    return Math.min(this.canvas.height, this.maxSize);
  }

  public count(name: string) {
    return this.calls.filter((c) => c[0] === name).length;
  }

  private record(name: string, ...args: any[]) {
    this.calls.push([name, ...args]);
  }

  public isContextLost() {
    return this.lost;
  }

  public getExtension(name: string) {
    this.record("getExtension", name);
    return name === "WEBGL_lose_context" ? { loseContext: () => { this.lost = true; this.record("loseContext"); } } : null;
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

  public bindBuffer() {}

  public bufferData(_: number, data: Float32Array) {
    this.record("bufferData", [...data]);
  }

  public deleteBuffer(buffer: any) {
    this.record("deleteBuffer", buffer && buffer.id);
  }

  public createTexture() {
    const texture = { id: ++this.ids };
    this.textures.push(texture);
    return texture;
  }

  public activeTexture(unit: number) {
    this.record("activeTexture", unit - this.TEXTURE0);
  }

  public bindTexture(_: number, texture: any) {
    this.bound = texture;
  }

  public texParameteri() {}

  public pixelStorei(name: number, value: number) {
    this.record("pixelStorei", name, value);
  }

  public texImage2D(_: number, __: number, ___: number, width: number, height: number, ____: number, _____: number, ______: number, pixels: Uint8Array) {
    this.record("texImage2D", width, height);
    Object.assign(this.bound, { width, height, pixels });
  }

  public deleteTexture(texture: any) {
    this.record("deleteTexture", texture && texture.id);
  }

  public getUniformLocation(_: any, name: string) {
    return { name };
  }

  public getAttribLocation() {
    return 0;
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

  public uniform2f(location: { name: string }, x: number, y: number) {
    this.uniforms[location.name] = [x, y];
  }

  public enableVertexAttribArray() {}

  public vertexAttribPointer() {}

  public viewport(x: number, y: number, width: number, height: number) {
    this.record("viewport", width, height);
  }

  public drawArrays(_: number, first: number, count: number) {
    this.record("drawArrays", first, count);
  }

  public readPixels(x: number, y: number, width: number, height: number, _: number, __: number, out: Uint8Array) {
    this.record("readPixels", width, height);
    out.set(this.pixels(width, height));
  }
}

export interface IFakeWebGL {
  gl: FakeGL;
  /** Number of contexts created. */
  contexts: () => number;
  attributes: () => any;
  restore: () => void;
}

/** Makes `document.createElement("canvas").getContext("webgl")` return fresh fake contexts (or null). */
export function installFakeWebGL(setup: (gl: FakeGL) => void = () => {}, available = true): IFakeWebGL {
  const g = globalThis as any;
  const previous = g.document;
  let created = 0;
  let attributes: any;
  const state: IFakeWebGL = {
    gl: new FakeGL(),
    contexts: () => created,
    attributes: () => attributes,
    restore: () => {
      if (previous === undefined) {
        delete g.document;
      } else {
        g.document = previous;
      }
    },
  };
  setup(state.gl);
  g.document = {
    createElement: (tag: string) => ({
      tag,
      getContext: (type: string, attrs: any) => {
        if (!available || type !== "webgl") {
          return null;
        }
        attributes = attrs;
        if (created > 0) {
          const fresh = new FakeGL();
          setup(fresh);
          state.gl = fresh;
        }
        created++;
        return state.gl;
      },
    }),
  };
  return state;
}

/** The pixel bytes the fragment shader writes for each output value (see webgl.ts). */
export function encodePixels(values: number[], typed: string, width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  values.forEach((v, i) => {
    const p = i * 4;
    if (typed === "float") {
      pixels.set(new Uint8Array(new Float32Array([v]).buffer), p);
    } else if (typed.endsWith("int8")) {
      pixels[p + 3] = ((v % 256) + 256) % 256;
    } else if (typed.endsWith("int16")) {
      const m = ((v % 65536) + 65536) % 65536;
      pixels[p + 2] = m >> 8;
      pixels[p + 3] = m & 255;
    } else {
      pixels[p] = (v >>> 24) & 255;
      pixels[p + 1] = (v >>> 16) & 255;
      pixels[p + 2] = (v >>> 8) & 255;
      pixels[p + 3] = v & 255;
    }
  });
  return pixels;
}
