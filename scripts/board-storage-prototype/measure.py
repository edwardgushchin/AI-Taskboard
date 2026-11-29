"""Compare identical synthetic payloads and measure real loopback requests."""

from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from time import perf_counter, sleep
import json
import math
import os
import platform
import sqlite3
import sys

from scenarios import clients, initialize_fixture, run_scenarios
from server import connect, serve


PROFILES = (("moderate", 512, 24, 240), ("large", 3000, 96, 800))
PAGE = 50
READS = 24
WRITES = 24


def packed(data):
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def words(identity):
    suffix = sha256(identity.encode("ascii")).hexdigest()
    return ("Synthetic entry " + identity + " / " + suffix + " ") * 5


def fixture(tasks, threads, messages):
    cards = [
        {"id": f"T-{index:06}", "revision": 1, "state": "ready", "title": words(f"task-{index}")}
        for index in range(tasks)
    ]
    transcripts = [
        [
            {"seq": seq, "role": "user", "text": words(f"chat-{index}-{seq}")}
            for seq in range(1, messages + 1)
        ]
        for index in range(threads)
    ]
    return cards, transcripts


def atomic_json(path, document):
    # Each benchmark writer has a distinct file. Flush material before replacement.
    temporary = path.with_suffix(".tmp")
    with temporary.open("wb") as output:
        output.write(packed(document))
        output.flush()
        os.fsync(output.fileno())
    for attempt in range(100):
        try:
            temporary.replace(path)
            return
        except PermissionError:
            # Windows readers can briefly inhibit replacement of an open file.
            if attempt == 99:
                raise
            sleep(0.001)


class FileStorage:
    def __init__(self, path, cards, transcripts):
        self.cards = path / "cards"
        self.chats = path / "chats"
        self.cards.mkdir(parents=True)
        self.chats.mkdir()
        for card in cards:
            (self.cards / (card["id"] + ".json")).write_bytes(packed(card))
        for index, messages in enumerate(transcripts):
            (self.chats / f"{index}.json").write_bytes(packed(messages))

    def snapshot(self):
        return [json.loads(path.read_bytes()) for path in sorted(self.cards.glob("T-*.json"))]

    def history(self, thread):
        return list(reversed(json.loads((self.chats / f"{thread}.json").read_bytes())[-PAGE:]))

    def update(self, card_id, thread, seq):
        path = self.cards / (card_id + ".json")
        card = json.loads(path.read_bytes())
        card["revision"] += 1
        atomic_json(path, card)
        path = self.chats / f"{thread}.json"
        messages = json.loads(path.read_bytes())
        messages.append(new_message(seq))
        atomic_json(path, messages)


def new_message(seq):
    return {"seq": seq, "role": "assistant", "text": words(f"write-{seq}")}


class SqlStorage:
    def __init__(self, path, cards, transcripts):
        self.path = path
        with closing(connect(path)) as db, db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript(
                """
                CREATE TABLE cards (id TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
                CREATE TABLE chats (
                    thread INTEGER NOT NULL, seq INTEGER NOT NULL, body BLOB NOT NULL,
                    PRIMARY KEY (thread, seq)
                ) WITHOUT ROWID;
                """
            )
            db.execute("BEGIN IMMEDIATE")
            db.executemany("INSERT INTO cards VALUES (?, ?)", [(row["id"], packed(row)) for row in cards])
            db.executemany(
                "INSERT INTO chats VALUES (?, ?, ?)",
                ((thread, row["seq"], packed(row)) for thread, rows in enumerate(transcripts) for row in rows),
            )

    def snapshot(self):
        with closing(connect(self.path)) as db:
            return [json.loads(row[0]) for row in db.execute("SELECT body FROM cards ORDER BY id")]

    def history(self, thread):
        with closing(connect(self.path)) as db:
            return [
                json.loads(row[0])
                for row in db.execute(
                    "SELECT body FROM chats WHERE thread = ? ORDER BY seq DESC LIMIT ?", (thread, PAGE)
                )
            ]

    def update(self, card_id, thread, seq):
        with closing(connect(self.path)) as db, db:
            db.execute("PRAGMA synchronous = FULL")
            db.execute("BEGIN IMMEDIATE")
            card = json.loads(db.execute("SELECT body FROM cards WHERE id = ?", (card_id,)).fetchone()[0])
            card["revision"] += 1
            db.execute("UPDATE cards SET body = ? WHERE id = ?", (packed(card), card_id))
            db.execute("INSERT INTO chats VALUES (?, ?, ?)", (thread, seq, packed(new_message(seq))))


def timed(operation, *arguments, **keywords):
    start = perf_counter()
    result = operation(*arguments, **keywords)
    return (perf_counter() - start) * 1000, result


def read_series(operation, *arguments, **keywords):
    return [timed(operation, *arguments, **keywords)[0] for _ in range(READS)]


def metrics(operation, label, samples):
    sorted_samples = sorted(samples)
    quantile = lambda probability: sorted_samples[math.ceil(probability * len(sorted_samples)) - 1]
    print(f"| {operation} | {label} | {len(samples)} | {quantile(0.5):.3f} | {quantile(0.95):.3f} |")


