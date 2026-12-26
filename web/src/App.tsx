import { Keyboard, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { fetchHealth, fetchSessions } from "@/api";
import { useCachedQuery } from "@/cache";
import { useTargetsQuery } from "@/targets";
import { AppSidebar } from "@/components/AppSidebar";
import { CommandPalette } from "@/components/CommandPalette";
import type { ResourceSwitcherItem } from "@/components/resource-switcher";
import { SettingsSidebar } from "@/components/SettingsSidebar";
import { ShortcutsDialog } from "@/components/ShortcutsDialog";
import { Button } from "@/components/ui/button";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AgentPage } from "@/pages/AgentPage";
import { AgentsPage } from "@/pages/AgentsPage";
import { TargetPage } from "@/pages/TargetPage";
import { TargetsPage } from "@/pages/TargetsPage";
import { ComparePage } from "@/pages/ComparePage";
import { SessionDetailPage } from "@/pages/SessionDetailPage";
import { SessionsPage } from "@/pages/SessionsPage";
import { SettingsPage } from "@/pages/SettingsPage";
import type { Target, SessionRecord } from "@/types";

const TARGET_SELECTION_KEY = "replay-target-selection";
const ROUTE_SHORTCUTS: Readonly<Record<string, string>> = {
  "1": "/",
  "2": "/targets",
  "3": "/sessions",
  "4": "/agents",
  "5": "/settings",
};

function storedId(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function persist(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    return;
  }
}

interface LocationState {
  readonly pathname: string;
  readonly search: string;
}

