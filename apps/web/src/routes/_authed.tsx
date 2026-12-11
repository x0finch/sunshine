import { StatefulButton } from "@sunshine/ui/components/motion/button";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import {
  Outlet,
  createFileRoute,
  redirect,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { currentUser } from "@/lib/server/console-fns";
import { signedIn } from "@/lib/session";

const NAV = [
  ["/", "审批"],
  ["/strategies", "策略"],
  ["/keys", "密钥"],
  ["/agents", "Agents"],
  ["/passkey", "通行密钥"],
] as const;

type Section = (typeof NAV)[number][0];

/** An order or a strategy version under review is reached from the approvals list. */
const sectionOf = (pathname: string): Section =>
  NAV.find(([to]) => to !== "/" && (pathname === to || pathname.startsWith(`${to}/`)))?.[0] ?? "/";

function Nav() {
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
  return (
    <nav aria-label="主导航" className="-mx-1 flex items-center justify-between gap-4">
      <Tabs
        className="min-w-0"
        value={sectionOf(pathname)}
        onValueChange={(to) => void navigate({ to: to as Section })}
      >
        <TabsList>
          {NAV.map(([to, label]) => (
            <TabsTrigger key={to} value={to}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <StatefulButton
        variant="ghost"
        size="sm"
        className="shrink-0"
        state={leaving ? "loading" : "idle"}
        loadingText="正在登出"
        onClick={() => void signOut()}
      >
        登出
      </StatefulButton>
    </nav>
  );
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
  return (
    <div className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-12 px-6 py-12">
      <Nav />
      <main className="flex flex-col gap-12">
        <Outlet />
      </main>
    </div>
  );
}

// Redirecting is only for the eye: every server function checks the session itself and sends
// the browser to sign-in when it has ended. So a tab that has seen the human signed in does not
// ask again on every navigation.
export const Route = createFileRoute("/_authed")({
  beforeLoad: async () => {
    if (signedIn.known()) return;
    if (!(await currentUser())) throw redirect({ to: "/login" });
    signedIn.remember();
  },
  component: Layout,
});
