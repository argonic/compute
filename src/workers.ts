import type { TypedArray, TypedArrayConstructor } from "./compute";

/** The input of a CPU kernel: data, last index, shape and strides. */
export interface IKernelInput {
  d: TypedArray;
  m: number;
  s: number[];
  t: number[];
}

interface IWorker {
  post(message: object): void;
  terminate(): void;
  /** Node.js: lets the process exit while the worker has nothing to do (no-op in browsers). */
  busy(on: boolean): void;
  /** Requests sent and not answered yet. */
  load: number;
}

interface IReply {
  id: number;
  out?: TypedArray;
  error?: string | Error;
}

/**
 * The code of a worker, which receives its message port. Self-contained (it is stringified): it compiles each kernel
 * source once, runs a range of output items and sends them back, or writes them into a shared output.
 */
function workerMain(port: any) {
  var kernels: { [source: string]: any } = {};
  var sources: string[] = [];
  function handle(m: any) {
    try {
      var kernel = kernels[m.source];
      if (!kernel) {
        kernel = kernels[m.source] = new Function(m.source)();
        sources.push(m.source);
        if (sources.length > 16) {
          delete kernels[sources.shift() as string];
        }
      }
      var out = m.out ? m.out.subarray(m.start, m.end) : new (globalThis as any)[m.type](m.end - m.start);
      kernel(m.inputs, out, m.start, m.end);
      if (m.out) {
        port.postMessage({ id: m.id });
      } else {
        port.postMessage({ id: m.id, out: out }, [out.buffer]);
      }
    } catch (e) {
      port.postMessage({ id: m.id, error: String((e && (e as Error).stack) || e) });
    }
  }
  if (port.on) {
    port.on("message", handle);
  } else {
    port.onmessage = function (e: MessageEvent) {
      handle(e.data);
    };
  }
}

type NodeProcess = { versions?: { node?: string }; getBuiltinModule?: (name: string) => any };

const g = globalThis as { process?: NodeProcess; navigator?: { hardwareConcurrency?: number }; Worker?: unknown; crossOriginIsolated?: boolean };
const isNode = () => typeof g.Worker === "undefined" && !!(g.process && g.process.versions && g.process.versions.node);

/** A Node.js builtin module (through import(), hidden from bundlers, before Node.js 20.16). */
function nodeModule(name: string): Promise<any> {
  const p = g.process as NodeProcess;
  return p.getBuiltinModule ? Promise.resolve(p.getBuiltinModule(name)) : new Function("m", "return import(m)")(name);
}

let pool: IWorker[] = [];
let spawning: Promise<void> | null = null;
let ids = 0;
const pending = new Map<number, { worker: IWorker; resolve: (reply: IReply) => void; reject: (error: Error) => void }>();

function settle(reply: IReply) {
  const request = pending.get(reply.id);
  if (request) {
    pending.delete(reply.id);
    done(request.worker);
    if (reply.error) {
      request.reject(new Error(String(reply.error)));
    } else {
      request.resolve(reply);
    }
  }
}

function done(worker: IWorker) {
  worker.load -= 1;
  if (worker.load === 0) {
    worker.busy(false);
  }
}

function failAll(error: unknown) {
  const requests = [...pending.values()];
  pending.clear();
  requests.forEach((r) => {
    done(r.worker);
    r.reject(error instanceof Error ? error : new Error(String(error)));
  });
}

async function spawn(): Promise<IWorker> {
  const code = `(${workerMain})(typeof require == "function" ? require("worker_threads").parentPort : self)`;
  if (isNode()) {
    const { Worker } = await nodeModule("worker_threads");
    const worker = new Worker(code, { eval: true });
    const handle: IWorker = {
      post: (m) => worker.postMessage(m),
      terminate: () => worker.terminate(),
      busy: (on) => (on ? worker.ref() : worker.unref()),
      load: 0,
    };
    worker.on("message", settle);
    // an error ends the worker: it leaves the pool (a new one starts when needed)
    worker.on("error", (e: unknown) => {
      pool = pool.filter((w) => w !== handle);
      failAll(e);
    });
    // A worker keeps the process alive only while it has work (unref after the listeners: adding a "message" listener
    // refs the worker again).
    worker.unref();
    return handle;
  }
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const worker = new Worker(url);
  const handle: IWorker = {
    post: (m) => worker.postMessage(m),
    terminate: () => {
      worker.terminate();
      URL.revokeObjectURL(url);
    },
    busy: () => undefined,
    load: 0,
  };
  worker.onmessage = (e) => settle(e.data);
  worker.onerror = (e) => {
    handle.terminate();
    pool = pool.filter((w) => w !== handle);
    failAll(new Error(e.message || "Worker error"));
  };
  return handle;
}

/** The number of logical cores. */
export async function cores(): Promise<number> {
  if (g.navigator && g.navigator.hardwareConcurrency) {
    return g.navigator.hardwareConcurrency;
  }
  if (isNode()) {
    const os = await nodeModule("os");
    return (os.availableParallelism ? os.availableParallelism() : os.cpus().length) || 1;
  }
  return 1;
}

/** Stops the workers and frees their shared memory (new ones start when needed). */
export function terminateWorkers() {
  pool.forEach((w) => w.terminate());
  pool = [];
  arenas.length = 0;
  stale = false;
  failAll(new Error("The workers were terminated"));
}

