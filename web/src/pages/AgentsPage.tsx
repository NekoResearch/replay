import { Terminal } from "lucide-react";

import { Card } from "@/components/ui/card";
import { ClaudeIcon, CodexIcon, CursorIcon } from "@/platform/components/agent-icons";
import { CopyButton, MonoText } from "@/platform/components/copy-button";

const CLI_COMMAND =
  "replay run --url <target-url> --instruction \"Verify the invariants for the feature branch.\" " +
  "--directions 3 --wait --json";

const SETUP_PROMPT = [
  "Use the Replay CLI (`replay`) to verify the deployed target at <target-url>.",
  "Start runs with `replay run --url <target-url> --instruction \"Verify the invariants for the " +
  "feature branch.\"`",
  "--directions 3 --wait --json` and inspect results with `replay show <id> --json`.",
  "Use `--fast` for quick exploration. Report only findings returned by the sessions;",
  "never invent test results. The Replay server is at http://127.0.0.1:4174.",
].join(" ");

const AGENTS = [
  { name: "Claude Code", Icon: ClaudeIcon },
  { name: "Codex", Icon: CodexIcon },
  { name: "Cursor", Icon: CursorIcon },
  { name: "OpenCode", Icon: Terminal },
] as const;

function CommandBlock({
  label,
  text,
  mono = true,
}: {
  readonly label: string;
  readonly text: string;
  readonly mono?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground/70">
        {label}
      </span>
      <div className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-3">
        {mono ? (
          <MonoText className="min-w-0 flex-1 break-all text-foreground">{text}</MonoText>
        ) : (
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">{text}</p>
        )}
        <CopyButton label={`Copy ${label.toLowerCase()}`} text={text} />
      </div>
    </div>
  );
}

export function AgentsPage() {
  return (
    <div
      className={
        "mx-auto flex min-h-[70vh] w-full max-w-3xl flex-col items-center " +
        "justify-center gap-6 p-4 py-10 md:p-8"
      }
    >
      <Card className="w-full gap-6 px-6 py-8 ring-border md:px-8">
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-semibold text-foreground">
            Drive Replay from your coding agent
          </h1>
          <p className="text-sm text-muted-foreground">
            Give Claude Code, Codex, OpenCode or any shell-capable agent the Replay CLI. It starts
            recorded browser runs against a target and returns structured findings and artifacts.
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground/70">
            Works with
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {AGENTS.map(({ name, Icon }) => (
              <span
                className={
                  "flex items-center gap-1.5 rounded-md border border-border " +
                  "px-2.5 py-1.5 text-xs text-muted-foreground"
                }
                key={name}
              >
                <Icon className="size-3.5" />
                {name}
              </span>
            ))}
          </div>
        </div>
        <CommandBlock label="Run a recorded test from any agent" text={CLI_COMMAND} />
        <CommandBlock label="Or paste this setup prompt" mono={false} text={SETUP_PROMPT} />
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground/70">
            Useful commands
          </span>
          <div className="grid gap-1.5 text-xs text-muted-foreground">
            <MonoText>replay health</MonoText>
            <MonoText>replay list --json</MonoText>
            <MonoText>replay show &lt;session-id&gt; --json</MonoText>
            <MonoText>replay stop &lt;session-id&gt;</MonoText>
          </div>
          <p className="text-xs text-muted-foreground/80">
            The CLI is installed from this repo at <MonoText>bin/replay</MonoText> and talks
            to the same API as this UI. Set <MonoText>REPLAY_WEB_URL</MonoText> if the server is
            not on <MonoText>http://127.0.0.1:4174</MonoText>.
          </p>
        </div>
      </Card>
    </div>
  );
}
