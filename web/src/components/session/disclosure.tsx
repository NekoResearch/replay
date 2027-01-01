import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export function Disclosure({
  summary,
  children,
  open = false,
  className,
}: {
  readonly summary: ReactNode;
  readonly children: ReactNode;
  readonly open?: boolean;
  readonly className?: string;
}) {
  return (
    <details className={cn("group/row", className)} open={open}>
      <summary
        className={
          "flex cursor-pointer list-none items-start gap-2 rounded-md py-2 text-sm " +
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring " +
          "[&::-webkit-details-marker]:hidden"
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={
            "mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform " +
            "group-open/row:rotate-90"
          }
        />
        {summary}
      </summary>
      <div className="pb-3 pl-6">{children}</div>
    </details>
  );
}
