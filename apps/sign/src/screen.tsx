import { buttonVariants } from "@sunshine/kit/button";
import type { ReactNode } from "react";
import { CONSOLE } from "./api.ts";

export const Screen = ({ children }: { children: ReactNode }) => (
  <main className="mx-auto flex min-h-svh w-full max-w-lg flex-col gap-6 bg-background px-4 py-6">
    {children}
  </main>
);
/** For who is not the owner: `role` says whether anyone is signed in at all. */
export const NotYou = ({ role, then }: { role: string; then: string }) => (
  <Screen>
    <h1 className="text-xl font-semibold">{role === "viewer" ? "只有管理员能用" : "先登录"}</h1>
    <a
      href={role === "viewer" ? CONSOLE : `${CONSOLE}/login?then=${encodeURIComponent(then)}`}
      className={buttonVariants({ size: "lg" })}
    >
      {role === "viewer" ? "返回" : "去登录"}
    </a>
  </Screen>
);
