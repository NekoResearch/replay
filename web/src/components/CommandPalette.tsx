import {
  Bot,
  Folder,
  History,
  Keyboard,
  Moon,
  Plus,
  Search,
  Settings,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useTheme } from "@/platform/lib/theme";
import type { Target, SessionRecord } from "@/types";
import { cn } from "@/lib/utils";

interface CommandItem {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly keywords: string;
  readonly icon: React.ReactNode;
  readonly run: () => void;
}

function focusNewRun(): void {
  window.setTimeout(() => {
    const field = document.getElementById("instruction");
    field?.focus();
  }, 0);
}

function makeCommand(
  id: string,
  label: string,
  hint: string,
  keywords: string,
  icon: React.ReactNode,
  run: () => void,
): CommandItem {
  return { id, label, hint, keywords, icon, run };
}

function buildNavigationCommands(
  navigate: (path: string) => void,
): CommandItem[] {
  const go = (path: string) => (): void => navigate(path);
  return [
    makeCommand(
      "agent",
      "Go to Runs",
      "Start a recorded run",
      "agent run new test target",
      <Bot className="size-4" />,
      go("/"),
    ),
    makeCommand(
      "new-run",
      "New run",
      "Focus the instruction field",
      "new run start create agent",
      <Plus className="size-4" />,
      () => {
        navigate("/");
        focusNewRun();
      },
    ),
    makeCommand(
      "targets",
      "Go to Targets",
      "Manage named deployments",
      "targets projects deployments urls",
      <Folder className="size-4" />,
      go("/targets"),
    ),
    makeCommand(
      "new-target",
      "New target",
      "Add a deployment to test",
      "new target add create project url",
      <Plus className="size-4" />,
      go("/targets/new"),
    ),
    makeCommand(
      "sessions",
      "Go to Sessions",
      "Search and replay saved runs",
      "sessions runs history recordings",
      <History className="size-4" />,
      go("/sessions"),
    ),
    makeCommand(
      "agents",
      "Go to Agents",
      "Connect Claude Code, Codex, OpenCode",
      "agents cli coding agent onboarding",
      <Terminal className="size-4" />,
      go("/agents"),
    ),
    makeCommand(
      "settings",
      "Go to Settings",
      "Model provider and API key",
      "settings provider key model",
      <Settings className="size-4" />,
      go("/settings"),
    ),
  ];
}

function buildSessionCommands(
  sessions: readonly SessionRecord[],
  navigate: (path: string) => void,
): CommandItem[] {
  const recent = [...sessions]
    .sort((left, right) => right.startedAt - left.startedAt)
    .slice(0, 20);
  return recent.map((session) => {
    const instruction = session.instruction.replace(/\s+/g, " ").trim();
    const label = instruction.length > 64 ? `${instruction.slice(0, 61)}...` : instruction;
    const run = (): void => navigate(`/sessions/${encodeURIComponent(session.id)}`);
    return makeCommand(
      `session:${session.id}`,
      label || session.id,
      `${session.verdict} · ${session.status}`,
      [
        session.id,
        session.instruction,
        session.targetUrl,
        session.direction ?? "",
        session.verdict,
        session.status,
      ].join(" "),
      <History className="size-4" />,
      run,
    );
  });
}


function buildTargetCommands(
  targets: readonly Target[],
  navigate: (path: string) => void,
): CommandItem[] {
  return targets.slice(0, 50).map((target) => {
    const run = (): void => navigate(`/targets/${encodeURIComponent(target.id)}`);
    return makeCommand(
      `target:${target.id}`,
      target.name,
      "Target",
      `${target.name} ${target.url} ${target.description ?? ""} target project`,
      <Folder className="size-4" />,
      run,
    );
  });
}

function buildUtilityCommands(
  theme: string,
  onShowShortcuts: () => void,
  toggleTheme: () => void,
): CommandItem[] {
  const nextTheme = theme === "dark" ? "light" : "dark";
  return [
    makeCommand(
      "theme",
      `Switch to ${nextTheme} theme`,
      "Appearance",
      "theme dark light appearance toggle",
      <Moon className="size-4" />,
      toggleTheme,
    ),
    makeCommand(
      "shortcuts",
      "Keyboard shortcuts",
      "Show all shortcuts",
      "keyboard shortcuts help keys",
      <Keyboard className="size-4" />,
      onShowShortcuts,
    ),
  ];
}

