// How a draft and a version are told apart, wherever one is named.
import type { VersionRecord } from "./records.ts";

/** What stands of one that was current once: its number counts. */
export const RELEASED: readonly string[] = ["current", "retired", "banned"];

/** By its number as a version once the owner approved it, and as a draft until then. */
export const numbered = ({ n, release }: Pick<VersionRecord, "n" | "release">): string =>
  release === null ? `第 ${n} 稿` : `第 ${release} 版`;
