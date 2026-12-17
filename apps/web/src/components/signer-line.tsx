import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { Row, Rows } from "./rows";

/**
 * The short code the signer's Telegram message shows for the same thing, as the page's key
 * figure. The human compares the two during the hold and, if they differ, undoes in Telegram.
 */
export function SignerLine(props: {
  line: string;
  state?: string;
  blocked?: boolean;
  rows?: [label: string, value: string][];
}) {
  // The signer's hold is short (10 s by default), so a new code is brought into view at once.
  // The pages reload their data right after sending, and the router then puts the scroll back
  // where it was, so the code is brought into view again once the router is idle.
  const ref = useRef<HTMLElement>(null);
  const idle = useRouterState({ select: (s) => s.status === "idle" });
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest" });
  }, [props.line, idle]);
  return (
    <section ref={ref} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <p className="font-mono text-3xl font-semibold">{props.line}</p>
        {props.state !== undefined && (
          <span
            className={`text-sm ${props.blocked ? "text-destructive" : "text-muted-foreground"}`}
          >
            {props.state}
          </span>
        )}
      </div>
      {props.rows !== undefined && props.rows.length > 0 && (
        <Rows>
          {props.rows.map(([label, value]) => (
            <Row key={label} label={label} mono>
              {value}
            </Row>
          ))}
        </Rows>
      )}
    </section>
  );
}
