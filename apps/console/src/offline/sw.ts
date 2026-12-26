// Hands out one page when a page cannot be had. Everything else goes to the network untouched.
interface Waits extends Event {
  waitUntil(done: Promise<unknown>): void;
}
interface Asked extends Event {
  request: Request;
  respondWith(answer: Promise<Response>): void;
}
const KEPT = "offline";
// Without its ending, or the server leads there, and what was led elsewhere opens no page.
const FILES = ["/offline", "/offline.js"];

addEventListener("install", (e) => {
  const fresh = FILES.map((f) => new Request(f, { cache: "reload" }));
  (e as Waits).waitUntil(caches.open(KEPT).then((c) => c.addAll(fresh)));
});
addEventListener("fetch", (e) => {
  const asked = e as Asked;
  const { request } = asked;
  const kept = async (file: string) => (await caches.match(file)) ?? Response.error();
  const answer = (file: string) => asked.respondWith(fetch(request).catch(() => kept(file)));
  if (request.mode === "navigate") answer("/offline");
  else if (new URL(request.url).pathname === "/offline.js") answer("/offline.js");
});
