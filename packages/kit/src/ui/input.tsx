import * as React from "react"
import { Input as InputPrimitive } from "@base-ui/react/input"
import { cn } from "../lib/utils"

/** From a field whose key on a phone's keyboard says 下一步 to the one after it, not to the form's
 * button. While a word is still being put together the key belongs to that word. */
function next(e: React.KeyboardEvent<HTMLInputElement>) {
  const { form, enterKeyHint } = e.currentTarget
  if (e.key !== "Enter" || enterKeyHint !== "next" || e.nativeEvent.isComposing) return
  e.preventDefault()
  const fields = [...(form?.querySelectorAll("input") ?? [])]
  fields[fields.indexOf(e.currentTarget) + 1]?.focus()
}

function Input({ className, type, enterKeyHint = "done", ...props }: React.ComponentProps<"input">) {
  return (
    <InputPrimitive
      type={type}
      enterKeyHint={enterKeyHint}
      onKeyDown={next}
      data-slot="input"
      className={cn(
        "cn-input w-full min-w-0 outline-none file:inline-flex file:border-0 file:bg-transparent file:text-foreground placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Input }
