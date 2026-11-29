"""Exercise a persistent prototype from independent HTTP clients."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from http.client import HTTPConnection
from threading import Barrier
import json
import secrets
import sqlite3
from pathlib import Path

from server import LEASE_SECONDS, MANAGER_TURN_SECONDS, initialize, issue_manager_turn_key, serve


class Client(HTTPConnection):
    def __init__(self, address, token):
        super().__init__(*address, timeout=10)
        self.token = token

    def send_json(self, route, data):
        self.request("POST", "/" + route, json.dumps(data), {"Authorization": "Bearer " + self.token})
        response = self.getresponse()
        return response.status, json.loads(response.read())

    def call(self, route, expected=200, **data):
        status, payload = self.send_json(route, data)
        assert status == expected, (route, expected, status, payload)
        return payload


class Clock:
    def __init__(self):
        self.now = 10_000

    def __call__(self):
        return self.now

    def expire_lease(self):
        self.now += LEASE_SECONDS


def initialize_fixture(path):
    accounts = [("alice", 1), ("bob", 0)]
    identities = [("alice", "a"), ("bob", "b"), ("bob", "b2")]
    tokens = [secrets.token_urlsafe(32) for _ in identities]
    initialize(path, accounts, [(*identity, token) for identity, token in zip(identities, tokens)])
    return tokens


@contextmanager
def clients(address, tokens):
    with ExitStack() as stack:
        handles = [Client(address, token) for token in tokens]
        for handle in handles:
            stack.callback(handle.close)
        yield handles


def compete(a, b, route, data_a, data_b):
    start = Barrier(2)

    def submit(client, data):
        start.wait(timeout=3)
        return client.send_json(route, data)[0]

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(submit, a, data_a)
        second = pool.submit(submit, b, data_b)
        return first.result(), second.result()


def create_boards(alice, bob):
    for board in ("shared", "second", "hidden"):
        alice.call("boards/new", id=board)
    for board, role in (("shared", "manage"), ("second", "execute")):
        alice.call(f"boards/{board}/policy/grant", user="bob", role=role)
    assert bob.call("boards") == [
        {"board_id": "second", "role": "execute"},
        {"board_id": "shared", "role": "manage"},
    ]
    bob.call("boards/new", expected=403, id="forged-board")
    bob.call("boards/hidden/snapshot", expected=404)
    bob.call("boards/hidden/private/poll", expected=404, after=0)
    bob.call("boards", expected=200)
    print("PASS 1: board creation, list and isolation with different roles")


def card_lifecycle(alice, bob, another_bob, clock):
    shared = "boards/shared/tasks"
    second = "boards/second/tasks"
    alice.call(f"{shared}/new", id="T-1", title="Shared task")
    alice.call(f"{second}/new", id="T-1", title="Second task")
    bob.call(f"{second}/new", expected=403, id="denied", title="Missing right")
    current = alice.call("boards/shared/snapshot")
    assert bob.call("boards/shared/snapshot") == current
    status = compete(
        alice, bob, f"{shared}/edit",
        {"id": "T-1", "revision": 1, "title": "From Alice"},
        {"id": "T-1", "revision": 1, "title": "From Bob"},
    )
    assert sorted(status) == [200, 409], status
    for invalid in ("2abc", "2e0", "2", True, 2.0):
        bob.call(f"{shared}/assign", expected=400, id="T-1", revision=invalid, assignee="bob")
    bob.call(f"{shared}/assign", id="T-1", revision=2, assignee="bob")
    alice.call(f"{second}/assign", id="T-1", revision=1, assignee="alice")
    bob.call(f"{second}/start", expected=403, id="T-1", run="denied", revision=2)
    alice.call("boards/shared/policy/grant", user="bob", role="execute")
    bob.call(f"{shared}/new", expected=403, id="denied", title="Missing right")
    allowed = {"id": "T-1", "run": "resume-on-origin"}
    other = {"id": "T-1", "run": "another-machine"}
    stale_start = bob.call(f"{shared}/start", expected=409, **allowed, revision=2)
    assert stale_start == {"error": "revision"}
    task = alice.call("boards/shared/snapshot")[0]
    assert (task["state"], task["holder"], task["revision"]) == ("ready", None, 3)
    bob.call(f"{shared}/start", expected=400, **allowed, revision="3e0")
    status = compete(
        bob, another_bob, f"{shared}/start", {**allowed, "revision": 3}, {**other, "revision": 3}
    )
    assert sorted(status) == [200, 409], status
    if status[0] == 200:
        holder, other_client, run_data, runner_id = bob, another_bob, allowed, "b"
    else:
        holder, other_client, run_data, runner_id = another_bob, bob, other, "b2"
    assert alice.call("boards/shared/snapshot")[0]["holder"] == runner_id
    holder.call(f"{shared}/renew", **run_data, fence=1)
    alice.call(f"{shared}/edit", id="T-1", revision=4, title="Changed during work")
    stale_finish = holder.call(f"{shared}/finish", expected=409, **run_data, fence=1, revision=4)
    assert stale_finish == {"error": "revision"}
    task = alice.call("boards/shared/snapshot")[0]
    assert (task["state"], task["holder"], task["revision"]) == ("in_progress", runner_id, 5)
    holder.call(f"{shared}/finish", expected=400, **run_data, fence=1, revision="5abc")
    clock.expire_lease()
    holder.close()
    task = alice.call("boards/shared/snapshot")[0]
    assert (task["state"], task["holder"], task["assignee"]) == ("in_progress", None, "bob")
    other_client.call(f"{shared}/start", expected=409, **run_data, revision=5)
    other_client.call(f"{shared}/resume", expected=409, **run_data)
    expired = holder.call(f"{shared}/finish", expected=409, **run_data, fence=1, revision=5)
    assert expired == {"error": "expired or fenced"}
    new = holder.call(f"{shared}/resume", **run_data)
    fenced = holder.call(f"{shared}/finish", expected=409, **run_data, fence=1, revision=5)
    assert fenced == {"error": "expired or fenced"}
    assert holder.call(f"{shared}/finish", **run_data, **new, revision=5) == {"state": "review"}
    assert bob.call("boards/second/snapshot")[0]["title"] == "Second task"
    assert bob.call("boards/second/snapshot")[0]["state"] == "ready"
    alice.call("boards/shared/policy/grant", user="bob", role="manage")
    bob.call(f"{shared}/new", id="T-2", title="Cancel this")
    bob.call(f"{shared}/cancel", id="T-2", revision=1)
    assert alice.call("boards/shared/snapshot")[1]["state"] == "cancelled"
    print("PASS 2: concurrent revisions, assignments, run fencing, reconnect and cancellation")


def chat(alice, bob, another_bob, manager):
    private = "boards/shared/private"
    public = "boards/shared/public"
    alice.call(f"{private}/append", body="Alice conversation")
    bob.call(f"{private}/append", body="Original Bob conversation")
    another_bob.call(f"{private}/append", body="Other Bob client")
    migrated = dict(source="import-1", user="bob", client="b", body="Legacy Bob message")
    alice.call(f"{private}/import", expected=403, **migrated)
    migrated["consent"] = bob.call(f"{private}/consent")["consent"]
    inserted = alice.call(f"{private}/import", **migrated)
    assert alice.call(f"{private}/import", **migrated) == inserted
    alice.call(f"{private}/import", expected=403, **{**migrated, "client": "b2"})
    other_consent = another_bob.call(f"{private}/consent")["consent"]
    alice.call(f"{private}/import", expected=409, **{**migrated, "client": "b2", "consent": other_consent})
    alice.call(f"{private}/import", expected=409, **{**migrated, "body": "conflict"})
    assert bob.call(f"{private}/import", **migrated) == inserted
    another_bob.call(f"{private}/import", expected=403, **migrated)
    alice.close()
    bob.close()
    another_bob.close()
    alice_poll = alice.call(f"{private}/poll", after=0, user="bob", client="b")
    assert [record["body"] for record in alice_poll] == ["Alice conversation"]
    bob_poll = bob.call(f"{private}/poll", after=0)
    assert [record["body"] for record in bob_poll] == ["Original Bob conversation", "Legacy Bob message"]
    assert bob_poll[1]["imported"] and bob_poll[1]["author"] is None
    assert bob.call(f"{private}/poll", after=1) == bob_poll[1:]
    assert bob.call(f"{private}/poll", after=2) == []
    other_poll = another_bob.call(f"{private}/poll", after=0)
    assert [record["body"] for record in other_poll] == ["Other Bob client"]
    assert bob.call("boards/second/private/poll", after=0) == []
    bob.call(f"{public}/append", body="Shared hello", author="alice")
    alice.close()
    shared = alice.call(f"{public}/poll", after=0)
    assert [(row["author"], row["body"]) for row in shared] == [("bob", "Shared hello")]
    assert alice.call(f"{public}/poll", after=shared[0]["seq"]) == []
    manager.call(f"{public}/read", expected=403, after=0)
    manager.call(f"{public}/poll", expected=403, after=0)
    assert alice.call("boards/shared/overview")["manager_public_read"] is False
    bob.call("boards/shared/policy/manager-chat", expected=403, enabled=True)
    alice.call("boards/shared/policy/manager-chat", expected=400, enabled="true")
    with clients((alice.host, alice.port), [bob.call("boards/shared/manager/open")["key"]]) as (personal_manager,):
        personal_manager.call(f"{public}/remember", expected=403)
        assert bob.call(f"{private}/shared-context") == []
        alice.call("boards/shared/policy/manager-chat", enabled=True)
        assert bob.call("boards/shared/overview")["manager_public_read"] is True
        for cursor in ("1x", "1e0", 1.0, True, -1):
            personal_manager.call(f"{public}/remember", expected=400, after=cursor)
        expected_context = [{key: row[key] for key in ("seq", "author", "body")} for row in shared]
        assert personal_manager.call(f"{public}/remember", after=0) == expected_context
        assert personal_manager.call(f"{public}/remember") == expected_context
        personal_manager.call("boards/second/public/remember", expected=403)
        personal_manager.call(f"{private}/shared-context", expected=403)
        bob.call(f"{public}/remember", expected=403)
        assert alice.call(f"{private}/shared-context") == []
        assert another_bob.call(f"{private}/shared-context") == []
        assert bob.call("boards/second/private/shared-context") == []
        alice.call("boards/shared/policy/manager-chat", enabled=False)
        personal_manager.call(f"{public}/remember", expected=403)
        alice.call("boards/second/public/append", body="Second board message")
        assert bob.call(f"{private}/shared-context") == expected_context
        assert bob.call(f"{private}/poll", after=0) == bob_poll
    for invalid_body in ("", " \n ", "x" * 4001):
        alice.call(f"{public}/append", expected=400, body=invalid_body)
    alice.call("boards/shared/policy/manager-chat", enabled=True)
    assert manager.call(f"{public}/read", after=0) == shared
    assert manager.call(f"{public}/poll", after=0) == shared
    assert manager.call(f"{public}/poll", after=shared[0]["seq"]) == []
    manager.call("boards/second/public/poll", expected=403, after=0)
    manager.call(f"{private}/poll", expected=403, after=0)
    manager.call(f"{public}/append", expected=403, body="Outside turn scope")
    manager.call(f"{public}/poll", after=0)
    connected = manager.sock
    assert connected is not None
    assert [row["body"] for row in bob.call("boards/second/public/poll", after=0)] == ["Second board message"]
    alice.call("boards/shared/policy/manager-chat", enabled=False)
    assert manager.sock is connected
    manager.call(f"{public}/poll", expected=403, after=0, context="participant")
    manager.call(f"{public}/read", expected=403, after=0)
    assert bob.call(f"{public}/read", after=0) == shared
    assert bob.call(f"{public}/poll", after=0) == shared
    print("PASS 3: private and common chat, cursor recovery, import ownership and manager grant")


def auto_lifecycle(alice, bob, clock):
    shared = "boards/shared/auto"
    second = "boards/second/auto"
    lease_a = alice.call(f"{shared}/acquire")
    lease_b = alice.call(f"{second}/acquire")
    bob.call(f"{shared}/acquire", expected=409)
    bob.call(f"{second}/acquire", expected=403)
    alice.call(f"{shared}/claim", **lease_a, item="next")
    alice.call(f"{second}/claim", **lease_b, item="next")
    transfer = alice.call(f"{shared}/transfer", user="bob", client="b")
    alice.call(f"{shared}/finish", expected=409, **lease_a, item="next")
    bob.call(f"{shared}/claim", expected=409, **transfer, item="next")
    alice.call(f"{second}/finish", **lease_b, item="next")
    bob.call(f"{shared}/renew", **transfer)
    bob.call(f"{shared}/claim", **transfer, item="interrupted")
    bob.close()
    clock.expire_lease()
    bob.call(f"{shared}/finish", expected=409, **transfer, item="interrupted")
    new = alice.call(f"{shared}/acquire")
    alice.call(f"{shared}/claim", expected=409, **new, item="interrupted")
    alice.call(f"{shared}/claim", **new, item="fresh")
    alice.call(f"{shared}/finish", **new, item="fresh")
    print("PASS 4: per-board automation, transfer, expiry and durable deduplication")


def revoke(alice, bob, manager):
    alice.call("boards/shared/policy/grant", user="bob", role="execute")
    bob.call("boards/shared/tasks/new", expected=403, id="denied", title="Demoted client")
    assert bob.call("boards/shared/private/poll", after=0)
    connected = bob.sock
    assert connected is not None
    alice.call("boards/shared/policy/manager-chat", enabled=True)
    assert manager.call("boards/shared/public/poll", after=0)
    alice.call("boards/shared/policy/revoke", user="bob")
    assert bob.sock is connected
    bob.call("boards/shared/private/poll", expected=404, after=0)
    bob.call("boards/shared/public/poll", expected=404, after=0)
    bob.call("boards/shared/snapshot", expected=404)
    manager.call("boards/shared/public/poll", expected=404, after=0)
    bob.call("boards/shared/private/shared-context", expected=404)
    assert bob.call("boards") == [{"board_id": "second", "role": "execute"}]
    assert bob.call("boards/second/snapshot")[0]["id"] == "T-1"
    print("PASS 5: role changes and access revocation on an established connection")


def run_scenarios(path):
    tokens = initialize_fixture(path)
    clock = Clock()
    with serve(path, clock) as address, clients(address, tokens) as (alice, bob, another_bob):
        with clients(address, ["invalid-key"]) as (invalid_key,):
            invalid_key.call("boards", expected=401)
        bob.call("boards/bad.id/snapshot", expected=400)
        create_boards(alice, bob)
        card_lifecycle(alice, bob, another_bob, clock)
        turn_key = issue_manager_turn_key(path, "shared", "bob", "b", clock())
        expired_key = issue_manager_turn_key(path, "shared", "bob", "b", clock() - MANAGER_TURN_SECONDS)
        with clients(address, [turn_key, expired_key]) as (manager, expired_manager):
            expired_manager.call("boards/shared/public/poll", expected=401, after=0)
            chat(alice, bob, another_bob, manager)
            auto_lifecycle(alice, bob, clock)
            revoke(alice, bob, manager)
    with serve(path, clock) as address, clients(address, tokens) as (alice, bob, _):
        assert alice.call("boards/shared/snapshot")[0]["state"] == "review"
        assert bob.call("boards") == [{"board_id": "second", "role": "execute"}]
        lease = alice.call("boards/shared/auto/transfer", user="alice", client="a")
        alice.call("boards/shared/auto/claim", expected=409, **lease, item="interrupted")
        assert len(alice.call("boards/shared/public/poll", after=0)) == 1
        alice.call("boards/shared/policy/grant", user="bob", role="execute")
        assert [row["body"] for row in bob.call("boards/shared/private/shared-context")] == ["Shared hello"]
    if isinstance(path, Path):
        with sqlite3.connect(path) as database:
            assert database.execute("PRAGMA quick_check").fetchone()[0] == "ok"
            assert database.execute("PRAGMA foreign_key_check").fetchall() == []
        database.close()
    print("PASS 6: server restart kept state, rights, chat, queue markers and valid storage")
