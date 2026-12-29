# The back end

Hono on Workers, D1, sign-in, roles, MCP. Its tests run on the real Workers runtime.

- Three roles: one owner, viewers who only read, and agents, who come in over MCP, read and submit
  packages (the tool `guide` says how). Every endpoint and MCP tool names the roles it serves; one that
  names none serves the owner only, whatever a page shows.
- Each agent has its own name and credential, stored only as a hash and removable on its own. A strategy
  proposes orders with its own identity, never with an agent's.
- Needs the owner's passkey: signing an order, putting a package version live, rolling one back, adding a
  key, using a trade key to keep it alive, changing a strategy's keys or parameters, sending a command,
  lifting an emergency stop, adding an agent or a viewer.
- Needs none, so stopping is never held up: rejecting an order or a version, banning a version, the
  emergency stop, removing an agent, a viewer or a key.
- An applied migration is never edited.
