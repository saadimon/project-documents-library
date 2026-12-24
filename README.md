# Claude Artifact Compiler

A self-hosted library for the artifacts Claude generates (HTML pages, React components,
Markdown, diagrams, SVGs, code), organized by project, versioned, tagged and searchable.

**Status: phase 5 in progress.** Done: core API, web UI, MCP server with OAuth (works as a Claude connector), CLI, Docker
image, backups, share links, comments, semantic search and single sign-on.

## Run it

Requires Node.js 24 or later (it uses the built-in `node:sqlite`, so there are no native modules).

```sh
npm install
npm run dev          # open http://localhost:5173 (Vite + API, both reload on change)
npm test             # API test suite
npm run typecheck    # server and web UI
npm run build && npm start   # production: http://localhost:8080, previews on :8081
```

Or with Docker: `docker compose up -d` (see [Deploy](#deploy)).

Open the app and you'll be taken to setup: the first account becomes the workspace admin, and
everyone after that joins with an invite link from **Admin → Invites**. Configuration is through
environment variables; see [.env.example](.env.example).

## Deploy

One image runs everything: API, web UI and the preview server, in one Node process with one `/data` volume.

```sh
docker compose up -d           # builds the image; app on :8080, previews on :8081
docker compose logs -f app
```

For a real server, put a TLS reverse proxy in front and give previews their own hostname, so artifact code can
never run on the app's origin. With [Caddy](https://caddyserver.com):

```
artifacts.example.com {
	reverse_proxy localhost:8080
}
preview.artifacts.example.com {
	reverse_proxy localhost:8081
}
```

Then set these in a `.env` next to `docker-compose.yml` and run `docker compose up -d` again:

```sh
BASE_URL=https://artifacts.example.com
PREVIEW_URL=https://preview.artifacts.example.com
TRUST_PROXY=1     # rate limits use the visitor's address from X-Forwarded-For
```

With a proxy on the same host, publish the ports on loopback only (`127.0.0.1:8080:8080` in `docker-compose.yml`).
An `https://` BASE_URL turns on Secure cookies. A preview hostname on a separate domain is stronger still, but a
subdomain is safe: preview pages run sandboxed in an opaque origin and the app rejects their requests.

- **Image:** `node:24-slim`, runs as the unprivileged `node` user (uid 1000), health check on `/healthz`. On
  `docker stop` it finishes in-flight requests (up to 10 s), then closes the database cleanly.
- **Data:** a named volume by default. To bind-mount a host directory instead, `chown 1000:1000` it first.
- **Upgrades:** `git pull && docker compose up -d --build`. Migrations run on start and only ever add to the schema.
  Take a backup first.

### Backup and restore

A backup is one `.tar.gz`: a consistent snapshot of the database (taken with `VACUUM INTO` while the app keeps
serving), every stored file it references, the preview signing key and a `backup.json` manifest. It contains password
hashes and all content, so keep it private.

- **Web:** Admin → System → Download backup.
- **CLI:** `cac backup -o backup.tar.gz`. A read-only admin token is enough, so a nightly cron job can't change data:

  ```sh
  0 3 * * *  CAC_URL=https://artifacts.example.com CAC_TOKEN=cac_… cac backup -o /backups/artifacts-$(date +\%F).tar.gz
  ```

To restore, stop the app, extract into an empty volume and start it again:

```sh
docker compose down
docker volume rm claude-artifact-compiler_data          # or restore into a new volume
docker compose run --rm -T --no-deps --entrypoint sh app -c "tar -xzf - -C /data" < backup.tar.gz
docker compose up -d
```

Without Docker, extract into an empty `DATA_DIR`: `tar -xzf backup.tar.gz -C ./data`.

### Single sign-on

People can sign in through any OpenID Connect provider, such as Authentik, Authelia, Keycloak, Pocket ID or Google,
next to (not instead of) passwords. In the provider, register a confidential client for this app:

- **Redirect URI:** `<BASE_URL>/api/auth/oidc/callback`, e.g. `https://artifacts.example.com/api/auth/oidc/callback`
- **Scopes:** `openid email profile`
- **Signing:** RS256, ES256 or EdDSA (the usual defaults)

Then add to `.env` and run `docker compose up -d`:

```sh
OIDC_ISSUER=https://auth.example.com/application/o/artifacts   # the provider's issuer URL
OIDC_CLIENT_ID=…
OIDC_CLIENT_SECRET=…
OIDC_NAME=Authentik                                            # the button says "Sign in with Authentik"
```

The provider proves who someone is, and this app's invites still decide who gets in:

- **Existing users** are matched by email, if the provider marks it verified. Otherwise they sign in with their password
  once and connect the provider in **Settings**. After that, the connection holds even if their email changes.
- **New people** open an invite link and choose **Continue with …**. The account gets the invite's role and no password;
  they can set one later in Settings. On a new workspace, the first person can also set it up this way and becomes the admin.
- **Anyone else** the provider lets through is refused with "ask an admin for an invite". Disabled users stay out.

ID tokens are checked against the provider's published keys (plus issuer, audience, expiry, nonce and PKCE), so
it's safe to reach the provider over plain HTTP inside your network, e.g. `OIDC_ISSUER=http://authentik:9000/…`.
The issuer must still be an address both the server and your browser can reach.

### Semantic search

Keyword search is always on. To also find artifacts by meaning, so that "billing" finds an invoice template, run a
local embeddings model with [Ollama](https://ollama.com). It's free, needs no GPU and keeps everything on your server:

```sh
# in .env
EMBEDDINGS_URL=http://ollama:11434

docker compose --profile semantic up -d
docker compose exec ollama ollama pull nomic-embed-text    # once; about 275 MB
```

The app indexes existing artifacts in the background, then each new or edited one within seconds. **Admin → System**
shows progress. Results found only by meaning carry a **Related** badge. While the embeddings server is unreachable,
search falls back to keywords and indexing retries on its own.

`nomic-embed-text` needs about 0.5 GB of RAM. `EMBEDDINGS_MODEL` picks another Ollama model, such as
`mxbai-embed-large`; any server with an OpenAI-compatible `/v1/embeddings` endpoint works. Changing the model
re-indexes everything. Without Docker, install Ollama and set `EMBEDDINGS_URL=http://localhost:11434`.

### Cleaning up storage

Deleting a project removes its versions but leaves their files in `blobs/`, because other artifacts may share identical
content. **Admin → System** shows how much is unused and removes it (`cac cleanup --dry-run`, then `cac cleanup`).
Only files that no version references are deleted, so every reference keeps working.

## Web UI

- **Projects**: every project you can see, plus recently updated artifacts. Create projects, choose who can see them.
- **Project page**: filter artifacts by text, type and tag (filters live in the URL, so filtered views can be shared);
  add artifacts by pasting or uploading; manage members; owners can edit, archive or delete; editors can restore from Trash.
- **Artifact page**: rendered **Preview**, **Source** (JSON pretty-printing, CSV as a table), **History** of every version,
  and **Compare** for a line diff between any two versions. Copy a pinned reference (`project/artifact@v3`), edit tags
  inline, upload a new version.
- **Share** (editors): public links to one artifact for people without an account, following the latest version or
  pinned to one, optionally expiring, with view counts. Links open on the preview origin, isolated like previews.
- **Comments** on every artifact, each noting the version it was about. Anyone who can view can comment; authors
  edit and delete their own, project owners can delete any (audited). Claude sees them through `get_artifact`.
- **Search** across all projects, with highlighted matches. **Tags** shows the shared vocabulary; admins can rename
  (merge) or delete tags. **Settings** has your profile, password and API tokens. **Admin** has users, invites, the audit log, and
  **System**: backups, storage use and cleanup, and versions.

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
- **Share links** (`PREVIEW_URL/s/…`) use the same isolation: the outer page is ours and runs no scripts, the artifact
  renders in a sandboxed frame, downloads are always attachments, and nothing is cached or indexed, so turning a link off
  takes effect on the next load.

React previews need those CDNs to be reachable from the viewer's browser. Imports of app-local files
(`@/components/...`) can't be resolved and show a clear error instead.

## MCP server

Claude can save and find artifacts itself through the MCP server at `/mcp` (Streamable HTTP, JSON responses, no
sessions). Clients sign in with OAuth, or send an API token.

**Claude (claude.ai, desktop and mobile):** add a custom connector with the URL `https://artifacts.example.com/mcp`.
Claude registers itself, opens this app's consent screen (sign in if needed), and you choose full or read-only
access. Anthropic's servers make the calls, so the app must be reachable from the internet over HTTPS (see
[Deploy](#deploy)); `localhost` won't work for connectors.

**Claude Code:** `claude mcp add --transport http artifacts https://artifacts.example.com/mcp`, then run `/mcp` to
sign in through the browser. This also works against `http://localhost:8080/mcp`. Or skip OAuth with an API token
from **Settings → API tokens**:

```sh
claude mcp add --transport http artifacts http://localhost:8080/mcp --header "Authorization: Bearer cac_…"
```

Connected apps are listed in **Settings → Connected apps**, where you can disconnect them. A read-only connection or
token gives search and read access only. Requests that carry an `Origin` header must come from the app's own origin.

| Tool | Does |
|---|---|
| `list_projects` | Projects you can see, with your role and artifact counts |
| `create_project` | New project `{ name, slug?, description?, visibility? }` |
| `save_artifact` | Save content to a project. With `slug`, adds a version (or creates it at that slug); identical content records nothing |
| `search_artifacts` | Full-text search with project, tag and type filters; matches are marked «like this». With semantic search on, also returns related artifacts, flagged `relatedByMeaning` |
| `get_artifact` | Content and metadata by reference (`project/slug` or `project/slug@v3`); text only, binary returns metadata |
| `tag_artifact` | Add and remove tags |
| `comment_on_artifact` | Reply in an artifact's discussion (`get_artifact` returns the latest 50 comments) |
| `list_tags` | Tag vocabulary with counts |

### OAuth details

The app is its own authorization server, following the MCP authorization spec: protected resource metadata
(RFC 9728) at `/.well-known/oauth-protected-resource/mcp`, server metadata (RFC 8414) at
`/.well-known/oauth-authorization-server`, open dynamic client registration (RFC 7591) at `/oauth/register`, the
authorization code flow with PKCE (S256 only) and resource indicators (RFC 8707), and `/oauth/token`.

- Access tokens last an hour and work only at `/mcp`, not the REST API. Refresh tokens rotate on every use and last
  30 days; reusing an old one, or replaying an authorization code, revokes the whole connection.
- Redirect URIs must be `https`, `http` on localhost, or an app's own scheme. An unregistered redirect gets an
  error page, never a redirect.
- The consent screen names the host the browser will be sent back to, because an app chooses its own display name.
- Registrations are rate-limited per address, and ones never used to sign in are deleted after a day.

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
cac backup -o backup.tar.gz                                   # admin
cac cleanup --dry-run                                         # admin: files no version uses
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

**Authentication** uses a session cookie for the browser (from a password or [single sign-on](#single-sign-on)), or `Authorization: Bearer cac_…` for scripts and MCP.
Create tokens at `POST /api/auth/tokens`. A token is shown once, stored only as a hash, and can be made read-only.

## API

All routes are under `/api` and need authentication, except `auth/status`, `auth/register`, `auth/login`,
`auth/oidc/start`, `auth/oidc/callback` and `GET /healthz`. Errors look like `{ "error": { "code", "message", "details"? } }`.

| Method & path | Purpose |
|---|---|
| `GET auth/status` | `{ needsSetup, sso }`: needsSetup is true until the first account exists; sso is `{ name }` when single sign-on is configured |
| `POST auth/register` | `{ email, name, password, inviteToken? }` |
| `POST auth/login` · `POST auth/logout` · `GET/PATCH auth/me` | Session |
| `POST auth/password` | `{ currentPassword, newPassword }`; signs out your other sessions. Accounts without a password set one with an empty `currentPassword` |
| `GET auth/oidc/start` · `GET auth/oidc/callback` | Browser redirects for single sign-on. `start` takes `returnTo`, `invite`, or `mode=link` to connect the signed-in user |
| `DELETE auth/oidc/identity` | Disconnect single sign-on (only once the account has a password) |
| `GET/POST auth/tokens` · `DELETE auth/tokens/:id` | Personal API tokens `{ name, readOnly? }` |
| `GET admin/directory` | Active users (any member), for adding project members |
| `GET admin/users` · `PATCH admin/users/:id` | Admin: `{ name?, role?, disabled? }` |
| `GET/POST admin/invites` · `DELETE admin/invites/:id` | Admin: `{ email?, role? }`; returns a one-time `url` |
| `GET admin/audit?limit&before` | Admin: audit log |
| `GET admin/system` | Admin: app, Node and SQLite versions; counts; storage use including unreferenced files |
| `POST admin/storage/cleanup` | Admin: `{ dryRun? }`; deletes files no version references |
| `GET admin/backup` | Admin: streams a `.tar.gz` backup (read-only tokens allowed) |
| `GET/POST oauth/authorize` | Signed-in session only: describe an OAuth request for the consent screen / approve or decline it |
| `GET oauth/connections` · `DELETE oauth/connections/:id` | Apps you connected through OAuth / disconnect one |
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
| `GET/POST projects/:p/artifacts/:a/shares` · `DELETE …/shares/:id` | Editors: share links `{ version?: number \| null, expiresInDays?: number \| null }` / turn one off |
| `GET/POST projects/:p/artifacts/:a/comments` · `PATCH/DELETE …/comments/:id` | Discussion `{ body, version? }`; edit your own; delete your own or, as owner, any |
| `GET search` | `q, project, tag (repeatable; all must match), type, author, updatedSince, updatedBefore, deleted, limit, offset` |
| `GET resolve?ref=` | Resolve a reference |
| `GET tags?prefix=` · `PATCH/DELETE tags/:tag` | Tag vocabulary with counts / admin rename (merges) or delete |
| `GET types` | Artifact types and default MIME types |

**Save body:** `{ content, encoding?: "utf8"|"base64", title?, type?, description?, sourceUrl?, tags?, mimeType?, filename?, message? }`.
Send binary files such as images as base64.

**Search** uses SQLite FTS5 over title, description and the latest version's text. Each word is matched as a
prefix. Text searches return a `snippet` per result: the best passage as segments,
`[{ "text": "the ", "match": false }, { "text": "invoice", "match": true }, …]`.

With [semantic search](#semantic-search) on, the query is also embedded and compared with every artifact's passages
(title, description and the latest version's text, in chunks of about 1,500 characters). The two rankings are merged
with reciprocal rank fusion, and each result carries `match: "keyword" | "meaning" | "both"`. Filters and access
rules apply to both in the same way.

## Security notes

- Passwords are hashed with scrypt. Session ids, API tokens and invites are random 256-bit secrets, stored as SHA-256 hashes.
- Write requests authenticated with a session cookie must carry this app's `Origin` (CSRF protection), on top of
  `SameSite=Lax` cookies. Login and registration are rate-limited.
- Artifact content is untrusted. The raw content route sends a `sandbox` CSP and `nosniff`, and anything that could run
  script (HTML, SVG, JSX) is served as a download. Rendered previews come from the separate preview origin (above).

## Data

Everything lives in `DATA_DIR`. `compiler.db` is SQLite in WAL mode. `blobs/` holds artifact files, addressed by
SHA-256 and deduplicated. `secret.key` signs preview links (unless `SECRET_KEY` is set). Take backups through the
app (see [Backup and restore](#backup-and-restore)) rather than copying files, which can catch the database mid-write.
