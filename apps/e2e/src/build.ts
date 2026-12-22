import { Stack } from "./stack.ts";

/** The pages are built once for all files of drills. */
export default (): void => new Stack().build();
