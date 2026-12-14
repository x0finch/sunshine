# Sunshine

A light trading platform on NautilusTrader that strategies extend. It ships no strategy of
its own: each strategy is code a human reviewed and approved, run confined on the engine (a
hosted strategy) or by an agent elsewhere (a remote strategy). Every order is signed for the
signing machine, where a human approves it with a passkey.

- Rules for contributors and agents: [CLAUDE.md](CLAUDE.md)
- First setup, the human steps: [docs/v2-setup.md](docs/v2-setup.md)
- Running it day to day: [docs/operations.md](docs/operations.md)
- The signing machine: [docs/signer.md](docs/signer.md)
- What was verified against the framework: [docs/findings.md](docs/findings.md)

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
