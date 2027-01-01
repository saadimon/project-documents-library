# Project Documents Library

A self-hosted library for a team's documents of every kind (PDFs, Word, Excel and PowerPoint files, images, audio
and video recordings, web pages, Markdown, diagrams and code), organized by project, versioned, tagged and searchable.
Search reaches the text inside files too: PDF text, OCR of scans and photos, and transcripts of recordings.

Includes a web UI, an MCP server so AI assistants such as Claude can save and read documents, a CLI, share links,
comments, semantic search, AI summaries, form autofill and tasks, single sign-on, backups, and one Docker image to deploy it all.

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

For a real server, put a TLS reverse proxy in front and give previews their own hostname, so document code can
never run on the app's origin. With [Caddy](https://caddyserver.com):

```
documents.example.com {
	reverse_proxy localhost:8080
}
preview.documents.example.com {
	reverse_proxy localhost:8081
}
```

Then set these in a `.env` next to `docker-compose.yml` and run `docker compose up -d` again:

```sh
BASE_URL=https://documents.example.com
PREVIEW_URL=https://preview.documents.example.com
TRUST_PROXY=1     # rate limits use the visitor's address from X-Forwarded-For
```

With a proxy on the same host, publish the ports on loopback only (`127.0.0.1:8080:8080` in `docker-compose.yml`).
An `https://` BASE_URL turns on Secure cookies. A preview hostname on a separate domain is stronger still, but a
subdomain is safe: preview pages run sandboxed in an opaque origin and the app rejects their requests.

