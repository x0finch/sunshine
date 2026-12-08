import type { ReactNode } from "react";

// The signer's hold is short (10 s by default), so the code is brought into view at once.
const reveal = (el: HTMLElement | null) => el?.scrollIntoView({ block: "nearest" });

/** A code to compare with the signer's Telegram message, and what to do with it. */
export function SignerLine(props: { line: string; detail?: string; children: ReactNode }) {
  return (
    <section ref={reveal} className="flex flex-col gap-2">
      <p className="font-mono text-[28px] leading-9 font-semibold">{props.line}</p>
      {props.detail && <p className="font-mono text-sm text-muted-foreground">{props.detail}</p>}
      <p className="text-sm text-muted-foreground">{props.children}</p>
    </section>
  );
}
