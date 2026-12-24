import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = process.env.API_URL ?? "http://localhost:8080";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5173,
    strictPort: true,
    // Keep the browser's Origin header so the API's CSRF check sees http://localhost:5173.
    // /oauth/authorize is a page in this app, so only the machine endpoints are proxied.
    proxy: Object.fromEntries(
      ["/api", "/mcp", "/.well-known", "/oauth/token", "/oauth/register"].map((p) => [p, { target: api, changeOrigin: false }]),
    ),
  },
});