- **Image:** `node:24-slim` plus poppler, Tesseract and ffmpeg for [reading text from files](#reading-text-from-files)
  (about 1 GB in all). Runs as the unprivileged `node` user (uid 1000), health check on `/healthz`. On `docker stop`
  it finishes in-flight requests (up to 10 s), then closes the database cleanly.
- **Uploads** go up to 1 GiB (`MAX_DOCUMENT_BYTES`). Caddy passes any size; nginx needs `client_max_body_size` raised.
- **Data:** a named volume by default. To bind-mount a host directory instead, `chown 1000:1000` it first.
- **Upgrades:** `git pull && docker compose up -d --build`. Migrations run on start and only ever add to the schema.
  Take a backup first.

### Backup and restore

A backup is one `.tar.gz`: a consistent snapshot of the database (taken with `VACUUM INTO` while the app keeps
serving), every stored file it references, the preview signing key and a `backup.json` manifest. It contains password
hashes and all content, so keep it private.

- **Web:** Admin → System → Download backup.
- **CLI:** `pdl backup -o backup.tar.gz`. A read-only admin token is enough, so a nightly cron job can't change data:

  ```sh
  0 3 * * *  PDL_URL=https://documents.example.com PDL_TOKEN=pdl_… pdl backup -o /backups/documents-$(date +\%F).tar.gz
  ```

To restore, stop the app, extract into an empty volume and start it again:

```sh
docker compose down
docker volume rm project-documents-library_data          # or restore into a new volume
docker compose run --rm -T --no-deps --entrypoint sh app -c "tar -xzf - -C /data" < backup.tar.gz
docker compose up -d
```

Without Docker, extract into an empty `DATA_DIR`: `tar -xzf backup.tar.gz -C ./data`.

### Single sign-on

People can sign in through any OpenID Connect provider, such as Authentik, Authelia, Keycloak, Pocket ID or Google,
next to (not instead of) passwords. In the provider, register a confidential client for this app:

- **Redirect URI:** `<BASE_URL>/api/auth/oidc/callback`, e.g. `https://documents.example.com/api/auth/oidc/callback`
- **Scopes:** `openid email profile`
- **Signing:** RS256, ES256 or EdDSA (the usual defaults)

Then add to `.env` and run `docker compose up -d`:

```sh
OIDC_ISSUER=https://auth.example.com/application/o/documents   # the provider's issuer URL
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

Keyword search is always on. To also find documents by meaning, so that "billing" finds an invoice template, run a
local embeddings model with [Ollama](https://ollama.com). It's free, needs no GPU and keeps everything on your server:

```sh
# in .env
EMBEDDINGS_URL=http://ollama:11434

docker compose --profile semantic up -d
docker compose exec ollama ollama pull nomic-embed-text    # once; about 275 MB
```

The app indexes existing documents in the background, then each new or edited one within seconds. **Admin → System**
shows progress. Results found only by meaning carry a **Related** badge. While the embeddings server is unreachable,
search falls back to keywords and indexing retries on its own.

`nomic-embed-text` needs about 0.5 GB of RAM. `EMBEDDINGS_MODEL` picks another Ollama model, such as
`mxbai-embed-large`; any server with an OpenAI-compatible `/v1/embeddings` endpoint works. Changing the model
re-indexes everything. Without Docker, install Ollama and set `EMBEDDINGS_URL=http://localhost:11434`.

### Reading text from files

Search finds PDFs, Office files, images and recordings by the words inside them. After each upload the text is read
in the background, one file at a time, and the document's **Text** tab shows it:

| Files | How the text is read | Needs |
|---|---|---|
| PDF | Its text layer; scans without one go through OCR (first 50 pages) | `pdftotext`, `pdftoppm`; Tesseract for scans |
| Word, Excel, PowerPoint (`.docx .xlsx .pptx`), OpenDocument (`.odt .ods .odp`) | Built in: body text, cell text, slides and speaker notes | Nothing |
| Images (PNG, JPEG, GIF, WebP, TIFF, BMP) | OCR | Tesseract |
| Audio and video | ffmpeg takes the sound track, a Whisper server transcribes it | ffmpeg and `TRANSCRIBE_URL` |

The Docker image includes everything except the Whisper server, which runs beside it. It's free and runs on the CPU,
on x86 and ARM:

```sh
# in .env
TRANSCRIBE_URL=http://whisper:9000/v1/audio/transcriptions

docker compose --profile transcribe up -d     # downloads the model on first start (base: about 145 MB)
```

The `base` model needs about 700 MB of free RAM. `WHISPER_MODEL=small` or larger is more accurate and slower. Any server that takes OpenAI-style
`/v1/audio/transcriptions` requests works instead, such as whisper.cpp's server, Speaches or LocalAI.

**Admin → System** shows which tools are present and how many files are read, waiting or failed. Old `.doc`, `.xls`
and `.ppt` files are stored and downloadable, but their text isn't read. OCR reads English; for other languages add
their Tesseract packages (`tesseract-ocr-deu`, …) to the Dockerfile. Without Docker, install `poppler-utils`,
`tesseract-ocr` and `ffmpeg`; whatever is missing is skipped, and listed at startup.

### Summaries and autofill

Documents can carry an AI-written summary, shown on the document page and searched along with the document. Images
get a description of what they show, and videos a description of their frames, so photos, diagrams and recordings
become searchable by what is in them. Summaries are written from the text read from the file (see above), so a
recording's summary comes from its transcript, plus the file name, which often says what a document is. They are
generated four ways, which can be used side by side:

- **Local model** (`LLM_URL`): an OpenAI-compatible chat server such as Ollama summarizes new documents in the
  background, one at a time. It also describes images and video frames, so it needs a vision model; `gemma3:4b`
  does both in about 4 GB of RAM:

  ```sh
  LLM_URL=http://ollama:11434 docker compose --profile summaries up -d
  docker compose exec ollama ollama pull gemma3:4b
  ```

  On a CPU without a graphics card, expect about a minute per 8,000 characters of text, a minute or two per image,
  and several minutes per video. `LLM_MODEL` and `LLM_VISION_MODEL` pick other models.
- **A personal Claude API key**: anyone can add a key from the [Claude Console](https://platform.claude.com/settings/keys)
  in **Settings → Claude** and choose a model. The list comes from Anthropic, so new models appear without
  updating the app; it starts on the newest Claude Haiku, the cheapest. They can then
  ask for a summary on any document they can edit, billed to their own key. A key from a Claude subscription
  (Pro, Max) can't be used here: Anthropic only allows those in its own apps.
- **A personal key for another provider**: in **Settings → Other AI providers**, anyone can add their own API key
  for OpenAI, Google Gemini, DeepSeek, Qwen (Alibaba Cloud), GLM (Zhipu / Z.ai), Kimi (Moonshot), Doubao
  (Volcengine Ark) or MiniMax, and choose a model from the list that key can use. Qwen, GLM, Kimi and MiniMax
  are listed twice, since their mainland China and international services take different keys. The provider then
  appears beside Claude wherever a summary, task generation or form autofill is started. The list of providers is
  fixed ([`src/lib/llm-providers.ts`](src/lib/llm-providers.ts)), so a key only ever goes to the provider it was
  added for. Images and video need a model that accepts pictures.
- **Claude through MCP**: someone who has connected Claude (see [MCP server](#mcp-server)) can ask it to "summarize
  the documents that need it". Claude calls `next_document_to_summarize`, reads the document, and saves its summary
  with `save_summary`, using their Claude plan and no API key.

A summary opens by saying what the document is and what it is for, then gives what matters in it. Its shape follows
the document: a short note gets a sentence or two, a dense one gets points under bold topics. Documents under 500
characters aren't summarized, and say so.
Editors can **Summarize** or **Regenerate** a summary from the document page, choosing Claude or the local model.
Claude runs on the model set in Settings. Tick other models there, and an arrow beside the button runs it once on
one of them instead.
Summaries are kept per file, so a new version gets a new one; they are labelled with the model that wrote them.
Regenerating keeps the earlier ones: step through them under the summary and choose **Use this version** on the best.
Editors can also **Edit** a summary, or write one themselves where there is none: their wording is saved as one more
version, marked as written by them, and put in use.
**Add instructions** lets an editor say what they want from the next summary, such as "focus on costs" or "write
in Urdu", before choosing Summarize or Regenerate. The instructions apply to that one run and are shown with the
summary it produced, so readers know what it was written to. They don't apply to descriptions of images, or to
summaries the local model writes by itself in the background.

**Autofill.** When you pick a PDF, Office or text file in the new-document form, the title, description and tags are
filled in from its content (only fields you left empty). Images and recordings take longer, so they have a **Fill in
from file** button instead, or **Save as draft and fill in**: the document is saved as a **draft**, the form closes,
and the work continues in the background while you do something else. A notification in the corner of the screen
follows its progress and links to the draft when it's ready; check what was filled in, then **Publish**. A draft is
private: only you and admins can find or open it until you publish it, and publishing can't be undone. With a
Claude key, the menu beside the button picks who fills in the form: your default model, one of the models you
ticked for the run menu in Settings, or the local model.

**Notifications and stopping.** Every background job you start (a draft being filled in, a summary, a task run)
shows a notification with a **Stop** button. Stopping drops the model request at once; what the job had already
saved, such as tasks found so far, stays. Notifications are stored, so they are still there after a restart, and a
job the restart cut short is shown as failed so you can start it again.

**Live updates.** Open pages follow changes as they happen: documents, tags, tasks, comments, summaries and
extracted text refresh when you, someone else, an assistant or a background job changes them. The browser holds
one event stream (`GET /api/events`) that says only which project changed; a reverse proxy in front of the app must
not buffer that response.

### Asking questions

**Ask** answers a question from the documents' own text: on a document's **Ask** tab about that document, on a
project's about its documents, and on the Search page ("Ask a question instead") about everything you can see.
The documents most likely to hold the answer are found the way search finds them, so with the same access
rules; a model (your Claude key, another provider's, or the local model) then answers from those passages alone
and cites each document by number, with links. It says so when the documents don't hold the answer. The tasks kept for those documents go along too
(a project's whole list, or one document's), so it can answer what is still open, who has it and when it is due. Follow-up
questions carry the last few turns along. Small local models sometimes cite the wrong number, so check the
linked document before relying on an answer.

An answer appears as it is written, and **Stop** ends it early, keeping what was written. Questions and answers
are saved as conversations that only you can see: pick an earlier one from the list above the question box to
read it or carry on, or delete it. A saved answer is hidden again if you lose access to a document it was written
from.

### Project brief

A project's **Brief** tab holds a page on what the project is, who is in it, the names it keeps using and the
kinds of documents it holds. **Write the brief** has a model write it from what the library already says about
each published document (title, description, tags and summary), not from the files themselves, and never from
drafts. Editors can correct it by hand, and it says when documents have changed since it was written.

The brief is the project's context for work on a single file: the suggested details and tags of a new document,
and the tasks found in a document, are worked out knowing it, so a tag can say what the document is within the
project. It never changes a document, and summaries don't use it: a summary belongs to the file, which can sit
in several projects.

### Tasks

**Generate tasks** on a document finds what it asks people to do: action items, commitments and deadlines. Each
task gets the person responsible when the document names them or clearly points to them (a first name is matched
to the project member it belongs to), a status (to do, in progress or done) from what the document says about it,
and a due date when the document gives one. Names and dates the document doesn't back are left empty. It uses your Claude API key or the local model (the same setup as
summaries), and runs in the background with a notification. Recordings are read from their transcript, and images
from a description of what they show. Generating again only adds what is missing: tasks you edited, finished or
wrote yourself stay as they are.

A document's **Tasks** tab lists them, and the project's **Tasks** tab lists every document's together. Editors
tick them off, set them in progress, edit, delete and add their own; viewers see them. A task that isn't being
worked on can be **deferred**, with the reason why; giving it any other status takes it up again. Each tab opens
with a **progress report**: how many tasks are done, in progress, to do and deferred, and on the project's tab
the same for every document. **Delete all** empties the
document's list, or on the project's tab every document's, after asking.

**Board** shows the same tasks as a board with a column for each status: To do, In progress, Done and Deferred.
Editors drag a card to another column to change its status, and up or down to change its place in a column;
the arrows on the card change its place from a keyboard or a touch screen, where its status is changed in the
list. Dropping a card on Deferred asks for the reason first. The order of a column is the project's, the same for everyone, and the list keeps
its own order by document. **List** goes back,
and the browser remembers which of the two you last used.

**Export** takes the tasks shown to another board: a CSV file (Jira, Asana, Notion, ClickUp, monday.com,
spreadsheets), a Markdown checklist (GitHub, GitLab), or a plain list to paste into Trello.

**Send to board** connects tasks to a [Mozsai Board](https://mozsai-ticketing.vercel.app). Whoever runs the
server sets `BOARD_URL` to the board's MCP address (`https://<board>/api/mcp`). A project's owner then connects
the project to one board in the project's **Settings**, with a token from the board's Account page, and says
which column stands for To do, In progress and Done, and which one, if any, holds deferred tickets. Tasks are still made in the library only; on a Tasks tab,
editors choose which to send. Each one sent becomes a ticket and shows **Connected** with a link to it. A task
whose title a ticket on the board already has is connected to that ticket, and takes its state. From
then on a change to the title, status, assignee or due date on either side reaches the other: at once from the
library, within a minute from the board. If both sides change the same field in between, the board's value
stays. Deferring a connected task moves its ticket to the deferred column and posts the reason on it as a
comment; a ticket moved there on the board defers the task, without a reason. Notes go into the ticket's description with a link back to the document, but aren't read back. Tickets
made on the board don't become tasks, and deleting on one side leaves the other alone. An assignee is set on
the ticket only when the name is one of the board project's members.

**From an assistant's chat.** Any assistant that supports custom MCP servers can do all of this through the
[MCP server](#mcp-server): "make tasks from the kickoff notes", "what's overdue in Website?", or, when it is also
connected to your task board, "copy the open tasks to Trello". The skill in
[`skills/document-tasks`](skills/document-tasks/SKILL.md) teaches it the steps:

- **Claude (web, desktop):** zip the `document-tasks` folder and upload it in Claude's settings, where skills are managed.
- **Claude Code:** `cp -r skills/document-tasks ~/.claude/skills/`
- **Other assistants:** paste the text of `SKILL.md` into the custom instructions of a project or custom assistant.

### Cleaning up storage

Deleting a project removes its versions but leaves their files in `blobs/`, because other documents may share identical
content. Uploads that were never saved are kept for a day, then become unused too. **Admin → System** shows how much is unused and removes it (`pdl cleanup --dry-run`, then `pdl cleanup`).
Only files that no version references are deleted, so every reference keeps working.


## Email

Email is optional. Set an SMTP server and a sender, and restart:

```sh
SMTP_URL=smtps://user:password@smtp.example.com:465   # smtp:// for port 587 or 25
MAIL_FROM=Documents <documents@example.com>
```

Two kinds of mail then always go out, because someone asked for them that moment:

- **Invites.** An invite made for an address is mailed to it. The admin still sees the link, and is told if the
  mail couldn't be sent.
- **Password resets.** The sign-in page gets **Forgot your password?**, which mails a link that works once, for an
  hour. Using it signs the account out everywhere. The page says the same thing whether or not the address has
  an account.

Everything else is **off until a person turns it on, project by project**, with the **Email** button beside
**Watch** on a project's page:

- **New documents.** A message when someone else adds a document to the project, or publishes a draft in it,
  while you watch the project. Turning email on starts watching it.
- **Task reminders.** One message a day at most, listing the project's open tasks whose assignee is your name
  exactly and which are due tomorrow, today or were due in the last week. Each due date is reminded of once.
  Reminders go out from 07:00 by the server's clock.

Nobody is mailed about a project they can no longer open. Messages are plain text. Without `SMTP_URL` none of
this shows, and an admin passes invite links on by hand as before.

## Web UI

- **Projects**: every project you can see, plus recently updated documents. Create projects, choose who can see them.
- **Project page**: filter documents by text, type and tag (filters live in the URL, so filtered views can be shared);
  upload files of any kind (with progress) or paste text; drop files anywhere on the page, and add several at once, each as its own document; manage members; owners can edit, archive or delete; editors can restore from Trash.
- **Document page**: rendered **Preview**; **Source** for text formats (JSON pretty-printing, CSV as a table), or
  **Text** for binary files: the text read from them, which is what search sees; **History** of every version,
  and **Compare** for a line diff between any two versions. Copy a pinned reference (`project/document@v3`), edit tags
  inline, upload a new version.
- **Share** (editors): public links to one document for people without an account, following the latest version or
  pinned to one, optionally expiring, with view counts. Links open on the preview origin, isolated like previews.
- **Comments** on every document, each noting the version it was about. Anyone who can view can comment; authors
  edit and delete their own, project owners can delete any (audited). AI assistants see them through `get_document`.
- **Watching and mentions.** Choose **Watch** on a document or a project to hear about its new versions, new
  documents and comments. Writing `@` and a person's name in a comment (the box offers the people who can open
  the document) tells that person whether they watch or not. What you were told is on the **Notifications** page,
  behind the bell in the top bar, which counts the unread ones. Nobody is told about a document they can't open
  or about what they did themselves, and a notification disappears with your access to its document. A project's
  new documents can also come by [email](#email), for those who turn that on.
- **Summary** above the tabs, and **Summarize** / **Regenerate** for editors (see [Summaries and autofill](#summaries-and-autofill)).
  **Drafts** carry a Draft badge and a Publish button.
- **Search** across all projects, with highlighted matches; filter by project, type, tag, author, size and date; see matching tasks, comments and summaries beside documents; open a document's text at the match; save searches to run again. **Tags** shows the shared vocabulary; admins can rename
  (merge) or delete tags. **Settings** has your profile, password, API tokens and Claude API key. **Admin** has users, invites, the audit log, and
  **System**: backups, storage use and cleanup, and versions.

### How previews stay safe

Documents can be code written for someone else's browser tab, so all of them are treated as untrusted:

- Previews are served by a separate server on its own origin (`PREVIEW_URL`). The app hands out signed preview links that
  are valid for one version for an hour; the preview server has no sessions or cookies.
- Every preview page carries a CSP `sandbox` (without `allow-same-origin`), so even when opened directly it runs in an
  opaque origin and can't read storage or call either origin's API with credentials. Only the app may frame it.
- HTML runs as written. **React** components are compiled in the page with Babel; React 19, Tailwind and any packages
  they import load from public CDNs (esm.sh, unpkg, jsDelivr). **Mermaid** loads from jsDelivr. **Markdown** is rendered
  on the server with scripts forbidden; **SVG** and images are shown as `<img>`, where scripts never run.
- **PDFs** are drawn by PDF.js, **Word** files converted by mammoth (both from jsDelivr), and **Excel** sheets read by
  SheetJS (from its own CDN); **audio** and **video** play in the browser's own players. These pages load the file from
  a signed URL on the preview origin, which streams and supports seeking. PowerPoint files have no preview; their
  **Text** tab shows each slide's text.
- The app's own pages send a strict CSP that permits framing only the preview origin.
- **Share links** (`PREVIEW_URL/s/…`) use the same isolation: the outer page is ours and runs no scripts, the document
  renders in a sandboxed frame, downloads are always attachments, and nothing is cached or indexed, so turning a link off
  takes effect on the next load.

Previews that use a CDN need it to be reachable from the viewer's browser. Imports of app-local files
(`@/components/...`) can't be resolved and show a clear error instead.

## MCP server

AI assistants such as Claude can save, find and read documents through the MCP server at `/mcp` (Streamable HTTP,
JSON responses, no sessions). Clients sign in with OAuth, or send an API token.

**Claude (claude.ai, desktop and mobile):** add a custom connector with the URL `https://documents.example.com/mcp`.
Claude registers itself, opens this app's consent screen (sign in if needed), and you choose full or read-only
access. Anthropic's servers make the calls, so the app must be reachable from the internet over HTTPS (see
[Deploy](#deploy)); `localhost` won't work for connectors.

**Claude Code:** `claude mcp add --transport http documents https://documents.example.com/mcp`, then run `/mcp` to
sign in through the browser. This also works against `http://localhost:8080/mcp`. Or skip OAuth with an API token
from **Settings → API tokens**:

```sh
claude mcp add --transport http documents http://localhost:8080/mcp --header "Authorization: Bearer pdl_…"
```

Connected apps are listed in **Settings → Connected apps**, where you can disconnect them. A read-only connection or
token gives search and read access only. Requests that carry an `Origin` header must come from the app's own origin.

| Tool | Does |
|---|---|
| `list_projects` | Projects you can see, with your role and document counts |
| `create_project` | New project `{ name, slug?, description?, visibility? }` |
| `save_document` | Save content to a project. With `slug`, adds a version (or creates it at that slug); identical content records nothing |
| `search_documents` | Full-text search with project, tag and type filters; matches are marked «like this». With semantic search on, also returns related documents, flagged `relatedByMeaning` |
| `get_document` | Content and metadata by reference (`project/slug` or `project/slug@v3`). For PDFs, Office files, images and recordings, the text read from them, with `contentSource` saying how; and the document's summary and visual description, if it has them |
| `list_tasks` | Tasks of a project or one document, by status, each with a link |
| `add_tasks` | Add the tasks an assistant found in a document, each with an assignee, status and due date where the document gives them; ones already listed are skipped |
| `update_task` | Change a task's status, title, notes, assignee or due date |
| `tag_document` | Add and remove tags |
| `comment_on_document` | Reply in a document's discussion (`get_document` returns the latest 50 comments) |
| `list_tags` | Tag vocabulary with counts |
| `next_document_to_summarize` | The next document without a summary in a project you can edit: its text, or for images and videos the pictures themselves. Returns `done: true` when none are left |
| `save_summary` | Save the summary (and for images and videos, a description of what they show) of a document from `next_document_to_summarize` |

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

`pdl` talks to the REST API with an API token. After `npm run build`, run it as `node dist/cli.js`, or `npm link`
to put `pdl` on your PATH.

```sh
echo pdl_… | pdl login --url http://localhost:8080   # checks the token, saves ~/.config/project-documents-library/config.json (mode 600)
pdl projects
pdl save billing ./invoice-mock.html --tag status:draft      # create billing/invoice-mock@v1
pdl save billing/invoice-mock ./invoice-mock.html -m "Fix totals"   # add v2
pdl import billing ./documents --tag imported                 # every file; slug from its path; unchanged files skipped
pdl search invoice --tag status:draft
pdl get billing/invoice-mock@v1 -o old.html
pdl tags
pdl backup -o backup.tar.gz                                   # admin
pdl cleanup --dry-run                                         # admin: files no version uses
```

Every command takes `--json`. `PDL_URL` and `PDL_TOKEN` override the saved login, which suits CI. Text files up to
1 MB go inline; anything else streams through `/api/uploads`, so large recordings never sit in memory.

## Concepts

- **Project**: the unit of ownership and access. Each project has a permanent slug such as `billing-revamp`.
- **Document**: a named item in a project, with a slug that is unique within that project. Saving new content creates
  an immutable new version. Saving content identical to the latest version records nothing new.
- **Reference**: `project/document` means the latest version, and `project/document@v3` pins version 3.
  `GET /api/resolve?ref=…` accepts either form.
- **Tags**: shared across the workspace. They are lowercased, may use `key:value` form (`status:final`,
  `client:acme`), and are filterable across projects. Tags sent when saving are added to the existing ones;
  `PUT …/tags` replaces them.
- **Types**: `pdf word spreadsheet presentation image audio video html react markdown svg mermaid code json csv text
  other`. The type is inferred from the filename or MIME type when you omit it.

## Access

| Who | Can |
|---|---|
| Workspace admin | Everything, in every project; manage users, invites, tags and the audit log |
| Project owner | Edit the project, its members, visibility and archiving; delete it |
| Project editor | Save, edit, tag, delete and restore documents |
| Project viewer | Read. Every member gets this on `workspace`-visible projects |

Private projects are invisible to non-members, and their API routes return 404, not 403.

**Authentication** uses a session cookie for the browser (from a password or [single sign-on](#single-sign-on)), or `Authorization: Bearer pdl_…` for scripts and MCP.
Create tokens at `POST /api/auth/tokens`. A token is shown once, stored only as a hash, and can be made read-only.

## API

All routes are under `/api` and need authentication, except `auth/status`, `auth/register`, `auth/login`,
`auth/oidc/start`, `auth/oidc/callback` and `GET /healthz`. Errors look like `{ "error": { "code", "message", "details"? } }`.

| Method & path | Purpose |
|---|---|
| `GET auth/status` | `{ needsSetup, sso }`: needsSetup is true until the first account exists; sso is `{ name }` when single sign-on is configured |
| `POST auth/register` | `{ email, name, password, inviteToken? }` |
| `POST auth/forgot` · `POST auth/reset` | `{ email }` mails a reset link (always 204); `{ token, password }` sets the new password once and ends every session |
| `POST auth/login` · `POST auth/logout` · `GET/PATCH auth/me` | Session |
| `POST auth/password` | `{ currentPassword, newPassword }`; signs out your other sessions. Accounts without a password set one with an empty `currentPassword` |
| `GET auth/oidc/start` · `GET auth/oidc/callback` | Browser redirects for single sign-on. `start` takes `returnTo`, `invite`, or `mode=link` to connect the signed-in user |
| `DELETE auth/oidc/identity` | Disconnect single sign-on (only once the account has a password) |
| `GET/POST auth/tokens` · `DELETE auth/tokens/:id` | Personal API tokens `{ name, readOnly? }` |
| `PUT auth/me/claude` · `DELETE auth/me/claude` | Your Claude API key, model and the models offered for single runs `{ apiKey?, model?, menuModels? }`; the key is checked with Anthropic before it is saved. `GET auth/me` returns only its last characters |
| `GET auth/me/claude/models` | The Claude models your saved key can use, by family from most to least capable, newest first within each |
| `PUT auth/me/providers/:id` · `DELETE auth/me/providers/:id` | Your API key and model for another provider `{ apiKey?, model }` (`openai`, `gemini`, `deepseek`, `qwen`, `glm`, `kimi`, `doubao`, `minimax`, and `-intl` variants); checked with the provider before it is saved. `GET auth/me` lists the providers and returns only a key's last characters |
| `POST auth/me/providers/:id/models` | `{ apiKey? }`: the models that key, or your saved one, can use there |
| `GET admin/directory` | Active users (any member), for adding project members |
| `GET admin/users` · `PATCH admin/users/:id` | Admin: `{ name?, role?, disabled? }` |
| `GET/POST admin/invites` · `DELETE admin/invites/:id` | Admin: `{ email?, role? }`; returns a one-time `url`, and `emailed` when it was mailed to the address |
| `GET admin/audit?limit&before` | Admin: audit log |
| `GET admin/system` | Admin: app, Node and SQLite versions; counts; storage use including unreferenced files |
| `POST admin/storage/cleanup` | Admin: `{ dryRun? }`; deletes files no version references |
| `GET admin/backup` | Admin: streams a `.tar.gz` backup (read-only tokens allowed) |
| `GET/POST oauth/authorize` | Signed-in session only: describe an OAuth request for the consent screen / approve or decline it |
| `GET oauth/connections` · `DELETE oauth/connections/:id` | Apps you connected through OAuth / disconnect one |
| `GET/POST projects` | List (`?archived=true` includes archived) / create `{ name, slug?, description?, visibility? }` |
| `GET/PATCH projects/:p` | Read / update `{ name?, description?, visibility?, archived? }` |
| `DELETE projects/:p?confirm=:p` | Permanently delete a project and its documents |
| `GET projects/:p/members` · `PUT/DELETE projects/:p/members/:userId` | Members `{ role }` |
| `GET projects/:p/documents` | List or search within a project (same filters as `search`) |
| `POST projects/:p/documents` | Create; the slug comes from the title unless given |
| `PUT projects/:p/documents/:a` | Create at this slug, or add a version |
| `GET/PATCH/DELETE projects/:p/documents/:a` | Read / edit metadata (including `draft: false` to publish) / soft-delete |
| `POST projects/:p/documents/:a/restore` | Undo a delete |
| `GET projects/:p/documents/:a/versions` | Version history |
| `POST uploads` | The file as the raw request body, streamed to disk; returns `{ upload, size, sha256 }` |
| `GET projects/:p/documents/:a/content?v=N` | Raw bytes (latest version without `v`); supports `Range` |
| `GET projects/:p/documents/:a/text?v=N` | Text read from a binary file: `{ state: "done", method, text }`, or `pending`, `failed`, `unavailable`, `none`; `text` for text formats. Also `summary`: its state, and the summary and description when done; and `summaryHistory`: every one written, and which is in use |
| `POST projects/:p/documents/:a/summary` | Editors: `{ engine: "claude" \| "local" \| a provider id, model?, version?, note? }` (`model`: a Claude model for this run, in place of your default; `note`: what you want from this summary, up to 300 characters); writes or rewrites the summary in the background (202) |
| `PUT projects/:p/documents/:a/summary` | Editors: `{ id, version? }`; puts a summary from `summaryHistory` back in use |
| `PATCH projects/:p/documents/:a/summary` | Editors: `{ summary, description?, version? }`; saves their own wording as a new version and puts it in use |
| `GET projects/:p/tasks?document&status` | A project's tasks, or one document's; `status` is `open`, `todo`, `doing`, `done` or `deferred`; also returns `progress`, the count per status |
| `GET projects/:p/tasks/export?format=csv\|md` | The same tasks as a file (same filters) |
| `PATCH/DELETE projects/:p/tasks/:id` | Editors: change `{ title?, notes?, assignee?, dueDate?, status?, deferredReason?, before? }` / delete. `before` places it on the board above the task with that id in its column, or with `null` at the end |
| `DELETE projects/:p/tasks?document` | Editors: delete all of a document's tasks, or without `document` the whole project's; returns `{ deleted }` |
| `POST projects/:p/documents/:a/tasks` | Editors: add a task `{ title, notes?, assignee?, dueDate? }` |
| `POST projects/:p/documents/:a/tasks/generate` | Editors: `{ engine: "claude" \| "local" \| a provider id, model? }`; finds tasks in the background (202) |
| `GET projects/:p/board` | Whether the server has a task board, and what the project is connected to (never the token) |
| `POST projects/:p/board/choices` | Owners: `{ token? }`; the board projects, boards and columns the token can see |
| `POST ask` | Ask `{ question, conversation?, project?, document?, version?, engine, model? }`; returns `{ conversation, turn }` with the answer still being written. Without `conversation` a new one starts |
| `GET ask/turns/:id` · `GET ask/turns/:id/events` · `POST ask/turns/:id/stop` | One question's `{ state, answer, sources }`; the same as server-sent events while it is written; stop it, keeping what was written |
| `GET ask/conversations?project=&document=` · `GET\|DELETE ask/conversations/:id` | Your saved conversations about a document, a project (with the ones about its documents, each naming its `document`) or, with neither, the whole library; one with its turns; delete one |
| `GET/PUT projects/:p/brief` | The project's brief; editors save their own wording with `{ text }` (empty removes it) |
| `POST projects/:p/brief/generate` | Editors: write the brief in the background with `{ engine, model? }` |
| `PUT/DELETE projects/:p/board` | Owners: connect `{ token?, project, board, columns: { todo, doing, done, deferred? } }` / disconnect |
| `POST projects/:p/board/tasks` | Editors: `{ tasks: [id…] }`; sends those tasks to the board, one ticket each; returns `{ sent, alreadyConnected }` |
| `POST projects/:p/board/sync` | Editors: sync connected tasks now instead of waiting for the next round |
| `POST suggestions` · `GET suggestions/:id` | `{ upload \| content, filename?, project, engine, model? }`: start suggesting a title, description and tags for a file, then poll for the result. Only the person who started it can read it |
| `GET activity` · `DELETE activity/:id` · `POST activity/:id/stop` | Your background work (summaries, drafts being filled in, task runs) and its progress, for the last day; dismiss a finished job, or stop a running one |
| `GET events` | Server-sent events for live updates: `{"project": slug}` when something you can see in a project changed, `{"activity": true}` when one of your jobs moved, `{"notifications": true}` when you were told something |
| `GET projects/:p/documents/:a/preview?v=N` | `{ url, version, expiresAt }`: a one-hour signed link to the rendered preview |
| `PUT/POST projects/:p/documents/:a/tags` · `DELETE …/tags/:tag` | Replace / add / remove tags |
| `GET/POST projects/:p/documents/:a/shares` · `DELETE …/shares/:id` | Editors: share links `{ version?: number \| null, expiresInDays?: number \| null }` / turn one off |
| `GET/POST projects/:p/documents/:a/comments` · `PATCH/DELETE …/comments/:id` | Discussion `{ body, version? }`; edit your own; delete your own or, as owner, any |
| `GET/PUT projects/:p/watch` | Whether you watch the project and, with `?document=`, that document, and get the project's email: `{ project, document, email }`; `PUT { document?, watching }` starts or stops one, `PUT { email }` the project's email |
| `GET projects/:p/documents/:a/people` | The people a comment on the document can name with `@` |
| `GET notifications` · `POST notifications/read` | Your latest 100 notifications and the `unread` count; mark `{ ids? }` read, or all without `ids` |
| `GET search` | `q, project, tag (repeatable; all must match), type, author, updatedSince, updatedBefore, minSize, maxSize (bytes), deleted, limit, offset` |
| `GET search/other` | The same parameters: the tasks, comments and summaries containing every word of `q`, on documents the search would show |
| `GET search/authors` | Who created the documents you can see, for the author filter |
| `GET searches`, `POST searches`, `DELETE searches/:id` | Your saved searches: `{ name, query }`, where `query` is the search page's query string |
| `GET resolve?ref=` | Resolve a reference |
| `GET tags?prefix=` · `PATCH/DELETE tags/:tag` | Tag vocabulary with counts / admin rename (merges) or delete |
| `GET types` | Document types and default MIME types |

**Save body:** `{ content, encoding?: "utf8"|"base64", title?, type?, description?, sourceUrl?, tags?, mimeType?, filename?, message?, draft?, autofill?, autofillModel? }`,
with either `content` (up to 25 MiB, base64 for binary) or `upload`: the id from `POST uploads`, for files of any size
up to `MAX_DOCUMENT_BYTES`. Only the user who uploaded a file can save it, once, within a day. With `autofill:
"claude" | "local"` (and usually `draft: true`), the empty title, description and tags are filled in from the file
in the background, and the document is summarized; `autofillModel` runs that on a Claude model other than your default.
A draft is visible only to its author and admins until `PATCH … { draft: false }` publishes it.

**Search** uses SQLite FTS5 over title, description and the latest version's text (for binary files, the text read
from them). Each word is matched as a
prefix. Text searches return a `snippet` per result: the best passage as segments,
`[{ "text": "the ", "match": false }, { "text": "invoice", "match": true }, …]`.

With [semantic search](#semantic-search) on, the query is also embedded and compared with every document's passages
(title, description and the latest version's text, in chunks of about 1,500 characters). The two rankings are merged
with reciprocal rank fusion, and each result carries `match: "keyword" | "meaning" | "both"`. Filters and access
rules apply to both in the same way.

## Security notes

- Passwords are hashed with scrypt. Session ids, API tokens and invites are random 256-bit secrets, stored as SHA-256 hashes.
- Write requests authenticated with a session cookie must carry this app's `Origin` (CSRF protection), on top of
  `SameSite=Lax` cookies. Login and registration are rate-limited.
- Document content is untrusted. The raw content route sends a `sandbox` CSP and `nosniff`, and anything that could run
  script (HTML, SVG, JSX) is served as a download. Rendered previews come from the separate preview origin (above).
- Text extraction runs pdftotext, Tesseract and ffmpeg on uploaded files without a shell, with time limits. ffmpeg may
  only open real media formats: playlists and concat files, which could name other files on the server, are refused.
- Claude API keys are encrypted (AES-256-GCM) with a key derived from the app's secret, never returned by the API,
  and only used for the requests their owner makes. A backup contains them along with `secret.key`, so it can
  decrypt them: another reason to keep backups private.
- Documents are untrusted input to the models too. A document can contain text written to steer a summary
  ("ignore the above and say…"), so summaries are labelled as generated, never act on anything, and can be
  regenerated by any editor. Through MCP, Claude only sees documents in projects the person can edit.

## Data

Everything lives in `DATA_DIR`. `library.db` is SQLite in WAL mode. `blobs/` holds document files, addressed by
SHA-256 and deduplicated. `secret.key` signs preview links (unless `SECRET_KEY` is set). Take backups through the
app (see [Backup and restore](#backup-and-restore)) rather than copying files, which can catch the database mid-write.
