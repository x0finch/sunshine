import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import css from "../styles.css?url";

// The tokens in @sunshine/ui switch on a `dark` class. The console has no theme setting of its
// own: it follows the system, before the first paint and whenever the system changes.
const FOLLOW_SYSTEM_THEME = `(() => {
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => document.documentElement.classList.toggle("dark", dark.matches);
  apply();
  dark.addEventListener("change", apply);
})();`;

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "color-scheme", content: "light dark" },
      { title: "Sunshine" },
    ],
    scripts: [{ children: FOLLOW_SYSTEM_THEME }],
    links: [{ rel: "stylesheet", href: css }],
  }),
  component: () => <Outlet />,
  shellComponent: Document,
});

function Document({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body className="bg-background font-sans text-foreground antialiased">
        {children}
        <Scripts />
      </body>
    </html>
  );
}
