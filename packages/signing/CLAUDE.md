# Signing

All that opens or locks a trade key, from the fingerprint to the sealed envelope. The sheets in
`apps/console/src/sign` call it and draw; they hold no key.

- A trade key is stored locked under a secret that only the owner's passkey gives out, so Cloudflare
  keeps it and cannot open it, and the engine never gets it. It never leaves the phone unlocked.
- Read-only keys are sealed to the engine by the page a human typed them on.
- The phone signs the exact request. What it shows of the order it reads out of that request itself:
  with a field in it that it does not know, it does not sign.
- The page finds who reads and signs a request in `SIGNERS`, by the capability's name. It loads that
  exchange's `sign.ts` and no other file or library; a test holds the package to what it may import.
- A strategy's page is taken away before a trade key is typed or opened, and none comes back until
  that is done.
