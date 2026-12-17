import { createFileRoute, isRedirect, useRouter } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { DashboardView } from "@/components/dashboard-view";
import { Pending } from "@/components/route-states";
import { saveFailed, type Arranged, type Placed, type StoredLayouts } from "@/lib/dashboard-layout";
import { errorText } from "@/lib/error-text";
import {
  getDashboard,
  removeDashboardCard,
  resetDashboardLayout,
  saveDashboardLayout,
  showDashboardCard,
} from "@/lib/server/console-fns";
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
  // What was kept as the page opened, then every move since: a save that fails loses nothing
  // on the screen.
  const [layout, setLayout] = useState<StoredLayouts>(facts.layout);
  const [unsaved, setUnsaved] = useState<string | null>(null);
  const decide = (key: string, id: string, send: typeof showDashboardCard) =>
    void action.run(
      `${key} ${id}`,
      async () => {
        await send({ data: id });
        await router.invalidate();
      },
      "sending",
    );
  const arranged = useCallback(
    (bp: Arranged, placed: Placed[]) => setLayout((kept) => ({ ...kept, [bp]: placed })),
    [],
  );
  const save = useCallback(
    async (breakpoint: Arranged, items: Placed[]) => {
      try {
        await saveDashboardLayout({ data: { breakpoint, items } });
        setUnsaved(null);
      } catch (e) {
        if (isRedirect(e)) await router.navigate(router.resolveRedirect(e).options);
        else setUnsaved(saveFailed(errorText(e)));
      }
    },
    [router],
  );
  const reset = () =>
    void action.run(
      "reset layout",
      async () => {
        await resetDashboardLayout();
        setLayout({});
        setUnsaved(null);
      },
      "sending",
    );
  return (
    <DashboardView
      facts={facts}
      layout={layout}
      busy={action.busy}
      error={action.error ?? unsaved}
      onShow={(id) => decide("show", id, showDashboardCard)}
      onRemove={(id) => decide("remove", id, removeDashboardCard)}
      onArranged={arranged}
      onSaveLayout={(bp, placed) => void save(bp, placed)}
      onResetLayout={reset}
    />
  );
}
