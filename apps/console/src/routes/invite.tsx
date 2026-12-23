import { createFileRoute } from "@tanstack/react-router";
import { Door, register } from "@/parts/door";

export const Route = createFileRoute("/invite")({ component: Invite });

function Invite() {
  return (
    <Door
      title="你被邀请查看 Sunshine（只读）"
      button="创建通行密钥"
      // The token sits behind the #, which a browser never sends to a server's log.
      go={() => register("invite")({ token: location.hash.slice(1) })}
    />
  );
}
