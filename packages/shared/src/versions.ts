// How a draft and a version are told apart, wherever one is named.
import type { VersionRecord } from "./records.ts";

/** What stands of one that was current once: its number counts. */
export const RELEASED: readonly string[] = ["current", "retired", "banned"];

/** By the number of the version it is; a draft by the version it would be and which draft of that.
 * The owner reads no other number of it. */
export function numbered({ release, draft }: Pick<VersionRecord, "release" | "draft">): string {
  if (release !== null) return `第 ${release} 版`;
  return draft === null ? "新的一稿" : `第 ${draft.of} 版 第 ${draft.nth} 稿`;
}
