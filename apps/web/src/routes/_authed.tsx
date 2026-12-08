import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { currentUser } from "@/lib/server/engine";

// Redirecting is only for the eye: every server function checks the session itself.
export const Route = createFileRoute("/_authed")({
  beforeLoad: async () => {
    const user = await currentUser();
    if (!user) throw redirect({ to: "/login" });
    return { user };
  },
  component: () => (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-12 px-6 py-16">
      <Outlet />
    </main>
  ),
});
