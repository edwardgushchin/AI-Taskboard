"""Exercise the proposed local DDL without reading a project board."""

from contextlib import closing
from pathlib import Path
import sqlite3


SCHEMA = Path(__file__).resolve().parents[2] / "docs/explanation/board-storage.sql"


def expect_constraint(db, statement, parameters=()):
    try:
        db.execute(statement, parameters)
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Expected a constraint violation: {statement}")


def import_card(db, source_key, digest):
    db.execute("BEGIN IMMEDIATE")
    try:
        previous = db.execute(
            "SELECT sha256 FROM migration_source WHERE kind = 'card' AND source_key = ?",
            (source_key,),
        ).fetchone()
        if previous is not None:
            if previous[0] != digest:
                raise ValueError("Source changed")
        else:
            db.execute(
                "INSERT INTO card VALUES (?, 1, 'ready', 0, 0, '{}')",
                (source_key,),
            )
            db.execute(
                "INSERT INTO migration_source VALUES ('card', ?, ?, 0)",
                (source_key, digest),
            )
        db.execute("COMMIT")
    except (sqlite3.Error, ValueError):
        db.execute("ROLLBACK")
        raise
    return previous is None


def check(db):
    db.executescript(SCHEMA.read_text(encoding="utf-8"))
    assert db.execute("PRAGMA user_version").fetchone() == (1,)

    assert import_card(db, "T-0001", "a" * 64)
    assert not import_card(db, "T-0001", "a" * 64)
    try:
        import_card(db, "T-0001", "b" * 64)
    except ValueError:
        pass
    else:
        raise AssertionError("Changed source was accepted")
    expect_constraint(db, "INSERT INTO card_event VALUES ('missing', 1, '{}')")
    db.execute("INSERT INTO card_event VALUES ('T-0001', 1, '{}')")
    expect_constraint(db, "INSERT INTO card_event VALUES ('T-0001', 1, '{}')")
    expect_constraint(db, "INSERT INTO card_event VALUES ('T-0001', 2, '{invalid')")
    db.execute("INSERT INTO card_event VALUES ('T-0001', 2, '{}')")

    intent = """INSERT INTO pending_operation VALUES
        (?, 'T-0001', 'T-0001', 'start', ?, 1, 'prepared', 0, 0, '{}')"""
    db.execute(intent, ("op-1", "request-1"))
    expect_constraint(db, intent, ("op-2", "request-2"))
    db.execute("BEGIN")
    db.execute("UPDATE pending_operation SET state = 'done' WHERE id = 'op-1'")
    db.execute("ROLLBACK")
    expect_constraint(db, intent, ("op-2", "request-2"))
    db.execute("UPDATE pending_operation SET state = 'done' WHERE id = 'op-1'")
    expect_constraint(db, intent, ("op-replay", "request-1"))
    db.execute(intent, ("op-2", "request-2"))

    db.executemany(
        "INSERT INTO manager_run VALUES (?, ?, 'chat', NULL, 0, 1, '{}')",
        [("a", 10), ("b", 10), ("c", 11)],
    )
    page = """SELECT id FROM manager_run
        WHERE (started_ms, id) < (?, ?)
        ORDER BY started_ms DESC, id DESC LIMIT 2"""
    assert db.execute(page, (11, "c")).fetchall() == [("b",), ("a",)]
    plan = db.execute("EXPLAIN QUERY PLAN " + page, (11, "c")).fetchall()
    assert any("manager_recent" in row[-1] for row in plan), plan

    db.execute("INSERT INTO reviewer_attempt VALUES ('T-0001', 'attempt', 1, 1, '{}')")
    expect_constraint(db, "INSERT INTO reviewer_attempt VALUES ('T-0001', 'other', 1, 1, '{}')")
    db.execute("INSERT INTO reviewer_attempt VALUES ('T-0001', 'other', 2, 1, '{}')")
    expect_constraint(db, "INSERT INTO stage_session VALUES ('T-0001', 'other', 'stage')")
    db.execute("INSERT INTO stage_session VALUES ('T-0001', 'review', 'stage')")
    db.execute(
        "INSERT INTO stage_item VALUES ('T-0001', 'review', 'stage', 'thread', 'item', '', 1, '{}')"
    )
    expect_constraint(db, "INSERT INTO manager_usage_report VALUES ('run', -1, 0, '{}')")
    db.execute("INSERT INTO manager_usage_report VALUES ('run', 1, 0, '{}')")
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)


if __name__ == "__main__":
    with closing(sqlite3.connect(":memory:", autocommit=True)) as connection:
        check(connection)
    print(f"Local DDL checks passed (SQLite {sqlite3.sqlite_version})")
