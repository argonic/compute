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
}

interface IReply {
  id: number;
  out?: TypedArray;
  error?: string;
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
let ids = 0;
const pending = new Map<number, { resolve: (reply: IReply) => void; reject: (error: Error) => void }>();

function settle(reply: IReply) {
  const request = pending.get(reply.id);
  if (request) {
    pending.delete(reply.id);
    if (reply.error) {
      request.reject(new Error(reply.error));
    } else {
      request.resolve(reply);
    }
  }
}

function failAll(error: unknown) {
  const requests = [...pending.values()];
  pending.clear();
  requests.forEach((r) => r.reject(error instanceof Error ? error : new Error(String(error))));
}

async function spawn(): Promise<IWorker> {
  const code = `(${workerMain})(typeof require == "function" ? require("worker_threads").parentPort : self)`;
  if (isNode()) {
    const { Worker } = await nodeModule("worker_threads");
    const worker = new Worker(code, { eval: true });
    // Idle workers do not keep the process alive.
    worker.unref();
    worker.on("message", settle);
    worker.on("error", failAll);
    return { post: (m) => worker.postMessage(m), terminate: () => worker.terminate() };
  }
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const worker = new Worker(url);
  worker.onmessage = (e) => settle(e.data);
  worker.onerror = (e) => failAll(new Error(e.message || "Worker error"));
  return {
    post: (m) => worker.postMessage(m),
    terminate: () => {
      worker.terminate();
      URL.revokeObjectURL(url);
    },
  };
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

/** Stops the workers (new ones start when needed). */
export function terminateWorkers() {
  pool.forEach((w) => w.terminate());
  pool = [];
  failAll(new Error("The workers were terminated"));
}

function request(worker: IWorker, message: object): Promise<IReply> {
  const id = ++ids;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.post({ ...message, id });
  });
}

/** Copies a typed array into shared memory. */
function share<T extends TypedArray>(data: T): T {
  const C = data.constructor as new (buffer: SharedArrayBuffer) => T;
  const copy = new C(new SharedArrayBuffer(data.byteLength));
  copy.set(data as never);
  return copy;
}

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
  while (pool.length < threads) {
    pool.push(await spawn());
  }
  const shared = typeof SharedArrayBuffer !== "undefined" && (isNode() || !!g.crossOriginIsolated);
  const sent: { [name: string]: IKernelInput } = {};
  Object.keys(inputs).forEach((name) => {
    sent[name] = shared ? { ...inputs[name], d: share(inputs[name].d) } : inputs[name];
  });
  const out = shared ? new C(new SharedArrayBuffer(length * C.BYTES_PER_ELEMENT) as unknown as ArrayBuffer) : null;
  const chunk = Math.ceil(length / threads);
  const replies = await Promise.all(pool.slice(0, threads).map((worker, i) => {
    const start = i * chunk;
    const end = Math.min(length, start + chunk);
    return start < end ? request(worker, { source, inputs: sent, start, end, type: C.name, out }) : null;
  }));
  const result = new C(length);
  if (out) {
    result.set(out);
  } else {
    replies.forEach((reply, i) => reply && reply.out && result.set(reply.out as never, i * chunk));
  }
  return result;
}