function buildCommands(
  theme: string,
  navigate: (path: string) => void,
  onShowShortcuts: () => void,
  toggleTheme: () => void,
  sessions: readonly SessionRecord[],
  targets: readonly Target[],
): CommandItem[] {
  return [
    ...buildNavigationCommands(navigate),
    ...buildTargetCommands(targets, navigate),
    ...buildSessionCommands(sessions, navigate),
    ...buildUtilityCommands(theme, onShowShortcuts, toggleTheme),
  ];
}

function filterCommands(items: readonly CommandItem[], query: string): CommandItem[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) {
    return [...items];
  }
  return items.filter((item) =>
    `${item.label} ${item.hint} ${item.keywords}`.toLowerCase().includes(trimmed),
  );
}

function PaletteInput({
  query,
  setQuery,
  onKeyDown,
}: {
  readonly query: string;
  readonly setQuery: (value: string) => void;
  readonly onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <div className="flex items-center gap-2 border-b border-border px-3">
      <Search className="size-4 shrink-0 text-muted-foreground" />
      <input
        autoFocus
        className={
          "h-11 w-full bg-transparent text-sm outline-none " +
          "placeholder:text-muted-foreground"
        }
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Type a command or search…"
        value={query}
      />
    </div>
  );
}

function PaletteRows({
  filtered,
  active,
  onActive,
  onRun,
}: {
  readonly filtered: readonly CommandItem[];
  readonly active: number;
  readonly onActive: (index: number) => void;
  readonly onRun: (item: CommandItem) => void;
}) {
  if (filtered.length === 0) {
    return (
      <p className="px-2 py-6 text-center text-sm text-muted-foreground">
        No matching commands.
      </p>
    );
  }
  return (
    <>
      {filtered.map((item, index) => (
        <button
          className={cn(
            "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm",
            index === active ? "bg-accent text-foreground" : "text-muted-foreground",
          )}
          key={item.id}
          onClick={() => onRun(item)}
          onMouseEnter={() => onActive(index)}
          type="button"
        >
          <span
            className={
              "grid size-6 shrink-0 place-items-center rounded-md " +
              "border border-border bg-muted/40"
            }
          >
            {item.icon}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {item.label}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground">{item.hint}</span>
        </button>
      ))}
    </>
  );
}

function handlePaletteKeyDown(
  event: React.KeyboardEvent<HTMLInputElement>,
  filtered: readonly CommandItem[],
  active: number,
  setActive: React.Dispatch<React.SetStateAction<number>>,
  runItem: (item: CommandItem) => void,
): void {
  if (event.key === "ArrowDown") {
    event.preventDefault();
    setActive((current) => Math.min(filtered.length - 1, current + 1));
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    setActive((current) => Math.max(0, current - 1));
  } else if (event.key === "Enter") {
    event.preventDefault();
    const item = filtered[active];
    if (item !== undefined) {
      runItem(item);
    }
  }
}

function PaletteFooter() {
  return (
    <div
      className={
        "flex items-center gap-3 border-t border-border px-3 py-2 " +
        "text-[11px] text-muted-foreground"
      }
    >
      <span>↑↓ navigate</span>
      <span>↵ select</span>
      <span>esc close</span>
    </div>
  );
}

export function CommandPalette({
  open,
  onOpenChange,
  navigate,
  onShowShortcuts,
  sessions,
  targets,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly navigate: (path: string) => void;
  readonly onShowShortcuts: () => void;
  readonly sessions: readonly SessionRecord[];
  readonly targets: readonly Target[];
}) {
  const { theme, toggle } = useTheme();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const items = useMemo(
    () => buildCommands(theme, navigate, onShowShortcuts, toggle, sessions, targets),
    [targets, navigate, onShowShortcuts, sessions, theme, toggle],
  );
  const filtered = useMemo(() => filterCommands(items, query), [items, query]);
  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
    }
  }, [open]);
  useEffect(() => {
    setActive((current) => Math.min(current, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);
  const runItem = (item: CommandItem): void => {
    onOpenChange(false);
    item.run();
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    handlePaletteKeyDown(event, filtered, active, setActive, runItem);
  };
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="top-[18%] max-w-lg translate-y-0 gap-0 overflow-hidden p-0"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Search and run Replay commands.
        </DialogDescription>
        <PaletteInput onKeyDown={onKeyDown} query={query} setQuery={setQuery} />
        <div className="max-h-80 overflow-y-auto p-1.5">
          <PaletteRows
            active={active}
            filtered={filtered}
            onActive={setActive}
            onRun={runItem}
          />
        </div>
        <PaletteFooter />
      </DialogContent>
    </Dialog>
  );
}
