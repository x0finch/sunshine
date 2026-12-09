import { defineConfig } from "drizzle-kit";

// The console owns only the `web` schema of the main database; the engine's SQL files own
// `public`, and neither side's migrations touch the other's schema.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/lib/server/schema.ts",
  out: "./drizzle",
  schemaFilter: ["web"],
});
