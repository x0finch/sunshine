// The venue `public`, with the stand-in for OKX in the place of a site.
import { expect } from "bun:test";
import { folder, play } from "./stage.ts";

const LISTED = "https://example.com/api/v5/market/index-tickers";
const ELSEWHERE = [
  `${LISTED}?instId=BTC-USD`,
  `${LISTED}/`,
  "https://example.com/api/v5/market/books",
  "https://example.org/api/v5/market/index-tickers",
  "/api/v5/market/index-tickers",
];

function reader(more: string): Record<string, string> {
  const files = folder("vol-watch");
  const manifest = JSON.parse(files["manifest.json"]!) as object;
  files["manifest.json"] = JSON.stringify({ ...manifest, venue: "public", urls: [LISTED] });
  files["strategy.ts"] = `export class Strategy {
    tick(ctx) {
      const attempt = (does) => {
        try { ctx.log("got " + does()); } catch (e) { ctx.log("refused " + e.message); }
      };
      ${more}
      attempt(() => ctx.read("${LISTED}", { instId: "BTC-USD" }).data[0].idxPx);
    }
  }`;
  return files;
}

play("it reads the addresses of the manifest, whole, and nothing else", async (s) => {
  await s.up();
  s.okx.spot = 98_765;
  const tries = `for (const url of ${JSON.stringify(ELSEWHERE)}) attempt(() => ctx.read(url, {}));`;
  await s.done(s.approve(await s.submit(reader(tries))));
  await s.logged("got 98765");
  const refused = s.front.log.filter((l) => l.includes("没有写要读这个网址"));
  expect(refused.slice(0, ELSEWHERE.length).map((l) => l.split("：")[1])).toEqual(ELSEWHERE);
});

play("it takes no orders", async (s) => {
  await s.up();
  const order = `{ instrument: "BTC-USDT", side: "buy", size: "1", price: "1" }`;
  const files = reader(`attempt(() => ctx.propose("open", ${order}, "测试", 10));`);
  await s.done(s.approve(await s.submit(files)));
  await s.logged("refused 这个策略没有下单权限");
  await s.logged("got ");
  expect(s.front.ids("order")).toEqual([]);
});
