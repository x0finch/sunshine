import { Button } from "@sunshine/ui/components/motion/button";
import { Input } from "@sunshine/ui/components/motion/input";
import { Envelope, Eye, EyeSlash, Lock } from "reicon-react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import type { FormEvent } from "react";
import { authClient } from "@/lib/auth-client";

export const Route = createFileRoute("/login")({ component: Login });

function Login() {
  const navigate = useNavigate();
  const [mode, setMode] = useState<"in" | "up">("in");
  const [email, setEmail] = useState("");
  const [shown, setShown] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    const result =
      mode === "in"
        ? await authClient.signIn.email({ email, password })
        : await authClient.signUp.email({ email, password, name: email });
    setBusy(false);
    if (result.error) setError(result.error.message ?? "Failed");
    else await navigate({ to: "/" });
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-12 px-6">
      <h1 className="text-[18px] font-semibold">Sunshine</h1>
      <form onSubmit={submit} className="flex flex-col gap-6">
        <Input
          label="Email"
          type="email"
          placeholder="you@example.com"
          value={email}
          onChange={setEmail}
          autoComplete="email"
          leftIcon={<Envelope size={18} strokeWidth={2} />}
        />
        <Input
          label="Password"
          type={shown ? "text" : "password"}
          value={password}
          leftIcon={<Lock size={18} strokeWidth={2} />}
          rightIcon={
            <button
              type="button"
              aria-label={shown ? "Hide password" : "Show password"}
              onClick={() => setShown(!shown)}
              className="text-muted-foreground"
            >
              {shown ? <EyeSlash size={18} strokeWidth={2} /> : <Eye size={18} strokeWidth={2} />}
            </button>
          }
          onChange={setPassword}
          autoComplete={mode === "in" ? "current-password" : "new-password"}
          error={error}
          reserveErrorLine
        />
        <Button type="submit" disabled={busy}>
          {mode === "in" ? "Sign in" : "Create account"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setMode(mode === "in" ? "up" : "in")}>
          {mode === "in" ? "Create account" : "Sign in"}
        </Button>
      </form>
    </main>
  );
}
