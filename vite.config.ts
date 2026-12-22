import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    plugins: ["typescript"],
    ignorePatterns: [
      "**/drizzle/**",
      "**/routeTree.gen.ts",
      "apps/engine/**",
      "packages/ui/**",
      "packages/kit/src/ui/**",
    ],
    options: { typeAware: true, typeCheck: true },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
    overrides: [
      {
        files: [
          "apps/web/**",
          "apps/console/**",
          "apps/sign/**",
          "packages/ui/**",
          "packages/kit/**",
        ],
        plugins: ["react"],
      },
      {
        files: ["**/*.test.ts", "**/*.test.tsx"],
        plugins: ["vitest"],
        rules: { "vitest/no-disabled-tests": "error" },
      },
    ],
  },
  fmt: {
    printWidth: 100,
    // Prose and the Python engine keep their own formatting.
    ignorePatterns: [
      "apps/engine/**",
      "ops/**",
      "**/*.md",
      "**/drizzle/**",
      "**/routeTree.gen.ts",
      "packages/ui/**",
      // shadcn/ui's own files, kept as they come.
      "packages/kit/src/ui/**",
      "packages/kit/src/*.css",
    ],
  },
});
