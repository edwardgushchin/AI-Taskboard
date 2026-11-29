"""Shared board API and transactional storage."""

import argparse
import base64
import binascii
from contextlib import closing, contextmanager
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit
import json
import logging
import ipaddress
import os
import re
import secrets
import ssl
import time
from board_database import BoardDatabase, StorageUnavailable


IDENTIFIER = re.compile(r"[a-zA-Z0-9_-]{1,64}")
MANAGERS = ("admin", "manage")
ROLES = (*MANAGERS, "execute")
CARD_MANAGEMENT = {"card.create", "card.edit", "card.assign", "card.cancel", "card.accept", "card.review"}
ROLE_PERMISSIONS = {
    "execute": {"card.execute"},
    "manage": CARD_MANAGEMENT | {"card.execute", "auto.run"},
    "admin": CARD_MANAGEMENT | {"card.execute", "auto.run", "auto.manage", "board.admin"},
}
CARD_ACTIONS = {
    "new": "card.create", "edit": "card.edit", "assign": "card.assign", "approve": "card.edit",
    "cancel": "card.cancel", "accept": "card.accept", "archive": "card.accept", "attach": "card.edit",
    "review-approve": "card.review",
    "start": "card.execute", "resume": "card.execute", "renew": "card.execute",
    "progress": "card.execute", "finish": "card.execute",
}
LEASE_SECONDS = 10
MANAGER_TURN_SECONDS = 60
MANAGER_CHAT_CONTEXT_LIMIT = 12
MAX_BODY = 128 * 1024 * 1024


class Rejected(Exception):
    def __init__(self, status, reason):
        self.status = status
        self.reason = reason


def require(condition, status, reason):
    if not condition:
        raise Rejected(status, reason)


def string(data, key, limit=4000):
    value = data.get(key)
    require(isinstance(value, str) and 0 < len(value) <= limit and "\x00" not in value, 400, key)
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


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def invalid_number(_value):
    raise ValueError("non-finite number")


def connect(path):
    return BoardDatabase(path).connect_local()


def initialize(path, accounts, clients):
    database = path if isinstance(path, BoardDatabase) else BoardDatabase(path)
    database.initialize(accounts, [(user, client, digest(token)) for user, client, token in clients])


def board_access(db, board, user):
    member = db.execute(
        "SELECT role, permissions FROM members WHERE board_id = ? AND user_id = ?", (board, user)
    ).fetchone()
    require(member, 404, "board")
    return member


def permissions(member):
    configured = member["permissions"]
    return set(json.loads(configured)) if configured is not None else ROLE_PERMISSIONS[member["role"]]


def permitted(member, permission):
    require(permission in permissions(member), 403, "role")


def board_change(db, board, actor, kind, now, task=None, revision=None):
    seq = db.execute(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM board_changes WHERE board_id = ?", (board,),
    ).fetchone()["next_seq"]
    db.execute("INSERT INTO board_changes VALUES (?, ?, ?, ?, ?, ?, ?)", (board, seq, kind, task, actor, now, revision))


def issue_manager_turn_key(path, board, user, client, now):
    """Stand-in for the trusted host broker. This is not an HTTP operation."""
    token = secrets.token_urlsafe(32)
    database = path if isinstance(path, BoardDatabase) else BoardDatabase(path)
    with database.transaction() as db:
        board_access(db, board, user)
        db.execute(
            "INSERT INTO manager_turn_keys (key_hash, board_id, user_id, client_id, expires_at) VALUES (?, ?, ?, ?, ?)",
            (digest(token), board, user, client, now + MANAGER_TURN_SECONDS),
        )
    return token


def authorized_actor(db, token, route, now):
    key_hash = digest(token)
    direct = db.execute("SELECT user_id, id FROM clients WHERE key_hash = ?", (key_hash,)).fetchone()
    if direct:
        require(route[2:] != ["public", "remember"], 403, "manager scope")
        return direct["user_id"], direct["id"]

    turn = db.execute("SELECT * FROM manager_turn_keys WHERE key_hash = ?", (key_hash,)).fetchone()
    require(turn and turn["expires_at"] > now, 401, "credentials")
    board = turn["board_id"]
    require(route[:2] == ["boards", board], 403, "manager scope")
    board_access(db, board, turn["user_id"])
    suffix = route[2:]
    if suffix in (["public", "read"], ["public", "poll"], ["public", "remember"]):
        policy = db.execute("SELECT manager_public_read FROM boards WHERE id = ?", (board,)).fetchone()
        require(policy["manager_public_read"], 403, "manager's public access")
        if suffix == ["public", "remember"]:
            require(turn["scope"] == "private", 403, "manager scope")
    else:
        allowed = (
            ["snapshot"], ["overview"], ["history"], ["changes"],
            ["private", "poll"], ["private", "read"], ["private", "append"],
            ["tasks", "new"], ["tasks", "edit"], ["tasks", "assign"], ["tasks", "cancel"],
        )
        require(turn["scope"] == "private" and suffix in allowed, 403, "manager scope")
    return turn["user_id"], turn["client_id"]


