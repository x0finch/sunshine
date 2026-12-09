import { createFileRoute } from "@tanstack/react-router";
import { mcpEndpoint } from "@/lib/server/mcp/handler";

// The MCP endpoint for outside agents (Streamable HTTP). It has no session cookie and no
// link to the console's pages: a bearer token a human issued is the only way in.
const handle = ({ request }: { request: Request }) => mcpEndpoint(request);

export const Route = createFileRoute("/api/mcp")({
  server: { handlers: { GET: handle, POST: handle, DELETE: handle } },
});
