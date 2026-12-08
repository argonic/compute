// Runs test/browser/cases.ts in headless Chrome (WebGL and WebGPU through SwiftShader) against the browser bundle:
// every case must give the expected values on every backend. `--build` tests build/compute.min.js instead of a fresh
// bundle. The cases run on index.html, then on csp.html, served with a Content Security Policy that forbids eval and
// blob workers; each page posts its results to a local server. Skipped (with a notice) when no Chrome or Chromium is
// found; CHROME_BIN picks one.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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
let child = null;
let server = null;
try {
  if (useBuild) {
    fs.copyFileSync(path.join(root, "build", "compute.min.js"), path.join(dir, "compute.min.js"));
  } else {
    await build({
      absWorkingDir: root,
      entryPoints: ["src/index.ts"],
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
  const page = '<!DOCTYPE html><html><body><script src="compute.min.js"></script><script src="cases.js"></script></body></html>';
  fs.writeFileSync(path.join(dir, "index.html"), page);
  fs.writeFileSync(path.join(dir, "csp.html"), page);
  const started = Date.now();
  const text = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome timed out")), 300000);
    const pages = [];
    server = http.createServer((req, res) => {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          res.end();
          pages.push(...JSON.parse(body));
          // index.html, then csp.html
          if (req.headers.referer && req.headers.referer.includes("csp")) {
            clearTimeout(timer);
            resolve(JSON.stringify(pages));
          }
        });
        return;
      }
      const file = path.join(dir, path.basename(req.url === "/" ? "index.html" : req.url));
      if (file.endsWith("csp.html")) {
        res.setHeader("Content-Security-Policy", "script-src 'self'");
      }
      res.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : "text/html");
      res.end(fs.existsSync(file) ? fs.readFileSync(file) : "");
    });
    server.listen(0, "127.0.0.1", () => {
      child = spawn(chrome, [
        "--headless=new",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
        "--enable-unsafe-webgpu",
        "--enable-features=Vulkan",
        "--use-webgpu-adapter=swiftshader",
        "--ignore-gpu-blocklist",
        `--user-data-dir=${path.join(dir, "profile")}`,
        `http://127.0.0.1:${server.address().port}/`,
      ], { stdio: "ignore", detached: process.platform !== "win32" });
      child.on("exit", () => reject(new Error("Chrome exited before the results")));
    });
  });
  const results = JSON.parse(text);
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) {
    console.log(`not ok - ${r.name}: ${r.details}`);
  }
  console.log(`browser (${chrome}${useBuild ? ", build/compute.min.js" : ""}): ${results.length - failed.length}/${results.length} checks pass in ${Date.now() - started} ms`);
  process.exitCode = failed.length === 0 ? 0 : 1;
} finally {
  if (child && child.exitCode === null) {
    child.removeAllListeners("exit");
    const exited = new Promise((resolve) => child.on("exit", resolve));
    // the whole process group: Chrome's helper processes would otherwise keep writing into the profile
    if (process.platform === "win32") {
      child.kill("SIGKILL");
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
    await exited;
  }
  if (server) {
    server.close();
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
