#!/usr/bin/env node
/**
 * pdl: command-line client for the Project Documents Library REST API.
 * Uses PDL_URL / PDL_TOKEN, else the config written by `pdl login`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { slugify } from "./lib/names.js";

const HELP = `pdl: save and find documents from the command line

Usage:
  pdl login [--url URL] [--token TOKEN]   Save the server URL and an API token (token is read from stdin if omitted)
  pdl whoami                             Show who the token belongs to
  pdl projects                           List projects
  pdl search [QUERY] [--project P] [--tag T]... [--type TYPE] [--limit N]
  pdl get REF [-o FILE]                  Print or save a document (REF is project/slug or project/slug@v3)
  pdl save PROJECT[/SLUG] FILE [--title T] [--type TYPE] [--tag T]... [-m MESSAGE] [--description D]
                                         Without SLUG, create one named after the file; with SLUG, add a version
  pdl import PROJECT DIR [--tag T]...    Save every file under DIR (slug from its path); unchanged files are skipped
  pdl tags [--prefix P]                  List tags in use

Admin:
  pdl backup [-o FILE]                   Download a full backup (.tar.gz); a read-only admin token is enough
  pdl cleanup [--dry-run]                Delete stored files no version references (left by deleted projects)

Add --json to any command for raw JSON output.
Environment: PDL_URL and PDL_TOKEN override the saved login.`;

class CliError extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------- config

const configFile = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "project-documents-library", "config.json");

function readConfig(): { url?: string; token?: string } {
  try {
    return JSON.parse(fs.readFileSync(configFile, "utf8")) as { url?: string; token?: string };
  } catch {
    return {};
  }
}

function connection() {
  const saved = readConfig();
  // CAC_URL / CAC_TOKEN are the names from before the app was renamed; scripts may still set them.
  const url = (process.env.PDL_URL || process.env.CAC_URL || saved.url || "").replace(/\/+$/, "");
  const token = process.env.PDL_TOKEN || process.env.CAC_TOKEN || saved.token;
  if (!url || !token) throw new CliError("Not logged in. Run `pdl login --url https://your-server` first, or set PDL_URL and PDL_TOKEN.");
  return { url, token };
}

// ------------------------------------------------------------------------- api

async function api<T>(method: string, apiPath: string, body?: unknown, conn = connection()): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${conn.url}/api${apiPath}`, {
      method,
      headers: { authorization: `Bearer ${conn.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new CliError(`Could not reach ${conn.url}: ${(err as Error).cause ?? (err as Error).message}`);
  }
  if (res.status === 204) return undefined as T;
  const isJson = res.headers.get("content-type")?.includes("application/json");
  if (!res.ok) {
    const message = isJson ? ((await res.json()) as { error?: { message?: string } }).error?.message : await res.text();
    throw new CliError(`${message || res.statusText} (HTTP ${res.status})`);
  }
  return (isJson ? await res.json() : Buffer.from(await res.arrayBuffer())) as T;
}

const enc = encodeURIComponent;

// --------------------------------------------------------------------- helpers

const print = (s = ""): void => {
  process.stdout.write(s + "\n");
};

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

const fileCount = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

function table(rows: string[][]) {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  for (const r of rows) print(r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd());
}

/** Small text files go inline in the save; anything else streams to /api/uploads first. */
const INLINE_TEXT_BYTES = 1024 * 1024;

async function fileContent(file: string): Promise<{ content: string; encoding: "utf8" } | { upload: string }> {
  if (fs.statSync(file).size <= INLINE_TEXT_BYTES) {
    try {
      return { content: new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)), encoding: "utf8" };
    } catch {
      // Not text: upload it.
    }
  }
  const conn = connection();
  let res: Response;
  try {
    res = await fetch(`${conn.url}/api/uploads`, {
      method: "POST",
      headers: { authorization: `Bearer ${conn.token}`, "content-type": "application/octet-stream" },
      body: Readable.toWeb(fs.createReadStream(file)) as ReadableStream,
      duplex: "half",
    } as RequestInit);
  } catch (err) {
    throw new CliError(`Could not upload ${file}: ${(err as Error).cause ?? (err as Error).message}`);
  }
  const data = (await res.json()) as { upload?: string; error?: { message?: string } };
  if (!res.ok || !data.upload) throw new CliError(`${data.error?.message ?? res.statusText} (HTTP ${res.status})`);
  return { upload: data.upload };
}

async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

interface Saved {
  document: { ref: string; latestVersion: number; created: boolean; unchanged: boolean };
}

// -------------------------------------------------------------------- commands

type Values = Record<string, string | boolean | string[] | undefined>;
type Command = { options?: ParseArgsConfig["options"]; run: (args: string[], v: Values, json: boolean) => Promise<void> };