def task_operation(db, board, actor, role, action, data, now, *, allow_start_replay=True):
    user, client = actor
    permitted(role, CARD_ACTIONS[action])
    task_id = identifier(data, "id")
    identity = (board, task_id)
    task = db.execute("SELECT * FROM tasks WHERE board_id = ? AND id = ?", identity).fetchone()
    if action == "new":
        require(task is None, 409, "task exists")
        title = string(data, "title")
        payload = card_fields(db, board, task_id, data, {"description": ""})
        db.execute(
            "INSERT INTO tasks (board_id, id, title, payload) VALUES (?, ?, ?, ?)",
            (*identity, title, encode(payload)),
        )
        return {"revision": 1}
    require(task, 404, "task")
    require(not task["archived"], 409, "archived")
    if action in ("edit", "assign", "approve", "cancel", "review-approve", "accept", "archive", "attach"):
        revision = number(data, "revision", 1)
        require(task["revision"] == revision, 409, "revision")
        if action == "edit":
            payload = card_fields(db, board, task_id, data, json.loads(task["payload"] or "{}"))
            title = string(data, "title") if "title" in data else task["title"]
            db.execute(
                "UPDATE tasks SET title = ?, payload = ?, revision = revision + 1 WHERE board_id = ? AND id = ?",
                (title, encode(payload), *identity),
            )
        elif action == "attach":
            add_attachment(db, identity, data, json.loads(task["payload"] or "{}"))
        elif action == "assign":
            require(task["state"] == "ready", 409, "state")
            assignee = identifier(data, "assignee")
            board_access(db, board, assignee)
            db.execute(
                "UPDATE tasks SET assignee = ?, revision = revision + 1 WHERE board_id = ? AND id = ?",
                (assignee, *identity),
            )
        elif action == "approve":
            require(task["state"] == "draft", 409, "state")
            db.execute("UPDATE tasks SET state = 'ready', revision = revision + 1 WHERE board_id = ? AND id = ?", identity)
        elif action == "cancel":
            require(task["state"] in ("draft", "ready", "in_progress", "blocked", "review"), 409, "state")
            db.execute(
                """UPDATE tasks SET state = 'cancelled', lease_until = NULL,
                   fence = fence + 1, revision = revision + 1 WHERE board_id = ? AND id = ?""",
                identity,
            )
        elif action in ("review-approve", "accept"):
            return review_task(db, identity, task, user, action)
        else:
            require(task["state"] in ("done", "cancelled"), 409, "state")
            db.execute("UPDATE tasks SET archived = 1, revision = revision + 1 WHERE board_id = ? AND id = ?", identity)
        if action in ("approve", "assign", "edit", "attach"):
            db.execute(
                "UPDATE queue SET task_revision = ? WHERE board_id = ? AND task_id = ? AND state = 'pending'",
                (revision + 1, *identity),
            )
        return {"revision": revision + 1}
    require(task["assignee"] == user, 403, "assignee")
    run = identifier(data, "run")
    original_run = (task["run_user"], task["run_client"], task["run_id"])
    if action == "start":
        revision = number(data, "revision", 1)
        if allow_start_replay and task["state"] == "in_progress" and original_run == (user, client, run):
            if task["lease_until"] > now:
                return {"fence": task["fence"], "revision": task["revision"]}
            db.execute(
                "UPDATE tasks SET fence = fence + 1, lease_until = ? WHERE board_id = ? AND id = ?",
                (now + LEASE_SECONDS, *identity),
            )
            return {"fence": task["fence"] + 1, "revision": task["revision"]}
        require(task["revision"] == revision, 409, "revision")
        require(task["state"] == "ready", 409, "state")
        payload = json.loads(task["payload"] or "{}")
        for dependency in payload.get("dependencies", []):
            dep = db.execute("SELECT state FROM tasks WHERE board_id = ? AND id = ?", (board, dependency)).fetchone()
            require(dep and dep["state"] == "done", 409, "unfinished dependency")
        db.execute(
            """UPDATE tasks SET state = 'in_progress', run_user = ?, run_client = ?, run_id = ?,
               fence = fence + 1, lease_until = ?, revision = revision + 1
               WHERE board_id = ? AND id = ?""",
            (user, client, run, now + LEASE_SECONDS, *identity),
        )
        return {"fence": task["fence"] + 1, "revision": revision + 1}
    if action == "finish" and task["state"] == "review" and original_run == (user, client, run):
        fence = number(data, "fence", 1)
        revision = number(data, "revision", 1)
        payload = json.loads(task["payload"] or "{}")
        require(fence == task["fence"], 409, "expired or fenced")
        require(revision + 1 == task["revision"] and data.get("result") == payload.get("result"), 409, "revision")
        return {"state": "review"}
    require(task["state"] == "in_progress" and original_run == (user, client, run), 409, "run")
    if action == "resume":
        previous = number(data, "fence", 1) if "fence" in data else None
        require(previous is None or previous <= task["fence"], 409, "expired or fenced")
        if previous is not None and previous < task["fence"] and task["lease_until"] > now:
            return {"fence": task["fence"]}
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
    validate_automatic_result(db, identity, actor, run, data, now)
    revision = number(data, "revision", 1)
    require(task["revision"] == revision, 409, "revision")
    payload = json.loads(task["payload"] or "{}")
    for key in ("summary", "nextStep"):
        if key in data:
            payload[key] = string(data, key, 65536)
    if action == "progress":
        db.execute(
            "UPDATE tasks SET payload = ?, revision = revision + 1 WHERE board_id = ? AND id = ?",
            (encode(payload), *identity),
        )
        return {"revision": revision + 1}
    require(action == "finish", 404, "action")
    if "result" in data:
        require(isinstance(data["result"], dict), 400, "result")
        payload["result"] = data["result"]
    db.execute(
        """UPDATE tasks SET state = 'review', lease_until = NULL, revision = revision + 1, payload = ?
           WHERE board_id = ? AND id = ?""",
        (encode(payload), *identity),
    )
    db.execute(
        "UPDATE queue SET state = 'done' WHERE board_id = ? AND task_id = ? AND run_id = ? AND state = 'started'",
        (*identity, run),
    )
    return {"state": "review"}


def board_settings(db, board):
    row = db.execute("SELECT settings, settings_revision FROM boards WHERE id = ?", (board,)).fetchone()
    return json.loads(row["settings"]), row["settings_revision"]


def queue_controls(settings):
    queue = settings.get("autoQueue")
    if queue is None:
        return {"paused": False, "order": [], "held": []}
    require(isinstance(queue, dict), 400, "autoQueue")
    paused = queue.get("paused", False)
    require(type(paused) is bool, 400, "autoQueue.paused")
    controls = {"paused": paused}
    for field in ("order", "held"):
        values = queue.get(field, [])
        require(isinstance(values, list) and all(
            isinstance(value, str) and IDENTIFIER.fullmatch(value) for value in values
        ) and len(set(values)) == len(values), 400, "autoQueue." + field)
        controls[field] = values
    return controls


