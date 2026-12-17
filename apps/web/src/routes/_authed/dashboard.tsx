import { createFileRoute, useRouter } from "@tanstack/react-router";
import { DashboardView } from "@/components/dashboard-view";
import { Pending } from "@/components/route-states";
import { getDashboard, removeDashboardCard, showDashboardCard } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { useAction } from "@/lib/use-action";

export const Route = createFileRoute("/_authed/dashboard")({
  loader: () => getDashboard(),
  head,
  pendingComponent: Pending,
  component: Dashboard,
});

function Dashboard() {
  const facts = Route.useLoaderData();
  const router = useRouter();
  const action = useAction();
  const decide = (key: string, id: string, send: typeof showDashboardCard) =>
    void action.run(
      `${key} ${id}`,
      async () => {
        await send({ data: id });
        await router.invalidate();
      },
      "sending",
    );
  return (
    <DashboardView
      facts={facts}
      busy={action.busy}
      error={action.error}
      onShow={(id) => decide("show", id, showDashboardCard)}
      onRemove={(id) => decide("remove", id, removeDashboardCard)}
    />
  );
}
