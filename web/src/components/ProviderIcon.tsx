import { Cpu } from "lucide-react";

import anthropicIcon from "@/assets/providers/anthropic.svg";
import googleIcon from "@/assets/providers/google.svg";
import openaiIcon from "@/assets/providers/openai.svg";
import opencodeIcon from "@/assets/providers/opencode.svg";
import openrouterIcon from "@/assets/providers/openrouter.svg";
import vercelIcon from "@/assets/providers/vercel.svg";
import zaiIcon from "@/assets/providers/zai.svg";
import { cn } from "@/lib/utils";

const PROVIDER_ICONS: Readonly<Record<string, string>> = {
  openai: openaiIcon,
  anthropic: anthropicIcon,
  google: googleIcon,
  opencode: opencodeIcon,
  openrouter: openrouterIcon,
  vercel: vercelIcon,
  zai: zaiIcon,
};

const INVERT_ON_DARK = new Set(["openai", "anthropic", "opencode", "vercel"]);

export function ProviderIcon({
  providerId,
  className,
}: {
  readonly providerId: string;
  readonly className?: string;
}) {
  const src = PROVIDER_ICONS[providerId];
  if (src === undefined) {
    return (
      <Cpu
        aria-hidden="true"
        className={cn("size-4 shrink-0 text-muted-foreground", className)}
      />
    );
  }
  return (
    <img
      alt=""
      aria-hidden="true"
      className={cn(
        "size-4 shrink-0 object-contain",
        INVERT_ON_DARK.has(providerId) ? "dark:invert" : "",
        className,
      )}
      src={src}
    />
  );
}
