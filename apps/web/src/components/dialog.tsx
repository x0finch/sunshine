import { MorphingModal } from "@sunshine/ui/components/motion/morphing-modal";
import { cn } from "@sunshine/ui/lib/utils";
import { useSyncExternalStore, type ReactNode } from "react";

const WIDE = "(min-width: 1024px)";

/** Whether the screen is wide enough for the sidebar (Tailwind's `lg`). */
export function useWide(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const q = matchMedia(WIDE);
      q.addEventListener("change", changed);
      return () => q.removeEventListener("change", changed);
    },
    () => matchMedia(WIDE).matches,
    () => true,
  );
}

/**
 * Where something is created or confirmed: centred on a wide screen, rising from the bottom on
 * a phone. `view` names what it shows; changing it morphs the one panel into the next view.
 * While `busy`, Escape and the backdrop leave it open: a passkey prompt is on its way.
 */
export function Dialog(props: {
  view: string | null;
  onClose: () => void;
  busy?: boolean;
  wide?: boolean;
  children: ReactNode;
}) {
  const wide = useWide();
  return (
    <MorphingModal
      viewId={props.view}
      onClose={() => {
        if (!props.busy) props.onClose();
      }}
      placement={wide ? "center" : "bottom"}
      className={cn("max-h-full overflow-auto", props.wide ? "max-w-2xl" : "max-w-md")}
    >
      {props.children}
    </MorphingModal>
  );
}

/** One view of a dialog: its title and state, what it shows, its error and its buttons. */
export function DialogView(props: {
  title: ReactNode;
  badge?: ReactNode;
  children?: ReactNode;
  error?: string | null;
  actions: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-6 p-1">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="min-w-0 text-lg font-semibold break-words">{props.title}</h2>
        {props.badge}
      </div>
      {props.children}
      {props.error && <p className="text-sm text-destructive">{props.error}</p>}
      {/* A phone stacks the actions full width, the primary one on top (#72 phone 5). */}
      <div className="flex flex-wrap justify-end gap-3 max-lg:flex-col-reverse max-lg:[&>*]:w-full">
        {props.actions}
      </div>
    </div>
  );
}
