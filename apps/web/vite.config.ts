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
    tanstackStart(),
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