def review_task(db, identity, task, user, action):
    board, _ = identity
    require(task["state"] == "review", 409, "state")
    settings, settings_revision = board_settings(db, board)
    payload = json.loads(task["payload"] or "{}")
    override = payload.get("reviewModeOverride") or {}
    mode = override.get("mode") or settings.get("reviewMode")
    if mode is None:
        mode = "reviewer" if settings.get("autoReview") is True else "human"
    require(mode in ("human", "manager", "reviewer", "reviewer-human"), 409, "invalid review mode")
    independent = mode in ("reviewer", "reviewer-human")
    revision = task["revision"]
    if action == "review-approve":
        require(independent, 409, "review mode")
        require(user not in (task["run_user"], task["assignee"]), 403, "independent reviewer required")
        payload["serverReviewApproval"] = {"user": user, "revision": revision, "settingsRevision": settings_revision}
        db.execute("UPDATE tasks SET payload = ? WHERE board_id = ? AND id = ?", (encode(payload), *identity))
        return {"revision": revision}
    if independent:
        approval = payload.get("serverReviewApproval") or {}
        require((approval.get("revision"), approval.get("settingsRevision")) == (revision, settings_revision),
                409, "independent approval required")
    db.execute("UPDATE tasks SET state = 'done', revision = revision + 1 WHERE board_id = ? AND id = ?", identity)
    return {"revision": revision + 1}


def auto_lease_matches(lease, actor, fence, now):
    return lease and lease["lease_until"] > now and (lease["user_id"], lease["client_id"], lease["fence"]) == (*actor, fence)


def validate_automatic_result(db, identity, actor, run, data, now):
    board, _ = identity
    queued = db.execute(
        "SELECT fence FROM queue WHERE board_id = ? AND task_id = ? AND run_id = ? AND state = 'started'",
        (*identity, run),
    ).fetchone()
    if queued is None:
        return
    fence = data.get("autoFence")
    lease = db.execute("SELECT * FROM auto_leases WHERE board_id = ?", (board,)).fetchone()
    require(type(fence) is int and queued["fence"] == fence and auto_lease_matches(lease, actor, fence, now),
            409, "automation ownership changed")


def card_fields(db, board, card, data, payload):
    if "description" in data:
        description = data["description"]
        require(isinstance(description, str) and len(description) <= 65536, 400, "description")
        payload["description"] = description
    if "dependencies" not in data:
        return payload
    dependencies = data["dependencies"]
    require(isinstance(dependencies, list) and all(
        isinstance(dep, str) and IDENTIFIER.fullmatch(dep) for dep in dependencies
    ) and len(dependencies) == len(set(dependencies)), 400, "dependencies")
    pending = list(dependencies)
    seen = set()
    while pending:
        dependency = pending.pop()
        require(dependency != card, 409, "dependency cycle")
        if dependency not in seen:
            seen.add(dependency)
            row = db.execute("SELECT payload FROM tasks WHERE board_id = ? AND id = ?", (board, dependency)).fetchone()
            require(row, 400, "dependency reference")
            pending.extend(json.loads(row["payload"] or "{}").get("dependencies", []))
    payload["dependencies"] = dependencies
    return payload


def add_attachment(db, identity, data, payload):
    board, _ = identity
    name = string(data, "name", 255)
    require(not any(char in name for char in ("/", "\\", "\x00")) and name not in (".", ".."), 400, "name")
    checksum, content = checked_object(data)
    db.execute(
        """INSERT INTO objects (board_id, sha256, content, published) VALUES (?, ?, ?, 1)
           ON CONFLICT(board_id, sha256) DO UPDATE SET published = 1""", (board, checksum, content),
    )
    file = secrets.token_hex(16)
    payload.setdefault("attachmentObjects", {})[file] = checksum
    payload.setdefault("attachments", []).append({"file": file, "name": name, "bytes": len(content), "sha256": checksum})
    db.execute(
        "UPDATE tasks SET payload = ?, revision = revision + 1 WHERE board_id = ? AND id = ?",
        (encode(payload), *identity),
    )


