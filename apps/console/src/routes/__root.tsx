import { buttonVariants } from "@sunshine/kit/button";
import { Toaster } from "@sunshine/kit/sonner";
import { drawnLook, FIRST_LOOK, followLook, watchLook } from "@sunshine/kit/look";
import {
  HeadContent,
  Link,
  Outlet,
  Scripts,
  createRootRoute,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Confirms } from "@/parts/confirm";
import { Empty } from "@/parts/frame";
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
  notFoundComponent: Lost,
});

function Lost() {
  return (
    <div className="flex flex-col items-center">
      <Empty>没有这个页面</Empty>
      <Link to="/" className={buttonVariants({ variant: "secondary" })}>
        回总览
      </Link>
    </div>
  );
}

function Document({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN" className="dark style-vega" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: FIRST_LOOK }} />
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
  // One shell is built for every address, so it holds no page: whatever it held would be wrong
  // for the others.
  const [here, setHere] = useState(false);
  useEffect(() => {
    followLook();
    // oxlint-disable-next-line react/set-state-in-effect
    setHere(true);
  }, []);
  if (!here) return null;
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
      <Toasts />
    </>
  );
}
/** Beneath a page's title and its way back, which a message must not cover. */
const UNDER_TOP = { top: "calc(var(--top) + 3.25rem)" };
/** Sonner has colours of its own for each look and must be told which one is drawn. */
function Toasts() {
  const look = useSyncExternalStore(watchLook, drawnLook);
  return (
    <Toaster
      containerAriaLabel="提示"
      position="top-center"
      theme={look}
      offset={UNDER_TOP}
      mobileOffset={UNDER_TOP}
    />
  );
}
