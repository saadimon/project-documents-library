// Runs the API (with reload) and the Vite dev server together. Open http://localhost:5173.
import { spawn } from "node:child_process";

const env = {
  ...process.env,
  // The browser talks to Vite, which proxies /api, so the API must expect Vite's origin.
  BASE_URL: process.env.BASE_URL || "http://localhost:5173",
};

const procs = [
  spawn("npx", ["tsx", "watch", "--env-file-if-exists=.env", "src/server.ts"], { stdio: "inherit", env }),
  spawn("npx", ["vite", "--config", "web/vite.config.ts"], { stdio: "inherit", env }),
];

let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const p of procs) p.kill("SIGTERM");
  process.exitCode = code;
};
for (const p of procs) p.on("exit", (code) => stop(code ?? 0));
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
