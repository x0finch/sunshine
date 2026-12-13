import { describe, expect, it } from "vite-plus/test";
import { builtinRefs } from "@/lib/builtin-refs";
import template from "../../../contracts/templates/sma_strike.json";

describe("what a version's code refers to", () => {
  it("names the option seller template's settings file and built-in module", () => {
    expect(builtinRefs(template)).toEqual([
      "arb/runtime/hosted_seller.py",
      "config/strategy.sma_strike.yaml",
    ]);
  });

  it("names nothing for code that carries all of itself", () => {
    expect(
      builtinRefs({ files: { "strategy.py": "import math\n", "settings.json": '{"a": 1}' } }),
    ).toEqual([]);
  });

  it("ignores a settings file outside the engine's strategy settings", () => {
    expect(builtinRefs({ files: { "s.json": '{"settings_file": "../risk.yaml"}' } })).toEqual([]);
  });
});
