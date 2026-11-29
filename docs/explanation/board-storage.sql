-- Proposed local board.sqlite, schema version 1.
-- Set journal_mode, synchronous and busy_timeout on connection setup.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE card (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    status TEXT NOT NULL,
    archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
    updated_ms INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX card_list ON card (archived, status, updated_ms DESC, id DESC);
CREATE INDEX card_recent ON card (archived, updated_ms DESC, id DESC);

CREATE TABLE board_setting (
    key TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version > 0),
    payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;

CREATE TABLE card_event (
    card_id TEXT NOT NULL REFERENCES card (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq > 0),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (card_id, seq)
) WITHOUT ROWID, STRICT;

CREATE TABLE manager_run (
    id TEXT PRIMARY KEY,
    started_ms INTEGER NOT NULL,
    lane TEXT NOT NULL,
    goal_id TEXT,
    needs_recovery INTEGER NOT NULL CHECK (needs_recovery IN (0, 1)),
    version INTEGER NOT NULL CHECK (version > 0),
    payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX manager_recent ON manager_run (started_ms DESC, id DESC);
CREATE INDEX manager_lane_recent ON manager_run (lane, started_ms DESC, id DESC);
CREATE INDEX manager_goal_recent ON manager_run (goal_id, started_ms DESC, id DESC)
    WHERE goal_id IS NOT NULL;
CREATE INDEX manager_recovery ON manager_run (started_ms, id) WHERE needs_recovery = 1;

CREATE TABLE manager_item (
    run_id TEXT NOT NULL REFERENCES manager_run (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq > 0),
    source_message_id TEXT,
    viewed_path TEXT,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (run_id, seq)
) WITHOUT ROWID, STRICT;
CREATE INDEX manager_message_lookup ON manager_item (source_message_id)
    WHERE source_message_id IS NOT NULL;
CREATE INDEX manager_viewed_path ON manager_item (viewed_path)
    WHERE viewed_path IS NOT NULL;

CREATE TABLE manager_read_position (
    view TEXT PRIMARY KEY,
    started_ms INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL
) STRICT;
CREATE TABLE manager_unread (
    message_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    FOREIGN KEY (run_id, seq) REFERENCES manager_item (run_id, seq) ON DELETE CASCADE
) STRICT;
CREATE INDEX manager_unread_item ON manager_unread (run_id, seq);

CREATE TABLE reviewer_attempt (
    card_id TEXT NOT NULL REFERENCES card (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal > 0),
    version INTEGER NOT NULL CHECK (version > 0),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (card_id, id),
    UNIQUE (card_id, ordinal)
) WITHOUT ROWID, STRICT;

CREATE TABLE reviewer_item (
    card_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    viewed_path TEXT,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (card_id, attempt_id, seq),
    FOREIGN KEY (card_id, attempt_id) REFERENCES reviewer_attempt (card_id, id) ON DELETE CASCADE
) WITHOUT ROWID, STRICT;
CREATE INDEX reviewer_viewed_path ON reviewer_item (card_id, viewed_path)
    WHERE viewed_path IS NOT NULL;

CREATE TABLE stage_session (
    card_id TEXT NOT NULL REFERENCES card (id) ON DELETE CASCADE,
    phase TEXT NOT NULL CHECK (phase IN ('work', 'review')),
    id TEXT NOT NULL,
    PRIMARY KEY (card_id, phase, id)
) WITHOUT ROWID, STRICT;
CREATE TABLE stage_item (
    card_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    at TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (card_id, phase, session_id, thread_id, item_id),
    FOREIGN KEY (card_id, phase, session_id) REFERENCES stage_session (card_id, phase, id) ON DELETE CASCADE
) WITHOUT ROWID, STRICT;
CREATE INDEX stage_recent ON stage_item (card_id, phase, at DESC, session_id, thread_id, item_id);

CREATE TABLE manager_usage_report (
    id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    reported_ms INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX manager_usage_age ON manager_usage_report (reported_ms, id);
CREATE TABLE manager_usage_total (
    period TEXT NOT NULL,
    model TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (period, model)
) WITHOUT ROWID, STRICT;
CREATE TABLE manager_usage_rollup_receipt (
    id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    period TEXT NOT NULL,
    contribution TEXT NOT NULL CHECK (json_valid(contribution))
) STRICT;

CREATE TABLE pending_operation (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES card (id) ON DELETE RESTRICT,
    subject TEXT NOT NULL,
    kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    expected_revision INTEGER,
    state TEXT NOT NULL CHECK (state IN ('prepared', 'applying', 'verify', 'done', 'canceled')),
    created_ms INTEGER NOT NULL,
    touched_ms INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (kind, subject, idempotency_key)
) STRICT;
CREATE UNIQUE INDEX pending_one_task ON pending_operation (task_id)
    WHERE task_id IS NOT NULL AND state IN ('prepared', 'applying', 'verify');
CREATE INDEX pending_recovery ON pending_operation (touched_ms, id)
    WHERE state IN ('prepared', 'applying', 'verify');

CREATE TABLE manager_job (
    id TEXT PRIMARY KEY,
    lane TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    run_after_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'needs_recovery', 'done', 'canceled')),
    payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX manager_ready ON manager_job (lane, run_after_ms, created_ms, id)
    WHERE state = 'queued';

CREATE TABLE migration_source (
    kind TEXT NOT NULL,
    source_key TEXT NOT NULL,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    imported_ms INTEGER NOT NULL,
    PRIMARY KEY (kind, source_key)
) WITHOUT ROWID, STRICT;

PRAGMA user_version = 1;
COMMIT;
