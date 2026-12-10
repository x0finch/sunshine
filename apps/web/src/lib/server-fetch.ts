import type { CustomFetch } from "@tanstack/react-start";

// A machine that has to start from cold answers in several seconds; one that answers in none of
// these never will, and the page says so instead of waiting on.
export const READ_TIMEOUT_MS = 20_000;
export const WRITE_TIMEOUT_MS = 60_000;

/**
 * How the browser calls a server function: with a deadline, and with an error a person can read
 * when no answer comes or when something in front of the server (Fly's proxy) answers instead
 * of it.
 */
export const serverFetch: CustomFetch = async (url, init) => {
  const deadline = AbortSignal.timeout(
    init?.method === "POST" ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
  );
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal });
  } catch (e) {
    if (init?.signal?.aborted) throw e;
    throw new Error(deadline.aborted ? "服务器未响应" : "无法连接服务器");
  }
  // What the server function answers, an error included, is serialized by TanStack Start.
  if (!response.ok && !response.headers.has("x-tss-serialized")) {
    throw new Error(`服务器暂时无法访问（${response.status}）`);
  }
  return response;
};
