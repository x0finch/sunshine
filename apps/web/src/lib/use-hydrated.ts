import { useSyncExternalStore } from "react";

const never = () => () => {};

/**
 * False on the server and in the browser's first render, true after: for what can only be drawn
 * in the viewer's own time zone, which the server does not know.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    never,
    () => true,
    () => false,
  );
}
