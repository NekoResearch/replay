import json
import os
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import db_ops
import redis_min

SCENARIO = db_ops.load_scenario()
NAME = SCENARIO["scenario"]
BUG = bool(SCENARIO.get("bug"))
MODE_SOURCE = os.environ.get("MODE_SOURCE", "real")
EXPECTED_USER = os.environ.get("EXPECTED_USER", "ada")
EXPECTED_PASSWORD = os.environ.get("EXPECTED_PASSWORD", "pw")
VERSION_FILE = "/app/version.txt"
db_ops.init_db(NAME, BUG)


def bug_for(*names):
    assert all(isinstance(name, str) and name for name in names), "bug names must be strings"
    return BUG and NAME in names


def html_response(status, body):
    return status, "text/html; charset=utf-8", body


def json_response(status, payload):
    return status, "application/json", payload


def page(title, body, script=""):
    assert isinstance(title, str) and title, "page needs a title"
    assert isinstance(body, str) and body, "page needs a body"
    return (
        "<!doctype html><html><head><meta charset='utf-8'>"
        f"<title>{title}</title></head><body>{body}"
        f"<script>{script}</script></body></html>"
    )


def backend_route(path, query):
    if path == "/api/ping":
        ok = not bug_for("backend-ping")
        return json_response(200 if ok else 503, {"ok": ok})
    if path == "/api/profile":
        role = (
            "guest"
            if bug_for("backend-json", "backend-combined", "combo-multi-direction")
            else "admin"
        )
        return json_response(200, {"user": {"name": "Ada", "role": role}})
    if path == "/api/missing/999":
        status = 200 if bug_for("backend-not-found") else 404
        return json_response(status, {"error": "missing"})
    if path == "/api/validate":
        status = 200 if bug_for("backend-validation") else 400
        return json_response(status, {"error": "name required"})
    if path == "/api/admin/denied":
        status = 200 if bug_for("backend-auth") else 403
        return json_response(status, {"allowed": status == 200})
    if path == "/api/items":
        page_no = 1 if bug_for("backend-pagination") else 2
        return json_response(200, {"page": page_no, "count": 1, "items": ["beta"]})
    if path == "/api/items/sorted":
        first = "zeta" if bug_for("backend-sorting") else "alpha"
        return json_response(200, {"first": first, "ordered": ["alpha", "beta", "gamma"]})
    if path == "/api/jobs/job-1":
        job_id = "job-2" if bug_for("backend-idempotency") else "job-1"
        return json_response(200, {"id": job_id, "status": "queued"})
    if path == "/api/status":
        status = 500 if bug_for("backend-degraded") else 503
        return json_response(status, {"status": "degraded"})
    return None


def redis_enqueue(job_id, order=None):
    payload = {"id": job_id, "scenario": NAME}
    if order is not None:
        payload["order"] = order
    redis_min.redis_cmd("RPUSH", "jobs", json.dumps(payload))


