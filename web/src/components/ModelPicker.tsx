import { Check, Loader2 } from "lucide-react";
import { useState } from "react";

import { ProviderIcon } from "@/components/ProviderIcon";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { ModelOption, ProviderOption } from "@/types";

const MAX_VISIBLE_MODELS = 80;

function baseModelId(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const hash = value.indexOf("#");
  return hash === -1 ? value : value.slice(0, hash);
}

function normalizeSearch(value: string): string {
  return value.toLowerCase().replace(/[-_.:/]+/g, " ").replace(/\s+/g, " ").trim();
}

function filterModels(models: readonly ModelOption[], query: string): ModelOption[] {
  const trimmed = normalizeSearch(query);
  if (trimmed.length === 0) {
    return [...models];
  }
  return models.filter((model) =>
    normalizeSearch(`${model.id} ${model.name} ${model.providerName}`).includes(trimmed),
  );
}

function ModelMenuItems({
  models,
  filtered,
  selectedId,
  onSelect,
  configuredProviders,
}: {
  readonly models: readonly ModelOption[];
  readonly filtered: readonly ModelOption[];
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
  readonly configuredProviders: ReadonlySet<string> | null;
}) {
  if (filtered.length === 0) {
    return (
      <div className="px-2 py-6 text-center text-sm text-muted-foreground">
        {models.length === 0 ? "No models available." : "No models match."}
      </div>
    );
  }
  const visible = filtered.slice(0, MAX_VISIBLE_MODELS);
  return (
    <>
      {visible.map((model) => (
        <DropdownMenuItem
          className="flex items-start gap-2"
          key={model.id}
          onSelect={() => onSelect(model.id)}
        >
          <ProviderIcon className="mt-0.5 size-4" providerId={model.providerId} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm text-foreground">{model.name}</span>
            <span className="block truncate font-mono text-[11px] text-muted-foreground">
              {model.id}
            </span>
          </span>
          {configuredProviders !== null && !configuredProviders.has(model.providerId) ? (
            <span
              className={
                "mt-0.5 shrink-0 rounded border border-border px-1.5 text-[10px] " +
                "text-muted-foreground"
              }
            >
              Key needed
            </span>
          ) : null}
          {model.id === selectedId ? (
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground" />
          ) : null}
        </DropdownMenuItem>
      ))}
      {filtered.length > MAX_VISIBLE_MODELS ? (
        <div className="px-2 pt-1 pb-2 text-center text-[11px] text-muted-foreground">
          Showing {MAX_VISIBLE_MODELS} of {filtered.length} models. Type to narrow the list.
        </div>
      ) : null}
    </>
  );
}

function ModelTriggerLabel({
  loading,
  selected,
  placeholder,
}: {
  readonly loading: boolean;
  readonly selected: ModelOption | undefined;
  readonly placeholder: string;
}) {
  return (
    <>
      {loading ? (
        <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <ProviderIcon providerId={selected?.providerId ?? ""} />
      )}
      <span className="min-w-0 flex-1 truncate">
        {selected !== undefined
          ? `${selected.providerName} / ${selected.name}`
          : placeholder}
      </span>
      {selected !== undefined ? (
        <span
          className={
            "hidden max-w-44 shrink-0 truncate font-mono text-[11px] " +
            "text-muted-foreground sm:inline"
          }
        >
          {selected.id}
        </span>
      ) : null}
    </>
  );
}

function ModelDropdownContent({
  models,
  filtered,
  selectedId,
  configuredProviders,
  query,
  setQuery,
  onSelect,
}: {
  readonly models: readonly ModelOption[];
  readonly filtered: readonly ModelOption[];
  readonly selectedId: string | null;
  readonly configuredProviders: ReadonlySet<string> | null;
  readonly query: string;
  readonly setQuery: (value: string) => void;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <DropdownMenuContent
      align="start"
      className="w-(--radix-dropdown-menu-trigger-width) min-w-72"
    >
      <DropdownMenuLabel className="p-1.5">
        <Input
          autoFocus
          aria-label="Search models"
          className={
            "h-8 cursor-text border-transparent bg-transparent px-1.5 " +
            "!text-sm font-normal"
          }
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => event.stopPropagation()}
          placeholder="Search models or providers…"
          value={query}
        />
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
      <ModelMenuItems
        configuredProviders={configuredProviders}
        filtered={filtered}
        models={models}
        onSelect={onSelect}
        selectedId={selectedId}
      />
    </DropdownMenuContent>
  );
}

export function ModelPicker({
  models,
  providers,
  value,
  onChange,
  placeholder = "Select a model",
  loading = false,
  className,
}: {
  readonly models: readonly ModelOption[];
  readonly providers?: readonly ProviderOption[] | undefined;
  readonly value: string | null;
  readonly onChange: (id: string) => void;
  readonly placeholder?: string;
  readonly loading?: boolean;
  readonly className?: string;
}) {
  const [query, setQuery] = useState("");
  const base = baseModelId(value);
  const selected = models.find((model) => model.id === base);
  const filtered = filterModels(models, query);
  const configuredProviders = providers === undefined
    ? null
    : new Set(providers.filter((provider) => provider.configured).map((provider) => provider.id));
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) {
          setQuery("");
        }
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          className={cn(
            "h-9 w-full min-w-0 justify-start gap-2 px-2.5 text-left font-normal",
            className,
          )}
          variant="outline"
        >
          <ModelTriggerLabel loading={loading} placeholder={placeholder} selected={selected} />
        </Button>
      </DropdownMenuTrigger>
      <ModelDropdownContent
        configuredProviders={configuredProviders}
        filtered={filtered}
        models={models}
        onSelect={onChange}
        query={query}
        selectedId={selected?.id ?? null}
        setQuery={setQuery}
      />
    </DropdownMenu>
  );
}
