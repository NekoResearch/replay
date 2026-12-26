# Stack pattern: Docker Compose full stack with a mock toggle

Canonical shape for a frontend plus API plus datastore plus worker stack with two modes, `full` and `mock`. Adapt names, upstreams, health routes and fixture contents to the repo. Keep the structure unless the repo requires a change.

## Layout

```
.replay/
  target.json
  target/
    compose.yaml
    Dockerfile.web
    Dockerfile.api
    proxy/
      Dockerfile
      default.conf.template
    mock/
      Dockerfile
      server.py
      fixtures.json
    stubs/
      Dockerfile.stripe
    seed/
      schema.sql
```

All authored files live under `.replay/target/`. Build config, proxy, mock and stub files into images instead of bind-mounting them from the host.

## compose.yaml

```yaml
services:
  proxy:
    build:
      context: .
      dockerfile: proxy/Dockerfile
    environment:
      API_UPSTREAM: "${API_UPSTREAM}"
    ports:
      - "127.0.0.1:${TARGET_ENTRY_PORT}:8080"
    depends_on:
      web:
        condition: service_healthy
    cpus: 0.5
    mem_limit: 128m
    pids_limit: 128
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1"]
      interval: 2s
      timeout: 2s
      retries: 15

  web:
    build:
      context: ../..
      dockerfile: .replay/target/Dockerfile.web
    environment:
      API_BASE_URL: "/api"
    cpus: 0.5
    mem_limit: 256m
    pids_limit: 256
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1"]
      interval: 2s
      timeout: 2s
      retries: 20

  api:
    profiles: ["full"]
    build:
      context: ../..
      dockerfile: .replay/target/Dockerfile.api
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/app
      REDIS_URL: redis://redis:6379
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
      migrate:
        condition: service_completed_successfully
    cpus: 1
    mem_limit: 512m
    pids_limit: 256
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:3000/healthz || exit 1"]
      interval: 2s
      timeout: 2s
      retries: 20

  worker:
    profiles: ["full"]
    build:
      context: ../..
      dockerfile: .replay/target/Dockerfile.api
    command: ["node", "dist/worker.js"]
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/app
      REDIS_URL: redis://redis:6379
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
      migrate:
        condition: service_completed_successfully
    cpus: 0.5
    mem_limit: 256m
    pids_limit: 256

  migrate:
    profiles: ["full"]
    build:
      context: ../..
      dockerfile: .replay/target/Dockerfile.api
    command: ["sh", "-c", "node dist/migrate.js && node dist/seed.js"]
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/app
    depends_on:
      postgres:
        condition: service_healthy
    restart: "no"
    cpus: 0.5
    mem_limit: 256m
    pids_limit: 256

  postgres:
    profiles: ["full"]
    image: postgres:17-alpine
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: app
    volumes:
      - pgdata:/var/lib/postgresql/data
    cpus: 1
    mem_limit: 512m
    pids_limit: 256
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d app"]
      interval: 2s
      timeout: 2s
      retries: 20

  redis:
    profiles: ["full"]
    image: redis:7-alpine
    cpus: 0.5
    mem_limit: 128m
    pids_limit: 128
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 2s
      timeout: 2s
      retries: 20

  mock-api:
    profiles: ["mock"]
    build:
      context: .
      dockerfile: mock/Dockerfile
    environment:
      FIXTURES: /app/fixtures.json
    cpus: 0.5
    mem_limit: 128m
    pids_limit: 128
    healthcheck:
      test: ["CMD-SHELL", "python3 -c \"import urllib.request; urllib.request.urlopen('http://127.0.0.1:3000/healthz').read()\""]
      interval: 2s
      timeout: 2s
      retries: 20

  stripe-stub:
    profiles: ["full", "mock"]
    build:
      context: .
      dockerfile: stubs/Dockerfile.stripe
    cpus: 0.25
    mem_limit: 64m
    pids_limit: 64
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:4000/healthz || exit 1"]
      interval: 2s
      timeout: 2s
      retries: 20

volumes:
  pgdata:
```

