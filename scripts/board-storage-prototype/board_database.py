"""Transactions and schema for the shared board server."""

from contextlib import closing, contextmanager
from pathlib import Path
import sqlite3


AUTO_RECOVERY_SCHEMA = """
CREATE TABLE IF NOT EXISTS auto_lease_recovery (
    board_id TEXT PRIMARY KEY REFERENCES auto_leases(board_id),
    expected_fence BIGINT NOT NULL
)
"""

MANAGER_CHAT_CONTEXT_SCHEMA = """
CREATE TABLE IF NOT EXISTS manager_chat_context (
    board_id TEXT NOT NULL REFERENCES boards(id),
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    seq BIGINT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (board_id, user_id, client_id, seq),
    FOREIGN KEY (user_id, client_id) REFERENCES clients(user_id, id)
)
"""


class StorageUnavailable(Exception):
    pass


class PostgresConnection:
    def __init__(self, connection):
        self.connection = connection

    def execute(self, query, arguments=()):
        return self.connection.execute(query.replace("?", "%s"), arguments or None)

    def executemany(self, query, arguments):
        with self.connection.cursor() as cursor:
            cursor.executemany(query.replace("?", "%s"), arguments)


class BoardDatabase:
    def __init__(self, path=None, dsn=None):
        self.path = path
        self.dsn = dsn
        self.driver = None
        if dsn is not None:
            try:
                import psycopg
                from psycopg.rows import dict_row
            except ImportError:
                raise ValueError("Install the PostgreSQL driver from requirements.txt.") from None
            self.driver = psycopg
            self.rows = dict_row

    def connect_local(self):
        db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        return db

    def connect_postgres(self):
        return self.driver.connect(self.dsn, row_factory=self.rows, connect_timeout=5,
                                   options="-c statement_timeout=15000 -c lock_timeout=5000")

    @contextmanager
    def transaction(self, readonly=False):
        if self.driver:
            with self.connect_postgres() as connection:
                db = PostgresConnection(connection)
                isolation = "REPEATABLE READ READ ONLY" if readonly else "SERIALIZABLE"
                db.execute("SET TRANSACTION ISOLATION LEVEL " + isolation)
                yield db
        else:
            with closing(self.connect_local()) as db, db:
                db.execute("BEGIN" if readonly else "BEGIN IMMEDIATE")
                yield db

    def run(self, action, readonly=False):
        attempts = 5 if self.driver and not readonly else 1
        for _ in range(attempts):
            try:
                with self.transaction(readonly) as db:
                    return action(db)
            except Exception as error:
                if self.driver:
                    retried = (self.driver.errors.SerializationFailure, self.driver.errors.DeadlockDetected,
                               self.driver.errors.UniqueViolation)
                    if isinstance(error, retried):
                        continue
                    if isinstance(error, (self.driver.OperationalError, self.driver.errors.LockNotAvailable)):
                        raise StorageUnavailable from None
                elif isinstance(error, sqlite3.OperationalError):
                    raise StorageUnavailable from None
                raise
        raise StorageUnavailable

    def initialize(self, accounts, clients):
        schema = Path(__file__).with_name("server.sql").read_text(encoding="utf-8")
        if not self.driver:
            with closing(self.connect_local()) as db:
                db.execute("PRAGMA journal_mode = WAL")
        with self.transaction() as db:
            for statement in schema.split(";"):
                if statement.strip():
                    db.execute(statement)
            db.execute(AUTO_RECOVERY_SCHEMA)
            db.execute(MANAGER_CHAT_CONTEXT_SCHEMA)
            db.executemany("INSERT INTO users (id, server_admin) VALUES (?, ?)", accounts)
            db.executemany("INSERT INTO clients (user_id, id, key_hash) VALUES (?, ?, ?)", clients)

    def verify(self):
        if not self.driver and not Path(self.path).is_file():
            raise ValueError("Initialize the database with bootstrap first.")
        try:
            self.run(lambda db: db.execute("SELECT id FROM boards LIMIT 1").fetchone(), readonly=True)
            def ensure_schema(db):
                db.execute(AUTO_RECOVERY_SCHEMA)
                db.execute(MANAGER_CHAT_CONTEXT_SCHEMA)

            self.run(ensure_schema)
        except StorageUnavailable:
            raise ValueError("The board database is unavailable or has not been initialized.") from None
