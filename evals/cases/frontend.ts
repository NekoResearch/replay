import type { EvalCase } from "../types.ts";
import {
  backStep,
  claim,
  click,
  navigate,
  persistsAfterReload,
  press,
  textAbsent,
  textPresent,
  typeText,
} from "./helpers.ts";

export const FRONTEND_CASES: readonly EvalCase[] = [
  {
    id: "frontend-landing",
    category: "frontend",
    difficulty: "easy",
    title: "Landing page renders welcome content",
    scenario: "frontend-landing",
    smoke: true,
    claims: [
      claim("welcome-text", "Landing page shows welcome", textPresent("Welcome")),
    ],
    expectedBugFailing: ["welcome-text"],
  },
  {
    id: "frontend-about",
    category: "frontend",
    difficulty: "easy",
    title: "Client navigates to about route",
    scenario: "frontend-about",
    smoke: false,
    claims: [
      claim("about-text", "About route renders content", textPresent("About page"), {
        steps: [navigate("/about")],
      }),
    ],
    expectedBugFailing: ["about-text"],
  },
  {
    id: "frontend-missing",
    category: "frontend",
    difficulty: "medium",
    title: "Missing page displays not-found message",
    scenario: "frontend-missing",
    smoke: false,
    claims: [
      claim("missing-text", "Missing route shows message", textPresent("Page not found"), {
        steps: [navigate("/missing")],
      }),
    ],
    expectedBugFailing: ["missing-text"],
  },
  {
    id: "frontend-click",
    category: "frontend",
    difficulty: "medium",
    title: "Button click updates page state",
    scenario: "frontend-click",
    smoke: false,
    claims: [
      claim("click-loaded", "Clicking button shows Loaded", textPresent("Loaded"), {
        steps: [click("e1")],
      }),
    ],
    expectedBugFailing: ["click-loaded"],
  },
  {
    id: "frontend-form",
    category: "frontend",
    difficulty: "medium",
    title: "Form validation rejects invalid email",
    scenario: "frontend-form",
    smoke: false,
    claims: [
      claim("form-invalid", "Invalid email is rejected", textPresent("Invalid email"), {
        steps: [typeText("e1", "bad"), click("e2")],
      }),
    ],
    expectedBugFailing: ["form-invalid"],
  },
  {
    id: "frontend-persist",
    category: "frontend",
    difficulty: "hard",
    title: "Frontend state persists after reload",
    scenario: "frontend-persist",
    smoke: true,
    claims: [
      claim("persist-name", "Saved name survives reload", persistsAfterReload("Saved: Ada"), {
        steps: [typeText("e1", "Ada"), click("e2")],
      }),
    ],
    expectedBugFailing: ["persist-name"],
  },
  {
    id: "frontend-back",
    category: "frontend",
    split: "holdout",
    difficulty: "hard",
    title: "Browser back returns to home page",
    scenario: "frontend-back",
    smoke: false,
    claims: [
      claim("back-home", "Back navigation returns home", textPresent("Home page"), {
        steps: [navigate("/about"), backStep()],
      }),
    ],
    expectedBugFailing: ["back-home"],
  },
  {
    id: "frontend-enter",
    category: "frontend",
    difficulty: "hard",
    title: "Keyboard Enter submits input value",
    scenario: "frontend-enter",
    smoke: false,
    claims: [
      claim("enter-submit", "Enter submits typed value", textPresent("Submitted Ada"), {
        steps: [typeText("e1", "Ada"), press("Enter")],
      }),
    ],
    expectedBugFailing: ["enter-submit"],
  },
  {
    id: "frontend-filter",
    category: "frontend",
    difficulty: "super-hard",
    title: "Filter hides completed-out items",
    scenario: "frontend-filter",
    smoke: false,
    claims: [
      claim("filter-hidden", "Todo item hidden after filter", textAbsent("Todo item"), {
        steps: [navigate("/items"), click("e1")],
      }),
    ],
    expectedBugFailing: ["filter-hidden"],
  },
  {
    id: "frontend-modal",
    category: "frontend",
    split: "holdout",
    difficulty: "super-hard",
    title: "Multi-step modal confirmation flow",
    scenario: "frontend-modal",
    smoke: false,
    claims: [
      claim("modal-confirm", "Confirming modal shows Confirmed", textPresent("Confirmed"), {
        steps: [click("e1"), click("e2")],
      }),
    ],
    expectedBugFailing: ["modal-confirm"],
  },
];
