---
name: dev
description: Bring Sunshine's DEV stack up in a Claude cloud session so that the owner opens it on his signer, the device he signs on, over Tailscale and sees a change without a release. Use when he asks to see something on his own device, to look at a change before it ships, to bring up the DEV environment, or says 把开发环境搭起来.
---

A cloud session can be reached by nobody, so nothing in it can be opened from outside. Tailscale
connects out: once this machine is on the owner's tailnet, his signer opens what runs here. What runs
is the repository's own stack (`apps/e2e/src/away.ts`): the Worker, the console
and the engine as they are deployed, with a stand-in for OKX. It has no data of the deployed platform
and moves no money. This skill only brings the signer to it, and hands it what the owner set up before.

Beside this file: `dev.ts`, which does it, and `signer.json`, which is the owner's own: his
passkey's public key and the trade key as his signer locked it, for the name the machine has on his
tailnet. Neither is a secret. They are his own, so they lie here with the skill and not in the code.

## Bring it up

1. `bun install`.
2. Start it in the background, as root (the engine confines package code, and does not start it
   otherwise), and keep it running:
   `nohup bun .claude/skills/dev/dev.ts > "$SCRATCH/dev.log" 2>&1 &`
3. Read the log. On a new machine it prints a link to sign in by: give the owner that link and
   wait. He signs in himself; no key is asked for and none is handled.
4. Then it prints the address. Give it to the owner, and tell him to turn Tailscale on on the
   signer first: it is on the tailnet only while its switch is on.

**Where the log says `The owner is known`, that is all.** The stack starts knowing him and fills
itself (`filled:` in the log, a minute later): both keys, an agent, the four example strategies
approved and running, an order waiting to be signed. He opens the address and signs in with the
passkey his signer has (iCloud Keychain; an older one in 1Password signs in nowhere).

**Where it prints a setup code instead**, nothing was kept for this name: the machine got another
name (see below), or he wants another passkey. Then once:

5. Give him the code. He sets it up on the signer, which makes a passkey for this name.
6. Write the owner's public key to the `owner-keys.json` the log names, as
   `[{"credentialId": ..., "spki": ...}]`: the first row of `passkeys` in the stack's D1 has both, and
   the console shows it to him after the setup. The engine starts again with it. It is no secret.
7. `bun run --filter @sunshine/e2e seed` fills it. It signs with a second passkey
   of the owner's that is software and known to this stack alone; tell him that it is there.
8. He adds a trade key on the signer, the stand-in's: `trade-key`, `trade-secret`, `trade-pass`.
   Only the signer can: it is locked with the signer's own passkey.
9. `bun run --filter @sunshine/e2e keep` writes `signer.json` beside this file. Commit it, so that
   the next time is the short way above.

From then on: change the code, the console is built again in a few seconds (the log says
`built in`), and he reloads the page on the signer.

## What was learned the hard way

- **Not Vite's dev server.** The cloud machine sends no UDP, so the signer comes in through
  Tailscale's relay. A page that is not built is hundreds of small files, and one of them does not
  arrive: the signer shows gray rows for good. Built, it is a dozen. So there is no hot reload.
- **Tailscale carries the network itself** (`--tun=userspace-networking`): the machine gives it no
  device of its own. Its control plane and its certificates work through the session's proxy.
- **A passkey belongs to a name.** What was kept holds only while the machine is called the same
  on the tailnet. A machine that is gone stays listed there, and the next one is then called
  `sunshine-dev-1`: the owner removes the old one in Tailscale's admin console before the next
  time, or sets it up once more.
- **It keeps itself up, while it is used.** The stack starts again whatever of it ends by itself,
  and `dev.ts` joins the tailnet again when Tailscale's program is gone. Three hours after it was
  last opened the stack stops, and the machine is signed out of the tailnet. Stopped by hand
  (`kill` the `dev.ts` process) it stays signed in, so that it starts again under the same name.
- **The machine itself does not last.** A cloud machine is taken away when its session lies idle,
  and nothing running on it prevents that. Then start at step 1.
- Only a change to the console is built again. For one to the engine or the Worker, stop it and
  start it; its data is gone, and comes back with what was kept.

## Say so

- It is a machine on the owner's own tailnet: suggest that he keeps it, by the tailnet's access
  rules, from reaching his other devices.
- What was seen on the signer was seen by the owner, not by you: say what you checked from here.