const tagOption = { tag: { type: "string", multiple: true } } as const;

const commands: Record<string, Command> = {
  login: {
    options: { url: { type: "string" }, token: { type: "string" } },
    async run(_args, v) {
      const url = String(v.url ?? readConfig().url ?? "http://localhost:8080").replace(/\/+$/, "");
      const token = (v.token as string | undefined) ?? (await readSecret("API token (create one in Settings → API tokens): "));
      if (!token) throw new CliError("No token given", 2);
      const me = await api<{ user: { name: string; email: string }; readOnly: boolean }>("GET", "/auth/me", undefined, { url, token });
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify({ url, token }, null, 2) + "\n", { mode: 0o600 });
      fs.chmodSync(configFile, 0o600);
      print(`Logged in to ${url} as ${me.user.name} <${me.user.email}>${me.readOnly ? " (read-only token)" : ""}.`);
      print(`Saved to ${configFile}`);
    },
  },

  whoami: {
    async run(_a, _v, json) {
      const me = await api<{ user: { name: string; email: string; role: string }; readOnly: boolean }>("GET", "/auth/me");
      if (json) return print(JSON.stringify(me, null, 2));
      print(`${me.user.name} <${me.user.email}>, ${me.user.role}${me.readOnly ? ", read-only token" : ""} @ ${connection().url}`);
    },
  },

  projects: {
    async run(_a, _v, json) {
      const { projects } = await api<{ projects: { slug: string; name: string; access: string; documentCount: number; visibility: string }[] }>(
        "GET",
        "/projects",
      );
      if (json) return print(JSON.stringify(projects, null, 2));
      if (!projects.length) return print("No projects yet.");
      table([["SLUG", "DOCUMENTS", "ROLE", "VISIBILITY", "NAME"], ...projects.map((p) => [p.slug, String(p.documentCount), p.access, p.visibility, p.name])]);
    },
  },

  search: {
    options: { project: { type: "string" }, type: { type: "string" }, limit: { type: "string" }, ...tagOption },
    async run(args, v, json) {
      const sp = new URLSearchParams();
      if (args.length) sp.set("q", args.join(" "));
      for (const k of ["project", "type", "limit"] as const) if (v[k]) sp.set(k, String(v[k]));
      for (const t of (v.tag as string[] | undefined) ?? []) sp.append("tag", t);
      const { items } = await api<{ items: { ref: string; title: string; type: string; latestVersion: number; tags: string[] }[] }>(
        "GET",
        `/search?${sp}`,
      );
      if (json) return print(JSON.stringify(items, null, 2));
      if (!items.length) return print("No matches.");
      table([["REF", "VER", "TYPE", "TITLE", "TAGS"], ...items.map((i) => [i.ref, `v${i.latestVersion}`, i.type, i.title, i.tags.join(" ")])]);
    },
  },

  get: {
    options: { output: { type: "string", short: "o" } },
    async run(args, v, json) {
      const ref = args[0];
      if (!ref) throw new CliError("Usage: pdl get REF [-o FILE]", 2);
      const { document } = await api<{ document: { project: string; slug: string; version: { version: number; filename: string | null } } }>(
        "GET",
        `/resolve?ref=${enc(ref)}`,
      );
      if (json) return print(JSON.stringify(document, null, 2));
      const data = await api<Buffer>("GET", `/projects/${enc(document.project)}/documents/${enc(document.slug)}/content?v=${document.version.version}`);
      if (v.output) {
        fs.writeFileSync(String(v.output), data);
        process.stderr.write(`Wrote ${ref.split("@")[0]}@v${document.version.version} to ${v.output} (${data.length} bytes)\n`);
      } else {
        process.stdout.write(data);
      }
    },
  },

  save: {
    options: { title: { type: "string" }, type: { type: "string" }, message: { type: "string", short: "m" }, description: { type: "string" }, ...tagOption },
    async run(args, v, json) {
      const [target, file] = args;
      if (!target || !file) throw new CliError("Usage: pdl save PROJECT[/SLUG] FILE [options]", 2);
      const [project, slug] = target.split("/");
      const body = {
        ...(await fileContent(file)),
        filename: path.basename(file),
        // Same slug rule as `import`, so a file saved either way lands at the same reference.
        ...(slug ? {} : { slug: slugify(path.basename(file).replace(/\.[^./]+$/, "")) }),
        ...(v.title ? { title: v.title } : slug ? {} : { title: path.basename(file) }),
        ...(v.type ? { type: v.type } : {}),
        ...(v.message ? { message: v.message } : {}),
        ...(v.description ? { description: v.description } : {}),
        ...(v.tag ? { tags: v.tag } : {}),
      };
      const saved = slug
        ? await api<Saved>("PUT", `/projects/${enc(project!)}/documents/${enc(slug)}`, body)
        : await api<Saved>("POST", `/projects/${enc(project!)}/documents`, body);
      if (json) return print(JSON.stringify(saved.document, null, 2));
      const a = saved.document;
      print(a.unchanged ? `${a.ref}@v${a.latestVersion} unchanged` : `${a.created ? "Created" : "Saved"} ${a.ref}@v${a.latestVersion}`);
    },
  },

  import: {
    options: tagOption,
    async run(args, v, json) {
      const [project, dir] = args;
      if (!project || !dir) throw new CliError("Usage: pdl import PROJECT DIR [--tag T]...", 2);
      const files = walk(dir);
      if (!files.length) throw new CliError(`No files found in ${dir}`);
      const results = [];
      for (const file of files) {
        const rel = path.relative(dir, file);
        const slug = slugify(rel.replace(/\.[^./]+$/, ""));
        const { document: a } = await api<Saved>("PUT", `/projects/${enc(project)}/documents/${enc(slug)}`, {
          ...(await fileContent(file)),
          filename: path.basename(file),
          title: rel,
          ...(v.tag ? { tags: v.tag } : {}),
        });
        results.push({ file: rel, ref: a.ref, version: a.latestVersion, created: a.created, unchanged: a.unchanged });
        if (!json) print(`${a.unchanged ? "unchanged" : a.created ? "created  " : "updated  "}  ${a.ref}@v${a.latestVersion}  ← ${rel}`);
      }
      if (json) return print(JSON.stringify(results, null, 2));
      const changed = results.filter((r) => !r.unchanged).length;
      print(`\n${files.length} files: ${changed} saved, ${files.length - changed} unchanged.`);
    },
  },

  backup: {
    options: { output: { type: "string", short: "o" } },
    async run(_a, v) {
      const conn = connection();
      let res: Response;
      try {
        res = await fetch(`${conn.url}/api/admin/backup`, { headers: { authorization: `Bearer ${conn.token}` } });
      } catch (err) {
        throw new CliError(`Could not reach ${conn.url}: ${(err as Error).cause ?? (err as Error).message}`);
      }
      if (!res.ok || !res.body) {
        const e = res.headers.get("content-type")?.includes("application/json")
          ? ((await res.json()) as { error?: { message?: string } }).error?.message
          : res.statusText;
        throw new CliError(`${e} (HTTP ${res.status})`);
      }
      const suggested = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "project-documents-backup.tar.gz";
      const out = String(v.output ?? suggested);
      // Stream to a temp name so an interrupted download never looks like a finished backup.
      const partial = `${out}.partial`;
      try {
        await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), fs.createWriteStream(partial, { mode: 0o600 }));
      } catch (err) {
        fs.rmSync(partial, { force: true });
        throw new CliError(`Backup download failed: ${(err as Error).message}`);
      }
      fs.renameSync(partial, out);
      print(`Wrote ${out} (${size(fs.statSync(out).size)})`);
    },
  },

  cleanup: {
    options: { "dry-run": { type: "boolean" } },
    async run(_a, v, json) {
      const r = await api<{ dryRun: boolean; blobs: number; bytes: number; tmpFiles: number }>("POST", "/admin/storage/cleanup", {
        dryRun: v["dry-run"] === true,
      });
      if (json) return print(JSON.stringify(r, null, 2));
      if (r.blobs === 0) return print("Nothing to clean up: every stored file belongs to a version.");
      print(`${r.dryRun ? "Would remove" : "Removed"} ${fileCount(r.blobs)} that no version uses (${size(r.bytes)}).`);
    },
  },

  tags: {
    options: { prefix: { type: "string" } },
    async run(_a, v, json) {
      const { tags } = await api<{ tags: { name: string; count: number }[] }>("GET", `/tags${v.prefix ? `?prefix=${enc(String(v.prefix))}` : ""}`);
      if (json) return print(JSON.stringify(tags, null, 2));
      if (!tags.length) return print("No tags yet.");
      table([["TAG", "DOCUMENTS"], ...tags.map((t) => [t.name, String(t.count)])]);
    },
  },
};

async function main(argv: string[]) {
  const [name, ...rest] = argv;
  if (!name || name === "help" || name === "--help" || name === "-h") return print(HELP);
  const command = commands[name];
  if (!command) throw new CliError(`Unknown command "${name}". Run \`pdl help\`.`, 2);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: { ...command.options, json: { type: "boolean" } }, allowPositionals: true });
  } catch (err) {
    throw new CliError((err as Error).message, 2);
  }
  await command.run(parsed.positionals, parsed.values as Values, parsed.values.json === true);
}

main(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`pdl: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = err instanceof CliError ? err.code : 1;
});
