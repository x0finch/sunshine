import { cn } from "@sunshine/kit/utils";
import { Fingerprint } from "lucide-react";
import type { ComponentProps, KeyboardEvent } from "react";
import { GlassActionButton } from "@/glass/glass-action-button";
import { GlassButton } from "@/glass/glass-button";
import { GlassInput } from "@/glass/glass-input";
import { GlassSelect } from "@/glass/glass-select";

const LOOK = {
  default: "bg-primary text-primary-foreground",
  destructive: "bg-destructive text-white",
  secondary: "",
};
/** A button of the library's, in the theme's colours. */
export const Button = ({
  variant = "default",
  round,
  className,
  children,
  ...p
}: {
  variant?: keyof typeof LOOK;
  /** For one sign. */
  round?: boolean;
} & Omit<ComponentProps<typeof GlassButton>, "material">) => (
  <GlassButton
    {...p}
    material={variant === "secondary" ? "clear" : "tinted"}
    className={cn(LOOK[variant], round && "size-10! px-0!", className)}
  >
    {children}
  </GlassButton>
);

/** A button that waits for an answer: it says so itself, and draws a tick once it came. `onAction`
 * throws where nothing came of it, and the button can be pressed again. */
export const Waits = ({
  signs,
  className,
  ...p
}: { signs?: boolean } & ComponentProps<typeof GlassActionButton>) => (
  <GlassActionButton
    size="lg"
    material="tinted"
    {...(signs && { icon: <Fingerprint /> })}
    {...p}
    className={cn("w-full justify-between", LOOK.default, className)}
  />
);

/** From a field whose key on a phone's keyboard says 下一步 to the one after it, not to the form's
 * button. While a word is still being put together the key belongs to that word. */
function next(e: KeyboardEvent<HTMLInputElement>) {
  const { form, enterKeyHint } = e.currentTarget;
  if (e.key !== "Enter" || enterKeyHint !== "next" || e.nativeEvent.isComposing) return;
  e.preventDefault();
  const fields = [...(form?.querySelectorAll("input") ?? [])];
  fields[fields.indexOf(e.currentTarget) + 1]?.focus();
}
export const Input = ({ className, ...p }: Omit<ComponentProps<typeof GlassInput>, "size">) => (
  <GlassInput
    enterKeyHint="done"
    onKeyDown={next}
    {...p}
    size="lg"
    clearLabel="清空"
    className={cn(
      // The library lets no host have a shadow, a ring included.
      "w-full outline-offset-2 focus-within:outline-2 focus-within:outline-ring has-[input[aria-invalid=true]]:outline-2 has-[input[aria-invalid=true]]:outline-destructive",
      className,
    )}
  />
);

/** One value of several, at the right of what it is: its glass grows into the list. */
export function Pick<T extends string | number>(p: {
  label: string;
  value: T | null;
  items: readonly (readonly [value: T, text: string])[];
  set: (value: T) => void;
}) {
  return (
    // A press in the list is never the start of pulling down the sheet around it.
    <div
      className="contents"
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
    >
      <GlassSelect
        label={p.label}
        placeholder="选择"
        value={p.value === null ? null : String(p.value)}
        options={p.items.map(([v, text]) => ({ value: String(v), label: text }))}
        onValueChange={(v) => {
          const to = p.items.find(([x]) => String(x) === v)?.[0];
          if (to !== undefined && to !== p.value) p.set(to);
        }}
        className="w-48! min-w-0 gap-0! [&_[data-slot=select-label]]:sr-only [&_[data-slot=select-trigger]]:h-10! [&_[data-slot=select-trigger]]:font-normal! [&_[data-slot=select-value]]:truncate"
      />
    </div>
  );
}
