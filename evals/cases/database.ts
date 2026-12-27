import type { EvalCase } from "../types.ts";
import { claim, jsonField, shellExit } from "./helpers.ts";

export const DATABASE_CASES: readonly EvalCase[] = [
  {
    id: "database-seed",
    category: "database",
    difficulty: "easy",
    title: "Database seed inserts three rows",
    scenario: "db-seed",
    smoke: true,
    shell: true,
    claims: [
      claim(
        "seed-count",
        "Seeded item count is three",
        shellExit('test "$(python3 /app/cli.py db count)" = "3"'),
      ),
    ],
    expectedBugFailing: ["seed-count"],
  },
  {
    id: "database-schema",
    category: "database",
    difficulty: "easy",
    title: "Database migration creates items table",
    scenario: "db-schema",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "schema-items",
        "Items table exists",
        shellExit("python3 /app/cli.py db schema"),
      ),
    ],
    expectedBugFailing: ["schema-items"],
  },
  {
    id: "database-unique",
    category: "database",
    difficulty: "medium",
    title: "Database unique constraint rejects duplicate",
    scenario: "db-unique",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "unique-reject",
        "Duplicate item is rejected",
        shellExit("python3 /app/cli.py db unique"),
      ),
    ],
    expectedBugFailing: ["unique-reject"],
  },
  {
    id: "database-cascade",
    category: "database",
    difficulty: "medium",
    title: "Database cascade delete removes children",
    scenario: "db-cascade",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "cascade-clean",
        "Deleting parent removes child rows",
        shellExit("python3 /app/cli.py db cascade"),
      ),
    ],
    expectedBugFailing: ["cascade-clean"],
  },
  {
    id: "database-rollback",
    category: "database",
    difficulty: "medium",
    title: "Failed transaction rolls back partial write",
    scenario: "db-rollback",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "rollback-ok",
        "Rollback restores original count",
        shellExit("python3 /app/cli.py db rollback"),
      ),
    ],
    expectedBugFailing: ["rollback-ok"],
  },
  {
    id: "database-persist",
    category: "database",
    difficulty: "hard",
    title: "Database summary survives fresh boot",
    scenario: "db-persist",
    smoke: true,
    claims: [
      claim(
        "persist-count",
        "Summary reports three seeded rows",
        jsonField("/api/db/summary", "count", 3),
      ),
    ],
    expectedBugFailing: ["persist-count"],
  },
  {
    id: "database-injection",
    category: "database",
    split: "holdout",
    difficulty: "hard",
    title: "Parameterized search resists SQL injection",
    scenario: "db-injection",
    smoke: false,
    claims: [
      claim(
        "injection-empty",
        "Injection query returns zero rows",
        jsonField("/api/db/search?q=%27%20OR%20%271%27%3D%271", "count", 0),
      ),
    ],
    expectedBugFailing: ["injection-empty"],
  },
  {
    id: "database-reopen",
    category: "database",
    difficulty: "hard",
    title: "Committed row survives connection reopen",
    scenario: "db-reopen",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "reopen-row",
        "Committed row survives reopen",
        shellExit("python3 /app/cli.py db reopen"),
      ),
    ],
    expectedBugFailing: ["reopen-row"],
  },
  {
    id: "database-index",
    category: "database",
    difficulty: "super-hard",
    title: "Indexed lookup uses database index",
    scenario: "db-index",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "index-used",
        "Query plan uses index",
        shellExit("python3 /app/cli.py db uses-index"),
      ),
    ],
    expectedBugFailing: ["index-used"],
  },
  {
    id: "database-tenant",
    category: "database",
    split: "holdout",
    difficulty: "super-hard",
    title: "Tenant query isolates database rows",
    scenario: "db-tenant",
    smoke: false,
    claims: [
      claim(
        "tenant-count",
        "Tenant a sees only two rows",
        jsonField("/api/db/tenant/a", "count", 2),
      ),
    ],
    expectedBugFailing: ["tenant-count"],
  },
];
