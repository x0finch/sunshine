// No code but the console's own is on the page while a trade key is typed or opened. What a strategy
// shows runs in a frame that cannot see out, and is taken away all the same.
const told = new Set<() => void>();
let held = 0;
/** Hears that the frames were taken away. */
export function whenAlone(tell: () => void): () => void {
  told.add(tell);
  return () => told.delete(tell);
}
/** Whether none may come now. */
export const isAlone = (): boolean => held > 0;
/** Until what it returns is called no frame comes back either: one may still have been on its way. */
export function alone(): () => void {
  held += 1;
  for (const frame of document.querySelectorAll("iframe")) frame.remove();
  for (const tell of told) tell();
  let mine = 1;
  return () => {
    held -= mine;
    mine = 0;
  };
}
