# Capabilities

What strategies use, a folder each: all of OKX is in `src/okx`, the outside addresses in `src/web`.

```
src/okx/  sign.ts    its keys, reading a request out and signing it; the signing page loads this alone
          format.ts  how it writes requests and answers, and what they mean
          tools.ts   its tools, each written once: what it takes and gives, which key, and how it is done
src/      sign.ts and tools.ts list the capabilities (SIGNERS, CAPABILITIES); common/ is what all are made of
```

- All capabilities have one shape. `tools.ts` is one `capability({…})`, its secrets above and its tools
  beneath, each a plain object in the words of MCP: `title`, `description`, `inputSchema`, `outputSchema`,
  `annotations`, and with them the secrets it takes and `call`.
- A new one is its folder and a line in each list its files are for. A manifest's `use` approves tools
  one to a line, each with its why, and none comes with another.
- A capability knows nothing of the engine, only what it is lent, and says itself where it goes (`origins`).
- No capability sees a key. It asks for a signature (`on.sign("read", query)`) and gets a signed request.
  An order names its secret (`create({ secret: "trade", … })`) and is sent with that key alone.
- How a request is signed stands once, in `SIGNERS`. Beside its tools a capability with secrets says only
  how a key is asked what it may do (`readKeyInfo`).
- An exchange names its own secrets. Their names stand in no other part of the platform; a test runs the
  engine with an exchange that has three (`apps/engine/test/another`).
- What an agent is told of a tool is its `description`, and a strategy's types are written from its
  schemas (`typesOf`), so the guide and `sunshine.d.ts` name no capability. `readOnlyHint` is shown where
  the owner approves a version.
- The compiler holds a capability together, and a test keeps each mistake from compiling.
- How each answer of OKX is read is tested against answers it really gave or documents (`test/answers/`).
  One that was read wrongly is added there with its fix.
