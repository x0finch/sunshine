// The key library page: what a key and a sub-account are called, and when the page reads again
// by itself while a key waits for its holder.
import { describe, expect, it } from "vite-plus/test";
import okxKeyErrors from "../../../contracts/okx_key_errors.json";
import {
  keyName,
  keyReason,
  libraryGroups,
  libraryState,
  pendingKeys,
  type LibraryKey,
} from "../src/lib/library";
import { PENDING_FOR_MS, pollsNow } from "../src/lib/use-refresh";

const ID = "ab".repeat(32);
const key = (k: Partial<LibraryKey>): LibraryKey => ({
  keyId: ID,
  holder: "supervisor",
  name: null,
  state: "stored",
  reason: null,
  uid: "448801",
  label: null,
  env: "demo",
  ipBound: null,
  bound: null,
  ...k,
});

describe("why a holder refused a key, on the page", () => {
  it("says each reason the contract gives for a key OKX rules out in Chinese", () => {
    for (const { reason } of Object.values(okxKeyErrors.codes)) {
      expect(keyReason(reason)).not.toMatch(/[a-z]{2}/);
    }
    expect(keyReason("OKX froze the key")).toBe("OKX 冻结了这把密钥");
  });
  it("shows a reason the holder wrote in Chinese as it is, and none as nothing", () => {
    expect(keyReason("密钥可以提币")).toBe("密钥可以提币");
    expect(keyReason(null)).toBeUndefined();
  });
});

describe("a key's name on the page", () => {
  it("is a short form of its id before its holder has checked it", () => {
    expect(keyName(key({ state: "pending", uid: null }))).toBe(ID.slice(0, 12));
  });
  it("is its note at OKX once its holder has checked it", () => {
    expect(keyName(key({ label: "sma read" }))).toBe("sma read");
  });
  it("is the name the human typed, over the note", () => {
    expect(keyName(key({ name: "主只读", label: "sma read" }))).toBe("主只读");
  });
});

describe("a sub-account's title on the page", () => {
  it("is the name the human gave it, else none and the uid stands alone", () => {
    const keys = [key({}), key({ keyId: "cd".repeat(32), uid: "448802" })];
    const groups = libraryGroups(keys, { "448801": "期权卖方" });
    expect(groups.map((g) => [g.uid, g.name])).toEqual([
      ["448801", "期权卖方"],
      ["448802", null],
    ]);
  });
});

describe("the page reading again by itself", () => {
  const pending = key({ state: "pending", uid: null });

  it("waits only while a key waits for its holder", () => {
    expect(pendingKeys([key({})])).toBe("");
    expect(pendingKeys([key({}), pending])).not.toBe("");
  });
  it("starts the wait afresh when another key is added", () => {
    const more = key({ keyId: "ef".repeat(32), state: "pending", uid: null });
    expect(pendingKeys([pending, more])).not.toBe(pendingKeys([pending]));
  });
  it("reads only while something is pending and the tab is shown", () => {
    expect(pollsNow(true, true, 0, 3_000)).toBe(true);
    expect(pollsNow(false, true, 0, 3_000)).toBe(false);
    expect(pollsNow(true, false, 0, 3_000)).toBe(false);
  });
  it("stops after a while, so a holder that never answers lets the console sleep", () => {
    expect(pollsNow(true, true, 0, PENDING_FOR_MS - 1)).toBe(true);
    expect(pollsNow(true, true, 0, PENDING_FOR_MS)).toBe(false);
  });
});

describe("a key added again", () => {
  const [first, again] = ["a1".repeat(32), "b2".repeat(32)];
  it("shows the holder's answer to that add, not to an earlier one", () => {
    expect(libraryState("refused", first, again)).toBe("pending");
    expect(libraryState("venue_refused", first, again)).toBe("pending");
    expect(libraryState("refused", again, again)).toBe("refused");
  });
  it("stays usable while it is stored, which a refused add does not change", () => {
    expect(libraryState("stored", first, again)).toBe("stored");
  });
  it("shows what was reported when nothing was added here", () => {
    expect(libraryState("removed", first, null)).toBe("removed");
  });
});
