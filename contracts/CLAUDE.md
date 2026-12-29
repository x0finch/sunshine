# Machines

Every app reads the machines in `machines/`. This is about the platform: how a strategy keeps its state
is its own affair.

- Only a machine's owner changes its state; the others show what it stored.
- One stored `state` field, written in one transaction with the log of the transition. Never piece a
  state together from booleans, timestamps or missing rows.
- Two things that vary independently are two machines.
- Test every state with every event, the ignored ones included.
