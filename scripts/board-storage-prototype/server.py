"""Loopback HTTP reference implementation for the board storage design."""

from contextlib import closing, contextmanager
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit
import json
import re
import secrets
import sqlite3
import time


IDENTIFIER = re.compile(r"[a-zA-Z0-9_-]{1,64}")
MANAGERS = ("admin", "manage")
ROLES = (*MANAGERS, "execute")
LEASE_SECONDS = 10
MANAGER_TURN_SECONDS = 60


class Rejected(Exception):
    def __init__(self, status, reason):
        self.status = status
        self.reason = reason


def require(condition, status, reason):
    if not condition:
        raise Rejected(status, reason)


def string(data, key, limit=4000):
    value = data.get(key)
    require(isinstance(value, str) and 0 < len(value) <= limit, 400, key)
    return value


def identifier(data, key):
    value = string(data, key, 64)
    require(IDENTIFIER.fullmatch(value), 400, key)
    return value


def number(data, key, minimum=0):
    value = data.get(key)
    require(type(value) is int and minimum <= value < 2**63, 400, key)
    return value


def flag(data, key):
    value = data.get(key)
    require(type(value) is bool, 400, key)
    return value


def digest(token):
    return sha256(token.encode("utf-8")).hexdigest()


def connect(path):
    db = sqlite3.connect(path, timeout=5, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def initialize(path, accounts, clients):
    with closing(connect(path)) as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript(Path(__file__).with_name("server.sql").read_text(encoding="utf-8"))
        db.executemany("INSERT INTO users VALUES (?, ?)", accounts)
        db.executemany(
            "INSERT INTO clients VALUES (?, ?, ?)",
            [(user, client, digest(token)) for user, client, token in clients],
        )


def board_access(db, board, user):
    member = db.execute(
        "SELECT role FROM members WHERE board_id = ? AND user_id = ?", (board, user)
    ).fetchone()
    require(member, 404, "board")
    return member["role"]


def issue_manager_turn_key(path, board, user, client, now):
    """Stand-in for the trusted host broker. This is not an HTTP operation."""
    token = secrets.token_urlsafe(32)
    with closing(connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        board_access(db, board, user)
        db.execute(
            "INSERT INTO manager_turn_keys VALUES (?, ?, ?, ?, ?)",
            (digest(token), board, user, client, now + MANAGER_TURN_SECONDS),
        )
    return token


def authorized_actor(db, token, route, now):
    key_hash = digest(token)
    direct = db.execute("SELECT user_id, id FROM clients WHERE key_hash = ?", (key_hash,)).fetchone()
    if direct:
        return tuple(direct)

    turn = db.execute("SELECT * FROM manager_turn_keys WHERE key_hash = ?", (key_hash,)).fetchone()
    require(turn and turn["expires_at"] > now, 401, "credentials")
    board = turn["board_id"]
    allowed_routes = (["boards", board, "public", "read"], ["boards", board, "public", "poll"])
    require(route in allowed_routes, 403, "manager scope")
    board_access(db, board, turn["user_id"])
    policy = db.execute("SELECT manager_public_read FROM boards WHERE id = ?", (board,)).fetchone()
    require(policy["manager_public_read"], 403, "manager's public access")
    return turn["user_id"], turn["client_id"]


def task_operation(db, board, actor, role, action, data, now):
    user, client = actor
    task_id = identifier(data, "id")
    identity = (board, task_id)
    task = db.execute("SELECT * FROM tasks WHERE board_id = ? AND id = ?", identity).fetchone()
    if action == "new":
        require(role in MANAGERS, 403, "role")
        require(task is None, 409, "task exists")
        title = string(data, "title")
        db.execute("INSERT INTO tasks (board_id, id, title) VALUES (?, ?, ?)", (*identity, title))
        return {"revision": 1}
    require(task, 404, "task")
    if action in ("edit", "assign", "cancel"):
        require(role in MANAGERS, 403, "role")
        revision = number(data, "revision", 1)
        require(task["revision"] == revision, 409, "revision")
        if action == "edit":
            db.execute(
                "UPDATE tasks SET title = ?, revision = revision + 1 WHERE board_id = ? AND id = ?",
                (string(data, "title"), *identity),
            )
        elif action == "assign":
            require(task["state"] == "ready", 409, "state")
            assignee = identifier(data, "assignee")
            board_access(db, board, assignee)
            db.execute(
                "UPDATE tasks SET assignee = ?, revision = revision + 1 WHERE board_id = ? AND id = ?",
                (assignee, *identity),
            )
        else:
            require(task["state"] in ("ready", "in_progress"), 409, "state")
            db.execute(
                """UPDATE tasks SET state = 'cancelled', lease_until = NULL,
                   fence = fence + 1, revision = revision + 1 WHERE board_id = ? AND id = ?""",
                identity,
            )
        return {"revision": revision + 1}
    require(task["assignee"] == user, 403, "assignee")
    run = identifier(data, "run")
    original_run = (task["run_user"], task["run_client"], task["run_id"])
    if action == "start":
        revision = number(data, "revision", 1)
        require(task["revision"] == revision, 409, "revision")
        require(task["state"] == "ready", 409, "state")
        db.execute(
            """UPDATE tasks SET state = 'in_progress', run_user = ?, run_client = ?, run_id = ?,
               fence = fence + 1, lease_until = ?, revision = revision + 1
               WHERE board_id = ? AND id = ?""",
            (user, client, run, now + LEASE_SECONDS, *identity),
        )
        return {"fence": task["fence"] + 1, "revision": revision + 1}
    require(task["state"] == "in_progress" and original_run == (user, client, run), 409, "run")
    if action == "resume":
        require(now >= task["lease_until"], 409, "lease active")
        db.execute(
            """UPDATE tasks SET fence = fence + 1, lease_until = ?
               WHERE board_id = ? AND id = ?""",
            (now + LEASE_SECONDS, *identity),
        )
        return {"fence": task["fence"] + 1}
    fence = number(data, "fence", 1)
    require(task["fence"] == fence and now < task["lease_until"], 409, "expired or fenced")
    if action == "renew":
        db.execute(
            "UPDATE tasks SET lease_until = ? WHERE board_id = ? AND id = ?",
            (now + LEASE_SECONDS, *identity),
        )
        return {"fence": fence}
    require(action == "finish", 404, "action")
    revision = number(data, "revision", 1)
    require(task["revision"] == revision, 409, "revision")
    db.execute(
        """UPDATE tasks SET state = 'review', lease_until = NULL, revision = revision + 1
           WHERE board_id = ? AND id = ?""",
        identity,
    )
    return {"state": "review"}


def automation(db, board, actor, role, action, data, now):
    require(role in MANAGERS, 403, "role")
    user, client = actor
    lease = db.execute("SELECT * FROM auto_leases WHERE board_id = ?", (board,)).fetchone()
    active = lease and lease["lease_until"] > now
    if action in ("acquire", "transfer"):
        if action == "transfer":
            require(role == "admin", 403, "role")
            user = identifier(data, "user")
            client = identifier(data, "client")
            require(board_access(db, board, user) in MANAGERS, 403, "target role")
            target = db.execute(
                "SELECT 1 FROM clients WHERE user_id = ? AND id = ?", (user, client)
            ).fetchone()
            require(target, 404, "client")
        else:
            require(not active, 409, "lease active")
        fence = lease["fence"] + 1 if lease else 1
        db.execute(
            """INSERT INTO auto_leases VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(board_id) DO UPDATE SET user_id = excluded.user_id,
               client_id = excluded.client_id, fence = excluded.fence, lease_until = excluded.lease_until""",
            (board, user, client, fence, now + LEASE_SECONDS),
        )
        return {"fence": fence}
    fence = number(data, "fence", 1)
    owned = active and (lease["user_id"], lease["client_id"], lease["fence"]) == (*actor, fence)
    require(owned, 409, "expired or fenced")
    if action == "renew":
        db.execute("UPDATE auto_leases SET lease_until = ? WHERE board_id = ?", (now + LEASE_SECONDS, board))
        return {"fence": fence}
    item = identifier(data, "item")
    if action == "claim":
        inserted = db.execute(
            "INSERT OR IGNORE INTO queue VALUES (?, ?, ?, 'started')", (board, item, fence)
        ).rowcount
        require(inserted, 409, "already dispatched")
        return {"state": "started"}
    require(action == "finish", 404, "action")
    updated = db.execute(
        "UPDATE queue SET state = 'done' WHERE board_id = ? AND item = ? AND fence = ? AND state = 'started'",
        (board, item, fence),
    ).rowcount
    require(updated, 409, "unknown or stale dispatch")
    return {"state": "done"}


def events(db, board, actor, role, stream, action, data):
    user, client = actor
    if stream == "private":
        require(action in ("append", "poll", "import"), 404, "action")
        scope = (board, stream, user, client)
        if action == "import":
            require(role == "admin", 403, "role")
            owner = identifier(data, "user")
            owner_client = identifier(data, "client")
            board_access(db, board, owner)
            found = db.execute(
                "SELECT 1 FROM clients WHERE user_id = ? AND id = ?", (owner, owner_client)
            ).fetchone()
            require(found, 404, "client")
            scope = (board, stream, owner, owner_client)
    else:
        require(action in ("append", "read", "poll"), 404, "action")
        scope = (board, stream, "", "")
    if action in ("poll", "read"):
        after = number(data, "after")
        return [
            dict(row)
            for row in db.execute(
                """SELECT seq, author, body, source_key IS NOT NULL AS imported FROM events
                   WHERE board_id = ? AND stream = ? AND owner_user = ? AND owner_client = ?
                   AND seq > ? ORDER BY seq LIMIT 50""",
                (*scope, after),
            )
        ]
    body = string(data, "body")
    source = None
    if action == "import":
        source = identifier(data, "source")
        known = db.execute(
            """SELECT seq, body, owner_user, owner_client FROM events
               WHERE board_id = ? AND source_key = ?""",
            (board, source),
        ).fetchone()
        if known:
            unchanged = (known["owner_user"], known["owner_client"], known["body"]) == (*scope[2:], body)
            require(unchanged, 409, "source conflict")
            return {"seq": known["seq"]}
    seq = db.execute(
        """SELECT COALESCE(MAX(seq), 0) + 1 FROM events
           WHERE board_id = ? AND stream = ? AND owner_user = ? AND owner_client = ?""",
        scope,
    ).fetchone()[0]
    author = None if action == "import" else user
    db.execute("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (*scope, seq, author, body, source))
    return {"seq": seq}


def dispatch(db, actor, route, data, now):
    user, _ = actor
    if route == ["boards"]:
        return [
            dict(row)
            for row in db.execute("SELECT board_id, role FROM members WHERE user_id = ? ORDER BY board_id", (user,))
        ]
    if route == ["boards", "new"]:
        board = identifier(data, "id")
        administrator = db.execute("SELECT server_admin FROM users WHERE id = ?", (user,)).fetchone()
        require(administrator["server_admin"], 403, "server role")
        inserted = db.execute("INSERT OR IGNORE INTO boards(id) VALUES (?)", (board,)).rowcount
        require(inserted, 409, "board exists")
        db.execute("INSERT INTO members VALUES (?, ?, 'admin')", (board, user))
        return {"id": board}
    require(2 <= len(route) <= 4 and route[0] == "boards", 404, "route")
    board = route[1]
    require(IDENTIFIER.fullmatch(board), 400, "board id")
    role = board_access(db, board, user)
    if route[2:] == ["snapshot"]:
        return [
            dict(row)
            for row in db.execute(
                """SELECT id, title, state, revision, assignee,
                   CASE WHEN lease_until > ? THEN run_client END AS holder
                   FROM tasks WHERE board_id = ? ORDER BY id""",
                (now, board),
            )
        ]
    if len(route) == 4:
        category, action = route[2:]
        if category == "tasks":
            require(action in ("new", "edit", "assign", "cancel", "start", "resume", "renew", "finish"), 404, "action")
            return task_operation(db, board, actor, role, action, data, now)
        if category == "auto":
            return automation(db, board, actor, role, action, data, now)
        if category in ("private", "public"):
            return events(db, board, actor, role, category, action, data)
        if category == "policy":
            require(role == "admin", 403, "role")
            if action == "manager-chat":
                enabled = flag(data, "enabled")
                db.execute("UPDATE boards SET manager_public_read = ? WHERE id = ?", (enabled, board))
                return {}
            target = identifier(data, "user")
            require(target != user, 409, "self-policy change")
            if action == "revoke":
                db.execute("DELETE FROM members WHERE board_id = ? AND user_id = ?", (board, target))
                expire_automation(db, board, target)
                db.execute(
                    """UPDATE tasks SET lease_until = 0 WHERE board_id = ? AND run_user = ?
                       AND state = 'in_progress'""",
                    (board, target),
                )
                return {}
            require(action == "grant", 404, "action")
            new_role = string(data, "role")
            require(new_role in ROLES, 400, "role")
            found = db.execute("SELECT 1 FROM users WHERE id = ?", (target,)).fetchone()
            require(found, 404, "user")
            db.execute(
                """INSERT INTO members VALUES (?, ?, ?)
                   ON CONFLICT(board_id, user_id) DO UPDATE SET role = excluded.role""",
                (board, target, new_role),
            )
            if new_role not in MANAGERS:
                expire_automation(db, board, target)
            return {}
    raise Rejected(404, "route")


def expire_automation(db, board, user):
    db.execute("UPDATE auto_leases SET lease_until = 0 WHERE board_id = ? AND user_id = ?", (board, user))


class PrototypeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True

    def do_POST(self):
        try:
            value = self.headers.get("Content-Length", "")
            require(re.fullmatch(r"[0-9]{1,6}", value), 400, "length")
            length = int(value)
            require(length <= 65536, 413, "body")
            data = json.loads(self.rfile.read(length))
            require(isinstance(data, dict), 400, "body")
            header = self.headers.get("Authorization", "")
            require(header.startswith("Bearer "), 401, "credentials")
            route = urlsplit(self.path).path.strip("/").split("/")
            read_only = route[-1] in ("boards", "snapshot", "poll", "read")
            with closing(connect(self.server.db_path)) as db, db:
                db.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
                now = self.server.clock()
                actor = authorized_actor(db, header[7:], route, now)
                result = dispatch(db, actor, route, data, now)
            self.reply(200, result)
        except Rejected as error:
            self.close_connection = True
            self.reply(error.status, {"error": error.reason})
        except (UnicodeError, json.JSONDecodeError):
            self.close_connection = True
            self.reply(400, {"error": "JSON"})

    def reply(self, status, result):
        body = json.dumps(result, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format, *_arguments):
        pass


@contextmanager
def serve(path, clock=time.time):
    with ThreadingHTTPServer(("127.0.0.1", 0), PrototypeHandler) as server:
        server.db_path = path
        server.clock = clock
        worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        worker.start()
        try:
            yield server.server_address
        finally:
            server.shutdown()
            worker.join()
