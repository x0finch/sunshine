// The console's service worker. When the console is opened or reloaded and the server has not
// answered within a moment (Fly is starting or resuming the machine), the browser shows the
// page shell below, which says the server is waking, until the server answers; then the real
// page loads. Pages the server has rendered are never kept or served from here: nothing is
// cached at all, so a deploy can leave nothing stale behind. Only page navigations are handled;
// requests to /api/ (sign-in, the MCP endpoint), server functions and assets go straight to the
// network, untouched.
// To retire it, ship one here that calls self.registration.unregister(): browsers keep the last
// worker they were given, so deleting this file leaves it running.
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

// The navigation's outline and the waking state, in the console's own tokens
// (packages/ui/src/styles/globals.css) and layout (src/components/shell.tsx, src/routes/_authed.tsx):
// beUI's sidebar from a tablet up, beUI's dock at the bottom on a phone. The icons are outlines only.
const SHELL = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sunshine</title>
<style>
:root{--background:lab(98.84% 0 0);--foreground:#181818;--card:lab(96.52% 0 0);--muted:lab(93% 0 0);--muted-foreground:#6a6a6a;--primary:#181818;--primary-foreground:lab(98.84% 0 0);--border:lab(3.04863% 0 0 / 0.10)}
@media (prefers-color-scheme:dark){:root{--background:#151515;--foreground:#f2f2f2;--card:#1c1c1c;--muted:oklch(0.269 0 0);--muted-foreground:#a0a0a0;--primary:#f2f2f2;--primary-foreground:#151515;--border:#ffffff1a}}
*{box-sizing:border-box;margin:0}
body{background:var(--background);color:var(--foreground);font-family:"Geist Variable",ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
aside{position:fixed;inset:0 auto 0 0;width:16rem;display:none;flex-direction:column;background:var(--background);border-right:1px solid var(--border)}
.mark{padding:32px 24px 24px;font-size:18px;line-height:28px;font-weight:600}
.nav{display:flex;flex-direction:column;gap:2px;padding:8px 20px}
.nav span{display:flex;align-items:center;gap:10px;min-height:36px;padding:0 12px;border-radius:9999px;font-size:14px;font-weight:500;color:var(--muted-foreground)}
.nav span::before,.bottom span::before{content:"";width:16px;height:16px;margin:2px;border-radius:5px;background:currentColor;opacity:.25;flex:none}
.nav span.on{background:var(--muted);color:var(--foreground)}
.bottom{position:fixed;left:50%;transform:translateX(-50%);bottom:max(16px,env(safe-area-inset-bottom));display:flex;gap:6px;padding:4px 8px;border-radius:16px;border:1px solid var(--border);background:var(--card)}
.bottom{gap:12px;padding:4px 12px}
.bottom span{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:64px;height:64px;border-radius:12px;font-size:11px;font-weight:500;line-height:1;color:var(--muted-foreground)}
.bottom span.on{background:var(--muted);color:var(--foreground)}
.page{min-height:100dvh}
main{max-width:56rem;margin:0 auto;padding:32px 20px calc(128px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:40px}
.bare main{min-height:100dvh;max-width:24rem;justify-content:center;padding:32px 20px}
@media (min-width:768px){aside{display:flex}.bottom{display:none}.page{padding-left:16rem}main{padding:40px 48px}.bare .page{padding-left:0}}
.head{display:flex;align-items:center;justify-content:space-between;gap:24px;min-height:40px}
.state{font-size:14px;color:var(--muted-foreground)}
.row{display:flex;align-items:center;gap:24px;min-height:56px;padding:12px 0}
.bar{height:16px;border-radius:9999px;background:var(--muted);animation:pulse 2s cubic-bezier(.4,0,.6,1) infinite}
.bar.title{height:24px;width:6rem}
.bar.badge{height:24px;width:4rem;margin-left:auto}
@keyframes pulse{50%{opacity:.5}}
@media (prefers-reduced-motion:reduce){.bar{animation:none}}
</style>
</head>
<body>
<aside><div class="mark">Sunshine</div>
<nav class="nav" aria-label="主导航">
<span data-to="/">运行</span><span data-to="/dashboard">看板</span><span data-to="/approvals">审批</span><span data-to="/strategies">策略</span><span data-to="/keys">密钥</span><span data-to="/agents">Agents</span><span data-to="/passkey">通行密钥</span>
</nav></aside>
<div class="page">
<main>
<div class="head"><div class="bar title"></div><p class="state" role="status">正在唤醒服务器</p></div>
<div><div class="row"><div class="bar" style="width:66%"></div><div class="bar badge"></div></div><div class="row"><div class="bar" style="width:50%"></div><div class="bar badge"></div></div><div class="row"><div class="bar" style="width:60%"></div><div class="bar badge"></div></div></div>
</main>
</div>
<div class="bottom" aria-hidden="true"><span data-to="/">运行</span><span data-to="/dashboard">看板</span><span data-to="/approvals">审批</span><span data-to="/me">我</span></div>
<script>
(() => {
  const path = location.pathname;
  if (path.startsWith("/login")) {
    document.querySelector("aside").remove();
    document.querySelector(".bottom").remove();
    document.body.classList.add("bare");
    document.title = "登录 · Sunshine";
  } else {
    const tabs = [...document.querySelectorAll(".nav span")];
    const under = path.startsWith("/approve/") || path.startsWith("/manifest/") ? "/approvals" : "/";
    const on = tabs.find((t) => t.dataset.to !== "/" && (path === t.dataset.to || path.startsWith(t.dataset.to + "/"))) || tabs.find((t) => t.dataset.to === under);
    const me = path === "/me" || path === "/me/";
    if (!me) on.classList.add("on");
    // The phone's bar has 运行, 看板, 审批 and 我; every other section is under 我.
    const tab = me || !document.querySelector('.bottom span[data-to="' + on.dataset.to + '"]') ? "/me" : on.dataset.to;
    document.querySelector('.bottom span[data-to="' + tab + '"]').classList.add("on");
    document.title = (me ? "我" : on.textContent) + " · Sunshine";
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
