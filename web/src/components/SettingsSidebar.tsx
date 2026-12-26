import { ArrowLeft, KeyRound, SlidersHorizontal } from "lucide-react";
import { useEffect } from "react";

import { NavUser } from "@/components/nav-user";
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

const SECTIONS = [
  {
    label: "Model providers",
    to: "/settings/providers",
    icon: <KeyRound aria-hidden="true" className="!size-5 shrink-0" />,
  },
  {
    label: "General",
    to: "/settings/general",
    icon: <SlidersHorizontal aria-hidden="true" className="!size-5 shrink-0" />,
  },
] as const;

export function SettingsSidebar({
  pathname,
  navigate,
}: {
  readonly pathname: string;
  readonly navigate: (path: string) => void;
}) {
  const activeSection = pathname === "/settings" ? "/settings/providers" : pathname;
  const { isMobile, setOpenMobile } = useSidebar();
  useEffect(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
  }, [isMobile, pathname, setOpenMobile]);
  return (
    <Sidebar className="border-r border-sidebar-border" collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={() => navigate("/")} tooltip="Back to app">
              <ArrowLeft aria-hidden="true" className="!size-5 shrink-0" />
              <span>Back to app</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem
            className={
              "mt-2 px-2 text-xs font-semibold uppercase tracking-wider " +
              "text-muted-foreground group-data-[collapsible=icon]:hidden"
            }
          >
            Settings
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent className="p-2">
        <SidebarMenu className="gap-1">
          {SECTIONS.map((section) => (
            <SidebarMenuItem key={section.to}>
              <SidebarMenuButton
                isActive={activeSection === section.to}
                onClick={() => navigate(section.to)}
                tooltip={section.label}
              >
                {section.icon}
                <span>{section.label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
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
