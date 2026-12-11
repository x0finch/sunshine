import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { useNavigate } from "@tanstack/react-router";

type Tab = "run" | "orders" | "keys";

/**
 * A strategy's pages as tabs under its name (#72 desktop 2): how it runs, its orders, its keys.
 * Its versions stay on the strategies page and its parameters come with the operator actions.
 */
export function RunTabs(props: { id: string; current: Tab }) {
  const navigate = useNavigate();
  const go = (tab: string) => {
    const params = { id: props.id };
    if (tab === "run") void navigate({ to: "/run/$id", params });
    else if (tab === "orders") void navigate({ to: "/run/$id/orders", params });
    else void navigate({ to: "/keys/$strategy", params: { strategy: props.id } });
  };
  return (
    <Tabs value={props.current} onValueChange={go}>
      <TabsList>
        <TabsTrigger value="run">运行</TabsTrigger>
        <TabsTrigger value="orders">订单</TabsTrigger>
        <TabsTrigger value="keys">密钥</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}
