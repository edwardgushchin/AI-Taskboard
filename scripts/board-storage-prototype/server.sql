CREATE TABLE users (
    id TEXT PRIMARY KEY,
    server_admin INTEGER NOT NULL DEFAULT 0,
    can_create_board INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE clients (
    user_id TEXT NOT NULL REFERENCES users(id),
    id TEXT NOT NULL,
    key_hash TEXT UNIQUE,
    PRIMARY KEY (user_id, id)
);

CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    manager_public_read INTEGER NOT NULL DEFAULT 0,
    settings TEXT NOT NULL DEFAULT '{}',
    tags TEXT NOT NULL DEFAULT '[]',
    settings_revision BIGINT NOT NULL DEFAULT 0,
    import_digest TEXT,
    goal TEXT
);

CREATE TABLE manager_turn_keys (
    key_hash TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id),
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    expires_at DOUBLE PRECISION NOT NULL,
    scope TEXT NOT NULL DEFAULT 'public',
    FOREIGN KEY (user_id, client_id) REFERENCES clients(user_id, id)
);

CREATE TABLE members (
    board_id TEXT NOT NULL REFERENCES boards(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('admin', 'manage', 'execute')),
    permissions TEXT,
    PRIMARY KEY (board_id, user_id)
);
CREATE INDEX members_for_user ON members(user_id, board_id);

CREATE TABLE tasks (
    board_id TEXT NOT NULL REFERENCES boards(id),
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    revision BIGINT NOT NULL DEFAULT 1,
    state TEXT NOT NULL DEFAULT 'ready',
    assignee TEXT REFERENCES users(id),
    run_user TEXT,
    run_client TEXT,
    run_id TEXT,
    lease_until DOUBLE PRECISION,
    fence BIGINT NOT NULL DEFAULT 0,
    payload TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (board_id, id),
    FOREIGN KEY (run_user, run_client) REFERENCES clients(user_id, id)
);

CREATE TABLE events (
    board_id TEXT NOT NULL REFERENCES boards(id),
    stream TEXT NOT NULL,
    owner_user TEXT NOT NULL DEFAULT '',
    owner_client TEXT NOT NULL DEFAULT '',
    seq BIGINT NOT NULL,
    author TEXT REFERENCES users(id),
    body TEXT NOT NULL,
    source_key TEXT,
    sender_kind TEXT NOT NULL DEFAULT 'user',
    PRIMARY KEY (board_id, stream, owner_user, owner_client, seq),
    UNIQUE (board_id, source_key)
);

CREATE TABLE auto_leases (
    board_id TEXT PRIMARY KEY REFERENCES boards(id),
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    fence BIGINT NOT NULL,
    lease_until DOUBLE PRECISION NOT NULL,
    FOREIGN KEY (user_id, client_id) REFERENCES clients(user_id, id)
);

CREATE TABLE queue (
    board_id TEXT NOT NULL REFERENCES boards(id),
    item TEXT NOT NULL,
    fence BIGINT NOT NULL,
    state TEXT NOT NULL,
    task_id TEXT,
    task_revision BIGINT,
    run_id TEXT,
    PRIMARY KEY (board_id, item),
    FOREIGN KEY (board_id, task_id) REFERENCES tasks(board_id, id)
);

CREATE TABLE private_import_consents (
    key_hash TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id),
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    expires_at DOUBLE PRECISION NOT NULL,
    FOREIGN KEY (user_id, client_id) REFERENCES clients(user_id, id)
);

CREATE TABLE board_changes (
    board_id TEXT NOT NULL REFERENCES boards(id),
    seq BIGINT NOT NULL,
    kind TEXT NOT NULL,
    task_id TEXT,
    actor TEXT NOT NULL REFERENCES users(id),
    at DOUBLE PRECISION NOT NULL,
    revision BIGINT,
    PRIMARY KEY (board_id, seq),
    FOREIGN KEY (board_id, task_id) REFERENCES tasks(board_id, id)
);
CREATE INDEX board_changes_for_task ON board_changes(board_id, task_id, seq);

CREATE TABLE objects (
    board_id TEXT NOT NULL REFERENCES boards(id),
    sha256 TEXT NOT NULL,
    content BYTEA NOT NULL,
    published INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (board_id, sha256)
);
