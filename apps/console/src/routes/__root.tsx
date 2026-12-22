import { Toaster } from "@sunshine/kit/sonner";
import { applyLook, savedLook } from "@sunshine/kit/look";
import {
  HeadContent,
  Outlet,
  Scripts,
  createRootRoute,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";
import { Confirms } from "@/parts/confirm";
import { Empty } from "@/parts/page";
import { Shell } from "@/parts/shell";
import css from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { title: "Sunshine" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-title", content: "Sunshine" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black" },
    ],
    links: [
      { rel: "stylesheet", href: css },
      { rel: "icon", href: "/icon.svg", type: "image/svg+xml" },
      { rel: "apple-touch-icon", href: "/icon-180.png" },
      { rel: "manifest", href: "/app.webmanifest" },
    ],
  }),
  shellComponent: Document,
  component: Root,
  notFoundComponent: () => <Empty>没有这个页面</Empty>,
});

function Document({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN" className="dark style-vega" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

const ALONE = ["/login", "/setup", "/invite"];
function Root() {
  // The page now drawn, not the address: while one page gives way to another the two differ.
  const page = useRouterState({ select: (s) => s.matches.at(-1)?.fullPath ?? "" });
  useEffect(() => applyLook(savedLook()), []);
  return (
    <>
      {ALONE.includes(page) ? (
        <Outlet />
      ) : (
        <Confirms>
          <Shell>
            <Outlet />
          </Shell>
        </Confirms>
      )}
      <Toaster position="bottom-right" mobileOffset={{ bottom: 140 }} />
    </>
  );
}
