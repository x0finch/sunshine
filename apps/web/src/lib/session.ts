// Whether this browser tab has seen the human signed in. Kept in memory only: a reload renders
// on the server, which checks the session itself. The check that matters is in every server
// function (`server/session.ts`); this only spares a navigation a round trip to ask.
let known = false;

export const signedIn = {
  known: () => known,
  remember() {
    if (typeof window !== "undefined") known = true;
  },
  forget() {
    known = false;
  },
};
