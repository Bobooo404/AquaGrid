import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv, type Plugin } from 'vite'

/**
 * Dev-only proxy for the historical water-level endpoint.
 * The exact backend URL is supplied via VITE_HISTORY_API_URL (or API_GET_HISTORY_URL).
 * Nothing is guessed: if unset, the endpoint returns 501 with setup instructions.
 */
function historyApiProxyPlugin(historyUrl: string): Plugin {
  return {
    name: "aquagrid-history-api-proxy",
    configureServer(server) {
      server.middlewares.use("/api/get-history", async (req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");

        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end(JSON.stringify({ detail: "Method not allowed. Use POST." }));
          return;
        }
        if (!historyUrl) {
          res.statusCode = 501;
          res.end(JSON.stringify({
            detail: "History API endpoint is not configured. Set VITE_HISTORY_API_URL to the exact backend history endpoint URL.",
          }));
          return;
        }

        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = Buffer.concat(chunks);
          JSON.parse(body.toString("utf8"));

          const upstream = await fetch(historyUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body,
          });
          res.statusCode = upstream.status;
          const contentType = upstream.headers.get("content-type");
          if (contentType) res.setHeader("Content-Type", contentType);
          res.end(await upstream.text());
        } catch (error) {
          res.statusCode = error instanceof SyntaxError ? 400 : 502;
          res.end(JSON.stringify({
            detail: error instanceof SyntaxError
              ? "A valid JSON request body is required."
              : "Unable to reach the configured history API.",
          }));
        }
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const historyUrl = (env.VITE_HISTORY_API_URL || env.API_GET_HISTORY_URL || "").trim();

  return {
    plugins: [
      react(),
      babel({ presets: [reactCompilerPreset()] }),
      tailwindcss(),
      historyApiProxyPlugin(historyUrl),
    ],
    server: {
      host: "0.0.0.0",
      proxy: {
        "/api/get-state": {
          target: "https://server.manurobotics.com",
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, "/auto_logs_2/api"),
        },
        "/api/remote-change-threshold": {
          target: "https://server.manurobotics.com",
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, "/auto_logs_2_remote/api"),
        },
        "/api/remote-state-change": {
          target: "https://server.manurobotics.com",
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, "/auto_logs_2_remote/api"),
        },
      },
    },
  };
})
