import { Badge } from "@/components/badge";

/**
 * The hosts a version's code may reach besides the venue, said as what it means for the human
 * approving it: the code holds the strategy's read-only key and can send what it reads there.
 */
export function CodeHosts(props: { hosts: { name: string; added: boolean }[] }) {
  if (props.hosts.length === 0) return null;
  return (
    <section className="flex flex-col gap-3 text-sm">
      <h2>这版代码持有只读密钥，除 OKX 外还能把数据发到</h2>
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
