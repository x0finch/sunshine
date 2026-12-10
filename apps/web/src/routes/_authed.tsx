import { Button } from "@sunshine/ui/components/motion/button";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import {
  Outlet,
  createFileRoute,
  redirect,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { authClient } from "@/lib/auth-client";
import { currentUser } from "@/lib/server/console-fns";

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
  const signOut = async () => {
    await authClient.signOut();
    await navigate({ to: "/login" });
  };
  return (
    <nav aria-label="主导航" className="-mx-1 flex items-center justify-between gap-4">
      <Tabs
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
      <Button variant="ghost" size="sm" onClick={() => void signOut()}>
        登出
      </Button>
    </nav>
  );
}

// Redirecting is only for the eye: every server function checks the session itself.
export const Route = createFileRoute("/_authed")({
  beforeLoad: async () => {
    const user = await currentUser();
    if (!user) throw redirect({ to: "/login" });
    return { user };
  },
  component: () => (
    <div className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-12 px-6 py-12">
      <Nav />
      <main className="flex flex-col gap-12">
        <Outlet />
      </main>
    </div>
  ),
});
