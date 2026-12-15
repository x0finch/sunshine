# Sunshine

A light trading platform on NautilusTrader that strategies extend. It ships no strategy of
its own: each strategy is code a human reviewed and approved, run confined on the engine (a
hosted strategy) or by an agent elsewhere (a remote strategy). Every order is signed for the
signing machine, where a human approves it with a passkey.

- Rules for contributors and agents: [CLAUDE.md](CLAUDE.md)
- The contracts every component implements: [contracts/README.md](contracts/README.md)
- A human's first setup starts at `ops/keys/sunshine-keys.sh`; each app's Fly config lists
  what it needs.

The old app (`sunshine-live`, the built-in seller and the validation app) lives on `main`.

## Run locally

```
cd apps/engine
uv sync
uv run pytest -q
```

The whole path, from the deploy images against a fake OKX: `ops/rehearsal/run.sh`.

## How an order leaves the process

```
strategy code ── order request ──▶ warden: OrderDesk ──▶ OrderRouter ──▶ signed item ──▶ signer ──▶ OKX
  (confined)       orders.sock       checks the contract   kill switch      item store     a human's passkey
```

The main database, metrics and Telegram sit beside this path, never on it.
