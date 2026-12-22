import { z } from "zod";
import { Manifest } from "./package.ts";

export const manifestSchema = (): unknown => ({
  $id: "https://sunshine.local/contracts/package_manifest.schema.json",
  title: "A package's manifest",
  description:
    "Written by `pnpm --filter @sunshine/shared schemas`; edit packages/shared/src/package.ts.",
  ...z.toJSONSchema(Manifest, { io: "input" }),
});
