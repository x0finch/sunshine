import { buttonVariants } from "@sunshine/kit/button";
import type { ReactNode } from "react";
import { CONSOLE } from "./api.ts";

export const Screen = ({ children }: { children: ReactNode }) => (
  <main className="mx-auto flex min-h-svh w-full max-w-lg flex-col gap-6 bg-background px-4 py-6">
    {children}
  </main>
);
export const NeedsLogin = ({ then }: { then: string }) => (
  <Screen>
    <h1 className="text-xl font-semibold">先登录</h1>
    <a
      href={`${CONSOLE}/login?then=${encodeURIComponent(then)}`}
      className={buttonVariants({ size: "lg" })}
    >
      去登录
    </a>
  </Screen>
);
