// Bundles every test/**/*.test.ts with esbuild and runs them with Node's test runner.
// `node scripts/test.mjs parse` runs only the test files whose path contains "parse".
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "node_modules", ".cache", "compute-tests");
const filter = process.argv[2] || "";

function find(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    return e.isDirectory() ? find(file) : e.name.endsWith(".test.ts") && file.includes(filter) ? [file] : [];
  });
}

const entries = find(path.join(root, "test"));
if (entries.length === 0) {
  console.error(`No test file matches "${filter}"`);
  process.exit(1);
}
fs.rmSync(out, { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: entries,
  outdir: out,
  outbase: path.join(root, "test"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  sourcemap: "inline",
  packages: "external",
  logLevel: "warning",
});
const files = entries.map((e) => path.join(out, path.relative(path.join(root, "test"), e)).replace(/\.ts$/, ".mjs"));
const result = spawnSync(process.execPath, ["--enable-source-maps", "--test", ...files], { stdio: "inherit", cwd: root });
process.exit(result.status === null ? 1 : result.status);
