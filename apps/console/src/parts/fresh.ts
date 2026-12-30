import { Running } from "@/machine";

/** The entry file a page starts with. Its name changes with every build. */
export const entry = (page: string) => /\/assets\/index-[\w-]+\.js/.exec(page)?.[0];
const RELOADED = "reloaded";

/** An app on the home screen stays open for days, so without this it would go on with the old
 * pages. The new ones come with the next page, not under who is reading this one. */
export const version = new Running("newVersion", {
  loadAnew: () => {
    sessionStorage.setItem(RELOADED, String(Date.now()));
    location.reload();
  },
});

export function followVersion(): void {
  const mine = entry(document.documentElement.outerHTML);
  const look = async () => {
    if (document.hidden) return;
    const page = await fetch("/", { cache: "no-store" }).then(
      (r) => (r.ok ? r.text() : ""),
      () => "",
    );
    const now = entry(page);
    if (mine && now && now !== mine) version.send("FOUND");
  };
  document.addEventListener("visibilitychange", () => void look());
  addEventListener("vite:preloadError", () => {
    const before = Number(sessionStorage.getItem(RELOADED));
    version.send("PAGE_GONE", { notJustLoaded: Date.now() - before > 60_000 });
  });
}