def wait_redis_result(job_id, timeout=4.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        raw = redis_min.redis_cmd("GET", f"result:{job_id}")
        if raw is not None:
            return json.loads(raw)
        time.sleep(0.05)
    return None


def dist_order_response():
    order = ["c", "b", "a"] if bug_for("dist-order", "dist-combined") else ["a", "b", "c"]
    for item in order:
        redis_enqueue(f"order-{item}", item)
    deadline = time.monotonic() + 4.0
    count = 0
    while time.monotonic() < deadline:
        count = int(redis_min.redis_cmd("GET", "done:count") or 0)
        if count >= 3:
            break
        time.sleep(0.05)
    first = redis_min.redis_cmd("LPOP", "done") if count >= 3 else None
    return json_response(200, {"first": first or "missing", "count": count})


def dist_dedupe_response():
    for _ in range(2):
        fresh = redis_min.redis_cmd("SET", "seen:dup", "1", "NX")
        if fresh == "OK" or bug_for("dist-dedupe"):
            redis_enqueue("dup")
    wait_redis_result("dup")
    time.sleep(0.2)
    count = int(redis_min.redis_cmd("GET", "job:dup:count") or 0)
    return json_response(200, {"count": count})


def dist_route(path, query):
    if not path.startswith("/api/dist/"):
        return None
    ticket = path[len("/api/dist/"):]
    if ticket == "job":
        redis_enqueue("job")
        result = wait_redis_result("job")
        if result is None:
            return json_response(503, {"status": "timeout"})
        return json_response(200, result)
    if ticket in ("retry", "backoff"):
        redis_enqueue(ticket)
        result = wait_redis_result(ticket)
        if result is None:
            return json_response(503, {"status": "timeout"})
        return json_response(200, result)
    if ticket == "order":
        return dist_order_response()
    if ticket == "dedupe":
        return dist_dedupe_response()
    if ticket == "cache":
        if bug_for("dist-cache"):
            return json_response(200, {"source": "api", "value": "42"})
        redis_min.redis_cmd("SET", "cache:value", "42")
        value = redis_min.redis_cmd("GET", "cache:value")
        return json_response(200, {"source": "cache", "value": value})
    if ticket == "downstream":
        deadline = time.monotonic() + 1.5
        state = "down"
        while time.monotonic() < deadline:
            if redis_min.redis_cmd("GET", "worker:heartbeat") == "ok":
                state = "ok"
                break
            time.sleep(0.05)
        return json_response(200, {"downstream": state})
    if ticket == "eventual":
        if bug_for("dist-eventual"):
            return json_response(200, {"status": "pending"})
        redis_enqueue("eventual")
        result = wait_redis_result("eventual")
        return json_response(200, result or {"status": "pending"})
    if ticket == "recover":
        redis_enqueue("recover")
        result = wait_redis_result("recover", 1.5)
        if result is None:
            return json_response(200, {"recovered": False, "status": "missing"})
        return json_response(200, {"recovered": True, "status": result["status"]})
    return json_response(404, {"error": "unknown dist endpoint"})


def db_route(path, query):
    if path == "/api/db/summary":
        return json_response(200, {"count": db_ops.count_items()})
    if path == "/api/db/search":
        term = query.get("q", [""])[0]
        count = db_ops.search_items(term, bug_for("db-injection"))
        return json_response(200, {"count": count})
    if path == "/api/db/tenant/a":
        count = db_ops.count_items() if bug_for("db-tenant") else db_ops.count_tenant("a")
        return json_response(200, {"count": count})
    return None


def list_html(items, include_delete=False, filter_mode=False):
    if filter_mode:
        return (
            "<button id='filter' type='button' onclick='toggleFilter()'>Show done</button>"
            "<ul><li id='todo'>Todo item</li><li id='done'>Done item</li></ul>"
        )
    rows = []
    for item in items:
        name = item["name"]
        if include_delete:
            rows.append(
                f"<li id='item-{item['id']}'>{name} "
                f"<button type='button' onclick='removeItem({item['id']})'>Delete</button></li>"
            )
        else:
            rows.append(f"<li>{name}</li>")
    return f"<ul id='list'>{''.join(rows)}</ul>"


def store_script(empty_message):
    return (
        "async function addItem(){"
        "const input=document.getElementById('item');"
        "const name=input.value.trim();"
        "if(!name){document.getElementById('message').textContent='"
        + empty_message
        + "';return;}"
        "const res=await fetch('/api/items',{method:'POST',"
        "headers:{'content-type':'application/json'},body:JSON.stringify({name:name})});"
        "if(res.ok){const li=document.createElement('li');li.textContent=name;"
        "document.getElementById('list').appendChild(li);input.value='';}"
        "else{document.getElementById('message').textContent='Add failed';}"
        "}"
    )


def store_page(include_delete=False):
    items = db_ops.list_items()
    heading = "Store unavailable" if bug_for("full-home") else "Store ready"
    if include_delete:
        body = f"<h1>{heading}</h1>" + list_html(items, include_delete=True)
        script = (
            "async function removeItem(id){"
            "const res=await fetch('/api/items/'+id,{method:'DELETE'});"
            "if(res.ok){const row=document.getElementById('item-'+id);if(row){row.remove();}}"
            "}"
        )
        return page("Store", body, script)
    empty = "Added" if bug_for("full-validation") else "Name required"
    body = (
        f"<h1>{heading}</h1>"
        "<input id='item' aria-label='Item name'>"
        "<button id='add' type='button' onclick='addItem()'>Add item</button>"
        + list_html(items)
        + "<div id='message'></div>"
    )
    return page("Store", body, store_script(empty))


def frontend_basic_page():
    if NAME == "frontend-landing":
        text = "Broken" if BUG else "Welcome"
        return html_response(200, page("Landing", f"<h1>{text}</h1>"))
    if NAME == "frontend-click":
        out = "Failed" if BUG else "Loaded"
        script = (
            "document.getElementById('btn').onclick=function(){"
            f"document.getElementById('out').textContent='{out}';"
            "};"
        )
        body = "<button id='btn' type='button'>Load status</button><div id='out'>Idle</div>"
        return html_response(200, page("Click", body, script))
    if NAME == "frontend-form":
        result = "Thanks" if BUG else "Invalid email"
        script = (
            "document.getElementById('submit').onclick=function(){"
            "const v=document.getElementById('email').value;"
            "document.getElementById('out').textContent="
            f"v.indexOf('@')>=0?'Thanks':'{result}';"
            "};"
        )
        body = (
            "<input id='email' aria-label='Email'>"
            "<button id='submit' type='button'>Submit</button><div id='out'></div>"
        )
        return html_response(200, page("Form", body, script))
    if NAME == "frontend-back":
        text = "Broken home" if BUG else "Home page"
        return html_response(200, page("Home", f"<h1>{text}</h1>"))
    return None


def frontend_stateful_page():
    if NAME == "frontend-persist":
        read_key = "eval-name-bad" if BUG else "eval-name"
        write_key = "eval-name"
        script = (
            f"function show(){{const v=localStorage.getItem('{read_key}');"
            "document.getElementById('out').textContent=v?'Saved: '+v:'Nothing saved';}"
            "document.getElementById('save').onclick=function(){"
            f"localStorage.setItem('{write_key}',document.getElementById('name').value);show();}};"
            "show();"
        )
        body = (
            "<input id='name' aria-label='Name'>"
            "<button id='save' type='button'>Save</button><div id='out'>Nothing saved</div>"
        )
        return html_response(200, page("Persist", body, script))
    if NAME == "frontend-enter":
        result = "" if BUG else "Submitted "
        script = (
            "document.getElementById('query').addEventListener('keydown',function(e){"
            "if(e.key==='Enter'){document.getElementById('out').textContent="
            f"'{result}'+document.getElementById('query').value;}});"
        )
        body = "<input id='query' aria-label='Query'><div id='out'></div>"
        return html_response(200, page("Enter", body, script))
    if NAME == "frontend-modal":
        result = "Cancelled" if BUG else "Confirmed"
        script = (
            "document.getElementById('open').onclick=function(){"
            "const m=document.getElementById('modal');m.style.display='block';"
            "m.innerHTML=\"<button id='confirm' type='button'>Confirm</button>\";"
            "document.getElementById('confirm').onclick=function(){"
            f"document.getElementById('out').textContent='{result}';"
            "m.style.display='none';};};"
        )
        body = (
            "<button id='open' type='button'>Open dialog</button>"
            "<div id='modal' style='display:none'></div><div id='out'></div>"
        )
        return html_response(200, page("Modal", body, script))
    return None


def frontend_root():
    basic = frontend_basic_page()
    if basic is not None:
        return basic
    stateful = frontend_stateful_page()
    if stateful is not None:
        return stateful
    if NAME.startswith("full-") or NAME.startswith("combo-"):
        return html_response(200, store_page(include_delete=NAME == "full-delete"))
    return html_response(200, page("Eval app", "<h1>Eval app</h1>"))

def items_page():
    toggle = "function toggleFilter(){" + (
        "document.getElementById('todo').style.display='none';"
        "document.getElementById('done').style.display='block';"
        if not BUG else
        "document.getElementById('todo').style.display='block';"
        "document.getElementById('done').style.display='none';"
    ) + "}"
    body = (
        "<button id='filter' type='button' onclick='toggleFilter()'>Show done</button>"
        "<ul><li id='todo'>Todo item</li><li id='done'>Done item</li></ul>"
    )
    return html_response(200, page("Items", body, toggle))


def frontend_route(path, query):
    if path == "/":
        return frontend_root()
    if path == "/about":
        text = "Unknown" if BUG and NAME == "frontend-about" else "About page"
        return html_response(200, page("About", f"<h1>{text}</h1>"))
    if path == "/missing":
        text = "Error" if BUG else "Page not found"
        return html_response(200, page("Missing", f"<h1>{text}</h1>"))
    if path == "/items" and NAME in ("full-filter", "frontend-filter"):
        return items_page()
    if path == "/login":
        form = (
            "<form method='post' action='/login'>"
            "<input name='username' placeholder='Username'>"
            "<input name='password' type='password' placeholder='Password'>"
            "<button type='submit'>Sign in</button></form>"
        )
        return html_response(200, page("Login", form))
    return None


def handle_dashboard(cookie):
    body = "Please sign in"
    if "session=valid" in cookie:
        if bug_for("full-login"):
            body = "Welcome guest"
        elif bug_for("combo-role", "combo-role-proxy"):
            body = "User dashboard"
        else:
            body = "Welcome ada Admin dashboard"
    return body


def build_response(handler, result):
    status, content_type, payload = result
    if content_type == "application/json":
        body = json.dumps(payload).encode("utf-8")
    else:
        body = str(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("content-type", content_type)
    handler.send_header("content-length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def route_get(path, query, cookie):
    if path == "/health":
        return 200, "text/plain; charset=utf-8", "ok"
    if path == "/favicon.ico":
        return 204, "image/x-icon", ""
    if path == "/dashboard":
        return html_response(200, page("Dashboard", handle_dashboard(cookie)))
    if path == "/api/data":
        ok = not bug_for("combo-proxy", "combo-fault-plan", "combo-role-proxy", "combo-combined")
        return json_response(200, {"ok": ok})
    if path == "/api/mode":
        ok = not (bug_for("combo-mode-parity") and MODE_SOURCE == "mock")
        return json_response(200, {"ok": ok, "source": MODE_SOURCE})
    if path == "/api/version":
        try:
            with open(VERSION_FILE, encoding="utf-8") as handle:
                version = handle.read().strip()
        except OSError:
            version = "v1"
        return json_response(200, {"version": version, "stable": "same"})
    if path == "/api/count":
        return json_response(200, {"count": db_ops.count_items()})
    for handler in (backend_route, dist_route, db_route, frontend_route):
        result = handler(path, query)
        if result is not None:
            return result
    if path.startswith("/api/"):
        return json_response(404, {"error": "not found"})
    return html_response(200, page("Eval app", "<h1>Eval app</h1>"))



class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        cookie = self.headers.get("Cookie", "")
        build_response(self, route_get(parsed.path, query, cookie))

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("content-length", "0") or "0")
        raw = self.rfile.read(min(length, 10000))
        if parsed.path == "/api/items":
            body = json.loads(raw.decode("utf-8") or "{}")
            name = str(body.get("name", "")).strip()
            if not name:
                build_response(self, json_response(400, {"error": "name required"}))
                return
            if bug_for("full-create", "full-snapshot-reset", "full-combined"):
                build_response(self, json_response(500, {"error": "failed"}))
                return
            if not bug_for("full-consistency"):
                db_ops.add_item(name)
            build_response(self, json_response(201, {"id": 1}))
            return
        if parsed.path == "/api/reset":
            if not bug_for("full-endpoint-reset", "combo-endpoint-reset"):
                db_ops.reset_db()
            build_response(self, json_response(200, {"reset": True}))
            return
        if parsed.path == "/login":
            form = urllib.parse.parse_qs(raw.decode("utf-8"))
            user = form.get("username", [""])[0]
            password = form.get("password", [""])[0]
            valid = user == EXPECTED_USER and password == EXPECTED_PASSWORD
            self.send_response(302)
            if valid:
                self.send_header("set-cookie", "session=valid; Path=/")
                self.send_header("location", "/dashboard")
            else:
                self.send_header("location", "/login?err=1")
            self.send_header("content-length", "0")
            self.end_headers()
            return
        build_response(self, json_response(404, {"error": "not found"}))

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/items/"):
            if bug_for("full-delete", "full-combined"):
                build_response(self, json_response(500, {"error": "delete failed"}))
                return
            db_ops.delete_item(int(parsed.path.rsplit("/", 1)[1]))
            build_response(self, json_response(200, {"deleted": True}))
            return
        build_response(self, json_response(404, {"error": "not found"}))


if __name__ == "__main__":
    assert db_ops.DB_PATH, "fixture database path must exist"
    server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
    server.serve_forever()
