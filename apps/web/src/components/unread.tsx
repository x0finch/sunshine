import { useRouter } from "@tanstack/react-router";

/** What a block shows when it could not be read; the rest of the page stays (#72 common). */
export function Unread() {
  const router = useRouter();
  return (
    <p className="text-sm text-muted-foreground">
      无法读取 ·{" "}
      <button
        type="button"
        className="rounded-full text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => void router.invalidate()}
      >
        重试
      </button>
    </p>
  );
}