def automation(db, board, actor, role, action, data, now):
    permitted(role, "auto.manage" if action in ("transfer", "goal", "enqueue") else "auto.run")
    user, client = actor
    lease = db.execute("SELECT * FROM auto_leases WHERE board_id = ?", (board,)).fetchone()
    active = lease and lease["lease_until"] > now
    if action == "goal":
        goal = string(data, "goal", 65536)
        db.execute("UPDATE boards SET goal = ? WHERE id = ?", (goal, board))
        return {"goal": goal}
    if action == "enqueue":
        task_id = identifier(data, "id")
        revision = number(data, "revision", 1)
        task = db.execute("SELECT revision, state, assignee FROM tasks WHERE board_id = ? AND id = ?", (board, task_id)).fetchone()
        require(task, 404, "task")
        require(task["state"] == "ready" and task["assignee"], 409, "state")
        require(task["revision"] == revision, 409, "revision")
        item = f"{task_id}-r{revision}"
        require(IDENTIFIER.fullmatch(item), 400, "item")
        db.execute(
            """INSERT INTO queue (board_id, item, fence, state, task_id, task_revision)
               VALUES (?, ?, 0, 'pending', ?, ?) ON CONFLICT DO NOTHING""", (board, item, task_id, revision),
        )
        return {"item": item}
    if action in ("acquire", "transfer"):
        recovery_fence = None
        if action == "transfer":
            user = identifier(data, "user")
            client = identifier(data, "client")
            require("auto.run" in permissions(board_access(db, board, user)), 403, "target role")
            target = db.execute(
                "SELECT 1 FROM clients WHERE user_id = ? AND id = ? AND key_hash IS NOT NULL", (user, client)
            ).fetchone()
            require(target, 404, "client")
        elif "expectedFence" in data:
            recovery_fence = number(data, "expectedFence", 1)
            recovery = db.execute(
                "SELECT expected_fence FROM auto_lease_recovery WHERE board_id = ?", (board,),
            ).fetchone()
            require(lease and (lease["user_id"], lease["client_id"]) == actor, 409, "automation ownership changed")
            repeated = recovery and recovery["expected_fence"] == recovery_fence
            require(repeated or lease["fence"] == recovery_fence, 409, "automation ownership changed")
            if repeated and active:
                return {"fence": lease["fence"]}
            require(not active, 409, "lease active")
        else:
            require(not active, 409, "lease active")
        fence = lease["fence"] + 1 if lease else 1
        db.execute(
            """INSERT INTO auto_leases VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(board_id) DO UPDATE SET user_id = excluded.user_id,
               client_id = excluded.client_id, fence = excluded.fence, lease_until = excluded.lease_until""",
            (board, user, client, fence, now + LEASE_SECONDS),
        )
        if recovery_fence is None:
            db.execute("DELETE FROM auto_lease_recovery WHERE board_id = ?", (board,))
        else:
            db.execute(
                """INSERT INTO auto_lease_recovery VALUES (?, ?)
                   ON CONFLICT(board_id) DO UPDATE SET expected_fence = excluded.expected_fence""",
                (board, recovery_fence),
            )
        return {"fence": fence}
    fence = number(data, "fence", 1)
    require(auto_lease_matches(lease, actor, fence, now), 409, "expired or fenced")
    if action == "renew":
        db.execute("UPDATE auto_leases SET lease_until = ? WHERE board_id = ?", (now + LEASE_SECONDS, board))
        return {"fence": fence}
    if action == "release":
        db.execute("UPDATE auto_leases SET lease_until = 0 WHERE board_id = ?", (board,))
        return {}
    if action == "goal-progress":
        goal = string(data, "goal", 65536)
        db.execute("UPDATE boards SET goal = ? WHERE id = ?", (goal, board))
        return {"goal": goal}
    item = identifier(data, "item")
    if action == "resume":
        task_id = identifier(data, "id")
        run = identifier(data, "run")
        task = db.execute(
            "SELECT assignee, state, run_user, run_client, run_id FROM tasks WHERE board_id = ? AND id = ?",
            (board, task_id),
        ).fetchone()
        permitted(role, "card.execute")
        require(task and task["assignee"] == actor[0] and task["state"] == "in_progress" and
                (task["run_user"], task["run_client"], task["run_id"]) == (*actor, run), 409, "run")
        updated = db.execute(
            "UPDATE queue SET fence = ? WHERE board_id = ? AND item = ? AND task_id = ? AND run_id = ? AND state = 'started'",
            (fence, board, item, task_id, run),
        ).rowcount
        require(updated, 409, "unknown or stale dispatch")
        return {"fence": fence}
    if action in ("claim", "start"):
        task_id = identifier(data, "id") if action == "start" else None
        run_id = identifier(data, "run") if action == "start" else None
        if action == "start":
            current = db.execute(
                "SELECT state, task_id, run_id, task_revision, fence FROM queue WHERE board_id = ? AND item = ?",
                (board, item),
            ).fetchone()
            if current and current["state"] != "pending":
                require(current["task_id"] == task_id and current["run_id"] == run_id, 409, "already dispatched")
                result = task_operation(db, board, actor, role, "start", data, now)
                if current["fence"] != fence:
                    db.execute("UPDATE queue SET fence = ? WHERE board_id = ? AND item = ?", (fence, board, item))
                return result
            settings, _ = board_settings(db, board)
            queue = queue_controls(settings)
            require(settings.get("autoMode") is not False and not queue["paused"] and task_id not in queue["held"],
                    409, "automatic queue paused")
            require(not current or (current["task_id"], current["task_revision"]) == (task_id, data.get("revision")),
                    409, "item task or revision")
            result = task_operation(db, board, actor, role, "start", data, now, allow_start_replay=False)
            db.execute(
                """INSERT INTO queue (board_id, item, fence, state, task_id, run_id)
                   VALUES (?, ?, ?, 'started', ?, ?) ON CONFLICT(board_id, item) DO UPDATE SET
                   state = excluded.state, fence = excluded.fence, run_id = excluded.run_id""",
                (board, item, fence, task_id, run_id),
            )
            board_change(db, board, user, "start", now, task_id, result["revision"])
            return result
        inserted = db.execute(
            """INSERT INTO queue (board_id, item, fence, state)
               VALUES (?, ?, ?, 'started') ON CONFLICT DO NOTHING""", (board, item, fence),
        ).rowcount
        require(inserted, 409, "already dispatched")
        return {"state": "started"}
    require(action == "finish", 404, "action")
    updated = db.execute(
        """UPDATE queue SET state = 'done'
           WHERE board_id = ? AND item = ? AND fence = ? AND state = 'started' AND task_id IS NULL""",
        (board, item, fence),
    ).rowcount
    require(updated, 409, "unknown or stale dispatch")
    return {"state": "done"}


def manager_chat_context(db, board, actor, data=None):
    scope = (board, *actor)
    if data is None:
        return [dict(row) for row in db.execute(
            """SELECT seq, author, body FROM manager_chat_context
               WHERE board_id = ? AND user_id = ? AND client_id = ? ORDER BY seq""", scope,
        )]
    if "after" in data:
        after = number(data, "after")
        rows = db.execute(
            """SELECT seq, author, body FROM events
               WHERE board_id = ? AND stream = 'public' AND owner_user = '' AND owner_client = ''
               AND seq > ? ORDER BY seq LIMIT ?""", (board, after, MANAGER_CHAT_CONTEXT_LIMIT),
        )
        messages = [dict(row) for row in rows]
    else:
        rows = db.execute(
            """SELECT seq, author, body FROM events
               WHERE board_id = ? AND stream = 'public' AND owner_user = '' AND owner_client = ''
               ORDER BY seq DESC LIMIT ?""", (board, MANAGER_CHAT_CONTEXT_LIMIT),
        )
        messages = [dict(row) for row in rows][::-1]
    if messages:
        db.executemany(
            """INSERT INTO manager_chat_context (board_id, user_id, client_id, seq, author, body)
               VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING""",
            [(*scope, row["seq"], row["author"], row["body"]) for row in messages],
        )
        db.execute(
            """DELETE FROM manager_chat_context
               WHERE board_id = ? AND user_id = ? AND client_id = ? AND seq NOT IN (
                   SELECT seq FROM manager_chat_context
                   WHERE board_id = ? AND user_id = ? AND client_id = ?
                   ORDER BY seq DESC LIMIT ?
               )""", (*scope, *scope, MANAGER_CHAT_CONTEXT_LIMIT),
        )
    return messages