def pair(operation):
    barriers = [Barrier(2) for _ in range(WRITES)]

    def call(worker):
        samples = []
        for index, barrier in enumerate(barriers):
            barrier.wait(timeout=15)
            samples.append(timed(operation, worker, index)[0])
        return samples

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(call, 0)
        second = pool.submit(call, 1)
        return first.result() + second.result()


def report_local(path, profile):
    label, task_count, thread_count, rows = profile
    cards, transcripts = fixture(task_count, thread_count, rows)
    path.mkdir()
    json_storage = FileStorage(path / "json", cards, transcripts)
    sql_storage = SqlStorage(path / "local.sqlite", cards, transcripts)
    digest = sha256(packed([cards, transcripts])).hexdigest()
    file_list = list((path / "json").rglob("*.json"))
    json_size = sum(file.stat().st_size for file in file_list)
    sqlite_size = sum(file.stat().st_size for file in path.glob("local.sqlite*"))
    print(f"\n{label}: {task_count} cards, {thread_count} threads, {rows} entries/thread; payload SHA-256 {digest}")
    print(f"JSON {json_size} bytes ({len(file_list)} files); SQLite {sqlite_size} bytes after last connection closed")
    print("| Operation | Storage | n | p50 ms | p95 ms |")
    print("| --- | --- | ---: | ---: | ---: |")
    for storage, name in ((json_storage, "JSON"), (sql_storage, "SQLite")):
        first_ms, snapshot = timed(storage.snapshot)
        assert snapshot == cards
        print(f"| First snapshot | {name} | 1 | {first_ms:.3f} | {first_ms:.3f} |")
        metrics("Snapshot", name, read_series(storage.snapshot))
        assert storage.history(0) == list(reversed(transcripts[0][-PAGE:]))
        metrics("Latest 50", name, read_series(storage.history, 0))
        concurrent = pair(lambda worker, index: storage.update(cards[worker]["id"], worker, rows + index + 1))
        metrics("2 writers, card + history entry", name, concurrent)
        assert storage.snapshot()[0]["revision"] == WRITES + 1
        assert storage.snapshot()[1]["revision"] == WRITES + 1
        for thread in (0, 1):
            assert [row["seq"] for row in storage.history(thread)] == list(
                range(rows + WRITES, rows + WRITES - PAGE, -1)
            )
    assert json_storage.snapshot() == sql_storage.snapshot()
    for thread in (0, 1):
        assert json_storage.history(thread) == sql_storage.history(thread)


def report_http(path, profile):
    label, task_count, thread_count, rows = profile
    tokens = initialize_fixture(path)
    cards, transcripts = fixture(task_count, thread_count, rows)
    with serve(path) as address, clients(address, tokens[:2]) as (alice, bob):
        alice.call("boards/new", id="shared")
        alice.call("boards/shared/policy/grant", user="bob", role="manage")
        with closing(connect(path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.executemany(
                "INSERT INTO tasks (board_id, id, title) VALUES ('shared', ?, ?)",
                ((card["id"], card["title"]) for card in cards),
            )
            for user, client, messages in zip(("alice", "bob"), ("a", "b"), transcripts[:2]):
                db.executemany(
                    """INSERT INTO events (board_id, stream, owner_user, owner_client, seq, author, body)
                       VALUES ('shared', 'private', ?, ?, ?, ?, ?)""",
                    ((user, client, row["seq"], user, row["text"]) for row in messages),
                )
        snapshot = "boards/shared/snapshot"
        poll = "boards/shared/private/poll"
        assert len(alice.call(snapshot)) == task_count
        assert len(alice.call(poll, after=rows - PAGE)) == PAGE
        print(f"\nHTTP {label}: {task_count} cards, 2 active private feeds, {rows} entries/feed")
        print("| Operation | Transport | n | p50 ms | p95 ms |")
        print("| --- | --- | ---: | ---: | ---: |")
        metrics("Snapshot", "HTTP", read_series(alice.call, snapshot))
        metrics("Catch up 50", "HTTP", read_series(alice.call, poll, after=rows - PAGE))
        peers = (alice, bob)

        def edit(worker, index):
            return peers[worker].call(
                "boards/shared/tasks/edit", id=cards[worker]["id"], revision=index + 1, title=words(f"edit-{index}")
            )

        metrics("2 writers, card edit", "HTTP", pair(edit))
        metrics("2 writers, private append", "HTTP", pair(
            lambda worker, index: peers[worker].call(
                "boards/shared/private/append", body=words(f"append-{index}")
            )
        ))
        assert [row["revision"] for row in alice.call(snapshot)[:2]] == [WRITES + 1] * 2
        for client in peers:
            assert len(client.call(poll, after=rows)) == WRITES


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--scenarios-only", action="store_true")
    arguments = parser.parse_args()
    print(f"{platform.platform()} | Python {sys.version.split()[0]} | SQLite {sqlite3.sqlite_version}")
    with TemporaryDirectory(prefix="taskboard-storage-") as folder:
        root = Path(folder)
        run_scenarios(root / "scenarios.sqlite")
        if not arguments.scenarios_only:
            for profile in PROFILES:
                report_local(root / profile[0], profile)
                report_http(root / (profile[0] + "-http.sqlite"), profile)
    assert not root.exists()
    print("\nPASS: temporary directory removed")


if __name__ == "__main__":
    main()
