import { useEffect } from "react";

/** The entry file a page starts with. Its name changes with every build. */
const entry = (page: string) => /\/assets\/index-[\w-]+\.js/.exec(page)?.[0];
const RELOADED = "reloaded";

/** Loads the new version when one comes back to the app and there is one. An app on the home
 * screen stays open for days, so without this it would go on with the old pages. */
export function useNewVersion(): void {
  useEffect(() => {
    const mine = entry(document.documentElement.outerHTML);
    const look = async () => {
      // A passkey prompt hides the page too: what the person is in the middle of stays.
      const busy = () => document.hidden || document.querySelector('[role="dialog"]') !== null;
      if (busy()) return;
      const page = await fetch("/", { cache: "no-store" }).then(
        (r) => (r.ok ? r.text() : ""),
        () => "",
      );
      const now = entry(page);
      if (mine && now && now !== mine && !busy()) location.reload();
    };
    // A page not loaded yet went away with the old version.
    const gone = () => {
      const before = Number(sessionStorage.getItem(RELOADED));
      if (Date.now() - before < 60_000) return;
      sessionStorage.setItem(RELOADED, String(Date.now()));
      location.reload();
    };
    const back = () => void look();
    document.addEventListener("visibilitychange", back);
    addEventListener("vite:preloadError", gone);
    return () => {
      document.removeEventListener("visibilitychange", back);
      removeEventListener("vite:preloadError", gone);
    };
  }, []);
}
