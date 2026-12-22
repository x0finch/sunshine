import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    plugins: ["typescript"],
    ignorePatterns: [
      "**/routeTree.gen.ts",
      "apps/engine/**",
      "packages/kit/src/ui/**",
      "packages/kit/src/hooks/**",
    ],
    options: { typeAware: true, typeCheck: true },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
    overrides: [
      {
        files: ["apps/console/**", "apps/sign/**", "packages/kit/**"],
        plugins: ["react"],
      },
      {
        files: ["**/*.test.ts", "**/*.test.tsx"],
        plugins: ["vitest"],
        rules: { "vitest/no-disabled-tests": "error" },
      },
      {
        // A drill asserts by waiting for what the person should see.
        files: ["apps/e2e/**"],
        plugins: ["vitest"],
        rules: { "vitest/expect-expect": "off" },
      },
    ],
  },
  fmt: {
    printWidth: 100,
    // Prose and the Python engine keep their own formatting.
    ignorePatterns: [
      "apps/engine/**",
      "**/*.md",
      "**/routeTree.gen.ts",

      // shadcn/ui's own files, kept as they come.
      "packages/kit/src/ui/**",
      "packages/kit/src/*.css",
    ],
  },
});
