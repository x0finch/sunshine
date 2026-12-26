// What goes on to Apple from the owner's phone, with a stand-in for Apple alone.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import type { Env } from "../src/env.ts";
import { push } from "../src/push.ts";
import { ORIGIN, post, setUp, start, type Session, type Worker } from "./worker.ts";

let w: Worker;
let owner: Session;
let env: Env;
let answer = 201;
const got: { path: string; headers: Record<string, unknown>; body: Buffer }[] = [];
const apple = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on("data", (part: Buffer) => parts.push(part));
  request.on("end", () => {
    got.push({ path: request.url!, headers: request.headers, body: Buffer.concat(parts) });
    response.writeHead(answer).end(answer === 201 ? "" : '{"reason":"BadJwtToken"}');
  });
});
beforeAll(async () => {
  await new Promise<void>((up) => apple.listen(0, "127.0.0.1", up));
  env = { PUSH_URL: `http://127.0.0.1:${(apple.address() as AddressInfo).port}`, ORIGIN } as Env;
  w = await start();
  owner = await setUp(w);
});
afterAll(async () => {
  await w.mf.dispose();
  apple.close();
});
const one = (endpoint: string) => ({ endpoint, authorization: "vapid t=a, k=b", body: "AAEC" });

it("what the phone encrypted reaches Apple as it is", async () => {
  await push(env, one(`${env.PUSH_URL}/phone`));
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({
    path: "/phone",
    headers: { authorization: "vapid t=a, k=b", "content-encoding": "aes128gcm", ttl: "600" },
  });
  expect([...got[0]!.body]).toEqual([0, 1, 2]);
});

it("what Apple refuses is said with its reason", async () => {
  answer = 403;
  await expect(push(env, one(`${env.PUSH_URL}/phone`))).rejects.toThrow(
    '苹果没有收下（403）{"reason":"BadJwtToken"}',
  );
});

it("nothing is sent to an address that is not Apple's", async () => {
  for (const to of [
    "https://evil.test/x",
    "https://web.push.apple.com.evil.test/x",
    "https://web.push.apple.com@evil.test/x",
    "http://web.push.apple.com/x",
    "https://web.push.apple.com:8443/x",
    "nothing",
  ]) {
    const r = await w.call("/api/push", { ...post(one(to)), as: owner });
    expect([to, r.status, await r.json()]).toEqual([to, 400, { error: "只能推送到 iPhone" }]);
  }
});