Notes:

- `proxy` and `web` have no profile and run in every mode.
- `api`, `worker`, `migrate`, `postgres`, `redis` exist only in `full`.
- `mock-api` exists only in `mock`.
- `stripe-stub` is an external SaaS boundary, present in both modes.
- Every service repeats CPU, memory and pids limits in compose form. The manifest only enforces timeouts in compose mode.
- Only `proxy` publishes a host port, bound to `127.0.0.1`.
- A service without a profile (proxy and always-on frontend) must not `depends_on` a profile-gated service; Compose rejects the project when that profile is inactive. Depend only within the same profile set and validate config both without profiles and with each mode's profiles.
- No host bind mounts. Config, proxy, mock and stub files are copied into images at build time. Named volumes hold mutable data only.
- Healthcheck commands must exist in the image. `wget` is available in nginx and many slim images; otherwise use `node -e`, `python3 -c`, `curl` or a repo-provided check binary. Never replace a real healthcheck with `true`.
- `migrate` is one-shot and idempotent. `api` and `worker` wait for `service_completed_successfully`. If the seed must run after the API starts, move it to a separate service and state the ordering in `REPORT.md`.
- Use a single app image for API, worker and migrate when they share a production build.
- Pin base images by tag or digest once. Reuse digests already pinned in the repo.

## proxy/Dockerfile

```dockerfile
FROM nginx:stable-alpine-slim

COPY proxy/default.conf.template /etc/nginx/templates/default.conf.template

EXPOSE 8080
```

## proxy/default.conf.template

Rendered by the official nginx image with `envsubst` on startup. `API_UPSTREAM` comes from the mode env. The runtime resolver and variable upstream avoid failing startup when the selected upstream container is still starting.

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  "" close;
}

log_format replay_json escape=json '{"ts":"$time_iso8601","service":"proxy","kind":"access","request_id":"$request_id","method":"$request_method","uri":"$request_uri","status":$status,"request_time":$request_time,"upstream":"$upstream_addr","traceparent":"$http_traceparent"}';

