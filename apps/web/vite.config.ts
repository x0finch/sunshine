import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";
import { precompiledSchemas } from "./build/schemas.ts";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    ...(process.env.VITEST
      ? []
      : [precompiledSchemas(), cloudflare({ viteEnvironment: { name: "ssr" } })]),
    tailwindcss(),
    // No server rendering: the pages are one static shell (Cloudflare serves it without running
    // the Worker); the Worker answers the API routes and server functions only.
    tanstackStart({ spa: { enabled: true, prerender: { outputPath: "/index.html" } } }),
    viteReact(),
  ],
  test: {
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"] } },
      // Needs a PostgreSQL superuser URL in WEB_TEST_URL; creates and drops its own database.
      { extends: true, test: { name: "db", include: ["test/**/*.db.ts"], fileParallelism: false } },
    ],
  },
});
