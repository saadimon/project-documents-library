# Claude Artifact Compiler

A self-hosted library for the artifacts Claude generates (HTML pages, React components,
Markdown, diagrams, SVGs, code), organized by project, versioned, tagged and searchable.

**Status: phase 1 (core API).** The web UI, MCP server, CLI and Docker image come in later phases.

## Run it

Requires Node.js 24 or later (it uses the built-in `node:sqlite`, so there are no native modules).

```sh
npm install
cp .env.example .env
npm run dev          # http://localhost:8080, reloads on change
npm test             # API test suite
npm run build && npm start
```

The first account to register becomes the workspace admin. Everyone after that needs an invite.

```sh
curl -c cookies -H 'content-type: application/json' \
  -d '{"email":"you@example.com","name":"You","password":"at least ten chars"}' \
  http://localhost:8080/api/auth/register
```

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
| `PUT/POST projects/:p/artifacts/:a/tags` · `DELETE …/tags/:tag` | Replace / add / remove tags |
| `GET search` | `q, project, tag (repeatable; all must match), type, author, updatedSince, updatedBefore, deleted, limit, offset` |
| `GET resolve?ref=` | Resolve a reference |
| `GET tags?prefix=` · `PATCH/DELETE tags/:tag` | Tag vocabulary with counts / admin rename (merges) or delete |
| `GET types` | Artifact types and default MIME types |

**Save body:** `{ content, encoding?: "utf8"|"base64", title?, type?, description?, sourceUrl?, tags?, mimeType?, filename?, message? }`.
Send binary files such as images as base64.

**Search** uses SQLite FTS5 over title, description and the latest version's text. Each word is matched as a
prefix, and results carry a `snippet` with matches wrapped in `**`.

## Security notes

- Passwords are hashed with scrypt. Session ids, API tokens and invites are random 256-bit secrets, stored as SHA-256 hashes.
- Write requests authenticated with a session cookie must carry this app's `Origin` (CSRF protection), on top of
  `SameSite=Lax` cookies. Login and registration are rate-limited.
- Artifact content is untrusted. The content route sends a `sandbox` CSP and `nosniff`, and anything that could run
  script (HTML, SVG, JSX) is served as a download. Rendered previews will come from a separate origin in phase 2.

## Data

Everything lives in `DATA_DIR`. `compiler.db` is SQLite in WAL mode. `blobs/` holds artifact files, addressed by
SHA-256 and deduplicated. Back up the whole directory. Deleting a project leaves its files in `blobs/`; a cleanup
job is planned.
