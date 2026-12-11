import { AnimatedSidebarMenu } from "@sunshine/ui/components/motion/animated-sidebar";
import { createFileRoute } from "@tanstack/react-router";
import { PageHead, Section } from "@/components/page";
import { HealthLines, MeMenu, SignOutItem, useNav } from "@/components/shell";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/me")({
  head,
  component: Me,
});

// 我 on a phone (#72): the sections the bottom bar leaves out, the signer's and the engine's
// state, and sign-out. From a tablet up the sidebar shows all of this.
function Me() {
  const nav = useNav();
  const health = nav?.shell?.health ?? [];
  return (
    <>
      <PageHead title="我" />
      <MeMenu />
      {health.length > 0 && (
        <Section title="状态">
          <div className="flex flex-col gap-3 text-sm">
            <HealthLines lines={health} />
          </div>
        </Section>
      )}
      {nav !== null && (
        <AnimatedSidebarMenu>
          <SignOutItem leaving={nav.leaving} onSignOut={nav.onSignOut} />
        </AnimatedSidebarMenu>
      )}
    </>
  );
}
