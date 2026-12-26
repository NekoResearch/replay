import { Moon, Sun } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useTheme } from "@/platform/lib/theme";

type ThemeSwitcherProps = {
  /**
   * Render shape:
   * - `button` (default): standalone icon button (e.g. auth pages).
   * - `menu-item`: a dropdown menu entry (e.g. the profile menu).
   */
  variant?: "button" | "menu-item";
  label?: string;
  className?: string;
  iconClassName?: string;
  children?: React.ReactNode;
};

export function ThemeSwitcher({
  variant = "button",
  label,
  className,
  iconClassName,
  children = "Theme",
}: ThemeSwitcherProps) {
  const { theme, toggle } = useTheme();
  const isDark = theme === "dark";
  const accessibleLabel = label ?? (isDark ? "Switch to light mode" : "Switch to dark mode");
  const resolvedIconClassName = iconClassName ?? (variant === "menu-item" ? "size-4" : "size-6");
  const icon = isDark ? (
    <Sun aria-hidden="true" className={resolvedIconClassName} />
  ) : (
    <Moon aria-hidden="true" className={resolvedIconClassName} />
  );

  if (variant === "menu-item") {
    return (
      <DropdownMenuItem className={className} onSelect={toggle}>
        {icon}
        <span>{children}</span>
      </DropdownMenuItem>
    );
  }

  return (
    <Button
      aria-label={accessibleLabel}
      className={className}
      onClick={toggle}
      size="icon-lg"
      title={accessibleLabel}
      type="button"
      variant="ghost"
    >
      {icon}
    </Button>
  );
}