def events(db, board, actor, role, stream, action, data, now):
    user, client = actor
    if stream == "private":
        require(action in ("append", "read", "poll", "recent", "import", "consent"), 404, "action")
        scope = (board, stream, user, client)
        if action == "consent":
            token = secrets.token_urlsafe(32)
            db.execute("DELETE FROM private_import_consents WHERE expires_at <= ?", (now,))
            db.execute(
                "INSERT INTO private_import_consents VALUES (?, ?, ?, ?, ?)",
                (digest(token), board, user, client, now + 900),
            )
            return {"consent": token, "expires_at": now + 900}
        if action == "import":
            owner = identifier(data, "user")
            owner_client = identifier(data, "client")
            board_access(db, board, owner)
            found = db.execute(
                "SELECT 1 FROM clients WHERE user_id = ? AND id = ? AND key_hash IS NOT NULL", (owner, owner_client)
            ).fetchone()
            require(found, 404, "client")
            if (owner, owner_client) != actor:
                permitted(role, "board.admin")
                confirmation = data.get("consent", "")
                consent = isinstance(confirmation, str) and db.execute(
                    """SELECT 1 FROM private_import_consents
                       WHERE board_id = ? AND user_id = ? AND client_id = ? AND key_hash = ? AND expires_at > ?""",
                    (board, owner, owner_client, digest(confirmation), now),
                ).fetchone()
                require(consent, 403, "recipient consent")
            scope = (board, stream, owner, owner_client)
    else:
        require(action in ("append", "read", "poll"), 404, "action")
        scope = (board, stream, "", "")
    if action == "recent":
        rows = db.execute(
            """SELECT seq, author, body, sender_kind FROM events
               WHERE board_id = ? AND stream = ? AND owner_user = ? AND owner_client = ?
               ORDER BY seq DESC LIMIT 12""", scope,
        )
        return [dict(row) for row in rows][::-1]
    if action in ("poll", "read"):
        after = number(data, "after")
        return [
            dict(row)
            for row in db.execute(
            """SELECT seq, author, body, source_key IS NOT NULL AS imported, sender_kind FROM events
                   WHERE board_id = ? AND stream = ? AND owner_user = ? AND owner_client = ?
                   AND seq > ? ORDER BY seq LIMIT 50""",
                (*scope, after),
            )
        ]
    body = string(data, "body", 65536 if stream == "private" else 4000)
    if stream == "public":
        require(body.strip(), 400, "body")
    sender = data.get("sender", "user")
    require(sender in ("user", "manager") and (stream == "private" or sender == "user"), 400, "sender")
    source = None
    if action == "import":
        source = identifier(data, "source")
        known = db.execute(
            """SELECT seq, body, owner_user, owner_client, sender_kind FROM events
               WHERE board_id = ? AND source_key = ?""",
            (board, source),
        ).fetchone()
        if known:
            unchanged = (
                known["owner_user"], known["owner_client"], known["body"], known["sender_kind"]
            ) == (*scope[2:], body, sender)
            require(unchanged, 409, "source conflict")
            return {"seq": known["seq"]}
    seq = db.execute(
        """SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM events
           WHERE board_id = ? AND stream = ? AND owner_user = ? AND owner_client = ?""",
        scope,
    ).fetchone()["next_seq"]
    author = None if action == "import" else user
    db.execute(
        """INSERT INTO events (board_id, stream, owner_user, owner_client, seq, author, body, source_key, sender_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""", (*scope, seq, author, body, source, sender),
    )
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
        administrator = db.execute("SELECT server_admin, can_create_board FROM users WHERE id = ?", (user,)).fetchone()
        require(administrator["server_admin"] or administrator["can_create_board"], 403, "server role")
        inserted = db.execute("INSERT INTO boards(id) VALUES (?) ON CONFLICT DO NOTHING", (board,)).rowcount
        require(inserted, 409, "board exists")
        db.execute("INSERT INTO members (board_id, user_id, role) VALUES (?, ?, 'admin')", (board, user))
        return {"id": board}
    if len(route) == 3 and route[:2] == ["server", "accounts"]:
        return server_accounts(db, actor, route[2], data)
    require(2 <= len(route) <= 4 and route[0] == "boards", 404, "route")
    board = route[1]
    require(IDENTIFIER.fullmatch(board), 400, "board id")
    role = board_access(db, board, user)
    if route[2:] == ["snapshot"]:
        return snapshot(db, board, now)
    if route[2:] == ["overview"]:
        return overview(db, board, actor, role, now)
    if route[2:] == ["manager", "open"]:
        token = secrets.token_urlsafe(32)
        db.execute("DELETE FROM manager_turn_keys WHERE expires_at <= ?", (now,))
        db.execute(
            "INSERT INTO manager_turn_keys VALUES (?, ?, ?, ?, ?, 'private')",
            (digest(token), board, *actor, now + MANAGER_TURN_SECONDS),
        )
        return {"key": token, "expires_at": now + MANAGER_TURN_SECONDS}
    if route[2:] == ["changes"]:
        return changes(db, board, data)
    if route[2:] == ["history"]:
        return changes(db, board, data, identifier(data, "id"))
    if route[2:] == ["import"]:
        permitted(role, "board.admin")
        return import_board(db, board, actor, data, now)
    if route[2:] == ["stage-object"]:
        permitted(role, "board.admin")
        return stage_object(db, board, data)
    if route[2:] == ["attachment"]:
        obj = db.execute(
            "SELECT content FROM objects WHERE board_id = ? AND sha256 = ? AND published = 1",
            (board, string(data, "sha256", 64)),
        ).fetchone()
        require(obj, 404, "attachment")
        return {"content": base64.b64encode(obj["content"]).decode("ascii")}
    if len(route) == 4:
        category, action = route[2:]
        if (category, action) == ("public", "remember"):
            return manager_chat_context(db, board, actor, data)
        if (category, action) == ("private", "shared-context"):
            return manager_chat_context(db, board, actor)
        if category == "tasks":
            require(action in CARD_ACTIONS, 404, "action")
            task_id = identifier(data, "id")
            before = db.execute(
                "SELECT revision, fence FROM tasks WHERE board_id = ? AND id = ?", (board, task_id),
            ).fetchone()
            result = task_operation(db, board, actor, role, action, data, now)
            if action != "renew":
                revision = db.execute(
                    "SELECT revision FROM tasks WHERE board_id = ? AND id = ?", (board, task_id),
                ).fetchone()["revision"]
                if (action == "review-approve" or not before or before["revision"] != revision or
                        action == "resume" and before["fence"] != result["fence"]):
                    board_change(db, board, user, action, now, task_id, revision)
            return result
        if category == "auto":
            result = automation(db, board, actor, role, action, data, now)
            if action != "renew":
                board_change(db, board, user, "auto." + action, now)
            return result
        if category in ("private", "public"):
            return events(db, board, actor, role, category, action, data, now)
        if category == "policy":
            return update_policy(db, board, user, role, action, data, now)
        if category == "settings" and action == "replace":
            permitted(role, "board.admin")
            revision = number(data, "revision")
            settings = data.get("settings")
            require(isinstance(settings, dict), 400, "settings")
            queue_controls(settings)
            count = db.execute(
                """UPDATE boards SET settings = ?, settings_revision = settings_revision + 1
                   WHERE id = ? AND settings_revision = ?""", (encode(settings), board, revision),
            ).rowcount
            require(count, 409, "revision")
            board_change(db, board, user, "settings", now)
            return {"revision": revision + 1}
    raise Rejected(404, "route")


