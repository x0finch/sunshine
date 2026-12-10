import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          globalSetup: ["test/setup/state-template.ts"],
        },
      },
      // Needs a PostgreSQL superuser URL in ITEM_STORE_TEST_URL; creates and drops its own database.
      // One file at a time: each migrates its own database, but roles belong to the whole server,
      // and two migrations checking for and creating the same role at once collide.
      { test: { name: "db", include: ["test/**/*.db.ts"], fileParallelism: false } },
    ],
  },
});
