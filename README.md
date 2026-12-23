# Claude Artifact Compiler

A self-hosted library for the artifacts Claude generates (HTML pages, React components,
Markdown, diagrams, SVGs, code), organized by project, versioned, tagged and searchable.

**Status: phase 3 (core API, web UI, MCP server and CLI).** The Docker image comes next.

## Run it

Requires Node.js 24 or later (it uses the built-in `node:sqlite`, so there are no native modules).

```sh
npm install
npm run dev          # open http://localhost:5173 (Vite + API, both reload on change)
npm test             # API test suite
npm run typecheck    # server and web UI
npm run build && npm start   # production: http://localhost:8080, previews on :8081
```

Open the app and you'll be taken to setup: the first account becomes the workspace admin, and
everyone after that joins with an invite link from **Admin → Invites**. Configuration is through
environment variables; see [.env.example](.env.example).

## Web UI

- **Projects**: every project you can see, plus recently updated artifacts. Create projects, choose who can see them.
- **Project page**: filter artifacts by text, type and tag (filters live in the URL, so filtered views can be shared);
  add artifacts by pasting or uploading; manage members; owners can edit, archive or delete; editors can restore from Trash.
- **Artifact page**: rendered **Preview**, **Source** (JSON pretty-printing, CSV as a table), **History** of every version,
  and **Compare** for a line diff between any two versions. Copy a pinned reference (`project/artifact@v3`), edit tags
  inline, upload a new version.
- **Search** across all projects, with highlighted matches. **Tags** shows the shared vocabulary; admins can rename
  (merge) or delete tags. **Settings** has your profile, password and API tokens. **Admin** has users, invites and the audit log.

### How previews stay safe

Artifacts are code written for someone else's browser tab, so they're treated as untrusted:

- Previews are served by a separate server on its own origin (`PREVIEW_URL`). The app hands out signed preview links that
  are valid for one version for an hour; the preview server has no sessions or cookies.
- Every preview page carries a CSP `sandbox` (without `allow-same-origin`), so even when opened directly it runs in an
  opaque origin and can't read storage or call either origin's API with credentials. Only the app may frame it.
- HTML runs as written. **React** components are compiled in the page with Babel; React 19, Tailwind and any packages
  they import load from public CDNs (esm.sh, unpkg, jsDelivr). **Mermaid** loads from jsDelivr. **Markdown** is rendered
  on the server with scripts forbidden; **SVG** and images are shown as `<img>`, where scripts never run.
- The app's own pages send a strict CSP that permits framing only the preview origin.

React previews need those CDNs to be reachable from the viewer's browser. Imports of app-local files
(`@/components/...`) can't be resolved and show a clear error instead.

## MCP server

Claude can save and find artifacts itself through the MCP server at `/mcp` (Streamable HTTP, JSON responses, no
sessions). Create an API token in **Settings → API tokens**, then add it to Claude Code:

```sh
claude mcp add --transport http artifacts http://localhost:8080/mcp --header "Authorization: Bearer cac_…"
```

Any MCP client that can send a bearer header works the same way. A read-only token gives Claude search and read
access only. Requests that carry an `Origin` header must come from the app's own origin.

| Tool | Does |
|---|---|
| `list_projects` | Projects you can see, with your role and artifact counts |
| `create_project` | New project `{ name, slug?, description?, visibility? }` |
| `save_artifact` | Save content to a project. With `slug`, adds a version (or creates it at that slug); identical content records nothing |
| `search_artifacts` | Full-text search with project, tag and type filters; matches are marked «like this» |
| `get_artifact` | Content and metadata by reference (`project/slug` or `project/slug@v3`); text only, binary returns metadata |
| `tag_artifact` | Add and remove tags |
| `list_tags` | Tag vocabulary with counts |

Claude.ai's remote connectors need OAuth, which this server doesn't offer yet; use Claude Code or another client
that accepts a bearer header.

## CLI

`cac` talks to the REST API with an API token. After `npm run build`, run it as `node dist/cli.js`, or `npm link`
to put `cac` on your PATH.

```sh
echo cac_… | cac login --url http://localhost:8080   # checks the token, saves ~/.config/claude-artifact-compiler/config.json (mode 600)
cac projects
cac save billing ./invoice-mock.html --tag status:draft      # create billing/invoice-mock@v1
cac save billing/invoice-mock ./invoice-mock.html -m "Fix totals"   # add v2
cac import billing ./artifacts --tag imported                 # every file; slug from its path; unchanged files skipped
cac search invoice --tag status:draft
cac get billing/invoice-mock@v1 -o old.html
cac tags
```

Every command takes `--json`. `CAC_URL` and `CAC_TOKEN` override the saved login, which suits CI. Files that
aren't valid UTF-8 are uploaded as base64.

## Concepts

- **Project**: the unit of ownership and access. Each project has a permanent slug such as `billing-revamp`.
- **Artifact**: a named item in a project, with a slug that is unique within that project. Saving new content creates
  an immutable new version. Saving content identical to the latest version records nothing new.
- **Reference**: `project/artifact` means the latest version, and `project/artifact@v3` pins version 3.
  `GET /api/resolve?ref=…` accepts either form.