def expire_automation(db, board, user):
    db.execute("UPDATE auto_leases SET lease_until = 0 WHERE board_id = ? AND user_id = ?", (board, user))


def server_accounts(db, actor, action, data):
    administrator = db.execute("SELECT server_admin FROM users WHERE id = ?", (actor[0],)).fetchone()
    require(administrator["server_admin"], 403, "server role")
    user = identifier(data, "user")
    if action == "user":
        can_create = data.get("canCreate", False)
        require(type(can_create) is bool, 400, "canCreate")
        db.execute(
            """INSERT INTO users (id, can_create_board) VALUES (?, ?)
               ON CONFLICT(id) DO UPDATE SET can_create_board = excluded.can_create_board""",
            (user, int(can_create)),
        )
        return {"user": user}
    require(db.execute("SELECT 1 FROM users WHERE id = ?", (user,)).fetchone(), 404, "user")
    client = identifier(data, "client")
    if action == "key":
        key = secrets.token_urlsafe(32)
        db.execute(
            """INSERT INTO clients VALUES (?, ?, ?)
               ON CONFLICT(user_id, id) DO UPDATE SET key_hash = excluded.key_hash""",
            (user, client, digest(key)),
        )
    else:
        require(action == "revoke", 404, "route")
        count = db.execute(
            "UPDATE clients SET key_hash = NULL WHERE user_id = ? AND id = ?", (user, client)
        ).rowcount
        require(count, 404, "client")
        key = None
    db.execute("DELETE FROM manager_turn_keys WHERE user_id = ? AND client_id = ?", (user, client))
    db.execute("DELETE FROM private_import_consents WHERE user_id = ? AND client_id = ?", (user, client))
    db.execute("UPDATE auto_leases SET lease_until = 0 WHERE user_id = ? AND client_id = ?", (user, client))
    db.execute(
        "UPDATE tasks SET lease_until = 0 WHERE state = 'in_progress' AND run_user = ? AND run_client = ?",
        (user, client),
    )
    return {"user": user, "client": client, **({"key": key} if key else {})}


def overview(db, board, actor, member, now):
    settings = db.execute(
        """SELECT settings, tags, settings_revision, goal, import_digest, manager_public_read
           FROM boards WHERE id = ?""", (board,),
    ).fetchone()
    lease = db.execute(
        """SELECT user_id AS user, client_id AS client, fence, lease_until
           FROM auto_leases WHERE board_id = ? AND lease_until > ?""", (board, now),
    ).fetchone()
    board_config = json.loads(settings["settings"])
    queue = queue_controls(board_config)
    positions = {card: index for index, card in enumerate(queue["order"])}
    items = [dict(row) for row in db.execute(
        "SELECT item, state, task_id, task_revision FROM queue WHERE board_id = ? ORDER BY item", (board,),
    )]
    items.sort(key=lambda row: positions.get(row["task_id"], len(positions)))
    return {
        "settings": board_config,
        "tags": json.loads(settings["tags"]),
        "settings_revision": settings["settings_revision"],
        "goal": settings["goal"],
        "import_digest": settings["import_digest"],
        "manager_public_read": bool(settings["manager_public_read"]),
        "automation": dict(lease) if lease else None,
        "queue": items,
        "permissions": sorted(permissions(member)),
        "actor": dict(zip(("user", "client"), actor)),
        "lease_seconds": LEASE_SECONDS,
    }


def snapshot(db, board, now):
    rows = db.execute(
        """SELECT id, title, state, revision, assignee,
                 CASE WHEN lease_until > ? THEN run_client END AS holder,
                 CASE WHEN lease_until > ? THEN run_user END AS holder_user,
                 CASE WHEN state = 'in_progress' THEN run_user END AS execution_user,
                 CASE WHEN state = 'in_progress' THEN run_client END AS execution_client,
                 archived, payload
           FROM tasks WHERE board_id = ? ORDER BY id""", (now, now, board),
    )
    return [{**dict(row), "archived": bool(row["archived"]), "payload": json.loads(row["payload"] or "{}")} for row in rows]


