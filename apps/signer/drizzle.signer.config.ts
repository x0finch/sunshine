// The signer's own database, separate from the item store (drizzle.config.ts).
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/state/schema.ts",
  out: "./drizzle-signer",
});
