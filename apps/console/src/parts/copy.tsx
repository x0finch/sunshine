import { Button } from "@/parts/controls";
import { cn } from "@sunshine/kit/utils";
import { Copy } from "lucide-react";
import { toast } from "@/parts/toast";

const copy = (text: string) =>
  navigator.clipboard.writeText(text).then(
    // One of each at a time, however often it is pressed.
    () => toast.success("已复制", { id: "copied" }),
    () => toast.error("复制不了，请长按选中", { id: "copied" }),
  );
/** Something to be taken elsewhere: its name, itself and a button that copies it. What is `long`
 * nobody reads, so only its beginning is shown. */
export function Secret({ name, value, long }: { name: string; value: string; long?: boolean }) {
  return (
    <div className="flex items-center gap-2 py-2 text-sm">
      <span className="w-10 shrink-0 text-muted-foreground">{name}</span>
      <code className={cn("min-w-0 flex-1 font-mono text-xs", long ? "truncate" : "break-all")}>
        {value}
      </code>
      <Button
        variant="secondary"
        round
        disabled={!value}
        aria-label={`复制${name}`}
        onClick={() => void copy(value)}
      >
        <Copy />
      </Button>
    </div>
  );
}
