import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { z } from "zod";
import { ApiError, assertion, post, queries } from "@/api";
import { Door } from "@/parts/door";

export const Route = createFileRoute("/login")({
  validateSearch: z.object({ then: z.string().startsWith("/").optional().catch(undefined) }),
  component: Login,
});

function Login() {
  const { then } = Route.useSearch();
  const me = useQuery(queries.me).data;
  if (me?.setup) return <Navigate to="/setup" replace />;
  return (
    <Door
      title="登录 Sunshine"
      text="用你注册过的通行密钥登录。"
      button="用通行密钥登录"
      to={then?.startsWith("//") ? "/" : then}
      go={async () => {
        if (!me) throw new ApiError(0, "连不上服务，请检查网络");
        const { challenge } = await post<{ challenge: string }>("/api/session/challenge");
        await post("/api/session", await assertion(challenge, me.rp_id));
      }}
    />
  );
}
