import tailwindcss from "@tailwindcss/vite";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { copyFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/",
  plugins: [
    TanStackRouterVite({ target: "react", autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    {
      name: "github-pages-spa-fallback",
      apply: "build",
      writeBundle(outputOptions) {
        const outputDir = resolve(process.cwd(), outputOptions.dir ?? "dist");
        const indexFile = resolve(outputDir, "index.html");
        if (!existsSync(indexFile)) {
          throw new Error(`GitHub Pages SPA fallback requires ${indexFile} to exist.`);
        }
        copyFileSync(indexFile, resolve(outputDir, "404.html"));
      },
    },
  ],
  resolve: {
    tsconfigPaths: true,
    dedupe: [
      "@tensorflow/tfjs",
      "@tensorflow/tfjs-core",
      "@tensorflow/tfjs-converter",
      "@tensorflow/tfjs-backend-cpu",
      "@tensorflow/tfjs-backend-webgl",
    ],
  },
  server: {
    host: "0.0.0.0",
    port: 5000,
    strictPort: true,
    allowedHosts: true,
    watch: {
      ignored: ["**/.cache/**", "**/.local/**", "**/.agents/**", "**/attached_assets/**"],
    },
  },
  preview: {
    host: "0.0.0.0",
    port: 5000,
    strictPort: true,
    allowedHosts: true,
  },
});
