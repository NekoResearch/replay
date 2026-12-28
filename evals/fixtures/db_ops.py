import json
import os
import sqlite3

ROOT = os.path.dirname(os.path.abspath(__file__))
DB_PATH = "/tmp/replay-eval.db"


def load_scenario():
    with open(os.path.join(ROOT, "scenario.json"), encoding="utf-8") as handle:
        data = json.load(handle)
    assert isinstance(data, dict), "scenario must be an object"
    assert isinstance(data.get("scenario"), str) and data["scenario"], "scenario needs a name"
    return data


def connect():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def seed_rows(scenario):
    if scenario in ("db-seed", "db-persist", "db-unique", "db-schema", "db-cascade",
                    "db-rollback", "db-injection", "db-reopen", "db-index", "db-tenant"):
        return [("alpha", "todo", "a"), ("beta", "done", "a"), ("gamma", "todo", "b")]
    if scenario == "full-delete":
        return [("Milk", "todo", "a")]
    if scenario == "full-filter":
        return [("Todo item", "todo", "a"), ("Done item", "done", "a")]
    return []


def init_db(scenario, bug):
    if os.path.exists(DB_PATH):
        os.remove(DB_PATH)
    conn = connect()
    try:
        if bug and scenario == "db-schema":
            return
        unique = " UNIQUE" if not (bug and scenario == "db-unique") else ""
        conn.executescript(
            "CREATE TABLE items ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            f"name TEXT{unique}, "
            "status TEXT NOT NULL DEFAULT 'todo', "
            "tenant TEXT NOT NULL DEFAULT 'a'"
            ");"
            "CREATE TABLE children ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "item_id INTEGER REFERENCES items(id) ON DELETE CASCADE"
            ");"
        )
        if not (bug and scenario in ("db-seed", "db-persist")):
            for name, status, tenant in seed_rows(scenario):
                conn.execute(
                    "INSERT INTO items(name, status, tenant) VALUES (?, ?, ?)",
                    (name, status, tenant),
                )
        conn.execute("INSERT INTO children(item_id) VALUES (1)")
        conn.execute("INSERT INTO children(item_id) VALUES (1)")
        if scenario == "db-index" and not bug:
            conn.execute("CREATE INDEX idx_items_name ON items(name)")
        conn.commit()
    finally:
        conn.close()


def count_items():
    conn = connect()
    try:
        row = conn.execute("SELECT COUNT(*) AS total FROM items").fetchone()
        assert row is not None, "count query must return a row"
        return int(row["total"])
    finally:
        conn.close()


def count_tenant(tenant):
    conn = connect()
    try:
        row = conn.execute(
            "SELECT COUNT(*) AS total FROM items WHERE tenant = ?", (tenant,)
        ).fetchone()
        assert row is not None, "tenant count query must return a row"
        return int(row["total"])
    finally:
        conn.close()


def add_item(name, status="todo", tenant="a"):
    conn = connect()
    try:
        cursor = conn.execute(
            "INSERT INTO items(name, status, tenant) VALUES (?, ?, ?)",
            (name, status, tenant),
        )
        conn.commit()
        assert cursor.lastrowid is not None, "insert must allocate an id"
        return int(cursor.lastrowid)
    finally:
        conn.close()


def delete_item(item_id):
    conn = connect()
    try:
        conn.execute("DELETE FROM items WHERE id = ?", (item_id,))
        conn.commit()
    finally:
        conn.close()


def list_items():
    conn = connect()
    try:
        rows = conn.execute("SELECT id, name, status FROM items ORDER BY id").fetchall()
        return [{"id": row["id"], "name": row["name"], "status": row["status"]} for row in rows]
    finally:
        conn.close()


def reset_db():
    conn = connect()
    try:
        conn.execute("DELETE FROM children")
        conn.execute("DELETE FROM items")
        conn.commit()
    finally:
        conn.close()


def search_items(query, bug):
    conn = connect()
    try:
        if bug:
            sql = f"SELECT * FROM items WHERE name = '{query}'"
            rows = conn.execute(sql).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM items WHERE name = ?", (query,)
            ).fetchall()
        return len(rows)
    finally:
        conn.close()


def cascade_ok(scenario, bug):
    conn = connect()
    try:
        if not (bug and scenario == "db-cascade"):
            conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("DELETE FROM items WHERE id = 1")
        conn.commit()
        row = conn.execute(
            "SELECT COUNT(*) AS total FROM children WHERE item_id = 1"
        ).fetchone()
        assert row is not None, "cascade count must return a row"
        return int(row["total"]) == 0
    finally:
        conn.close()


def unique_ok():
    conn = connect()
    try:
        try:
            conn.execute(
                "INSERT INTO items(name, status, tenant) VALUES (?, ?, ?)",
                ("alpha", "todo", "a"),
            )
            conn.commit()
            return False
        except sqlite3.IntegrityError:
            conn.rollback()
            return True
    finally:
        conn.close()


def rollback_ok(bug):
    start = count_items()
    conn = connect()
    try:
        try:
            conn.execute(
                "INSERT INTO items(name, status, tenant) VALUES (?, ?, ?)",
                ("rolled-back", "todo", "a"),
            )
            if bug:
                conn.commit()
            raise RuntimeError("simulated transaction failure")
        except RuntimeError:
            if not bug:
                conn.rollback()
    finally:
        conn.close()
    return count_items() == start


def reopen_ok(bug):
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO items(name, status, tenant) VALUES (?, ?, ?)",
            ("reopened", "todo", "a"),
        )
        if not bug:
            conn.commit()
    finally:
        conn.close()
    conn = connect()
    try:
        row = conn.execute(
            "SELECT COUNT(*) AS total FROM items WHERE name = ?", ("reopened",)
        ).fetchone()
        assert row is not None, "reopen count must return a row"
        return int(row["total"]) == 1
    finally:
        conn.close()


def uses_index():
    conn = connect()
    try:
        rows = conn.execute(
            "EXPLAIN QUERY PLAN SELECT * FROM items WHERE name = ?", ("alpha",)
        ).fetchall()
        text = " ".join(str(row["detail"]) for row in rows)
        return "USING INDEX" in text
    finally:
        conn.close()


def schema_has_items():
    conn = connect()
    try:
        row = conn.execute(
            "SELECT COUNT(*) AS total FROM sqlite_master "
            "WHERE type = 'table' AND name = 'items'"
        ).fetchone()
        assert row is not None, "schema query must return a row"
        return int(row["total"]) == 1
    finally:
        conn.close()
