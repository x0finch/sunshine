import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 180_000,
    // As long as `sees` waits: a second, which it is otherwise, is short for a busy machine.
    expect: { poll: { timeout: 20_000 } },
    fileParallelism: false,
    globalSetup: "src/build.ts",
  },
});
