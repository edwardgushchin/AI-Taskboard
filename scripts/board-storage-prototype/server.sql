PRAGMA foreign_keys = ON;

CREATE TABLE users (
    id TEXT PRIMARY KEY,
    server_admin INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE clients (
    user_id TEXT NOT NULL REFERENCES users(id),
    id TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    PRIMARY KEY (user_id, id)
) WITHOUT ROWID;

CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    manager_public_read INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE manager_turn_keys (
    key_hash TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id),
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    expires_at REAL NOT NULL,
    FOREIGN KEY (user_id, client_id) REFERENCES clients(user_id, id)
) WITHOUT ROWID;

CREATE TABLE members (
    board_id TEXT NOT NULL REFERENCES boards(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('admin', 'manage', 'execute')),
    PRIMARY KEY (board_id, user_id)
) WITHOUT ROWID;
CREATE INDEX members_for_user ON members(user_id, board_id);

CREATE TABLE tasks (
    board_id TEXT NOT NULL REFERENCES boards(id),
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL DEFAULT 'ready',
    assignee TEXT REFERENCES users(id),
    run_user TEXT,
    run_client TEXT,
    run_id TEXT,
    lease_until REAL,
    fence INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (board_id, id),
    FOREIGN KEY (run_user, run_client) REFERENCES clients(user_id, id)
) WITHOUT ROWID;

CREATE TABLE events (
    board_id TEXT NOT NULL REFERENCES boards(id),
    stream TEXT NOT NULL,
    owner_user TEXT NOT NULL DEFAULT '',
    owner_client TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL,
    author TEXT REFERENCES users(id),
    body TEXT NOT NULL,
    source_key TEXT,
    PRIMARY KEY (board_id, stream, owner_user, owner_client, seq),
    UNIQUE (board_id, source_key)
) WITHOUT ROWID;

CREATE TABLE auto_leases (
    board_id TEXT PRIMARY KEY REFERENCES boards(id),
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    fence INTEGER NOT NULL,
    lease_until REAL NOT NULL,
    FOREIGN KEY (user_id, client_id) REFERENCES clients(user_id, id)
) WITHOUT ROWID;

CREATE TABLE queue (
    board_id TEXT NOT NULL REFERENCES boards(id),
    item TEXT NOT NULL,
    fence INTEGER NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (board_id, item)
) WITHOUT ROWID;
