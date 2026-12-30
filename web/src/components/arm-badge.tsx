import { Badge } from "@/components/ui/badge";
import type { DiscoveryArm } from "@/types";

export function ArmBadge({
  arm,
  className = "",
}: {
  readonly arm: DiscoveryArm | null | undefined;
  readonly className?: string;
}) {
  const label = arm ?? "unassigned";
  return (
    <Badge
      className={className}
      variant={arm === "white-box" ? "secondary" : "outline"}
      title={arm === "black-box"
        ? "Black-box arm: no repository, diff or read_file access"
        : arm === "white-box"
          ? "White-box arm: repository, branch diff and read_file access"
          : undefined}
    >
      {label}
    </Badge>
  );
}
