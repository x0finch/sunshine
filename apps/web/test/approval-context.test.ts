import { describe, expect, test } from "vite-plus/test";
import { positionChange } from "@/lib/approval-context";

const order = (side: string, size: string, instrument = "BTC-USD-261225-100000-P") => ({
  instrument,
  side,
  size,
});

describe("the position an order moves", () => {
  test("a sale takes contracts away and a purchase adds them, with the sign shown", () => {
    expect(positionChange([], order("sell", "1"))).toEqual({ before: "0", after: "-1" });
    expect(
      positionChange(
        [{ instrument: "BTC-USD-261225-100000-P", contracts: "-2" }],
        order("buy", "1"),
      ),
    ).toEqual({ before: "-2", after: "-1" });
    expect(
      positionChange(
        [{ instrument: "BTC-USD-261225-100000-P", contracts: "1" }],
        order("sell", "1"),
      ),
    ).toEqual({ before: "+1", after: "0" });
  });

  test("matches the instrument without the venue suffix the host publishes", () => {
    expect(
      positionChange(
        [
          { instrument: "BTC-USD-261225-100000-P.OKX", contracts: "-12.0" },
          { instrument: "BTC-USD-261225-90000-P.OKX", contracts: "-3" },
        ],
        order("buy", "0.5"),
      ),
    ).toEqual({ before: "-12", after: "-11.5" });
  });

  test("gives nothing for a size or a position that is not a plain decimal", () => {
    expect(positionChange([], order("buy", "1E+1"))).toBeNull();
    expect(
      positionChange(
        [{ instrument: "BTC-USD-261225-100000-P", contracts: "x" }],
        order("buy", "1"),
      ),
    ).toBeNull();
  });
});
