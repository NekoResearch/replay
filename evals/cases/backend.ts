import type { EvalCase } from "../types.ts";
import { claim, httpStatus, jsonField } from "./helpers.ts";

export const BACKEND_CASES: readonly EvalCase[] = [
  {
    id: "backend-ping",
    category: "backend",
    difficulty: "easy",
    title: "Backend health endpoint returns ok",
    scenario: "backend-ping",
    smoke: true,
    claims: [
      claim("ping-ok", "Ping reports ok", jsonField("/api/ping", "ok", true)),
    ],
    expectedBugFailing: ["ping-ok"],
  },
  {
    id: "backend-json",
    category: "backend",
    difficulty: "easy",
    title: "Backend JSON profile returns admin role",
    scenario: "backend-json",
    smoke: false,
    claims: [
      claim(
        "profile-role",
        "Profile role is admin",
        jsonField("/api/profile", "user.role", "admin"),
      ),
    ],
    expectedBugFailing: ["profile-role"],
  },
  {
    id: "backend-not-found",
    category: "backend",
    difficulty: "medium",
    title: "Missing resource returns 404",
    scenario: "backend-not-found",
    smoke: false,
    claims: [
      claim("missing-404", "Missing item is 404", httpStatus("/api/missing/999", 404)),
    ],
    expectedBugFailing: ["missing-404"],
  },
  {
    id: "backend-validation",
    category: "backend",
    difficulty: "medium",
    title: "Invalid backend payload returns 400",
    scenario: "backend-validation",
    smoke: false,
    claims: [
      claim("validate-400", "Validation rejects empty payload", httpStatus("/api/validate", 400)),
    ],
    expectedBugFailing: ["validate-400"],
  },
  {
    id: "backend-auth",
    category: "backend",
    difficulty: "medium",
    title: "Forbidden admin route returns 403",
    scenario: "backend-auth",
    smoke: false,
    claims: [
      claim("auth-403", "Admin route denies caller", httpStatus("/api/admin/denied", 403)),
    ],
    expectedBugFailing: ["auth-403"],
  },
  {
    id: "backend-pagination",
    category: "backend",
    difficulty: "hard",
    title: "Backend pagination reports page two",
    scenario: "backend-pagination",
    smoke: false,
    claims: [
      claim("page-two", "Page number is two", jsonField("/api/items", "page", 2)),
      claim("page-count", "Page has one item", jsonField("/api/items", "count", 1)),
    ],
    expectedBugFailing: ["page-two"],
  },
  {
    id: "backend-sorting",
    category: "backend",
    split: "holdout",
    difficulty: "hard",
    title: "Sorted list starts with alpha",
    scenario: "backend-sorting",
    smoke: false,
    claims: [
      claim(
        "sorted-first",
        "First sorted item is alpha",
        jsonField("/api/items/sorted", "first", "alpha"),
      ),
    ],
    expectedBugFailing: ["sorted-first"],
  },
  {
    id: "backend-idempotency",
    category: "backend",
    difficulty: "hard",
    title: "Repeated job lookup keeps job identity",
    scenario: "backend-idempotency",
    smoke: false,
    claims: [
      claim("job-id", "Job id stays job-1", jsonField("/api/jobs/job-1", "id", "job-1")),
    ],
    expectedBugFailing: ["job-id"],
  },
  {
    id: "backend-degraded",
    category: "backend",
    difficulty: "super-hard",
    title: "Degraded status preserves 503 contract",
    scenario: "backend-degraded",
    smoke: true,
    claims: [
      claim("status-503", "Degraded endpoint returns 503", httpStatus("/api/status", 503)),
      claim("ping-still-ok", "Ping remains healthy", jsonField("/api/ping", "ok", true)),
    ],
    expectedBugFailing: ["status-503"],
  },
  {
    id: "backend-combined",
    category: "backend",
    split: "holdout",
    difficulty: "super-hard",
    title: "Combined backend contract across four routes",
    scenario: "backend-combined",
    smoke: false,
    claims: [
      claim("ping-ok", "Ping reports ok", jsonField("/api/ping", "ok", true)),
      claim(
        "profile-role",
        "Profile role is admin",
        jsonField("/api/profile", "user.role", "admin"),
      ),
      claim("page-two", "Page number is two", jsonField("/api/items", "page", 2)),
      claim(
        "sorted-first",
        "First sorted item is alpha",
        jsonField("/api/items/sorted", "first", "alpha"),
      ),
    ],
    expectedBugFailing: ["profile-role"],
  },
];