def changes(db, board, data, task=None):
    after = number(data, "after")
    query = "SELECT seq, kind, task_id, actor, at, revision FROM board_changes WHERE board_id = ? AND seq > ?"
    params = (board, after)
    if task is not None:
        query += " AND task_id = ?"
        params += (task,)
    latest = data.get("latest", False)
    require(type(latest) is bool and (task is not None or not latest), 400, "latest")
    order = "DESC" if latest else "ASC"
    result = [dict(row) for row in db.execute(query + f" ORDER BY seq {order} LIMIT 100", params)]
    return result[::-1] if latest else result


def update_policy(db, board, actor, role, action, data, now):
    permitted(role, "board.admin")
    if action == "manager-chat":
        enabled = flag(data, "enabled")
        db.execute("UPDATE boards SET manager_public_read = ? WHERE id = ?", (int(enabled), board))
    else:
        target = identifier(data, "user")
        require(target != actor, 409, "self-policy change")
        if action == "revoke":
            db.execute("DELETE FROM members WHERE board_id = ? AND user_id = ?", (board, target))
            expire_automation(db, board, target)
            db.execute(
                """UPDATE tasks SET lease_until = 0 WHERE board_id = ? AND run_user = ?
                   AND state = 'in_progress'""",
                (board, target),
            )
        else:
            require(action == "grant", 404, "action")
            new_role = string(data, "role")
            require(new_role in ROLES, 400, "role")
            selected = data.get("permissions")
            if selected is not None:
                require(isinstance(selected, list) and all(
                    isinstance(value, str) and value in ROLE_PERMISSIONS[new_role] for value in selected
                ) and len(selected) == len(set(selected)), 400, "permissions")
            found = db.execute("SELECT 1 FROM users WHERE id = ?", (target,)).fetchone()
            require(found, 404, "user")
            db.execute(
                """INSERT INTO members VALUES (?, ?, ?, ?)
                   ON CONFLICT(board_id, user_id) DO UPDATE SET
                      role = excluded.role, permissions = excluded.permissions""",
                (board, target, new_role, None if selected is None else encode(sorted(selected))),
            )
            effective = permissions(board_access(db, board, target))
            if "auto.run" not in effective:
                expire_automation(db, board, target)
            if "card.execute" not in effective:
                db.execute(
                    "UPDATE tasks SET lease_until = 0 WHERE board_id = ? AND run_user = ? AND state = 'in_progress'",
                    (board, target),
                )
    board_change(db, board, actor, "policy", now)
    return {}


def decode_bytes(value, name):
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError, TypeError):
        raise Rejected(400, name) from None


def import_board(db, board, actor, data, now):
    expected = string(data, "sha256", 64)
    manifest_bytes = decode_bytes(data.get("manifest"), "manifest")
    require(digest_bytes(manifest_bytes) == expected, 400, "manifest checksum")
    current = db.execute("SELECT import_digest, settings_revision FROM boards WHERE id = ?", (board,)).fetchone()
    if current["import_digest"] == expected:
        return {"sha256": expected}
    occupied = db.execute("SELECT 1 FROM tasks WHERE board_id = ? LIMIT 1", (board,)).fetchone()
    require(not occupied and not current["import_digest"] and not current["settings_revision"], 409, "board is not empty")
    manifest = json.loads(manifest_bytes, parse_constant=invalid_number)
    require(isinstance(manifest, dict) and type(manifest.get("version")) is int and manifest["version"] == 1,
            400, "manifest version")
    cards = manifest.get("cards")
    settings = manifest.get("settings")
    require(isinstance(cards, list) and isinstance(settings, dict), 400, "manifest")
    controls = queue_controls(settings)
    goal = manifest.get("goal")
    require(goal is None or isinstance(goal, str) and 0 < len(goal) <= 65536 and "\x00" not in goal, 400, "goal")
    queued_ids = set(controls["order"]) | set(controls["held"])
    tags = manifest.get("tags", [])
    require(isinstance(tags, list), 400, "tags")
    raw_objects = manifest.get("objects")
    require(isinstance(raw_objects, list), 400, "objects")
    staged = {row["sha256"] for row in db.execute("SELECT sha256 FROM objects WHERE board_id = ?", (board,))}
    require(all(isinstance(checksum, str) and checksum in staged for checksum in raw_objects), 400, "missing object")
    available_objects = set(raw_objects)
    known_ids = set()
    for card in cards:
        require(isinstance(card, dict), 400, "card")
        card_id = identifier(card, "id")
        require(card_id not in known_ids, 400, "duplicate card")
        known_ids.add(card_id)
        title = string(card, "title")
        revision = number(card, "revision", 1)
        state = string(card, "status")
        valid_states = ("draft", "ready", "in_progress", "blocked", "review", "done", "cancelled")
        require(state in valid_states or state.startswith("manual:") and settings.get("boardType") == "manual", 400, "status")
        archived = flag(card, "archived")
        require(not archived or state in ("done", "cancelled"), 400, "archive status")
        objects = card.get("attachmentObjects", {})
        require(isinstance(objects, dict) and all(
            isinstance(checksum, str) and checksum in available_objects for checksum in objects.values()
        ), 400, "attachment reference")
        payload = dict(card)
        payload.pop("serverReviewApproval", None)
        db.execute(
            "INSERT INTO tasks (board_id, id, title, revision, state, archived, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (board, card_id, title, revision, state, int(archived), encode(payload)),
        )
        if not archived and ((card_id in queued_ids and state in ("draft", "ready", "blocked")) or
                             (settings.get("autoMode") is True and state == "ready")):
            db.execute(
                """INSERT INTO queue (board_id, item, fence, state, task_id, task_revision)
                   VALUES (?, ?, 0, 'pending', ?, ?)""", (board, card_id, card_id, revision),
            )
    for card in cards:
        dependencies = card.get("dependencies", [])
        require(isinstance(dependencies, list) and all(
            isinstance(dependency, str) and dependency in known_ids and dependency != card["id"]
            for dependency in dependencies
        ), 400, "dependency reference")
    db.execute(
        "UPDATE boards SET settings = ?, tags = ?, settings_revision = 1, import_digest = ?, goal = ? WHERE id = ?",
        (encode(settings), encode(tags), expected, goal, board),
    )
    db.executemany(
        "DELETE FROM objects WHERE board_id = ? AND sha256 = ? AND published = 0",
        [(board, checksum) for checksum in staged - available_objects],
    )
    db.executemany(
        "UPDATE objects SET published = 1 WHERE board_id = ? AND sha256 = ?",
        [(board, checksum) for checksum in available_objects],
    )
    board_change(db, board, actor[0], "import", now)
    return {"sha256": expected}


