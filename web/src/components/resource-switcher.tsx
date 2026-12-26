import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { useState } from "react";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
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
import { getInitials } from "@/lib/format";
import { cn } from "@/lib/utils";

export type ResourceSwitcherItem = {
  id: string;
  name: string;
};

type ResourceSwitcherProps = {
  placeholder: string;
  items: ResourceSwitcherItem[];
  selectedId?: string | undefined;
  avatar?: React.ReactNode;
  showChevron?: boolean | undefined;
  onSelect?: ((item: ResourceSwitcherItem) => void) | undefined;
  onCreate?: (() => void) | undefined;
  createLabel?: string | undefined;
  createDisabledReason?: string | undefined;
  emptyLabel?: string | undefined;
  searchPlaceholder?: string | undefined;
  className?: string | undefined;
};

const TRIGGER_CLASS =
  "h-9 w-full min-w-0 justify-start gap-2 rounded-lg px-2 text-foreground " +
  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground " +
  "aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground " +
  "dark:hover:bg-sidebar-accent dark:hover:text-sidebar-accent-foreground " +
  "group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-0 " +
  "group-data-[collapsible=icon]:px-0";

function SwitcherTriggerContent({
  avatar,
  selected,
  placeholder,
  showChevron,
}: {
  readonly avatar: React.ReactNode | undefined;
  readonly selected: ResourceSwitcherItem | undefined;
  readonly placeholder: string;
  readonly showChevron: boolean;
}) {
  return (
    <>
      {avatar !== undefined ? (
        <span className="grid size-5 shrink-0 place-items-center text-muted-foreground">
          {avatar}
        </span>
      ) : (
        <Avatar
          className={
            "size-5 shrink-0 rounded-md bg-sidebar-primary text-sidebar-primary-foreground"
          }
        >
          <AvatarFallback
            className={"rounded-md bg-sidebar-primary text-sidebar-primary-foreground"}
          >
            {getInitials(selected?.name ?? "?")}
          </AvatarFallback>
        </Avatar>
      )}
      <span
        className={
          "min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-left " +
          "text-sm font-medium group-data-[collapsible=icon]:hidden"
        }
      >
        {selected?.name ?? placeholder}
      </span>
      {showChevron ? (
        <ChevronsUpDown
          aria-hidden="true"
          className={
            "size-4 shrink-0 text-muted-foreground group-data-[collapsible=icon]:hidden"
          }
        />
      ) : null}
    </>
  );
}

function SwitcherItemList({
  filtered,
  selectedId,
  emptyLabel,
  onSelect,
}: {
  readonly filtered: readonly ResourceSwitcherItem[];
  readonly selectedId: string | undefined;
  readonly emptyLabel: string;
  readonly onSelect: ((item: ResourceSwitcherItem) => void) | undefined;
}) {
  if (filtered.length === 0) {
    return <div className="px-2 py-6 text-center text-sm text-muted-foreground">{emptyLabel}</div>;
  }
  return (
    <>
      {filtered.map((item) => (
        <DropdownMenuItem key={item.id} className="gap-2.5" onSelect={() => onSelect?.(item)}>
          <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
            {item.name}
          </span>
          {item.id === selectedId ? (
            <Check aria-hidden="true" className="size-4 shrink-0 text-foreground" />
          ) : null}
        </DropdownMenuItem>
      ))}
    </>
  );
}

function SwitcherCreateItem({
  createLabel,
  createDisabledReason,
  onCreate,
}: {
  readonly createLabel: string | undefined;
  readonly createDisabledReason: string | undefined;
  readonly onCreate: (() => void) | undefined;
}) {
  if (createLabel === undefined) {
    return null;
  }
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem disabled={!!createDisabledReason} onSelect={() => onCreate?.()}>
        <Plus aria-hidden="true" />
        {createLabel}
        {createDisabledReason ? (
          <span className="ml-auto text-xs text-muted-foreground">{createDisabledReason}</span>
        ) : null}
      </DropdownMenuItem>
    </>
  );
}

function SwitcherMenuContent({
  filtered,
  selectedId,
  emptyLabel,
  onSelect,
  searchPlaceholder,
  placeholder,
  createLabel,
  createDisabledReason,
  onCreate,
  query,
  setQuery,
}: {
  readonly filtered: readonly ResourceSwitcherItem[];
  readonly selectedId: string | undefined;
  readonly emptyLabel: string;
  readonly onSelect: ((item: ResourceSwitcherItem) => void) | undefined;
  readonly searchPlaceholder: string | undefined;
  readonly placeholder: string;
  readonly createLabel: string | undefined;
  readonly createDisabledReason: string | undefined;
  readonly onCreate: (() => void) | undefined;
  readonly query: string;
  readonly setQuery: (value: string) => void;
}) {
  return (
    <DropdownMenuContent
      align="start"
      className="w-(--radix-dropdown-menu-trigger-width) min-w-56"
    >
      <DropdownMenuLabel className="p-1.5">
        <Input
          autoFocus
          aria-label={searchPlaceholder ?? placeholder}
          className={
            "h-8 cursor-text border-transparent bg-transparent px-1.5 " +
            "!text-sm font-normal text-foreground caret-foreground"
          }
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => event.stopPropagation()}
          placeholder={searchPlaceholder ?? placeholder}
          value={query}
        />
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
      <SwitcherItemList
        emptyLabel={emptyLabel}
        filtered={filtered}
        onSelect={onSelect}
        selectedId={selectedId}
      />
      <SwitcherCreateItem
        createDisabledReason={createDisabledReason}
        createLabel={createLabel}
        onCreate={onCreate}
      />
    </DropdownMenuContent>
  );
}

export function ResourceSwitcher({
  placeholder,
  searchPlaceholder,
  items,
  selectedId,
  avatar,
  showChevron = true,
  onSelect,
  onCreate,
  createLabel,
  createDisabledReason,
  emptyLabel = "No results found.",
  className,
}: ResourceSwitcherProps) {
  const [query, setQuery] = useState("");
  const selected =
    selectedId === undefined ? items[0] : items.find((item) => item.id === selectedId);
  const trimmed = query.trim().toLowerCase();
  const filtered = trimmed
    ? items.filter((item) => item.name.toLowerCase().includes(trimmed))
    : items;
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) {
          setQuery("");
        }
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button className={cn(TRIGGER_CLASS, className)} variant="ghost">
          <SwitcherTriggerContent
            avatar={avatar}
            placeholder={placeholder}
            selected={selected}
            showChevron={showChevron}
          />
        </Button>
      </DropdownMenuTrigger>
      <SwitcherMenuContent
        createDisabledReason={createDisabledReason}
        createLabel={createLabel}
        emptyLabel={emptyLabel}
        filtered={filtered}
        onCreate={onCreate}
        onSelect={onSelect}
        placeholder={placeholder}
        query={query}
        searchPlaceholder={searchPlaceholder}
        selectedId={selected?.id}
        setQuery={setQuery}
      />
    </DropdownMenu>
  );
}
