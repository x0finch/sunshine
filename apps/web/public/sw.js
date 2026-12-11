// The console's service worker. When the console is opened or reloaded and the server has not
// answered within a moment (Fly is starting or resuming the machine), the browser shows the
// page shell below, which says the server is waking, until the server answers; then the real
// page loads. Pages the server has rendered are never kept or served from here: nothing is
// cached at all, so a deploy can leave nothing stale behind. Only page navigations are handled;
// requests to /api/ (sign-in, the MCP endpoint), server functions and assets go straight to the
// network, untouched.
const SHELL_AFTER_MS = 1500;
// After the server has answered, a slow page is only slow: it is not answered with the shell.
const AWAKE_MS = 30_000;
const PROBE = "/sw.js?wake";

let answeredAt = 0;
const answered = (response) => {
  answeredAt = Date.now();
  return response;
};

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // This worker caches nothing; whatever another script may have left goes.
      for (const key of await caches.keys()) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== "GET") return;
  if (url.pathname + url.search === PROBE) {
    event.respondWith(fetch(request, { cache: "no-store" }).then(answered));
    return;
  }
  if (request.mode !== "navigate" || url.pathname.startsWith("/api/")) return;
  event.respondWith(navigate(request));
});

async function navigate(request) {
  const network = fetch(request).then(answered);
  if (Date.now() - answeredAt < AWAKE_MS) return network;
  const late = new Promise((resolve) => setTimeout(resolve, SHELL_AFTER_MS, null));
  const first = await Promise.race([network.catch(() => null), late]);
  if (first !== null) return first;
  return new Response(SHELL, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

// The nav's outline and the waking state, in the console's own tokens
// (packages/ui/src/styles/globals.css) and layout (src/routes/_authed.tsx).
const SHELL = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sunshine</title>
<style>
:root{--background:lab(98.84% 0 0);--foreground:#181818;--card:lab(96.52% 0 0);--muted:lab(93% 0 0);--muted-foreground:#6a6a6a;--primary:#181818;--primary-foreground:lab(98.84% 0 0)}
@media (prefers-color-scheme:dark){:root{--background:#151515;--foreground:#f2f2f2;--card:#1c1c1c;--muted:oklch(0.269 0 0);--muted-foreground:#a0a0a0;--primary:#f2f2f2;--primary-foreground:#151515}}
*{box-sizing:border-box;margin:0}
body{background:var(--background);color:var(--foreground);font-family:"Geist Variable",ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.page{max-width:42rem;margin:0 auto;padding:48px 24px;display:flex;flex-direction:column;gap:48px;min-height:100dvh}
.page.bare{justify-content:center}
nav{margin:0 -4px;overflow:hidden}
.tabs{display:inline-flex;gap:4px;padding:4px;border-radius:9999px;background:var(--card);white-space:nowrap}
.tabs span{padding:6px 14px;border-radius:9999px;font-size:14px;line-height:20px;font-weight:500;color:var(--muted-foreground)}
.tabs span.on{background:var(--primary);color:var(--primary-foreground)}
main{display:flex;flex-direction:column;gap:48px}
.head{display:flex;align-items:center;justify-content:space-between;gap:24px}
.state{font-size:14px;color:var(--muted-foreground)}
.lines{display:flex;flex-direction:column;gap:16px}
.bar{height:20px;border-radius:9999px;background:var(--muted);animation:pulse 2s cubic-bezier(.4,0,.6,1) infinite}
.bar.title{height:28px;width:10rem}
@keyframes pulse{50%{opacity:.5}}
@media (prefers-reduced-motion:reduce){.bar{animation:none}}
</style>
</head>
<body>
<div class="page">
<nav aria-label="主导航"><div class="tabs">
<span data-to="/">审批</span><span data-to="/strategies">策略</span><span data-to="/keys">密钥</span><span data-to="/agents">Agents</span><span data-to="/passkey">通行密钥</span>
</div></nav>
<main>
<div class="head"><div class="bar title"></div><p class="state" role="status">正在唤醒服务器</p></div>
<div class="lines"><div class="bar" style="width:75%"></div><div class="bar" style="width:50%"></div><div class="bar" style="width:66%"></div></div>
</main>
</div>
<script>
(() => {
  const path = location.pathname;
  if (path.startsWith("/login")) {
    document.querySelector("nav").remove();
    document.querySelector(".page").classList.add("bare");
    document.title = "登录 · Sunshine";
  } else {
    const tabs = [...document.querySelectorAll(".tabs span")];
    const on = tabs.find((t) => t.dataset.to !== "/" && (path === t.dataset.to || path.startsWith(t.dataset.to + "/"))) || tabs[0];
    on.classList.add("on");
    document.title = on.textContent + " · Sunshine";
  }
  // The first answer from the server means it is up: the real page is loaded in place of this.
  const probe = async () => {
    try {
      const r = await fetch("${PROBE}", { cache: "no-store" });
      if (r.ok) return location.reload();
    } catch {}
    setTimeout(probe, 1000);
  };
  probe();
})();
</script>
</body>
</html>`;
