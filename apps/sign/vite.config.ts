import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite-plus";

// The page the trade key is opened on. It is built with the console's address in it, talks to
// that address alone and runs no script but its own. A human deploys it, never an agent.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, "VITE_");
  const console = env.VITE_CONSOLE_ORIGIN;
  const headers = [
    "/*",
    `  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src ${console}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "  Permissions-Policy: publickey-credentials-get=(self)",
    "  Referrer-Policy: no-referrer",
    "  X-Content-Type-Options: nosniff",
    "  Cache-Control: no-store",
    "",
  ].join("\n");
  return {
    plugins: [
      tailwindcss(),
      viteReact(),
      {
        name: "headers",
        generateBundle() {
          if (!console || !env.VITE_RP_ID) this.error("set VITE_CONSOLE_ORIGIN and VITE_RP_ID");
          this.emitFile({ type: "asset", fileName: "_headers", source: headers });
        },
      },
    ],
  };
});
