// Runs test/browser/cases.ts in headless Chrome (WebGL through SwiftShader) against the browser bundle: every case
// must give the same values on the GPU as expected. `--build` tests build/compute.min.js instead of a fresh bundle.
// Skipped (with a notice) when no Chrome or Chromium is found; CHROME_BIN picks one.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const useBuild = process.argv.includes("--build");

function findChrome() {
  const candidates = [process.env.CHROME_BIN, "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "/snap/bin/chromium"];
  for (const candidate of candidates.filter(Boolean)) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch (e) {
      // try the next one
    }
  }
  return null;
}

const chrome = findChrome();
if (!chrome) {
  console.log("test:browser skipped: no Chrome or Chromium found (set CHROME_BIN)");
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compute-browser-"));
try {
  if (useBuild) {
    fs.copyFileSync(path.join(root, "build", "compute.min.js"), path.join(dir, "compute.min.js"));
  } else {
    await build({
      absWorkingDir: root,
      entryPoints: ["src/compute.ts"],
      outfile: path.join(dir, "compute.min.js"),
      bundle: true,
      minify: true,
      format: "iife",
      globalName: "Compute",
      footer: { js: "Compute=Object.assign(Compute.default,Compute);" },
      target: "es2019",
      logLevel: "warning",
    });
  }
  await build({
    absWorkingDir: root,
    entryPoints: ["test/browser/cases.ts"],
    outfile: path.join(dir, "cases.js"),
    bundle: true,
    format: "iife",
    target: "es2019",
    logLevel: "warning",
  });
  fs.writeFileSync(
    path.join(dir, "index.html"),
    '<!DOCTYPE html><html><body><script src="compute.min.js"></script><script src="cases.js"></script></body></html>',
  );
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
    "--allow-file-access-from-files",
    "--virtual-time-budget=60000",
    `--user-data-dir=${path.join(dir, "profile")}`,
    "--dump-dom",
    `file://${path.join(dir, "index.html")}`,
  ];
  const started = Date.now();
  const html = await new Promise((resolve, reject) => {
    const child = spawn(chrome, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Chrome timed out\n${err}`));
    }, 180000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out || err);
    });
  });
  const match = /<pre id="results">([\s\S]*?)<\/pre>/.exec(html);
  if (!match) {
    console.error("No results in the page:\n" + html.slice(0, 4000));
    process.exit(1);
  }
  const text = match[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const results = JSON.parse(text);
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) {
    console.log(`not ok - ${r.name}: ${r.details}`);
  }
  console.log(`browser (${chrome}${useBuild ? ", build/compute.min.js" : ""}): ${results.length - failed.length}/${results.length} cases pass on the GPU in ${Date.now() - started} ms`);
  process.exitCode = failed.length === 0 ? 0 : 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
