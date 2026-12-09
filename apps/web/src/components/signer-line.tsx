import { Row, Rows } from "./rows";

// The signer's hold is short (10 s by default), so the code is brought into view at once.
const reveal = (el: HTMLElement | null) => el?.scrollIntoView({ block: "nearest" });

/**
 * The short code the signer's Telegram message shows for the same thing, as the page's key
 * figure. What the human does with it is in docs/v2-setup.md.
 */
export function SignerLine(props: {
  line: string;
  state?: string;
  blocked?: boolean;
  rows?: [label: string, value: string][];
}) {
  return (
    <section ref={reveal} className="flex flex-col gap-4">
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
