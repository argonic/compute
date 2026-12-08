// CPU worker threads: process lifetime, shared memory reuse, concurrent runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { build } from "esbuild";
import Compute from "../src";

const root = process.cwd();

/** Bundles a script that imports ../src (as `Compute`) and runs it in a new Node.js process. */
async function runScript(body: string, args: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compute-workers-"));
  try {
    const entry = path.join(dir, "main.ts");
    fs.writeFileSync(entry, `import Compute from ${JSON.stringify(path.join(root, "src"))};\n${body}`);
    const outfile = path.join(dir, "main.cjs");
    await build({ entryPoints: [entry], outfile, bundle: true, platform: "node", format: "cjs", target: "node18", logLevel: "error" });
    return spawnSync(process.execPath, [...args, outfile], { encoding: "utf8", timeout: 60000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const doubler = (n: number) => Compute.transpile(`f32[${n}] (f32[${n}] a) { return @a * 2.0; }`);

describe("Compute: CPU workers", () => {
  after(() => Compute.release());

  it("keeps the process alive while the workers run, and lets it exit afterwards without release()", async () => {
    const result = await runScript(`
      (async () => {
        const n = 1 << 18;
        const out = await Compute.transpile("f32[" + n + "] (f32[" + n + "] a) { return @a * 2.0; }")
          .input("a", new Float32Array(n).fill(1.5))
          .runAsync({ runtime: "cpu", threads: 3, safe: false });
        console.log("result", out[0], out[n - 1]);
      })();
    `);
    assert.equal(result.signal, null, "the process did not exit on its own");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /result 3 3/);
  });

  it("reuses its shared memory from one run to the next", async () => {
    const result = await runScript(`
      (async () => {
        const n = 4 << 20; // 16 MB per Float32 array
        const a = new Float32Array(n).fill(1);
        const program = Compute.transpile("f32[" + n + "] (f32[" + n + "] a) { return @a + 1.0; }").input("a", a);
        const used = [];
        for (let run = 0; run < 10; run++) {
          const out = await program.runAsync({ runtime: "cpu", threads: 4, safe: false });
          if (out[n - 1] !== 2) throw new Error("wrong result");
          (globalThis as any).gc();
          used.push(process.memoryUsage().arrayBuffers);
        }
        console.log(JSON.stringify(used));
      })();
    `, ["--expose-gc"]);
    assert.equal(result.status, 0, result.stderr);
    const used: number[] = JSON.parse(result.stdout);
    // before the fix, every run added its input and output (32 MB) for good
    assert.ok(used[9] - used[1] < 8 << 20, `shared memory grew from ${used[1]} to ${used[9]} bytes`);
  });

  it("gives the right results for concurrent runs of different sizes", async () => {
    const sizes = [1000, 70000, 5000, 70000, 300000, 17];
    const outputs = await Promise.all(sizes.map((n) => {
      const a = new Float32Array(n).map((_, i) => i);
      return doubler(n).input("a", a).runAsync({ runtime: "cpu", threads: 3, safe: false });
    }));
    outputs.forEach((out, s) => {
      assert.equal(out.length, sizes[s]);
      assert.equal(out[sizes[s] - 1], (sizes[s] - 1) * 2);
      assert.ok(out.every((v, i) => v === i * 2), `run ${s} has wrong values`);
    });
  });

  it("keeps working when its shared memory grows (the workers are replaced)", async () => {
    for (const n of [100, 100000, 1000, 800000, 50, 800000]) {
      const a = new Float32Array(n).map((_, i) => i % 1000);
      const out = await doubler(n).input("a", a).runAsync({ runtime: "cpu", threads: 2, safe: false });
      assert.ok(out.every((v, i) => v === (i % 1000) * 2), `size ${n} has wrong values`);
    }
  });
});
