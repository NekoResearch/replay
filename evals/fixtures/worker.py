import json
import time

import db_ops
import redis_min

SCENARIO = db_ops.load_scenario()
NAME = SCENARIO["scenario"]
BUG = bool(SCENARIO.get("bug"))


def process_job(raw):
    job = json.loads(raw)
    scenario = job.get("scenario", NAME)
    ticket = str(job["id"])
    if scenario == "dist-job" and BUG:
        return
    if scenario == "dist-recover" and BUG:
        return
    attempts = int(redis_min.redis_cmd("INCR", f"attempts:{ticket}"))
    retry_scenarios = ("dist-retry", "dist-backoff", "dist-combined")
    if (scenario in retry_scenarios and ticket in ("retry", "backoff")
            and attempts < 2 and not BUG):
        if scenario == "dist-backoff":
            time.sleep(0.15)
        redis_min.redis_cmd("RPUSH", "jobs", raw)
        return
    result = {"status": "done", "attempts": attempts}
    redis_min.redis_cmd("SET", f"result:{ticket}", json.dumps(result))
    if scenario in ("dist-order", "dist-combined"):
        redis_min.redis_cmd("RPUSH", "done", str(job.get("order", ticket)))
        redis_min.redis_cmd("INCR", "done:count")
    redis_min.redis_cmd("INCR", f"job:{ticket}:count")


def main():
    if not (BUG and NAME in ("dist-downstream", "dist-combined")):
        redis_min.redis_cmd("SET", "worker:heartbeat", "ok")
    deadline = time.monotonic() + 600.0
    while time.monotonic() < deadline:
        raw = redis_min.redis_cmd("LPOP", "jobs")
        if raw is None:
            time.sleep(0.05)
            continue
        try:
            process_job(raw)
        except Exception:
            time.sleep(0.05)


if __name__ == "__main__":
    assert redis_min.HOST, "worker needs a redis host"
    main()
