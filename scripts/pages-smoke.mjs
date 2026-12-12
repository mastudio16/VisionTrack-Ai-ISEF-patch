import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const root = process.cwd();
const outputDirectory = resolve(root, "dist");
const cname = (await readFile(resolve(outputDirectory, "CNAME"), "utf8")).trim();
assert.equal(cname, "visiontrackai.site", "dist/CNAME must contain visiontrackai.site");

const indexHtml = await readFile(resolve(outputDirectory, "index.html"), "utf8");
const fallbackHtml = await readFile(resolve(outputDirectory, "404.html"), "utf8");
assert.ok(fallbackHtml.length > 0, "dist/404.html must exist and be non-empty");
assert.equal(fallbackHtml, indexHtml, "dist/404.html must preserve the built SPA entry point");
assert.match(indexHtml, /<script[^>]+src=["']\/assets\//, "Production HTML must reference built assets");
assert.doesNotMatch(indexHtml, /src\/main\.tsx/, "Production HTML must not reference Vite source modules");

function findAvailablePort() {
  return new Promise((resolvePort, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") {
        listener.close();
        reject(new Error("Could not determine an available preview port"));
        return;
      }
      listener.close((error) => {
        if (error) reject(error);
        else resolvePort(address.port);
      });
    });
  });
}

const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const preview = spawn(
  process.execPath,
  [resolve(root, "node_modules/vite/bin/vite.js"), "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
  { cwd: root, stdio: ["ignore", "ignore", "pipe"] },
);
let previewOutput = "";
preview.stderr.on("data", (chunk) => {
  previewOutput = `${previewOutput}${chunk}`.slice(-4000);
});

let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (preview.exitCode !== null) {
      throw new Error(`Vite preview exited before becoming ready.\n${previewOutput}`);
    }
    try {
      const response = await fetch(baseUrl);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // The preview server may still be starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  assert.ok(ready, `Vite preview did not become ready.\n${previewOutput}`);

  browser = await chromium.launch({ headless: true });
  for (const route of ["/", "/camera-detection"]) {
    const page = await browser.newPage();
    const failures = [];
    page.on("pageerror", (error) => failures.push(`pageerror: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console.error: ${message.text()}`);
    });

    const response = await page.goto(`${baseUrl}${route}`, { waitUntil: "domcontentloaded" });
    assert.ok(response?.ok(), `${route} returned ${response?.status() ?? "no response"}`);
    await page.waitForFunction(
      () => (document.getElementById("root")?.innerHTML.length ?? 0) > 100,
      undefined,
      { timeout: 30_000 },
    );
    assert.equal(new URL(page.url()).pathname, route, `${route} must not redirect away from its requested path`);
    await page.waitForTimeout(1500);
    assert.deepEqual(failures, [], `${route} emitted browser errors`);
    console.log(`PASS ${route}: React mounted with no page or console errors`);
    await page.close();
  }
} finally {
  await browser?.close();
  preview.kill();
}
