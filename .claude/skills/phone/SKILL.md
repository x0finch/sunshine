---
name: phone
description: Run the whole of v3 in a cloud session so that the owner opens it on his phone over Tailscale and sees a change without a release. Use when the owner asks to see something on his phone, to look at a change before it ships, or for the DEV environment.
---

A cloud session can be reached by nobody, so nothing here can be opened from outside. Tailscale
connects out: once this machine is on the owner's tailnet, his phone opens what runs here. What runs
is the stack of the drills (`apps/e2e/src/stack.ts`) under the machine's name on the tailnet: the
Worker, the console and the engine as they are deployed, with a stand-in for OKX. It has no data of
the deployed platform and moves no money.

## Bring it up

1. `bun install`, then start it in the background and keep it running, as root (the engine confines
   package code, and does not start it otherwise):
   `bun run --filter @sunshine/e2e phone > "$SCRATCH/phone.log" 2>&1 &`
2. Read the log. The first time on a machine it prints a link to sign in by: give the owner that
   link and wait. He signs in himself; no key is asked for and none is handled.
3. Then it prints the address and a setup code. Give the owner both, and tell him to turn Tailscale
   on on the phone first: the phone is on the tailnet only while its switch is on.
4. He sets it up on the phone with the code, which makes a passkey for this stack alone, and the
   console shows him the owner's public key as JSON. He sends it. Write exactly that to the
   `owner-keys.json` the log names: the engine starts again with it. A public key is no secret.
5. `bun run --filter @sunshine/e2e seed` fills it: a read key, an agent, the example strategies,
   one of them approved and running. It signs with a second passkey of the owner's that is software
   and known to this stack alone; tell the owner that it is there.
6. The strategies that trade wait for the owner. A trade key is locked with the phone's own passkey,
   so only the phone can add one: he types the stand-in's (`KEYS` in `stack.ts`: `trade-key`,
   `trade-secret`, `trade-pass`) and approves them himself.

From then on: change the code, it builds the console again in a few seconds (the log says
`built in`), and the owner reloads the page on the phone.

## What was learned the hard way

- **Not Vite's dev server.** The cloud machine sends no UDP, so the phone comes in through
  Tailscale's relay. A page that is not built is hundreds of small files, and one of them does not
  arrive: the phone shows gray rows for good. Built, it is a dozen. So there is no hot reload; the
  owner reloads by hand.
- **Tailscale carries the network itself** (`--tun=userspace-networking`): the machine gives it no
  device of its own. Its control plane and its certificates work through the session's proxy.
- **Two origins from one name.** A strategy's page must not have the console's origin. The console
  is the name itself, the pages are the name with `:8443`, and the stack tells them apart by the
  host asked for.
- **The engine takes the owner's keys when it starts.** A passkey it does not know signs nothing:
  every request ends as refused until `owner-keys.json` holds its public key.
- **It does not last.** A cloud machine is taken away when it lies idle, and the stack signs the
  machine out of the tailnet by itself after three hours (`HOURS` in `phone.ts`). How long a key is
  good for on a tailnet is the tailnet's own setting, which nothing here can change. After either,
  start at step 1: the owner signs in again and sets it up again.
- Only a change to the console is built again. For one to the engine or the Worker, stop it and
  start it; the data is gone with it.

## Say so

- It is a machine on the owner's own tailnet: suggest that he keeps it, by the tailnet's access
  rules, from reaching his other devices.
- What was seen on the phone was seen by the owner, not by you: say what you checked from here.
