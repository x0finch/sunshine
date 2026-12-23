import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    globalSetup: "src/build.ts",
  },
});
