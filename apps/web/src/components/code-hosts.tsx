import { Badge } from "@/components/badge";
import { hostsHeading } from "@/lib/manifest";

/**
 * The hosts a version's code may reach besides the venue, said as what it means for the human
 * approving it: the code holds the strategy's read-only key and can send what it reads there.
 */
export function CodeHosts(props: {
  hosts: { name: string; added: boolean }[];
  /** False for a data source that is handed no key; left out, the code holds one. */
  holdsKey?: boolean;
}) {
  if (props.hosts.length === 0) return null;
  return (
    <section className="flex flex-col gap-3 text-sm">
      <h2>{hostsHeading(props.holdsKey ?? true)}</h2>
      <ul aria-label="代码可发送数据到" className="flex flex-col gap-2">
        {props.hosts.map((h) => (
          <li key={h.name} className="flex min-w-0 items-center gap-2">
            <span className="font-mono break-all">{h.name}</span>
            {h.added && <Badge tone="warning">新增</Badge>}
          </li>
        ))}
      </ul>
    </section>
  );
}
