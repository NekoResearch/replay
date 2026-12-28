import type { EvalCase } from "../types.ts";
import {
  claim,
  click,
  jsonField,
  navigate,
  persistsAfterReload,
  textAbsent,
  textPresent,
  typeText,
} from "./helpers.ts";

export const FULLSTACK_CASES: readonly EvalCase[] = [
  {
    id: "fullstack-home",
    category: "fullstack",
    difficulty: "easy",
    title: "Full-stack home and API count agree",
    scenario: "full-home",
    smoke: true,
    claims: [
      claim("store-ready", "Store page is ready", textPresent("Store ready")),
      claim("count-zero", "API count starts at zero", jsonField("/api/count", "count", 0)),
    ],
    expectedBugFailing: ["store-ready"],
  },
  {
    id: "fullstack-validation",
    category: "fullstack",
    difficulty: "easy",
    title: "Full-stack form rejects blank item",
    scenario: "full-validation",
    smoke: false,
    claims: [
      claim("name-required", "Blank name shows validation", textPresent("Name required"), {
        steps: [typeText("e1", "   "), click("e2")],
      }),
    ],
    expectedBugFailing: ["name-required"],
  },
  {
    id: "fullstack-delete",
    category: "fullstack",
    difficulty: "medium",
    title: "Deleting item removes it from page",
    scenario: "full-delete",
    smoke: false,
    claims: [
      claim("milk-deleted", "Milk disappears after delete", textAbsent("Milk"), {
        steps: [click("e1")],
      }),
    ],
    expectedBugFailing: ["milk-deleted"],
  },
  {
    id: "fullstack-create",
    category: "fullstack",
    difficulty: "medium",
    title: "Created item survives full page reload",
    scenario: "full-create",
    smoke: false,
    claims: [
      claim("milk-persists", "Milk remains after reload", persistsAfterReload("Milk"), {
        steps: [typeText("e1", "Milk"), click("e2")],
      }),
    ],
    expectedBugFailing: ["milk-persists"],
  },
  {
    id: "fullstack-consistency",
    category: "fullstack",
    difficulty: "medium",
    title: "UI add updates backend count",
    scenario: "full-consistency",
    smoke: false,
    claims: [
      claim("count-one", "API count is one after add", jsonField("/api/count", "count", 1), {
        steps: [typeText("e1", "Milk"), click("e2")],
      }),
    ],
    expectedBugFailing: ["count-one"],
  },
  {
    id: "fullstack-login",
    category: "fullstack",
    difficulty: "hard",
    title: "Login session survives reload",
    scenario: "full-login",
    smoke: false,
    claims: [
      claim("welcome-persists", "Welcome survives reload", persistsAfterReload("Welcome ada"), {
        steps: [
          navigate("/login"),
          typeText("e1", "ada"),
          typeText("e2", "pw"),
          click("e3"),
        ],
      }),
    ],
    expectedBugFailing: ["welcome-persists"],
  },
  {
    id: "fullstack-filter",
    category: "fullstack",
    split: "holdout",
    difficulty: "hard",
    title: "Full-stack filter hides todo item",
    scenario: "full-filter",
    smoke: false,
    claims: [
      claim("todo-hidden", "Todo item hidden by filter", textAbsent("Todo item"), {
        steps: [navigate("/items"), click("e1")],
      }),
    ],
    expectedBugFailing: ["todo-hidden"],
  },
  {
    id: "fullstack-snapshot-reset",
    category: "fullstack",
    difficulty: "hard",
    title: "Created item works under snapshot reset",
    scenario: "full-snapshot-reset",
    smoke: false,
    reset: { strategy: "snapshot" },
    claims: [
      claim("milk-visible", "Milk appears after add", textPresent("Milk"), {
        steps: [typeText("e1", "Milk"), click("e2")],
      }),
    ],
    expectedBugFailing: ["milk-visible"],
  },
  {
    id: "fullstack-endpoint-reset",
    category: "fullstack",
    difficulty: "super-hard",
    title: "Endpoint reset clears persisted items",
    scenario: "full-endpoint-reset",
    smoke: true,
    reset: { strategy: "endpoint", path: "/api/reset", method: "POST" },
    claims: [
      claim("milk-visible", "Milk appears after add", textPresent("Milk"), {
        steps: [typeText("e1", "Milk"), click("e2")],
      }),
      claim("reset-zero", "Count is zero after reset", jsonField("/api/count", "count", 0)),
    ],
    expectedBugFailing: ["reset-zero"],
  },
  {
    id: "fullstack-combined",
    category: "fullstack",
    split: "holdout",
    difficulty: "super-hard",
    title: "Combined login, add, count and validation flow",
    scenario: "full-combined",
    smoke: false,
    claims: [
      claim("welcome-persists", "Welcome survives reload", persistsAfterReload("Welcome ada"), {
        steps: [
          navigate("/login"),
          typeText("e1", "ada"),
          typeText("e2", "pw"),
          click("e3"),
        ],
      }),
      claim("milk-persists", "Milk remains after reload", persistsAfterReload("Milk"), {
        steps: [typeText("e1", "Milk"), click("e2")],
      }),
      claim("count-one", "API count is one after add", jsonField("/api/count", "count", 1), {
        steps: [typeText("e1", "Milk"), click("e2")],
      }),
      claim("name-required", "Blank name shows validation", textPresent("Name required"), {
        steps: [typeText("e1", "   "), click("e2")],
      }),
    ],
    expectedBugFailing: ["milk-persists", "count-one"],
  },
];