function usePathname(): [string, string, (path: string) => void] {
  const [location, setLocation] = useState<LocationState>(() => ({
    pathname: window.location.pathname || "/",
    search: window.location.search || "",
  }));
  useEffect(() => {
    const onPop = (): void =>
      setLocation({
        pathname: window.location.pathname || "/",
        search: window.location.search || "",
      });
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const navigate = useCallback((path: string): void => {
    const url = new URL(path, window.location.origin);
    const next = `${url.pathname}${url.search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (next !== current) {
      window.history.pushState({}, "", next);
    }
    setLocation({ pathname: url.pathname, search: url.search });
    window.scrollTo({ top: 0 });
  }, []);
  return [location.pathname, location.search, navigate];
}

interface ShortcutState {
  readonly paletteOpen: boolean;
  readonly setPaletteOpen: (open: boolean) => void;
  readonly shortcutsOpen: boolean;
  readonly setShortcutsOpen: (open: boolean) => void;
}

function useGlobalShortcuts(navigate: (path: string) => void): ShortcutState {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      const mod = event.metaKey || event.ctrlKey;
      if (mod && (event.key.toLowerCase() === "k" || event.code === "KeyK")) {
        event.preventDefault();
        setPaletteOpen((value) => !value);
        return;
      }
      if (mod && ROUTE_SHORTCUTS[event.key] !== undefined) {
        event.preventDefault();
        navigate(ROUTE_SHORTCUTS[event.key] ?? "/");
        return;
      }
      if (!mod && !event.altKey && !typing && event.key === "?") {
        event.preventDefault();
        setShortcutsOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [navigate]);
  return { paletteOpen, setPaletteOpen, shortcutsOpen, setShortcutsOpen };
}

function useTargetList(targets: readonly Target[]): ResourceSwitcherItem[] {
  return useMemo(
    () => targets.map((target) => ({ id: target.id, name: target.name })),
    [targets],
  );
}

function titleFor(pathname: string): string {
  if (pathname === "/") {
    return "Runs";
  }
  if (pathname === "/targets") {
    return "Targets";
  }
  if (pathname === "/targets/new") {
    return "New target";
  }
  if (pathname.startsWith("/targets/")) {
    return "Target";
  }
  if (pathname === "/sessions") {
    return "Sessions";
  }
  if (pathname === "/agents") {
    return "Agents";
  }
  if (pathname === "/compare" || pathname.startsWith("/compare/")) {
    return "Compare";
  }
  if (pathname === "/settings" || pathname.startsWith("/settings/")) {
    return "Settings";
  }
  if (pathname.startsWith("/sessions/")) {
    return "Session";
  }
  return "Replay";
}

interface TargetState {
  readonly activeTargetId: string;
  readonly selectedTarget: Target | null;
  readonly onSelectTarget: (item: ResourceSwitcherItem) => void;
  readonly onSelectTargetId: (id: string) => void;
}

function useTargetState(
  items: readonly ResourceSwitcherItem[],
  targets: readonly Target[],
): TargetState {
  const [targetId, setTargetId] = useState(() => storedId(TARGET_SELECTION_KEY, ""));
  const selected = items.some((item) => item.id === targetId) ? targetId : (items[0]?.id ?? "");
  const activeTargetId = selected;
  const selectedTarget = targets.find((target) => target.id === activeTargetId) ?? null;
  const onSelectTargetId = (id: string): void => {
    persist(TARGET_SELECTION_KEY, id);
    setTargetId(id);
  };
  const onSelectTarget = (item: ResourceSwitcherItem): void => onSelectTargetId(item.id);
  return { activeTargetId, selectedTarget, onSelectTarget, onSelectTargetId };
}

function AppHeader({
  pathname,
  onOpenPalette,
  onOpenShortcuts,
}: {
  readonly pathname: string;
  readonly onOpenPalette: () => void;
  readonly onOpenShortcuts: () => void;
}) {
  return (
    <header
      className={
        "sticky top-0 z-20 flex h-14 shrink-0 items-center gap-3 border-b border-border " +
        "bg-background/95 px-4 backdrop-blur"
      }
    >
      <SidebarTrigger />
      <h1 className="text-sm font-semibold text-foreground">{titleFor(pathname)}</h1>
      <div className="ml-auto flex items-center gap-1">
        <Button
          aria-label="Search"
          className="gap-2 text-muted-foreground"
          onClick={onOpenPalette}
          size="sm"
          variant="ghost"
        >
          <Search className="size-3.5" />
          <span className="hidden sm:inline">Search</span>
          <kbd className="rounded border border-border px-1.5 font-mono text-[10px]">⌘K</kbd>
        </Button>
        <Button
          aria-label="Keyboard shortcuts"
          onClick={onOpenShortcuts}
          size="icon-sm"
          title="Keyboard shortcuts"
          variant="ghost"
        >
          <Keyboard className="size-4" />
        </Button>
      </div>
    </header>
  );
}

function RoutedPage({
  pathname,
  search,
  navigate,
  selectedTarget,
  onSelectTargetId,
}: {
  readonly pathname: string;
  readonly search: string;
  readonly navigate: (path: string) => void;
  readonly selectedTarget: Target | null;
  readonly onSelectTargetId: (id: string) => void;
}) {
  const sessionId = pathname.startsWith("/sessions/") ? (pathname.split("/")[2] ?? null) : null;
  const groupId = pathname.startsWith("/compare/") ? (pathname.split("/")[2] ?? null) : null;
  const targetId = pathname.startsWith("/targets/") && pathname !== "/targets/new"
    ? decodeURIComponent(pathname.split("/")[2] ?? "")
    : null;
  if (pathname === "/targets") {
    return <TargetsPage navigate={navigate} />;
  }
  if (pathname === "/targets/new") {
    return <TargetPage targetId={null} key="new" navigate={navigate} />;
  }
  if (targetId !== null && targetId.length > 0) {
    return <TargetPage targetId={targetId} key={targetId} navigate={navigate} />;
  }
  if (pathname === "/sessions") {
    return <SessionsPage navigate={navigate} selectedTarget={selectedTarget} />;
  }
  if (pathname === "/agents") {
    return <AgentsPage />;
  }
  if (pathname === "/settings" || pathname === "/settings/providers") {
    return <SettingsPage navigate={navigate} search={search} section="providers" />;
  }
  if (pathname === "/settings/general") {
    return <SettingsPage navigate={navigate} search={search} section="general" />;
  }
  if (pathname === "/compare") {
    return <ComparePage groupId="" navigate={navigate} />;
  }
  if (groupId !== null) {
    return <ComparePage groupId={decodeURIComponent(groupId)} navigate={navigate} />;
  }
  if (sessionId !== null) {
    return <SessionDetailPage navigate={navigate} sessionId={sessionId} />;
  }
  return (
    <AgentPage
      navigate={navigate}
      onSelectTargetId={onSelectTargetId}
      selectedTargetId={selectedTarget?.id ?? null}
    />
  );
}

export function App() {
  const [pathname, search, navigate] = usePathname();
  const sessionsQuery = useCachedQuery<{ sessions: SessionRecord[] }>("sessions", fetchSessions, {
    refreshMs: 5_000,
  });
  useCachedQuery("health", fetchHealth);
  const targetsQuery = useTargetsQuery();
  const sessions = useMemo(() => sessionsQuery.data?.sessions ?? [], [sessionsQuery.data]);
  const targets = useMemo(() => targetsQuery.data?.targets ?? [], [targetsQuery.data]);
  const items = useTargetList(targets);
  const selection = useTargetState(items, targets);
  const shortcuts = useGlobalShortcuts(navigate);
  const openPalette = (): void => shortcuts.setPaletteOpen(true);
  const openShortcuts = (): void => shortcuts.setShortcutsOpen(true);
  const settingsRoute = pathname === "/settings" || pathname.startsWith("/settings/");
  return (
    <SidebarProvider className="min-h-svh">
      {settingsRoute ? (
        <SettingsSidebar navigate={navigate} pathname={pathname} />
      ) : (
        <AppSidebar
          targets={items}
          navigate={navigate}
          onSelectTarget={selection.onSelectTarget}
          pathname={pathname}
          selectedTargetId={selection.activeTargetId}
        />
      )}
      <SidebarInset className="min-w-0">
        <AppHeader
          onOpenPalette={openPalette}
          onOpenShortcuts={openShortcuts}
          pathname={pathname}
        />
        <RoutedPage
          navigate={navigate}
          onSelectTargetId={selection.onSelectTargetId}
          pathname={pathname}
          search={search}
          selectedTarget={selection.selectedTarget}
        />
      </SidebarInset>
      <CommandPalette
        targets={targets}
        navigate={navigate}
        onOpenChange={shortcuts.setPaletteOpen}
        onShowShortcuts={openShortcuts}
        open={shortcuts.paletteOpen}
        sessions={sessions}
      />
      <ShortcutsDialog
        onOpenChange={shortcuts.setShortcutsOpen}
        open={shortcuts.shortcutsOpen}
      />
    </SidebarProvider>
  );
}
