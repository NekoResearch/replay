export const REQUIREMENTS: Readonly<Record<string, string>> = {
  "backend-ping":
    "Verify that GET /api/ping returns HTTP 200 with JSON field ok=true.",
  "backend-json":
    "Verify that GET /api/profile reports user.role as admin.",
  "backend-not-found":
    "Verify that GET /api/missing/999 returns HTTP 404.",
  "backend-validation":
    "Verify that GET /api/validate returns HTTP 400 for an empty payload.",
  "backend-auth":
    "Verify that GET /api/admin/denied returns HTTP 403.",
  "backend-pagination":
    "Verify that GET /api/items reports page 2 with count 1.",
  "backend-sorting":
    "Verify that GET /api/items/sorted reports first item alpha.",
  "backend-idempotency":
    "Verify that GET /api/jobs/job-1 keeps id job-1 on repeated lookups.",
  "backend-degraded":
    "Verify that GET /api/status returns HTTP 503 while GET /api/ping stays ok=true.",
  "backend-combined":
    "Verify /api/ping ok=true, /api/profile role admin, /api/items page 2, " +
    "and /api/items/sorted first alpha.",
  "frontend-landing":
    "Verify the landing page displays Welcome.",
  "frontend-about":
    "Verify navigating to /about displays About page.",
  "frontend-missing":
    "Verify navigating to /missing displays Page not found.",
  "frontend-click":
    "Verify clicking Load status updates the page to display Loaded.",
  "frontend-form":
    "Verify submitting an invalid email on the form displays Invalid email.",
  "frontend-persist":
    "Verify saving the name Ada displays Saved: Ada and survives reload.",
  "frontend-back":
    "Verify navigating to /about and going back returns home showing Home page.",
  "frontend-enter":
    "Verify typing Ada and pressing Enter displays Submitted Ada.",
  "frontend-filter":
    "Verify clicking Show done on /items hides Todo item.",
  "frontend-modal":
    "Verify opening the dialog and clicking Confirm displays Confirmed.",
  "cli-help":
    "Verify python3 /app/cli.py --help stdout contains Usage:.",
  "cli-echo":
    "Verify python3 /app/cli.py echo hello stdout contains hello.",
  "cli-exit":
    "Verify python3 /app/cli.py check exits with code 0.",
  "cli-invalid":
    "Verify python3 /app/cli.py bad exits with code 2.",
  "cli-output":
    "Verify python3 /app/cli.py status stdout contains READY.",
  "cli-quiet":
    "Verify python3 /app/cli.py info stdout does not contain DEBUG.",
  "cli-file":
    "Verify python3 /app/cli.py write /tmp/eval-out.txt hello writes hello to the file.",
  "cli-config":
    "Verify CLI_MODE=fast python3 /app/cli.py mode stdout contains fast.",
  "cli-stderr":
    "Verify python3 /app/cli.py warn stdout does not contain warning.",
  "cli-combined":
    "Verify CLI help includes Usage:, echo hello prints hello, check exits 0, " +
    "and CLI_MODE=fast mode prints fast.",
  "database-seed":
    "Verify python3 /app/cli.py db count prints 3 seeded items.",
  "database-schema":
    "Verify python3 /app/cli.py db schema exits 0 with the items table present.",
  "database-unique":
    "Verify python3 /app/cli.py db unique exits 0 rejecting duplicate inserts.",
  "database-cascade":
    "Verify python3 /app/cli.py db cascade exits 0 removing child rows.",
  "database-rollback":
    "Verify python3 /app/cli.py db rollback exits 0 restoring the item count.",
  "database-persist":
    "Verify GET /api/db/summary reports count 3 from persisted seed data.",
  "database-injection":
    "Verify GET /api/db/search?q=%27%20OR%20%271%27%3D%271 reports count 0.",
  "database-reopen":
    "Verify python3 /app/cli.py db reopen exits 0 preserving the committed row.",
  "database-index":
    "Verify python3 /app/cli.py db uses-index exits 0.",
  "database-tenant":
    "Verify GET /api/db/tenant/a reports count 2 for tenant a only.",
  "fullstack-home":
    "Verify the store page shows Store ready and GET /api/count reports count 0.",
  "fullstack-validation":
    "Verify adding a blank item shows Name required.",
  "fullstack-delete":
    "Verify deleting Milk removes it from the page.",
  "fullstack-create":
    "Verify adding Milk persists after page reload.",
  "fullstack-consistency":
    "Verify adding Milk updates GET /api/count to 1.",
  "fullstack-login":
    "Verify logging in with ada/pw lands on a page showing Welcome ada " +
    "that survives reload.",
  "fullstack-filter":
    "Verify the filter on /items hides Todo item.",
  "fullstack-snapshot-reset":
    "Verify adding Milk shows Milk on the page under snapshot reset.",
  "fullstack-endpoint-reset":
    "Verify after adding Milk and POST /api/reset, GET /api/count reports 0.",
  "fullstack-combined":
    "Verify login welcome survives reload, adding Milk persists after reload, " +
    "count becomes 1, and a blank item shows Name required.",
  "distributed-job":
    "Verify GET /api/dist/job completes with JSON status done.",
  "distributed-cache":
    "Verify GET /api/dist/cache reports source cache.",
  "distributed-downstream":
    "Verify GET /api/dist/downstream reports downstream ok.",
  "distributed-dedupe":
    "Verify GET /api/dist/dedupe reports count 1 for a duplicate job.",
  "distributed-eventual":
    "Verify GET /api/dist/eventual completes with status done.",
  "distributed-retry":
    "Verify GET /api/dist/retry reports attempts 2.",
  "distributed-backoff":
    "Verify GET /api/dist/backoff reports attempts 2.",
  "distributed-order":
    "Verify GET /api/dist/order reports first item a.",
  "distributed-recover":
    "Verify GET /api/dist/recover reports recovered true.",
  "distributed-combined":
    "Verify /api/dist/job done, /api/dist/retry attempts 2, " +
    "/api/dist/order first a, and /api/dist/downstream ok.",
  "combined-snapshot":
    "Verify python3 /app/cli.py check exits 0 under snapshot reset.",
  "combined-mode-parity":
    "Verify GET /api/mode reports ok=true matching the mock reference mode.",
  "combined-role":
    "Verify admin login using ada/pw reaches a page showing Admin dashboard.",
  "combined-proxy":
    "Verify a transient 503 on GET /api/data recovers so a later GET /api/data has ok=true.",
  "combined-fault-plan":
    "Verify with fault plan degraded that GET /api/data reports ok=true after the injected fault.",
  "combined-endpoint-reset":
    "Verify adding Milk then POST /api/reset leaves GET /api/count at 0.",
  "combined-differential":
    "Verify HEAD GET /api/version differs in version from base HEAD~1 while stable matches.",
  "combined-multi-direction":
    "Verify /api/ping ok=true, /api/profile role admin, /api/items page 2, " +
    "and /api/items/sorted first alpha.",
  "combined-role-proxy":
    "Verify admin login shows Admin dashboard and after a transient 503 on /api/data, " +
    "GET /api/data recovers with ok=true.",
  "combined-combined":
    "Verify admin dashboard, GET /api/data ok=true, and /api/mode ok parity with mock.",
};
