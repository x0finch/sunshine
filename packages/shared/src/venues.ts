// The exchanges built into the platform, as the phone, the guide for agents and the engine all have to
// know them. How the engine talks to one is in apps/engine/src.
export const VENUES = {
  okx: {
    name: "OKX",
    algorithm: "okx-hmac-sha256",
    /** Read with a key, it says whose the key is and what it may do. */
    identity: "/api/v5/account/config",
    /** Path prefixes a strategy may read: what anyone may, and what is about the owner's account. */
    public: ["/api/v5/public", "/api/v5/market"],
    private: [
      "/api/v5/account/config",
      "/api/v5/account/positions",
      "/api/v5/account/balance",
      "/api/v5/trade/order",
    ],
  },
} as const;
export type VenueId = keyof typeof VENUES;
export const isVenue = (id: string): id is VenueId => Object.hasOwn(VENUES, id);
