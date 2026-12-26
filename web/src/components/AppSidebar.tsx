import { Bot, Folder, History, Settings, Terminal } from "lucide-react";
import { useEffect } from "react";

import logoDark from "@/assets/replay-logo-dark.svg";
import logoLight from "@/assets/replay-logo-light.svg";
import mark from "@/assets/replay-mark.svg";
import { NavUser } from "@/components/nav-user";
import {
  ResourceSwitcher,
  type ResourceSwitcherItem,
} from "@/components/resource-switcher";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { useTheme } from "@/platform/lib/theme";

export interface AppSidebarProps {
  readonly pathname: string;
  readonly navigate: (path: string) => void;
  readonly targets: readonly ResourceSwitcherItem[];
  readonly selectedTargetId: string;
  readonly onSelectTarget: (item: ResourceSwitcherItem) => void;
}

const TARGET_ICON = (
  <Folder aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
);
const RUNS_ICON = (
  <Bot aria-hidden="true" className="!size-5 shrink-0 group-data-[collapsible=icon]:!size-4" />
);
const TARGETS_ICON = (
  <Folder aria-hidden="true" className="!size-5 shrink-0 group-data-[collapsible=icon]:!size-4" />
);
const SESSIONS_ICON = (
  <History aria-hidden="true" className="!size-5 shrink-0 group-data-[collapsible=icon]:!size-4" />
);
const AGENTS_ICON = (
  <Terminal aria-hidden="true" className="!size-5 shrink-0 group-data-[collapsible=icon]:!size-4" />
);
const SETTINGS_ICON = (
  <Settings aria-hidden="true" className="!size-5 shrink-0 group-data-[collapsible=icon]:!size-4" />
);

function BrandLogo({ navigate }: { readonly navigate: (path: string) => void }) {
  const { theme } = useTheme();
  const fullLogo = theme === "dark" ? logoDark : logoLight;
  return (
    <button
      className={
        "flex h-20 items-center rounded-lg px-1.5 text-left " +
        "transition-colors hover:bg-sidebar-accent " +
        "group-data-[collapsible=icon]:h-12 group-data-[collapsible=icon]:justify-center " +
        "group-data-[collapsible=icon]:px-0"
      }
      onClick={() => navigate("/")}
      title="Replay"
      type="button"
    >
      <img
        alt="Replay"
        className="h-16 w-auto max-w-[220px] group-data-[collapsible=icon]:hidden"
        src={fullLogo}
      />
      <img
        alt="Replay"
        className="mx-auto hidden size-8 group-data-[collapsible=icon]:block"
        src={mark}
      />
    </button>
  );
}

function SidebarSwitchers({
  targets,
  selectedTargetId,
  onSelectTarget,
  navigate,
}: Omit<AppSidebarProps, "pathname">) {
  return (
    <SidebarHeader className="gap-1">
      <BrandLogo navigate={navigate} />
      <SidebarMenu>
        <SidebarMenuItem>
          <ResourceSwitcher
            avatar={TARGET_ICON}
            createLabel="Add target"
            items={[...targets]}
            onCreate={() => navigate("/targets/new")}
            onSelect={onSelectTarget}
            placeholder="Find target..."
            searchPlaceholder="Search targets..."
            selectedId={selectedTargetId}
            showChevron={false}
          />
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarHeader>
  );
}

function SidebarNavigation({ pathname, navigate }: Pick<AppSidebarProps, "pathname" | "navigate">) {
  const targetsActive = pathname === "/targets" || pathname.startsWith("/targets/");
  const sessionsActive =
    pathname === "/sessions" ||
    pathname.startsWith("/sessions/") ||
    pathname.startsWith("/compare/");
  const settingsActive = pathname === "/settings" || pathname.startsWith("/settings/");
  return (
    <SidebarMenu className="gap-1">
      <SidebarMenuItem>
        <SidebarMenuButton isActive={pathname === "/"} onClick={() => navigate("/")} tooltip="Runs">
          {RUNS_ICON}
          <span>Runs</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={targetsActive}
          onClick={() => navigate("/targets")}
          tooltip="Targets"
        >
          {TARGETS_ICON}
          <span>Targets</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={sessionsActive}
          onClick={() => navigate("/sessions")}
          tooltip="Sessions"
        >
          {SESSIONS_ICON}
          <span>Sessions</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={pathname === "/agents"}
          onClick={() => navigate("/agents")}
          tooltip="Agents"
        >
          {AGENTS_ICON}
          <span>Agents</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={settingsActive}
          onClick={() => navigate("/settings")}
          tooltip="Settings"
        >
          {SETTINGS_ICON}
          <span>Settings</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export function AppSidebar({
  pathname,
  navigate,
  targets,
  selectedTargetId,
  onSelectTarget,
}: AppSidebarProps) {
  const { isMobile, setOpenMobile } = useSidebar();
  useEffect(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
  }, [isMobile, pathname, setOpenMobile]);
  const selectTarget = (item: ResourceSwitcherItem): void => {
    onSelectTarget(item);
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  return (
    <Sidebar className="border-r border-sidebar-border" collapsible="icon">
      <SidebarSwitchers
        targets={targets}
        navigate={navigate}
        onSelectTarget={selectTarget}
        selectedTargetId={selectedTargetId}
      />
      <SidebarContent className="p-2">
        <SidebarNavigation navigate={navigate} pathname={pathname} />
      </SidebarContent>
      <SidebarFooter>
        <NavUser
          email="local@replay"
          name="Local developer"
          onOpenSettings={() => navigate("/settings")}
        />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
