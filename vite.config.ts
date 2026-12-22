import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    plugins: ["typescript"],
    ignorePatterns: [
      "**/routeTree.gen.ts",
      "apps/engine/**",
      "packages/kit/src/ui/**",
      "apps/console/src/glass/**",
    ],
    options: { typeAware: true, typeCheck: true },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
    overrides: [
      {
        files: ["apps/console/**", "packages/kit/**"],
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

      // Others' files, kept as they come: shadcn/ui's, and the glass (apps/console/src/glass/LICENSE).
      "packages/kit/src/ui/**",
      "apps/console/src/glass/**",
      "packages/kit/src/*.css",
    ],
  },
});
