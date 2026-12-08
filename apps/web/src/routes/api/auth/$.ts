import { createFileRoute } from "@tanstack/react-router";
import { auth } from "@/lib/server/auth";

const handle = (request: Request) => auth().handler(request);

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: { GET: ({ request }) => handle(request), POST: ({ request }) => handle(request) },
  },
});
