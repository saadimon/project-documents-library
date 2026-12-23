import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { BlobStore } from "./storage/blobs.js";
import { purgeExpiredSessions } from "./services/users.js";
import type { Ctx } from "./services/context.js";

const config = loadConfig();
const db = openDb(config.dataDir);
const ctx: Ctx = { db, blobs: new BlobStore(config.dataDir), config };
const app = createApp(ctx);

purgeExpiredSessions(ctx);
const sweep = setInterval(() => purgeExpiredSessions(ctx), 60 * 60 * 1000);
sweep.unref();

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`Artifact compiler listening on http://${info.address}:${info.port} (public URL ${config.baseUrl})`);
  console.log(`Data directory: ${config.dataDir}`);
});

function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