function request(worker: IWorker, message: object): Promise<IReply> {
  const id = ++ids;
  return new Promise((resolve, reject) => {
    pending.set(id, { worker, resolve, reject });
    worker.load += 1;
    if (worker.load === 1) {
      worker.busy(true);
    }
    worker.post({ ...message, id });
  });
}

async function grow(threads: number) {
  while (pool.length < threads) {
    // one spawner at a time, so that concurrent runs do not start more workers than they need
    if (!spawning) {
      spawning = spawn().then((w) => {
        pool.push(w);
      }).finally(() => {
        spawning = null;
      });
    }
    await spawning;
  }
}

/*
 * Shared memory. A worker frees the shared buffers it has received only when its own heap is collected, which an idle
 * worker rarely does: a new buffer for every run would pile up. Runs therefore borrow their inputs and output from a
 * few buffers (arenas) that are reused. When one has to be dropped (a larger run, too many spare ones), the workers are
 * replaced once no run is using them, which frees what they hold.
 */
const arenas: SharedArrayBuffer[] = [];
const MAX_SPARE_ARENAS = 4;
let stale = false;
let running = 0;

/** Arena sizes are 2^k or 3 * 2^(k-2) bytes (at least 64 KiB): at most a third unused, and few distinct sizes. */
function arenaSize(bytes: number) {
  let size = 65536;
  while (size < bytes) {
    size *= 2;
  }
  return size > 65536 && size * 0.75 >= bytes ? size * 0.75 : size;
}

/** The smallest spare arena of at least `bytes`, or a new one (spare arenas too small for it are dropped). */
function borrow(bytes: number): SharedArrayBuffer {
  let best = -1;
  arenas.forEach((a, i) => {
    if (a.byteLength >= bytes && (best < 0 || a.byteLength < arenas[best].byteLength)) {
      best = i;
    }
  });
  if (best >= 0) {
    return arenas.splice(best, 1)[0];
  }
  if (arenas.length > 0) {
    arenas.length = 0;
    stale = true;
  }
  return new SharedArrayBuffer(arenaSize(bytes));
}

function giveBack(arena: SharedArrayBuffer) {
  arenas.push(arena);
  if (arenas.length > MAX_SPARE_ARENAS) {
    arenas.sort((a, b) => b.byteLength - a.byteLength).length = MAX_SPARE_ARENAS;
    stale = true;
  }
}

/** Replaces the workers once nothing runs, when they may hold dropped arenas. */
function recycle() {
  if (stale && running === 0 && pending.size === 0) {
    stale = false;
    pool.forEach((w) => w.terminate());
    pool = [];
  }
}

const align = (bytes: number) => Math.ceil(bytes / 8) * 8;

/**
 * Runs a kernel source (see compileCPU) over `length` output items split between `threads` workers. Inputs and
 * output are shared when the environment allows it (Node.js, cross-origin isolated pages), else copied.
 */
export async function parallel(
  source: string,
  inputs: { [name: string]: IKernelInput },
  C: TypedArrayConstructor,
  length: number,
  threads: number,
): Promise<TypedArray> {
  running += 1;
  let arena: SharedArrayBuffer | null = null;
  try {
    await grow(threads);
    const shared = typeof SharedArrayBuffer !== "undefined" && (isNode() || !!g.crossOriginIsolated);
    const names = Object.keys(inputs);
    names.forEach((name) => {
      if (!ArrayBuffer.isView(inputs[name].d)) {
        throw new Error(`The input "${name}" is not a typed array`);
      }
    });
    let sent: { [name: string]: IKernelInput } = inputs;
    let out: TypedArray | null = null;
    if (shared) {
      const bytes = names.reduce((sum, name) => sum + align(inputs[name].d.byteLength), align(length * C.BYTES_PER_ELEMENT));
      arena = borrow(bytes);
      let offset = 0;
      sent = {};
      names.forEach((name) => {
        const d = inputs[name].d;
        const view = new (d.constructor as TypedArrayConstructor)(arena as unknown as ArrayBuffer, offset, d.length);
        view.set(d as never);
        sent[name] = { ...inputs[name], d: view };
        offset += align(d.byteLength);
      });
      out = new C(arena as unknown as ArrayBuffer, offset, length);
    }
    const chunk = Math.ceil(length / threads);
    // wait for every worker, even when one fails, so that none still writes into the arena once it is given back
    const replies = await Promise.all(pool.slice(0, threads).map((worker, i) => {
      const start = i * chunk;
      const end = Math.min(length, start + chunk);
      return start < end ? request(worker, { source, inputs: sent, start, end, type: C.name, out }).catch((error: Error): IReply => ({ id: 0, error })) : null;
    }));
    const failed = replies.find((r) => r && r.error);
    if (failed) {
      // a failed worker may have failed the others' requests while they still write: the arena is not reused
      arena = null;
      stale = true;
      throw failed.error;
    }
    const result = new C(length);
    if (out) {
      result.set(out as never);
    } else {
      replies.forEach((reply, i) => reply && reply.out && result.set(reply.out as never, i * chunk));
    }
    return result;
  } finally {
    running -= 1;
    if (arena) {
      giveBack(arena);
    }
    recycle();
  }
}
