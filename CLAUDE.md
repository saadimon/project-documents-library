# Project Documents Library

A self-hosted library for documents of every kind: PDFs, Office files, images, recordings, web pages and code. Documents are organized by project, versioned and tagged.
It ships as one Node 24 process: a Hono API plus a React UI, with a second listener that serves sandboxed previews.
See [README.md](README.md) for features, the API and configuration.

## Commands

```sh
npm run dev        # API + Vite; open http://localhost:5173
npm run typecheck  # server (tsc) and web (tsc -p web)
npm test           # API suite (vitest), ~10s
npm run build      # dist/ (server) + dist/web (UI)
npm start          # production: app on :8080, previews on :8081
docker compose up -d --build   # the same, as the deployable image
```

Run `npm run typecheck` and `npm test` before calling a change done.

## Layout

| Path | Holds |
|---|---|
| `src/services/` | All business rules: access checks, invariants, read-only tokens, audit |
| `src/http/` | REST adapter: zod validation → service call → JSON response |
| `src/mcp/` | MCP adapter at `/mcp`: hand-rolled stateless Streamable HTTP (`server.ts`), tool definitions (`tools.ts`) |
| `src/cli.ts` | `pdl` CLI: a remote client of the REST API (fetch + `util.parseArgs`), never imports services |
| `src/preview/` | Preview server for the separate origin, signed preview links, and the renderers: text formats (`render.ts`), binary files (`files.ts`) |
| `src/db/` | SQLite connection, append-only migrations (`schema.ts`), query helpers |
| `src/storage/blobs.ts` | Content-addressed document file store |
| `src/lib/` | Small shared helpers (errors, crypto, slugs/tags/refs, document types, Office text, ranged file responses, a streaming tar.gz writer) |
| `web/src/` | React UI: `api.ts` client, `queries.ts` hooks, `pages/`, `components/` |
| `test/` | API-level tests run through `app.request()` |
| `Dockerfile`, `docker-compose.yml` | The one image and its one-volume deployment |

## Design rules

Follow these for every change. If a request would break one, say so and propose the leanest option that fits.
Each rule names the breakpoint where it should be revisited. Reaching a breakpoint means reopening the decision
with the user, not changing course on your own. Rules marked *Fixed* have no breakpoint.

1. **One deployable.** A modular monolith: one process, one Docker image, one `/data` volume. Add no services, queues
   or caches until there is a measured need.
   *Revisit when:* the app needs more than one replica (for availability, or because one node is saturated), or
   background work such as indexing, embeddings or text extraction (OCR, transcription) measurably slows requests.
   First step: a worker process from the same image, not a new service.
2. **Thin edges, thick core.** `src/services` owns every rule. HTTP routes, MCP tools and the CLI only parse input,
   call a service and shape output. Dependencies point inward: services never import from `src/http`. *Fixed.*
3. **Built-ins first.** Use `node:sqlite` and `node:crypto` before reaching for a package. Add a dependency only if
   it removes more code than it adds and is actively maintained.
   *Revisit when:* a built-in blocks a needed feature or breaks on a Node upgrade (`node:sqlite` is still
   experimental), or doing the job with built-ins would take more than about 200 lines that a maintained package
   already provides.
4. **Seams, not abstractions.** `db/query.ts`, `BlobStore` and the service functions are where a future swap would
   happen (Postgres, S3). Don't build a second implementation, an interface with one implementation, or speculative
   config or flags until something actually needs them.
   *Revisit when:* rule 1's breakpoint is hit (move to Postgres), writes visibly queue on SQLite's lock (requests
   waiting on `busy_timeout`), blobs outgrow one disk or need off-host durability (move to S3), or the embedding
   index passes about 50k chunks and the brute-force scan in `services/embeddings.ts` measurably slows search
   (move to `sqlite-vec`).
5. **Build for the current phase.** Abstract only on the third real repetition. *Fixed;* the third repetition is
   the breakpoint.
6. **Data is append-only.** Append new migrations; never edit a shipped one. Versions are immutable and blobs are
   content-addressed. References (`project/document@vN`) must never break, so slugs never change. *Fixed.* Storage
   growth is solved by cleaning up unreferenced blobs, never by rewriting versions.
7. **Secure by default.** Document content is untrusted. It renders only on the preview origin, under a CSP sandbox
   without `allow-same-origin`. *Fixed;* this is non-negotiable.
8. **Lean tests.** Add a test only where a silent break would hurt: access control, security boundaries, data
   integrity, version/reference rules, or a bug that actually happened. Test behavior at the API boundary. When a
   rule changes, update its existing test instead of adding another. No tests for constants, copy, config tweaks or
   UI markup.
   *Revisit when:* the suite takes more than about 15 seconds (prune or speed it up before adding more), a bug
   reaches users through untested code (add the one test that would have caught it), or UI logic, not markup,
   breaks twice in the same place (a targeted component test is then justified).
9. **Readable over clever.** Small files grouped by feature, comments that explain *why*, no barrel files or layers
   that only forward calls.
   *Revisit when:* a file passes about 600 lines or covers two features. Split it along the feature line, e.g.
   search out of `services/documents.ts`.

## Gotchas

- Server imports use `.js` extensions (`moduleResolution: NodeNext`); the web code uses bundler resolution.
- Vitest sets `BASE_URL`, so tests pass `baseUrl` explicitly through `makeApp()` / `loadConfig()` overrides.
- `PREVIEW_URL` must be a different origin from `BASE_URL`; `loadConfig` refuses to start otherwise.
- With `node:sqlite`, bind `null`, never `undefined`, and use `0`/`1` for booleans.
