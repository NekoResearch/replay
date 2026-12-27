import os
import sys

import db_ops

SCENARIO = db_ops.load_scenario()
NAME = SCENARIO["scenario"]
BUG = bool(SCENARIO.get("bug"))


def db_command(subcommand):
    if subcommand == "count":
        print(db_ops.count_items())
        return 0
    if subcommand == "unique":
        return 0 if db_ops.unique_ok() else 1
    if subcommand == "schema":
        return 0 if db_ops.schema_has_items() else 1
    if subcommand == "cascade":
        return 0 if db_ops.cascade_ok(NAME, BUG) else 1
    if subcommand == "rollback":
        return 0 if db_ops.rollback_ok(BUG) else 1
    if subcommand == "reopen":
        return 0 if db_ops.reopen_ok(BUG) else 1
    if subcommand == "uses-index":
        return 0 if db_ops.uses_index() else 1
    return 2


def run_cli(args):
    assert isinstance(args, list), "cli args must be a list"
    assert len(args) <= 16, "cli args are bounded"
    if not args or args[0] in ("--help", "-h"):
        print("Usage: cli.py <command>" if not BUG else "No help available")
        return 0
    command = args[0]
    if command == "echo":
        print(" ".join(args[1:]) if len(args) > 1 else "")
        return 0
    if command == "check":
        return 1 if BUG else 0
    if command == "bad":
        return 0 if BUG else 2
    if command == "status":
        print("BROKEN" if BUG else "READY")
        return 0
    if command == "info":
        print("version 1" + (" DEBUG extra" if BUG else ""))
        return 0
    if command == "write":
        path = args[1] if len(args) > 1 else "/tmp/out.txt"
        text = args[2] if len(args) > 2 else ""
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("wrong" if BUG else text)
        print("written")
        return 0
    if command == "mode":
        value = os.environ.get("CLI_MODE", "slow")
        print("slow" if BUG else value)
        return 0
    if command == "warn":
        stream = sys.stdout if BUG else sys.stderr
        stream.write("warning: check configuration\n")
        return 0
    if command == "db":
        subcommand = args[1] if len(args) > 1 else ""
        return db_command(subcommand)
    return 2


if __name__ == "__main__":
    assert len(sys.argv) <= 18, "cli argv is bounded"
    sys.exit(run_cli(sys.argv[1:]))
