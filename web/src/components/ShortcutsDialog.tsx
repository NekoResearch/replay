import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

const SHORTCUTS: ReadonlyArray<{ keys: readonly string[]; label: string }> = [
  { keys: ["⌘", "K"], label: "Open command palette" },
  { keys: ["⌘", "B"], label: "Toggle sidebar" },
  { keys: ["⌘", "1"], label: "Go to Runs" },
  { keys: ["⌘", "2"], label: "Go to Targets" },
  { keys: ["⌘", "3"], label: "Go to Sessions" },
  { keys: ["⌘", "4"], label: "Go to Agents" },
  { keys: ["⌘", "5"], label: "Go to Settings" },
  { keys: ["?"], label: "Show keyboard shortcuts" },
  { keys: ["Esc"], label: "Close dialog" },
];

function Keys({ keys }: { readonly keys: readonly string[] }) {
  return (
    <span className="flex items-center gap-1">
      {keys.map((key) => (
        <kbd
          className={
            "min-w-6 rounded border border-border bg-muted/40 px-1.5 py-0.5 " +
            "text-center font-mono text-[11px] text-foreground"
          }
          key={key}
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-md">
        <div className="space-y-1">
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>Move around Replay without leaving the keyboard.</DialogDescription>
        </div>
        <div className="divide-y divide-border">
          {SHORTCUTS.map((shortcut) => (
            <div
              className="flex items-center justify-between gap-4 py-2 text-sm"
              key={shortcut.label}
            >
              <span className="text-muted-foreground">{shortcut.label}</span>
              <Keys keys={shortcut.keys} />
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
