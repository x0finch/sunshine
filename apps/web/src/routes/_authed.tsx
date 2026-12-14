import { cn } from "@sunshine/ui/lib/utils";
import {
  Outlet,
  createFileRoute,
  redirect,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import {
  AnimatedSidebarInset,
  AnimatedSidebarProvider,
} from "@sunshine/ui/components/motion/animated-sidebar";
import { useEffect, useState } from "react";
import {
  BottomBar,
  NavContext,
  Sidebar,
  sectionOf,
  tabOf,
  type ShellData,
} from "@/components/shell";
import { authClient } from "@/lib/auth-client";
import { healthLines } from "@/lib/health";
import {
  currentUser,
  listEnableRequests,
  listPending,
  listResumable,
} from "@/lib/server/console-fns";
import { signedIn } from "@/lib/session";
import { waitingCount } from "@/lib/waiting";

/**
 * What the navigation shows besides its links. Never awaited by the loader: the page does not
 * wait for it, and when it cannot be read the navigation shows no count and no health lines.
 */
async function shellData(): Promise<ShellData | null> {
  try {
    const [orders, requests, resumable] = await Promise.all([
      listPending(),
      listEnableRequests(),
      listResumable(),
    ]);
    return { waiting: waitingCount(orders, requests), health: healthLines(resumable) };
  } catch {
    return null;
  }
}

/** The navigation's data, kept from the last read until the next one is in: no flicker. */
function useShell(promise: Promise<ShellData | null>): ShellData | null {
  const [data, setData] = useState<ShellData | null>(null);
  useEffect(() => {
    let live = true;
    void promise.then((d) => {
      if (live && d !== null) setData(d);
    });
    return () => {
      live = false;
    };
  }, [promise]);
  return data;
}

// Back from the background after this long, a page's data is read again: the list it shows may
// have changed meanwhile. A passkey prompt takes the focus for less.
const AWAY_MS = 5_000;

/** Reads the current page's data again when the page comes back to the foreground. */
function useFreshOnReturn() {
  const router = useRouter();
  useEffect(() => {
    let away: number | null = null;
    const leave = () => {
      away ??= Date.now();
    };
    const back = () => {
      if (document.visibilityState !== "visible") return leave();
      if (away !== null && Date.now() - away >= AWAY_MS) void router.invalidate();
      away = null;
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("blur", leave);
    window.addEventListener("focus", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", back);
    };
  }, [router]);
}

function Layout() {
  // Whatever brought the browser here checked the session: the server's render or a server
  // function.
  useEffect(() => signedIn.remember(), []);
  useFreshOnReturn();
  const shell = useShell(Route.useLoaderData().shell);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();
  const [leaving, setLeaving] = useState(false);
  const signOut = async () => {
    setLeaving(true);
    try {
      await authClient.signOut();
      await navigate({ to: "/login" });
    } finally {
      setLeaving(false);
    }
  };
  const nav = {
    current: sectionOf(pathname),
    tab: tabOf(pathname),
    shell,
    leaving,
    onSignOut: () => void signOut(),
  };
  return (
    // 200 px, as #72 lays the run pages out at 1280 px: sidebar, main, right rail.
    <AnimatedSidebarProvider style={{ "--sidebar-width": "12.5rem" }}>
      <Sidebar {...nav} />
      <AnimatedSidebarInset>
        <div
          className={cn(
            "mx-auto flex w-full flex-col gap-10 px-5 pt-8 pb-[calc(8rem+env(safe-area-inset-bottom)+var(--phone-strip,0px))] md:px-12 md:py-10 xl:px-10",
            // --phone-strip: the height of a run page's fixed strip of controls on a phone
            // (run-controls.tsx), so the last row scrolls clear of it.
            // The run board and a strategy's run page have two columns on a wide screen (#72).
            pathname === "/" || pathname.startsWith("/run/") ? "max-w-7xl" : "max-w-4xl",
          )}
        >
          <NavContext.Provider value={nav}>
            <Outlet />
          </NavContext.Provider>
        </div>
      </AnimatedSidebarInset>
      {/* A version or an order is a detail page with its own bottom bar: no dock there (#84 design). */}
      {!DETAIL.test(pathname) && <BottomBar {...nav} />}
    </AnimatedSidebarProvider>
  );
}

const DETAIL = /^\/(approve|manifest)\//;

// Redirecting is only for the eye: every server function checks the session itself and sends
// the browser to sign-in when it has ended. So a tab that has seen the human signed in does not
// ask again on every navigation.
export const Route = createFileRoute("/_authed")({
  beforeLoad: async () => {
    if (signedIn.known()) return;
    if (!(await currentUser())) throw redirect({ to: "/login" });
    signedIn.remember();
  },
  loader: () => ({ shell: shellData() }),
  component: Layout,
});
