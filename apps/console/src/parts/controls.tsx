import { cn } from "@sunshine/kit/utils";
import type { ComponentProps, KeyboardEvent } from "react";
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

/** From a field whose key on a phone's keyboard says 下一步 to the one after it, not to the form's
 * button. While a word is still being put together the key belongs to that word. */
function next(e: KeyboardEvent<HTMLInputElement>) {
  const { form, enterKeyHint } = e.currentTarget;
  if (e.key !== "Enter" || enterKeyHint !== "next" || e.nativeEvent.isComposing) return;
  e.preventDefault();
  const fields = [...(form?.querySelectorAll("input") ?? [])];
  fields[fields.indexOf(e.currentTarget) + 1]?.focus();
}
/** A field whose text is the page's own takes each change by `onValueChange`. By `onChange` the field
 * under it takes the first change back, so that is not offered. */
export const Input = ({
  className,
  ...p
}: Omit<ComponentProps<typeof GlassInput>, "size" | "onChange">) => (
  <GlassInput
    enterKeyHint="done"
    onKeyDown={next}
    {...p}
    size="lg"
    clearLabel="清空"
    className={cn("w-full", className)}
    // What is wrong stands beneath in words; the field itself is only coloured, never framed.
    inputClassName="aria-invalid:text-destructive"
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
      // As wide as its longest value where there is room, and narrower where what it stands beside
      // leaves less: a long name is cut short, never pushed off the screen.
      // The list is held to the button's width here as well: the glass sets it only once it has drawn,
      // and until then one long name made the list wider than the screen.
      className="flex w-fit max-w-56 min-w-0 flex-col [&>[data-slot=select-content]]:w-(--anchor-width)!"
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
    >
      {/* The list is as wide as the button, so the button has room for the longest value. */}
      {p.items.map(([v, text]) => (
        <i
          key={v}
          data-text={text}
          className="h-0 overflow-hidden pr-9 pl-4 text-[0.9375rem] whitespace-nowrap not-italic before:content-[attr(data-text)]"
        />
      ))}
      <GlassSelect
        tempo="quick"
        label={p.label}
        placeholder="选择"
        value={p.value === null ? null : String(p.value)}
        // One line each: a long one is cut short in the list as on the button.
        options={p.items.map(([v, text]) => ({
          value: String(v),
          label: <span className="block min-w-0 truncate">{text}</span>,
        }))}
        onValueChange={(v) => {
          const to = p.items.find(([x]) => String(x) === v)?.[0];
          if (to !== undefined && to !== p.value) p.set(to);
        }}
        className="w-full! gap-0! [&_[data-slot=select-label]]:sr-only [&_[data-slot=select-trigger]]:h-10! [&_[data-slot=select-trigger]]:gap-1.5! [&_[data-slot=select-trigger]]:pr-3! [&_[data-slot=select-trigger]]:pl-4! [&_[data-slot=select-trigger]]:font-normal! [&_[data-slot=select-value]]:truncate"
      />
    </div>
  );
}