server {
  listen 8080;
  server_name _;
  client_max_body_size 16m;
  resolver 127.0.0.11 valid=10s ipv6=off;

  set $api_upstream ${API_UPSTREAM};
  access_log /replay/telemetry/proxy-access.log replay_json;

  location = /__web_healthz {
    internal;
    proxy_pass http://web:8080/;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header Host $http_host;
  }

  location = /healthz {
    auth_request /__web_healthz;
    proxy_pass http://$api_upstream/healthz;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header x-request-id $request_id;
    proxy_set_header traceparent $http_traceparent;
    proxy_read_timeout 5s;
  }

  location /api/ {
    proxy_pass http://$api_upstream/;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header x-request-id $request_id;
    proxy_set_header traceparent $http_traceparent;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
  }

  location /socket.io/ {
    proxy_pass http://$api_upstream;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $http_host;
    proxy_set_header x-request-id $request_id;
    proxy_set_header traceparent $http_traceparent;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
  }

  location / {
    proxy_pass http://web:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header x-request-id $request_id;
    proxy_set_header traceparent $http_traceparent;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```


- Preserve the browser Host header including the loopback port (`proxy_set_header Host $http_host;`); `$host` strips the port and breaks Django/CSRF and other origin checks on POST/login flows. Forward `X-Forwarded-Host $http_host` and `X-Forwarded-Proto $scheme`.

Adjust route prefixes for the app. Every upstream's real `/healthz` must check its required dependency (for example the API checks Postgres). The proxy `/healthz` checks both web and the active mode upstream. The `proxy-access.log` path must match `observability.telemetryDir` plus `proxyAccessFile` when overridden. The runtime mounts `/replay/telemetry` writable in every service.

## Service telemetry

Append JSON Lines to the injected telemetry directory. Example Python helper:

```python
import json
import os
import time


def emit_event(kind, name, data):
    directory = os.environ.get("REPLAY_TELEMETRY_DIR")
    if not directory:
        return
    event = {
        "ts": int(time.time() * 1000),
        "service": os.environ.get("REPLAY_SERVICE", "unknown"),
        "kind": kind,
        "name": name,
        "data": data,
    }
    line = json.dumps(event, separators=(",", ":"))
    if len(line) > 16000:
        return
    with open(os.path.join(directory, "events.jsonl"), "a", encoding="utf-8") as file:
        file.write(line + "\n")
```

Call it for readiness, state changes, created ids, job completions, validation failures and error outcomes. Never write `runtime.jsonl`; the runtime owns it. Never log credentials or tokens.

## Manifest observability defaults

The runtime injects `REPLAY_TARGET_ID`, `REPLAY_INSTANCE`, `REPLAY_MODE`, `REPLAY_SERVICE`, `REPLAY_TELEMETRY_DIR` and mounts the telemetry directory automatically. Do not redeclare those variables. Override paths only when needed:

```json
"observability": {
  "telemetryDir": "/replay/telemetry",
  "eventsFile": "events.jsonl",
  "proxyAccessFile": "proxy-access.log"
}
```

## mock/Dockerfile

```dockerfile
FROM python:3.13-slim

WORKDIR /app
COPY mock/server.py /app/server.py
COPY mock/fixtures.json /app/fixtures.json

CMD ["python3", "/app/server.py"]
```

## mock/server.py

Serve the mappings the frontend calls from JSON fixtures. Keep it contract-faithful, including status codes, pagination and at least one failure case. Keep a small in-memory store seeded from fixtures so create, update and delete rounds work inside one target lifetime.

```python
import json
import os
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

FIXTURES = json.load(open(os.environ.get("FIXTURES", "/app/fixtures.json")))
ROUTES = FIXTURES.get("routes", {})
STORE = {}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        return

    def _json(self, status, body):
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == "/healthz":
            self._json(200, {"status": "ok", "backend": "mock", "fixtures": sorted(ROUTES)})
            return
        if self.path in STORE:
            self._json(200, STORE[self.path])
            return
        route = ROUTES.get("GET " + self.path)
        if route is None:
            self._json(404, {"error": "not found"})
            return
        self._json(route["status"], route["body"])

    def do_POST(self):
        length = int(self.headers.get("content-length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            _ = json.loads(raw)
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        route = ROUTES.get("POST " + self.path)
        if route is None:
            self._json(404, {"error": "not found"})
            return
        if route["body"].get("item") is not None:
            item = dict(route["body"]["item"])
            item_id = item.get("id", len(STORE) + 1)
            item["id"] = item_id
            STORE["/api/items/" + str(item_id)] = item
            self._json(route["status"], item)
            return
        self._json(route["status"], route["body"])


def emit_state(name, data):
    directory = os.environ.get("REPLAY_TELEMETRY_DIR")
    if not directory:
        return
    event = {
        "ts": int(time.time() * 1000),
        "service": os.environ.get("REPLAY_SERVICE", "mock-api"),
        "kind": "state",
        "name": name,
        "data": data,
    }
    line = json.dumps(event, separators=(",", ":"))
    if len(line) > 16000:
        return
    with open(os.path.join(directory, "events.jsonl"), "a", encoding="utf-8") as file:
        file.write(line + "\n")


emit_state("mock.ready", {"fixture": "replay-demo", "backend": "mock"})
HTTPServer(("0.0.0.0", 3000), Handler).serve_forever()
```

Adapt routes, methods, status codes, pagination and state transitions to the app's real API. The fixture shape above is only a starting point.

## Monolith and single-service variant

When one process serves UI, API and storage together (or only one service + one database exists), keep one mode and skip `mock-api`:

```yaml
modes:
  - id: full
    default: true
    profiles: ["full"]
    env: { APP_UPSTREAM: "app:3000" }
    description: "app server with its database"
```

- Keep the proxy always on without a profile. Give `app` and `db` `profiles: ["full"]`; no mock profile or mock service.
- Record `mock mode not separable` in `gaps` and a second gap if an official app image replaced a source build.
- If the repo publishes and documents an official app image (self-host compose/docs), use that image for the first target to keep agent time inside the speed target and record its tag plus a source-fidelity gap in `REPORT.md`. Build from source when no official image exists or the developer asks for source fidelity.
- **Fast path checklist for an existing self-host compose:** copy its services/volumes, add profiles for the default mode, replace host port with `127.0.0.1:${TARGET_ENTRY_PORT}:<proxy port>`, route health to the active upstream's real health endpoint, inject `REPLAY_*` via runtime (do not redeclare), add explicit `cpus`/`mem_limit`/`pids_limit`, use a named volume, and add a target `.dockerignore` excluding `.replay/.state`. Always-on services must not `depends_on` profile-gated services. Generate secrets in the exact validated format (`openssl rand -hex 32` for 64 hex characters) and set only documented startup env. If wrapping an official image with an entrypoint script and it ends with a non-root `USER`, switch to `USER root` for COPY/chmod then restore the original user.
- Fast build recipes for targets that must build from source:
  - Go: `golang:1.27-alpine` builder, `COPY go.mod go.sum`, `RUN go mod download`, `COPY . .`, `CGO_ENABLED=0 go build -o /out/app ./<main package>`, minimal runtime stage with the binary; test the real health route.
  - Node/Next: copy package manifests and lockfile first, install with `--frozen-lockfile --prefer-offline`, then copy source and run the production build; strip release-age/trust-policy checks in the disposable image.
  - Python: copy requirements/pyproject first, install dependencies with cache, then copy the app; run migrations with the repo's documented command.

## target.json for the pattern

```json
{
  "version": 1,
  "id": "app",
  "name": "App full stack",
  "build": { "kind": "compose", "file": ".replay/target/compose.yaml" },
  "entryPort": 8080,
  "health": { "path": "/healthz", "expectStatus": 200 },
  "limits": { "buildTimeoutMs": 900000, "readyTimeoutMs": 120000 },
  "modes": [
    {
      "id": "full",
      "default": true,
      "profiles": ["full"],
      "env": { "API_UPSTREAM": "api:3000" },
      "description": "real app with Postgres, Redis, worker and migrations"
    },
    {
      "id": "mock",
      "profiles": ["mock"],
      "env": { "API_UPSTREAM": "mock-api:3000" },
      "description": "real frontend with mock backend data"
    }
  ],
  "services": [
    { "id": "proxy", "role": "proxy", "kind": "real" },
    { "id": "web", "role": "frontend", "kind": "real" },
    { "id": "api", "role": "backend", "kind": "real" },
    { "id": "worker", "role": "worker", "kind": "real" },
    { "id": "migrate", "role": "worker", "kind": "real" },
    { "id": "postgres", "role": "database", "kind": "real" },
    { "id": "redis", "role": "cache", "kind": "real" },
    { "id": "mock-api", "role": "backend", "kind": "mock" },
    { "id": "stripe-stub", "role": "stub", "kind": "stub" }
  ],
  "gaps": ["Stripe checkout uses local stub responses"]
}
```

## Proof commands

```sh
replay build --root .
replay verify --root . --mode full
replay verify --root . --mode mock
replay up --root . --name a1 --mode full
curl -fsS http://127.0.0.1:<port>/api/items
replay telemetry --root . --name a1 --json
replay up --root . --name a1 --mode mock
curl -fsS http://127.0.0.1:<port>/api/items
replay telemetry --root . --name a1 --kind state --json
replay down --root . --all
replay telemetry --root . --name a1 --json
```

Before finishing, write `.replay/target/REPORT.md` with the topology, services table, modes, measured `buildMs`, `readyMs`, `resetMs`, parallel proof, developer decisions and gaps.
