/** Takes WebRTC away. It stands before every script of a page, on the same line as its first. */
export const STRIP =
  "for(const n of Object.getOwnPropertyNames(self))if(/rtc/i.test(n))delete self[n];";
