/**
 * Ordered migrations. Each entry runs once; PRAGMA user_version records how many
 * have been applied. Never edit a migration that has shipped — append a new one.
 */
export const migrations: string[] = [
  /* 1: initial schema */ `
  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    disabled      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE sessions (
    id_hash    TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE api_tokens (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    prefix       TEXT NOT NULL,
    read_only    INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    created_at   TEXT NOT NULL,
    revoked_at   TEXT
  );
  CREATE INDEX api_tokens_user ON api_tokens(user_id);

  CREATE TABLE invites (
    id         TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    email      TEXT COLLATE NOCASE,
    role       TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_by TEXT NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL,
    used_at    TEXT,
    used_by    TEXT REFERENCES users(id),
    created_at TEXT NOT NULL
  );

  CREATE TABLE projects (
    id          TEXT PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    visibility  TEXT NOT NULL CHECK (visibility IN ('private', 'workspace')),
    created_by  TEXT NOT NULL REFERENCES users(id),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    archived_at TEXT
  );

  CREATE TABLE project_members (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
    added_at   TEXT NOT NULL,
    PRIMARY KEY (project_id, user_id)
  );
  CREATE INDEX project_members_user ON project_members(user_id);

  CREATE TABLE artifacts (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    slug           TEXT NOT NULL,
    title          TEXT NOT NULL,
    type           TEXT NOT NULL,
    description    TEXT NOT NULL DEFAULT '',
    source_url     TEXT,
    latest_version INTEGER NOT NULL,
    created_by     TEXT NOT NULL REFERENCES users(id),
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    deleted_at     TEXT,
    UNIQUE (project_id, slug)
  );
  CREATE INDEX artifacts_project ON artifacts(project_id, updated_at);

  CREATE TABLE artifact_versions (
    id          TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version     INTEGER NOT NULL,
    blob_hash   TEXT NOT NULL,
    size        INTEGER NOT NULL,
    mime_type   TEXT NOT NULL,
    filename    TEXT,
    message     TEXT NOT NULL DEFAULT '',
    created_by  TEXT NOT NULL REFERENCES users(id),
    created_at  TEXT NOT NULL,
    UNIQUE (artifact_id, version)
  );

  CREATE TABLE tags (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE artifact_tags (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    tag_id      TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (artifact_id, tag_id)
  );
  CREATE INDEX artifact_tags_tag ON artifact_tags(tag_id);

  CREATE TABLE audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
    action      TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id   TEXT,
    details     TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL
  );
  CREATE INDEX audit_log_created ON audit_log(created_at);

  -- Full-text index over the latest version of each artifact.
  CREATE VIRTUAL TABLE artifacts_fts USING fts5(
    artifact_id UNINDEXED,
    title,
    description,
    content,
    tokenize = 'porter unicode61'
  );
  `,

  // 2: OAuth 2.1 for remote MCP clients such as the claude.ai connector.
  `
  -- Clients register themselves (RFC 7591). Public clients have no secret and rely on PKCE.
  CREATE TABLE oauth_clients (
    id            TEXT PRIMARY KEY,
    secret_hash   TEXT,
    name          TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,          -- JSON array
    auth_method   TEXT NOT NULL CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
    created_at    TEXT NOT NULL
  );

  -- A user's consent for one client; revoking it ends every token issued under it.
  CREATE TABLE oauth_grants (
    id           TEXT PRIMARY KEY,
    client_id    TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    read_only    INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );
  CREATE INDEX oauth_grants_user ON oauth_grants(user_id);

  -- Authorization codes: single use, minutes long, bound to the PKCE challenge and redirect URI.
  CREATE TABLE oauth_codes (
    code_hash      TEXT PRIMARY KEY,
    grant_id       TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    redirect_uri   TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    used_at        TEXT
  );

  -- Access tokens (an hour) and rotating refresh tokens, stored as SHA-256 hashes.
  CREATE TABLE oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id   TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    expires_at TEXT NOT NULL,
    used_at    TEXT                       -- set when a refresh token is rotated
  );
  CREATE INDEX oauth_tokens_grant ON oauth_tokens(grant_id);
  `,

  // 3: Share links for people without an account, and comments on artifacts.
  `
  -- The token is kept in plain text so editors can copy a link again later. That is safe
  -- to store: it only grants read access to content that lives in this same database.
  CREATE TABLE share_links (
    id             TEXT PRIMARY KEY,
    artifact_id    TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    token          TEXT NOT NULL UNIQUE,
    version        INTEGER,               -- NULL follows the latest version
    created_by     TEXT NOT NULL REFERENCES users(id),
    created_at     TEXT NOT NULL,
    expires_at     TEXT,
    revoked_at     TEXT,
    view_count     INTEGER NOT NULL DEFAULT 0,
    last_viewed_at TEXT
  );
  CREATE INDEX share_links_artifact ON share_links(artifact_id);

  CREATE TABLE comments (
    id          TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version     INTEGER,                  -- the version on screen when it was written
    user_id     TEXT NOT NULL REFERENCES users(id),
    body        TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    edited_at   TEXT
  );
  CREATE INDEX comments_artifact ON comments(artifact_id, created_at);
  `,

  // 4: Semantic search. Chunks of each artifact's text with their embeddings.
  `
  CREATE TABLE artifact_chunks (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    chunk       INTEGER NOT NULL,
    text        TEXT NOT NULL,
    embedding   BLOB NOT NULL,            -- float32, unit length
    PRIMARY KEY (artifact_id, chunk)
  );

  -- Which model embedded each artifact, from which state of it. An artifact whose
  -- updated_at or model no longer matches is re-embedded by the background indexer.
  CREATE TABLE embedding_state (
    artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
    model       TEXT NOT NULL,
    source      TEXT NOT NULL,            -- artifacts.updated_at when embedded
    embedded_at TEXT NOT NULL
  );
  `,

  // 5: Single sign-on. Which identity-provider account (issuer + subject) signs in as which user.
  // Users created through SSO have an empty password_hash, which no password matches.
  `
  CREATE TABLE user_identities (
    issuer        TEXT NOT NULL,
    subject       TEXT NOT NULL,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email         TEXT,                   -- as the provider reported it, for display
    created_at    TEXT NOT NULL,
    last_login_at TEXT,
    PRIMARY KEY (issuer, subject),
    UNIQUE (user_id, issuer)
  );
  `,

  // 6: The library holds any kind of document, not only Claude artifacts: "artifact" becomes
  // "document" in every table, column and index. Renaming a table rewrites the foreign keys
  // that point at it. An FTS5 column can't be renamed, so that index is rebuilt from its rows.
  `
  ALTER TABLE artifacts RENAME TO documents;
  ALTER TABLE artifact_versions RENAME TO document_versions;
  ALTER TABLE artifact_tags RENAME TO document_tags;
  ALTER TABLE artifact_chunks RENAME TO document_chunks;

  ALTER TABLE document_versions RENAME COLUMN artifact_id TO document_id;
  ALTER TABLE document_tags RENAME COLUMN artifact_id TO document_id;
  ALTER TABLE document_chunks RENAME COLUMN artifact_id TO document_id;
  ALTER TABLE embedding_state RENAME COLUMN artifact_id TO document_id;
  ALTER TABLE share_links RENAME COLUMN artifact_id TO document_id;
  ALTER TABLE comments RENAME COLUMN artifact_id TO document_id;

  DROP INDEX artifacts_project;
  CREATE INDEX documents_project ON documents(project_id, updated_at);
  DROP INDEX artifact_tags_tag;
  CREATE INDEX document_tags_tag ON document_tags(tag_id);
  DROP INDEX share_links_artifact;
  CREATE INDEX share_links_document ON share_links(document_id);
  DROP INDEX comments_artifact;
  CREATE INDEX comments_document ON comments(document_id, created_at);

  CREATE VIRTUAL TABLE documents_fts USING fts5(
    document_id UNINDEXED,
    title,
    description,
    content,
    tokenize = 'porter unicode61'
  );
  INSERT INTO documents_fts (document_id, title, description, content)
    SELECT artifact_id, title, description, content FROM artifacts_fts;
  DROP TABLE artifacts_fts;

  UPDATE audit_log SET target_type = 'document' WHERE target_type = 'artifact';
  UPDATE audit_log SET action = replace(action, 'artifact.', 'document.') WHERE action LIKE 'artifact.%';
  UPDATE audit_log SET details = replace(details, '"artifact', '"document') WHERE details LIKE '%"artifact%';
  `,

  // 7: Text pulled out of PDFs, Office files, images (OCR) and recordings (transcripts), for
  // search; and files uploaded ahead of the save that turns them into a version.
  `
  -- Keyed by content, like blobs: the same file is only ever read once, whichever versions hold it.
  CREATE TABLE extracted_text (
    blob_hash    TEXT PRIMARY KEY,
    method       TEXT NOT NULL,           -- pdf | ocr | office | transcript
    status       TEXT NOT NULL CHECK (status IN ('done', 'failed')),
    text         TEXT NOT NULL DEFAULT '',
    error        TEXT,
    extracted_at TEXT NOT NULL
  );

  -- An upload belongs to the user who sent it and is consumed by their save; unclaimed ones
  -- expire, and their blobs are then removed by storage cleanup.
  CREATE TABLE uploads (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blob_hash  TEXT NOT NULL,
    size       INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  `,

  // 8: Summaries and descriptions written by a language model, for reading and for search;
  // each user's own Claude API key, which runs the summaries and autofill they ask for; and
  // drafts, saved straight away while a model fills in their details.
  `
  ALTER TABLE documents ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;

  -- Keyed by content like extracted_text: a file is summarized once, whichever versions hold it.
  CREATE TABLE summaries (
    blob_hash   TEXT PRIMARY KEY,
    status      TEXT NOT NULL CHECK (status IN ('done', 'failed')),
    summary     TEXT NOT NULL DEFAULT '',  -- what it says: documents, transcripts
    description TEXT NOT NULL DEFAULT '',  -- what it shows: images, video frames
    model       TEXT NOT NULL,           -- who wrote it: a model name, or Claude through MCP
    error       TEXT,
    created_at  TEXT NOT NULL
  );

  -- A table of its own, so the key never travels with the user rows read on every request.
  CREATE TABLE claude_keys (
    user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    sealed_key TEXT NOT NULL,  -- AES-256-GCM under a key derived from SECRET_KEY
    key_hint   TEXT NOT NULL,  -- the last characters, so people can tell their keys apart
    model      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,

  // 9: Tasks: what a document asks people to do, found by a model or added by hand.
  `
  CREATE TABLE tasks (
    id           TEXT PRIMARY KEY,
    document_id  TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    version      INTEGER NOT NULL,        -- the version it was taken from
    position     INTEGER NOT NULL,        -- order within the document
    title        TEXT NOT NULL,
    notes        TEXT NOT NULL DEFAULT '',
    assignee     TEXT NOT NULL DEFAULT '', -- a name as written: documents name people without accounts
    due_date     TEXT,                    -- YYYY-MM-DD
    status       TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done')),
    model        TEXT,                    -- who wrote it, NULL when a person did
    created_by   TEXT NOT NULL REFERENCES users(id),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX tasks_document ON tasks(document_id, position);
  `,

  // 10: Every summary written of a file, so people can go back to the best one. The summaries
  // table still holds the one in use, copied from here.
  `
  CREATE TABLE summary_versions (
    id          INTEGER PRIMARY KEY,
    blob_hash   TEXT NOT NULL,
    summary     TEXT NOT NULL,
    description TEXT NOT NULL,
    model       TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX summary_versions_blob ON summary_versions(blob_hash, id);
  ALTER TABLE summaries ADD COLUMN version_id INTEGER; -- the version in use; NULL when there is no text

  INSERT INTO summary_versions (blob_hash, summary, description, model, created_at)
    SELECT blob_hash, summary, description, model, created_at FROM summaries
    WHERE status = 'done' AND (summary <> '' OR description <> '');
  UPDATE summaries SET version_id = (SELECT v.id FROM summary_versions v WHERE v.blob_hash = summaries.blob_hash);
  `,

  // 11: The Claude models a person wants offered for a single run, beside their default: a JSON list of ids.
  `
  ALTER TABLE claude_keys ADD COLUMN menu_models TEXT NOT NULL DEFAULT '[]';
  `,

  // 12: People's background jobs (drafts being filled in, summaries, task runs), so their
  // notifications outlive a restart. Only the newest few per person are kept.
  `
  CREATE TABLE activity (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,           -- draft | summary | tasks
    title       TEXT NOT NULL,           -- the document's, when the job started or finished
    project     TEXT NOT NULL,           -- slugs, which never change
    slug        TEXT NOT NULL,
    state       TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'stopped')),
    message     TEXT NOT NULL,           -- what it is doing now, or how it ended
    started_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX activity_user ON activity(user_id, started_at);
  `,

  // 13: A project's tasks mirrored as tickets on a task board (BOARD_URL). The link holds the
  // board account's token, sealed, and which column each status lives in. A task remembers its
  // ticket and the values both sides last agreed on, so a sync can tell which side changed.
  `
  CREATE TABLE board_links (
    project_id    TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    sealed_token  TEXT NOT NULL,
    board_project TEXT NOT NULL,           -- the board project's key, such as PDS
    board         TEXT NOT NULL,           -- the board's name within it
    columns       TEXT NOT NULL,           -- JSON: the column for todo, doing and done
    connected_by  TEXT NOT NULL REFERENCES users(id),
    created_at    TEXT NOT NULL,
    synced_at     TEXT,
    last_error    TEXT
  );
  ALTER TABLE tasks ADD COLUMN ticket TEXT;        -- the ticket's key, such as PDS-12
  ALTER TABLE tasks ADD COLUMN ticket_url TEXT;
  ALTER TABLE tasks ADD COLUMN ticket_synced TEXT; -- JSON: the fields as both sides last agreed
  `,

  // 14: People's own API keys for hosted model providers other than Claude (OpenAI, DeepSeek,
  // Qwen…), sealed: one key and one model per provider.
  `
  CREATE TABLE provider_keys (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider   TEXT NOT NULL,            -- an id from lib/llm-providers.ts
    sealed_key TEXT NOT NULL,
    key_hint   TEXT NOT NULL,            -- its last characters, for the settings page
    model      TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, provider)
  );
  `,

  // 15: Tasks can be deferred, with the reason they aren't being worked on. SQLite can't change
  // a CHECK in place, so the table is made again and its rows copied. No table points at tasks.
  `
  CREATE TABLE tasks_next (
    id              TEXT PRIMARY KEY,
    document_id     TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,        -- the version it was taken from
    position        INTEGER NOT NULL,        -- order within the document
    title           TEXT NOT NULL,
    notes           TEXT NOT NULL DEFAULT '',
    assignee        TEXT NOT NULL DEFAULT '', -- a name as written: documents name people without accounts
    due_date        TEXT,                    -- YYYY-MM-DD
    status          TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done', 'deferred')),
    model           TEXT,                    -- who wrote it, NULL when a person did
    created_by      TEXT NOT NULL REFERENCES users(id),
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    completed_at    TEXT,
    ticket          TEXT,                    -- the ticket's key, such as PDS-12
    ticket_url      TEXT,
    ticket_synced   TEXT,                    -- JSON: the fields as both sides last agreed
    deferred_reason TEXT NOT NULL DEFAULT '' -- why a deferred task isn't being worked on
  );
  INSERT INTO tasks_next (id, document_id, version, position, title, notes, assignee, due_date, status, model, created_by, created_at, updated_at, completed_at, ticket, ticket_url, ticket_synced)
    SELECT id, document_id, version, position, title, notes, assignee, due_date, status, model, created_by, created_at, updated_at, completed_at, ticket, ticket_url, ticket_synced FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_next RENAME TO tasks;
  CREATE INDEX tasks_document ON tasks(document_id, position);
  `,

  // 16: A project's brief: what it is, who is in it and what its documents are, written by a
  // model from the documents' summaries or by an editor. Background for work on single files.
  `
  CREATE TABLE project_briefs (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    text       TEXT NOT NULL,
    model      TEXT,                    -- who wrote it, NULL when a person did or edited it
    updated_by TEXT NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL
  );
  `,

  // 17: A summary an editor wrote or corrected by hand: "model" then holds the person's name.
  `
  ALTER TABLE summary_versions ADD COLUMN by_hand INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE summaries ADD COLUMN by_hand INTEGER NOT NULL DEFAULT 0;
  `,

  // 18: Questions asked of the documents, kept for the person who asked. Each turn is one
  // question and its answer; sources are the documents it was written from, as JSON.
  `
  CREATE TABLE conversations (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id  TEXT REFERENCES projects(id) ON DELETE CASCADE,   -- NULL: everything the person can see
    document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,  -- set when it is about one document
    title       TEXT NOT NULL,           -- its first question
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX conversations_user ON conversations(user_id, updated_at);
  CREATE TABLE conversation_turns (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    question        TEXT NOT NULL,
    answer          TEXT NOT NULL DEFAULT '',
    sources         TEXT NOT NULL DEFAULT '[]',
    model           TEXT NOT NULL DEFAULT '',
    state           TEXT NOT NULL CHECK (state IN ('running', 'done', 'stopped', 'failed')),
    error           TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL
  );
  CREATE INDEX conversation_turns_conversation ON conversation_turns(conversation_id, created_at);
  `,

  // 19: Where a task sits in its status's column on the board, counted from the top. NULL until
  // someone places it: such tasks follow the placed ones, in the list's order.
  `
  ALTER TABLE tasks ADD COLUMN board_rank INTEGER;
  `,

  // 20: What the person who asked for a summary wanted from it ("focus on costs"), kept with
  // the summary so its readers know what it was written to.
  `
  ALTER TABLE summary_versions ADD COLUMN note TEXT NOT NULL DEFAULT '';
  `,

  // 21: Watching and mentions. A watch is a person following a project or one document; a
  // notification points at what someone did to a document, and its words are read when listed.
  `
  CREATE TABLE project_watches (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, project_id)
  );
  CREATE TABLE document_watches (
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL,
    PRIMARY KEY (user_id, document_id)
  );
  CREATE INDEX document_watches_document ON document_watches(document_id);
  CREATE TABLE notifications (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('document', 'version', 'comment', 'mention')),
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    version     INTEGER NOT NULL,
    comment_id  TEXT REFERENCES comments(id) ON DELETE CASCADE,
    actor_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TEXT NOT NULL,
    read_at     TEXT
  );
  CREATE INDEX notifications_user ON notifications(user_id, created_at);
  CREATE INDEX notifications_comment ON notifications(comment_id);
  `,

  // 22: Email. A password reset is a one-hour, single-use link mailed to the account's
  // address. Other mail is asked for project by project: a row in project_emails is a person
  // who wants a project's news and task reminders by email. A task remembers which due date
  // it was last reminded for, so each date is reminded of once.
  `
  CREATE TABLE password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE project_emails (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, project_id)
  );
  ALTER TABLE tasks ADD COLUMN reminded_for TEXT;
  `,

  // 23: Searches a person keeps to run again: a name and the search page's query string.
  `
  CREATE TABLE saved_searches (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    query      TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX saved_searches_user ON saved_searches(user_id);
  `,
];
