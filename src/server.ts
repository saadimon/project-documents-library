import fs from "node:fs";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { createPreviewApp } from "./preview/app.js";
import { BlobStore } from "./storage/blobs.js";
import { embeddingsEnabled, startEmbeddingIndexer } from "./services/embeddings.js";
import { purgeExpiredOAuth } from "./services/oauth.js";
import { purgeExpiredSessions } from "./services/users.js";
import type { Ctx } from "./services/context.js";

const config = loadConfig();
const db = openDb(config.dataDir);
const ctx: Ctx = { db, blobs: new BlobStore(config.dataDir), config };

const housekeeping = () => {
  purgeExpiredSessions(ctx);
  purgeExpiredOAuth(ctx);
};
housekeeping();
const sweep = setInterval(housekeeping, 60 * 60 * 1000);
sweep.unref();

const server = serve({ fetch: createApp(ctx).fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`App listening on ${info.address}:${info.port} (public URL ${config.baseUrl})`);
  if (!fs.existsSync(config.webDir)) console.log(`No web UI at ${config.webDir}; serving the API only`);
});
const preview = serve(
  { fetch: createPreviewApp(ctx).fetch, port: config.previewPort, hostname: config.host },
  (info) => console.log(`Previews listening on ${info.address}:${info.port} (public URL ${config.previewUrl})`),
);
console.log(`Data directory: ${config.dataDir}`);
const stopIndexer = embeddingsEnabled(ctx) ? startEmbeddingIndexer(ctx) : () => {};
if (config.embeddings) console.log(`Semantic search: ${config.embeddings.model} at ${config.embeddings.url}`);

function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  stopIndexer();
  let open = 2;
  const done = () => {
    if (--open > 0) return;
    db.close();
    process.exit(0);
  };
  server.close(done);
  preview.close(done);
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
