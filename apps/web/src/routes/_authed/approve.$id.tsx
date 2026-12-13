import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Badge, EnvBadge } from "@/components/badge";
import { OrderApproval, useComparison } from "@/components/order-approval";
import { DetailHead } from "@/components/page";
import { describeParts } from "@/lib/describe";
import { envOf } from "@/lib/env";
import { getPending, getPendingContext } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/approve/$id")({
  loader: async ({ params }) => {
    const [item, context] = await Promise.all([
      getPending({ data: params.id }),
      // Beside the order only: without it the order is still shown and can be approved.
      getPendingContext({ data: params.id }).catch(() => null),
    ]);
    return { item, context };
  },
  head,
  component: Approve,
});

const BACK = { to: "/approvals", search: { tab: "orders" }, label: "审批", here: "订单" } as const;

function Approve() {
  const { item, context } = Route.useLoaderData();
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const comparison = useComparison(item, id);

  if (!item)
    return (
      <>
        <DetailHead back={BACK} title="订单" />
        <p className="text-muted-foreground">该订单已不在待审批中</p>
      </>
    );

  return (
    <>
      <DetailHead
        back={BACK}
        title={describeParts(item.body).strategy}
        badge={
          <>
            <EnvBadge env={envOf((item.body as { env?: unknown }).env)} />
            {item.rejected !== null ? (
              <Badge>已拒绝</Badge>
            ) : comparison === null ? (
              <Badge tone="danger">哈希不符</Badge>
            ) : undefined}
          </>
        }
      />
      <OrderApproval
        id={id}
        item={item}
        context={context}
        onApproved={() => navigate({ to: "/approvals", search: { tab: "orders" } })}
      />
    </>
  );
}