def digest_bytes(value):
    return sha256(value).hexdigest()


def checked_object(data):
    expected = string(data, "sha256", 64)
    content = decode_bytes(data.get("content"), "object")
    require(len(content) <= 64 * 1024 * 1024 and digest_bytes(content) == expected, 400, "object checksum or size")
    return expected, content


def stage_object(db, board, data):
    imported = db.execute("SELECT import_digest FROM boards WHERE id = ?", (board,)).fetchone()["import_digest"]
    expected, content = checked_object(data)
    known = db.execute("SELECT 1 FROM objects WHERE board_id = ? AND sha256 = ?", (board, expected)).fetchone()
    require(known or not imported, 409, "import already published")
    if not known:
        db.execute("INSERT INTO objects (board_id, sha256, content) VALUES (?, ?, ?)", (board, expected, content))
    return {"sha256": expected}


class BoardHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True
    timeout = 15

    def do_POST(self):
        try:
            value = self.headers.get("Content-Length", "")
            require(not self.headers.get("Transfer-Encoding") and re.fullmatch(r"[0-9]{1,9}", value), 400, "length")
            length = int(value)
            route = urlsplit(self.path).path.strip("/").split("/")
            large = (len(route) == 3 and route[-1] in ("import", "stage-object") or route[2:] == ["tasks", "attach"])
            limit = MAX_BODY if large else 1024 * 1024
            require(length <= limit, 413, "body")
            data = json.loads(self.rfile.read(length), parse_constant=invalid_number)
            require(isinstance(data, dict), 400, "body")
            header = self.headers.get("Authorization", "")
            require(header.startswith("Bearer "), 401, "credentials")
            read_only = route[-1] in (
                "boards", "snapshot", "overview", "changes", "history", "attachment",
                "poll", "read", "recent", "shared-context",
            )
            def operation(db):
                now = self.server.clock()
                actor = authorized_actor(db, header[7:], route, now)
                return dispatch(db, actor, route, data, now)

            result = self.server.database.run(operation, readonly=read_only)
            self.reply(200, result)
        except Rejected as error:
            self.close_connection = True
            self.reply(error.status, {"error": error.reason})
        except (ValueError, RecursionError, UnicodeError):
            self.close_connection = True
            self.reply(400, {"error": "JSON"})
        except StorageUnavailable:
            logging.error("Shared board storage operation failed")
            self.close_connection = True
            self.reply(503, {"error": "storage unavailable"})
        except (ConnectionError, TimeoutError):
            self.close_connection = True
        except Exception as error:
            logging.error("Shared board request failed (%s)", type(error).__name__)
            self.close_connection = True
            self.reply(500, {"error": "server error"})

    def reply(self, status, result):
        body = json.dumps(result, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format, *_arguments):
        pass


@contextmanager
def serve(path, clock=time.time):
    with build_server(path, "127.0.0.1", 0, clock) as server:
        worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        worker.start()
        try:
            yield server.server_address
        finally:
            server.shutdown()
            worker.join()


def build_server(path, host, port, clock=time.time, tls=None):
    database = path if isinstance(path, BoardDatabase) else BoardDatabase(path)
    database.verify()
    server = ThreadingHTTPServer((host, port), BoardHandler)
    try:
        if tls:
            server.socket = tls.wrap_socket(server.socket, server_side=True)
        server.database = database
        server.clock = clock
        server.timeout = 15
        return server
    except BaseException:
        server.server_close()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    database_mode = parser.add_mutually_exclusive_group(required=True)
    database_mode.add_argument("--db", type=Path)
    database_mode.add_argument("--postgres", action="store_true")
    commands = parser.add_subparsers(dest="command", required=True)
    bootstrap = commands.add_parser("bootstrap")
    bootstrap.add_argument("--user", required=True)
    bootstrap.add_argument("--client", required=True)
    launch = commands.add_parser("serve")
    launch.add_argument("--host", default="127.0.0.1")
    launch.add_argument("--port", type=int, default=8765)
    launch.add_argument("--cert")
    launch.add_argument("--tls-key")
    args = parser.parse_args()
    try:
        dsn = os.environ.get("AI_TASKBOARD_POSTGRES_DSN") if args.postgres else None
        if args.postgres and not dsn:
            raise ValueError("Set AI_TASKBOARD_POSTGRES_DSN.")
        database = BoardDatabase(args.db, dsn)
        if args.command == "bootstrap":
            user = identifier(vars(args), "user")
            client = identifier(vars(args), "client")
            token = secrets.token_urlsafe(32)
            if args.db:
                with args.db.open("xb"):
                    pass
            database.initialize([(user, 1)], [(user, client, digest(token))])
            print(encode({"user": user, "client": client, "key": token}))
            return
        tls = None
        if args.cert or args.tls_key:
            if not (args.cert and args.tls_key):
                raise ValueError("Supply both certificate and private key.")
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.minimum_version = ssl.TLSVersion.TLSv1_2
            tls.load_cert_chain(args.cert, args.tls_key)
        elif not ipaddress.ip_address(args.host).is_loopback:
            raise ValueError("TLS is required outside loopback.")
        with build_server(database, args.host, args.port, tls=tls) as server:
            port = server.server_address[1]
            print(f"AI Taskboard listening on {args.host}:{port}", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        return
    except (OSError, ValueError, Rejected) as error:
        parser.error(str(error) if not isinstance(error, Rejected) else error.reason)
    except Exception:
        parser.error("The server database could not be initialized or opened.")


if __name__ == "__main__":
    main()
