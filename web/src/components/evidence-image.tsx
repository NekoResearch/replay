import { Image as ImageIcon, Loader2 } from "lucide-react";
import { useState } from "react";

import { artifactUrl } from "@/api";
import { cn } from "@/lib/utils";

interface EvidenceImageProps {
  readonly sessionId: string;
  readonly relativePath: string | null;
  readonly alt: string;
  readonly running?: boolean;
  readonly className?: string;
}

export function EvidenceImage({
  sessionId,
  relativePath,
  alt,
  running = false,
  className,
}: EvidenceImageProps) {
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = artifactUrl(sessionId, relativePath);
  const loaded = src !== null && loadedSrc === src;
  const failed = src !== null && failedSrc === src;
  const placeholder = failed
    ? "Screenshot could not be loaded."
    : running
      ? "Waiting for the agent to capture a screenshot…"
      : "No screenshot captured.";
  return (
    <div
      className={cn(
        "relative aspect-video w-full overflow-hidden rounded-lg border border-border " +
          "bg-muted/20",
        className,
      )}
    >
      {!loaded ? (
        <div
          className={
            "absolute inset-0 flex flex-col items-center justify-center gap-2 " +
            "px-4 text-center text-xs text-muted-foreground"
          }
        >
          {running && !failed ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <ImageIcon className="size-5 opacity-60" />
          )}
          <span>{placeholder}</span>
        </div>
      ) : null}
      {src !== null && !failed ? (
        <img
          alt={alt}
          className={cn(
            "absolute inset-0 h-full w-full object-cover object-top " +
              "transition-opacity duration-200",
            loaded ? "opacity-100" : "opacity-0",
          )}
          onError={() => setFailedSrc(src)}
          onLoad={() => setLoadedSrc(src)}
          src={src}
        />
      ) : null}
    </div>
  );
}
