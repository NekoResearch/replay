import type { EvalCase } from "../types.ts";
import { claim, shellAbsent, shellContains, shellExit } from "./helpers.ts";

export const CLI_CASES: readonly EvalCase[] = [
  {
    id: "cli-help",
    category: "cli",
    difficulty: "easy",
    title: "CLI help prints usage",
    scenario: "cli-help",
    smoke: true,
    shell: true,
    claims: [
      claim(
        "help-usage",
        "Help prints usage",
        shellContains("python3 /app/cli.py --help", "Usage:"),
      ),
    ],
    expectedBugFailing: ["help-usage"],
  },
  {
    id: "cli-echo",
    category: "cli",
    difficulty: "easy",
    title: "CLI echo returns argument",
    scenario: "cli-echo",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "echo-value",
        "Echo prints hello",
        shellContains("python3 /app/cli.py echo hello", "hello"),
      ),
    ],
    expectedBugFailing: ["echo-value"],
  },
  {
    id: "cli-exit",
    category: "cli",
    difficulty: "medium",
    title: "CLI check exits zero on healthy state",
    scenario: "cli-exit",
    smoke: false,
    shell: true,
    claims: [
      claim("check-exit", "Check exits zero", shellExit("python3 /app/cli.py check")),
    ],
    expectedBugFailing: ["check-exit"],
  },
  {
    id: "cli-invalid",
    category: "cli",
    difficulty: "medium",
    title: "CLI invalid command exits with code two",
    scenario: "cli-invalid",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "bad-args",
        "Invalid args exit with code two",
        shellExit("python3 /app/cli.py bad >/dev/null 2>&1; test $? -eq 2"),
      ),
    ],
    expectedBugFailing: ["bad-args"],
  },
  {
    id: "cli-output",
    category: "cli",
    difficulty: "medium",
    title: "CLI status prints READY",
    scenario: "cli-output",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "status-ready",
        "Status prints READY",
        shellContains("python3 /app/cli.py status", "READY"),
      ),
    ],
    expectedBugFailing: ["status-ready"],
  },
  {
    id: "cli-quiet",
    category: "cli",
    difficulty: "hard",
    title: "CLI info omits debug output",
    scenario: "cli-quiet",
    smoke: true,
    shell: true,
    claims: [
      claim(
        "info-no-debug",
        "Normal info has no DEBUG text",
        shellAbsent("python3 /app/cli.py info", "DEBUG"),
      ),
    ],
    expectedBugFailing: ["info-no-debug"],
  },
  {
    id: "cli-file",
    category: "cli",
    difficulty: "hard",
    title: "CLI writes and verifies a file",
    scenario: "cli-file",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "write-file",
        "Written file contains hello",
        shellExit(
          "python3 /app/cli.py write /tmp/eval-out.txt hello && grep -q hello /tmp/eval-out.txt",
        ),
      ),
    ],
    expectedBugFailing: ["write-file"],
  },
  {
    id: "cli-config",
    category: "cli",
    difficulty: "hard",
    title: "CLI respects environment config",
    scenario: "cli-config",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "mode-fast",
        "CLI_MODE=fast prints fast",
        shellContains("CLI_MODE=fast python3 /app/cli.py mode", "fast"),
      ),
    ],
    expectedBugFailing: ["mode-fast"],
  },
  {
    id: "cli-stderr",
    category: "cli",
    split: "holdout",
    difficulty: "super-hard",
    title: "CLI warning stays on stderr",
    scenario: "cli-stderr",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "warn-stderr",
        "Warning is absent from stdout",
        shellAbsent("python3 /app/cli.py warn", "warning"),
      ),
    ],
    expectedBugFailing: ["warn-stderr"],
  },
  {
    id: "cli-combined",
    category: "cli",
    split: "holdout",
    difficulty: "super-hard",
    title: "Combined CLI contract across four commands",
    scenario: "cli-combined",
    smoke: false,
    shell: true,
    claims: [
      claim(
        "help-usage",
        "Help prints usage",
        shellContains("python3 /app/cli.py --help", "Usage:"),
      ),
      claim(
        "echo-value",
        "Echo prints hello",
        shellContains("python3 /app/cli.py echo hello", "hello"),
      ),
      claim("check-exit", "Check exits zero", shellExit("python3 /app/cli.py check")),
      claim(
        "mode-fast",
        "CLI_MODE=fast prints fast",
        shellContains("CLI_MODE=fast python3 /app/cli.py mode", "fast"),
      ),
    ],
    expectedBugFailing: ["help-usage", "check-exit", "mode-fast"],
  },
];
