import { buttonVariants } from "@sunshine/kit/button";
import { Toaster } from "@sunshine/kit/sonner";
import { drawnLook, FIRST_LOOK, followLook, watchLook } from "@sunshine/kit/look";
import type { QueryClient } from "@tanstack/react-query";
import {
  HeadContent,
  Link,
  Outlet,
  Scripts,
  createRootRouteWithContext,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { LAUNCH_SCREENS, launchFile } from "@/launch";
import { DOORS } from "@/places";
import { Confirms } from "@/parts/confirm";
import { Empty } from "@/parts/frame";
import { Opening } from "@/parts/opening";
import { Shell } from "@/parts/shell";
import css from "../styles.css?url";

const launchScreens = LAUNCH_SCREENS.flatMap(([w, h, dpr]) =>
  (["light", "dark"] as const).map((look) => ({
    rel: "apple-touch-startup-image",
    media: `screen and (device-width: ${w}px) and (device-height: ${h}px) and (-webkit-device-pixel-ratio: ${dpr}) and (orientation: portrait) and (prefers-color-scheme: ${look})`,
    href: launchFile(w, h, dpr, look),
  })),
);

export const Route = createRootRouteWithContext<{ client: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { title: "Sunshine" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-title", content: "Sunshine" },
    ],
    links: [
      { rel: "stylesheet", href: css },
      { rel: "icon", href: "/icon.svg", type: "image/svg+xml" },
      { rel: "apple-touch-icon", href: "/icon-180.png" },
      { rel: "manifest", href: "/app.webmanifest" },
      ...launchScreens,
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

/** Before the app is there the shell draws an empty page of it, which a door is not. And an app on the
 * home screen behaves as one from its first moment. */
const WHERE =
  `var d=document.documentElement;d.toggleAttribute("data-door",${JSON.stringify(DOORS)}.includes(location.pathname));` +
  `d.toggleAttribute("data-app",matchMedia("(display-mode: standalone)").matches)`;
function Document({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN" className="dark style-vega" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: FIRST_LOOK }} />
        <script dangerouslySetInnerHTML={{ __html: WHERE }} />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function Root() {
  // The page now drawn, not the address: while one page gives way to another the two differ.
  const page = useRouterState({ select: (s) => s.matches.at(-1)?.fullPath ?? "" });
  // One shell is built for every address, so it holds what is the same for all of them.
  const [here, setHere] = useState(false);
  useEffect(() => {
    followLook();
    delete document.documentElement.dataset.door;
    // oxlint-disable-next-line react/set-state-in-effect
    setHere(true);
  }, []);
  if (!here) return <Opening />;
  return (
    <>
      {DOORS.includes(page) ? (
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
