import { Button } from "@sunshine/ui/components/motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@sunshine/ui/components/motion/dropdown-menu";
import { Ellipsis } from "@sunshine/ui/icons";
import type { ReactNode } from "react";

export { DropdownMenuItem as MenuItem } from "@sunshine/ui/components/motion/dropdown-menu";
export { DropdownMenuSeparator as MenuSeparator } from "@sunshine/ui/components/motion/dropdown-menu";

/** A row's secondary actions behind "⋯". `label` names the button: whose actions they are. */
export function RowMenu(props: { label: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger>
        <Button variant="ghost" size="icon" aria-label={props.label} className="rounded-full">
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {props.children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
