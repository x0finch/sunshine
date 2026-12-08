import { defineConfig } from "drizzle-kit";

// The web owns only the `web` schema of the main database; the engine's SQL files own `public`.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/lib/server/schema.ts",
  out: "./drizzle",
  schemaFilter: ["web"],
});