- **Tags**: shared across the workspace. They are lowercased, may use `key:value` form (`status:final`,
  `client:acme`), and are filterable across projects. Tags sent when saving are added to the existing ones;
  `PUT …/tags` replaces them.
- **Types**: `html react markdown svg mermaid code json csv text image other`. The type is inferred from the
  filename or MIME type when you omit it.

## Access

| Who | Can |
|---|---|
| Workspace admin | Everything, in every project; manage users, invites, tags and the audit log |
| Project owner | Edit the project, its members, visibility and archiving; delete it |
| Project editor | Save, edit, tag, delete and restore artifacts |
| Project viewer | Read. Every member gets this on `workspace`-visible projects |

Private projects are invisible to non-members, and their API routes return 404, not 403.

**Authentication** uses a session cookie for the browser, or `Authorization: Bearer cac_…` for scripts and MCP.
Create tokens at `POST /api/auth/tokens`. A token is shown once, stored only as a hash, and can be made read-only.

## API

All routes are under `/api` and need authentication, except `auth/status`, `auth/register`, `auth/login` and
`GET /healthz`. Errors look like `{ "error": { "code", "message", "details"? } }`.

| Method & path | Purpose |
|---|---|
| `GET auth/status` | `{ needsSetup }`: true until the first account exists |
| `POST auth/register` | `{ email, name, password, inviteToken? }` |
| `POST auth/login` · `POST auth/logout` · `GET/PATCH auth/me` | Session |
| `POST auth/password` | `{ currentPassword, newPassword }`; signs out your other sessions |
| `GET/POST auth/tokens` · `DELETE auth/tokens/:id` | Personal API tokens `{ name, readOnly? }` |
| `GET admin/directory` | Active users (any member), for adding project members |
| `GET admin/users` · `PATCH admin/users/:id` | Admin: `{ name?, role?, disabled? }` |
| `GET/POST admin/invites` · `DELETE admin/invites/:id` | Admin: `{ email?, role? }`; returns a one-time `url` |
| `GET admin/audit?limit&before` | Admin: audit log |
| `GET/POST projects` | List (`?archived=true` includes archived) / create `{ name, slug?, description?, visibility? }` |
| `GET/PATCH projects/:p` | Read / update `{ name?, description?, visibility?, archived? }` |
| `DELETE projects/:p?confirm=:p` | Permanently delete a project and its artifacts |
| `GET projects/:p/members` · `PUT/DELETE projects/:p/members/:userId` | Members `{ role }` |
| `GET projects/:p/artifacts` | List or search within a project (same filters as `search`) |
| `POST projects/:p/artifacts` | Create; the slug comes from the title unless given |
| `PUT projects/:p/artifacts/:a` | Create at this slug, or add a version |
| `GET/PATCH/DELETE projects/:p/artifacts/:a` | Read / edit metadata / soft-delete |
| `POST projects/:p/artifacts/:a/restore` | Undo a delete |
| `GET projects/:p/artifacts/:a/versions` | Version history |
| `GET projects/:p/artifacts/:a/content?v=N` | Raw bytes (latest version without `v`) |
| `GET projects/:p/artifacts/:a/preview?v=N` | `{ url, version, expiresAt }`: a one-hour signed link to the rendered preview |
| `PUT/POST projects/:p/artifacts/:a/tags` · `DELETE …/tags/:tag` | Replace / add / remove tags |
| `GET search` | `q, project, tag (repeatable; all must match), type, author, updatedSince, updatedBefore, deleted, limit, offset` |
| `GET resolve?ref=` | Resolve a reference |
| `GET tags?prefix=` · `PATCH/DELETE tags/:tag` | Tag vocabulary with counts / admin rename (merges) or delete |
| `GET types` | Artifact types and default MIME types |

**Save body:** `{ content, encoding?: "utf8"|"base64", title?, type?, description?, sourceUrl?, tags?, mimeType?, filename?, message? }`.
Send binary files such as images as base64.

**Search** uses SQLite FTS5 over title, description and the latest version's text. Each word is matched as a
prefix. Text searches return a `snippet` per result: the best passage as segments,
`[{ "text": "the ", "match": false }, { "text": "invoice", "match": true }, …]`.

## Security notes

- Passwords are hashed with scrypt. Session ids, API tokens and invites are random 256-bit secrets, stored as SHA-256 hashes.
- Write requests authenticated with a session cookie must carry this app's `Origin` (CSRF protection), on top of
  `SameSite=Lax` cookies. Login and registration are rate-limited.
- Artifact content is untrusted. The raw content route sends a `sandbox` CSP and `nosniff`, and anything that could run
  script (HTML, SVG, JSX) is served as a download. Rendered previews come from the separate preview origin (above).

## Data

Everything lives in `DATA_DIR`. `compiler.db` is SQLite in WAL mode. `blobs/` holds artifact files, addressed by
SHA-256 and deduplicated. `secret.key` signs preview links (unless `SECRET_KEY` is set). Back up the whole directory. Deleting a project leaves its files in `blobs/`; a cleanup
job is planned.
