import { Button } from "@sunshine/ui/components/motion/button";
import { Drawer } from "@sunshine/ui/components/motion/drawer";
import { X } from "@sunshine/ui/icons";
import type { ReactNode } from "react";

/** A row's details, from the right. On a phone it covers the screen and has a close button. */
export function SidePanel(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  badge?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Drawer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      side="right"
      ariaLabel={props.title}
      className="w-[30rem] max-w-full"
    >
      <div className="flex h-full flex-col gap-10 overflow-y-auto p-6 lg:p-8">
        <div className="flex items-start justify-between gap-4">
          <h2 className="min-w-0 pt-1 text-lg font-semibold break-all">{props.title}</h2>
          <div className="flex shrink-0 items-center gap-2 pt-1">
            {props.badge}
            <Button
              variant="ghost"
              size="icon"
              aria-label="关闭"
              className="-my-1 rounded-full lg:hidden"
              onClick={props.onClose}
            >
              <X />
            </Button>
          </div>
        </div>
        {props.children}
        {props.actions !== undefined && (
          <div className="mt-auto flex flex-wrap gap-3 [&>*]:flex-1">{props.actions}</div>
        )}
      </div>
    </Drawer>
  );
}
