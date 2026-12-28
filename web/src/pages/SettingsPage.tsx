import { Check, CircleAlert, KeyRound, Loader2, Plus, Save, Search, Terminal } from "lucide-react";
import { useEffect, useState } from "react";

import {
  connectProvider,
  disconnectProvider,
  fetchModels,
  fetchSettings,
  saveSettingsModel,
} from "@/api";
import { setCached, useCachedQuery } from "@/cache";
import { ModelPicker } from "@/components/ModelPicker";
import { ProviderIcon } from "@/components/ProviderIcon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ModelsResponse, ProviderOption, PublicSettings } from "@/types";

function keySourceLabel(provider: ProviderOption): string {
  if (provider.keySource === "settings") {
    return "Saved in settings";
  }
  if (provider.keySource === "env") {
    return "From environment";
  }
  return "No key";
}

function useCatalog() {
  const modelsQuery = useCachedQuery<ModelsResponse>("models", fetchModels);
  const settingsQuery = useCachedQuery<{ settings: PublicSettings }>("settings", fetchSettings);
  const models = modelsQuery.data?.models ?? [];
  const settings = settingsQuery.data?.settings ?? null;
  const error = settings?.error ?? modelsQuery.data?.error ?? modelsQuery.error;
  const loading = modelsQuery.loading || settingsQuery.loading;
  const applySettings = (next: PublicSettings): void => {
    setCached("settings", { settings: next });
  };
  const reload = async (): Promise<void> => {
    try {
      const [modelsResult, settingsResult] = await Promise.all([fetchModels(), fetchSettings()]);
      setCached("models", modelsResult);
      setCached("settings", settingsResult);
    } catch (caught) {
      setCached("settings", {
        settings: {
          ...(settings ?? {
            model: null,
            modelSource: "default",
            providerId: null,
            providerName: null,
            configured: false,
            providers: [],
            error: null,
          }),
          error: caught instanceof Error ? caught.message : String(caught),
        },
      });
    }
  };
  return { models, settings, error, loading, applySettings, reload };
}

function useModelSave(
  settings: PublicSettings | null,
  onSettings: (next: PublicSettings) => void,
) {
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    setSelected(null);
    setSaved(false);
  }, [settings?.model]);
  const effective = selected ?? settings?.model ?? null;
  const unchanged =
    selected === null || (settings?.modelSource === "settings" && selected === settings.model);
  const change = (id: string): void => {
    setSelected(id);
    setSaved(false);
  };
  const save = async (): Promise<void> => {
    if (effective === null) {
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const result = await saveSettingsModel(effective);
      onSettings(result.settings);
      setSaved(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };
  return { effective, unchanged, saving, error, saved, change, save };
}

function DefaultModelMeta({
  settings,
  error,
  saved,
}: {
  readonly settings: PublicSettings | null;
  readonly error: string | null;
  readonly saved: boolean;
}) {
  const source =
    settings?.modelSource === "settings"
      ? "Saved in settings"
      : settings?.modelSource === "env"
        ? "Environment override"
        : "Default";
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>
          Source: <span className="text-foreground">{source}</span>
        </span>
        {settings?.providerName ? (
          <span>
            Provider: <span className="text-foreground">{settings.providerName}</span>
          </span>
        ) : null}
      </div>
      {error !== null ? (
        <p className="flex items-center gap-1.5 text-xs text-destructive">
          <CircleAlert className="size-3.5" />
          {error}
        </p>
      ) : null}
      {saved ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Check className="size-3.5" />
          Default model saved.
        </p>
      ) : null}
    </>
  );
}

function DefaultModelCard({
  settings,
  models,
  providers,
  loading,
  onSettings,
  onAddProvider,
}: {
  readonly settings: PublicSettings | null;
  readonly models: ModelsResponse["models"];
  readonly providers: readonly ProviderOption[];
  readonly loading: boolean;
  readonly onSettings: (next: PublicSettings) => void;
  readonly onAddProvider: (providerId: string) => void;
}) {
  const save = useModelSave(settings, onSettings);
  const configured = settings?.configured === true;
  const selectModel = (modelId: string): void => {
    const model = models.find((item) => item.id === modelId);
    if (model === undefined) {
      return;
    }
    const provider = providers.find((item) => item.id === model.providerId);
    if (provider?.configured !== true) {
      onAddProvider(model.providerId);
      return;
    }
    save.change(modelId);
  };
  return (
    <Card className="gap-4 px-5 py-5 ring-border">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Default model</h2>
          <p className="text-sm text-muted-foreground">
            Models come from providers with a configured key. Pick the default for new runs.
          </p>
        </div>
        <Badge variant={configured ? "default" : "destructive"}>
          <KeyRound />
          {configured ? "Configured" : "Missing provider key"}
        </Badge>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <div className="space-y-1.5">
          <Label>Active model</Label>
          <ModelPicker
            loading={loading}
            models={models}
            onChange={selectModel}
            providers={providers}
            value={save.effective}
          />
        </div>
        <Button
          className="h-9"
          disabled={save.saving || save.effective === null || save.unchanged}
          onClick={() => void save.save()}
        >
          {save.saving ? <Loader2 className="animate-spin" /> : <Save />}
          Save model
        </Button>
      </div>
      <DefaultModelMeta error={save.error} saved={save.saved} settings={settings} />
    </Card>
  );
}

function useProviderActions(provider: ProviderOption, onChanged: () => Promise<void>) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await connectProvider(provider.id, apiKey.trim());
      setCached("settings", result);
      setApiKey("");
      await onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await disconnectProvider(provider.id);
      setCached("settings", result);
      await onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return { apiKey, setApiKey, busy, error, connect, remove };
}

function ConfiguredProviderCard({
  provider,
  onChanged,
}: {
  readonly provider: ProviderOption;
  readonly onChanged: () => Promise<void>;
}) {
  const actions = useProviderActions(provider, onChanged);
  return (
    <Card className="gap-3 px-4 py-4 ring-border">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <ProviderIcon className="size-4" providerId={provider.id} />
            <span className="truncate text-sm font-medium text-foreground">{provider.name}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{provider.id}</span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {provider.modelCount} models · {keySourceLabel(provider)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline">Added</Badge>
          <Button
            disabled={actions.busy}
            onClick={() => void actions.remove()}
            size="sm"
            variant="outline"
          >
            Remove provider
          </Button>
        </div>
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
          Replace API key
        </summary>
        <div className="mt-3 flex flex-wrap items-start gap-2">
          <Input
            aria-label={`${provider.name} API key`}
            autoComplete="off"
            className="h-8 min-w-48 flex-1"
            onChange={(event) => actions.setApiKey(event.target.value)}
            placeholder="Paste API key"
            type="password"
            value={actions.apiKey}
          />
          <Button
            disabled={actions.busy || actions.apiKey.trim().length < 8}
            onClick={() => void actions.connect()}
            size="sm"
          >
            {actions.busy ? <Loader2 className="animate-spin" /> : <KeyRound />}
            Save key
          </Button>
        </div>
      </details>
      {actions.error !== null ? (
        <p className="text-xs text-destructive">{actions.error}</p>
      ) : null}
    </Card>
  );
}

function ProviderPickerRows({
  providers,
  query,
  onSelect,
}: {
  readonly providers: readonly ProviderOption[];
  readonly query: string;
  readonly onSelect: (provider: ProviderOption) => void;
}) {
  const trimmed = query.trim().toLowerCase();
  const filtered = providers.filter((provider) =>
    `${provider.name} ${provider.id} ${provider.defaultModel}`.toLowerCase().includes(trimmed),
  );
  if (filtered.length === 0) {
    return (
      <p className="py-8 text-center text-sm text-muted-foreground">No providers match.</p>
    );
  }
  return (
    <div className="grid gap-1.5">
      {filtered.map((provider) => (
        <button
          className={
            "flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5 " +
            "text-left text-sm transition-colors hover:bg-muted/40 disabled:opacity-60 " +
            "disabled:hover:bg-transparent"
          }
          disabled={provider.configured}
          key={provider.id}
          onClick={() => onSelect(provider)}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-2">
            <ProviderIcon className="size-4" providerId={provider.id} />
            <span className="min-w-0">
              <span className="block truncate font-medium text-foreground">{provider.name}</span>
              <span className="block truncate font-mono text-[11px] text-muted-foreground">
                {provider.id} · {provider.defaultModel}
              </span>
            </span>
          </span>
          {provider.configured ? (
            <Badge variant="outline">Added</Badge>
          ) : (
            <Plus className="size-4" />
          )}
        </button>
      ))}
    </div>
  );
}

function useProviderKeyConnect(
  provider: ProviderOption,
  onChanged: () => Promise<void>,
  onConnected: () => void,
) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await connectProvider(provider.id, apiKey.trim());
      setCached("settings", result);
      await onChanged();
      onConnected();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return { apiKey, setApiKey, busy, error, connect };
}

function ProviderKeyStep({
  provider,
  returnTo,
  onChanged,
  onBack,
  onConnected,
}: {
  readonly provider: ProviderOption;
  readonly returnTo: string | null;
  readonly onChanged: () => Promise<void>;
  readonly onBack: () => void;
  readonly onConnected: () => void;
}) {
  const connect = useProviderKeyConnect(provider, onChanged, onConnected);
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <ProviderIcon className="size-5" providerId={provider.id} />
          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-foreground">{provider.name}</div>
            <div className="truncate font-mono text-[11px] text-muted-foreground">
              {provider.id} · {provider.defaultModel}
            </div>
          </div>
        </div>
        <Button onClick={onBack} size="sm" variant="ghost">
          Back
        </Button>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="provider-api-key">API key</Label>
        <Input
          autoComplete="off"
          autoFocus
          id="provider-api-key"
          onChange={(event) => connect.setApiKey(event.target.value)}
          placeholder="Paste API key"
          type="password"
          value={connect.apiKey}
        />
      </div>
      {connect.error !== null ? (
        <p className="text-xs text-destructive">{connect.error}</p>
      ) : null}
      {returnTo !== null ? (
        <p className="text-xs text-muted-foreground">
          After adding this provider, Replay returns to the previous page.
        </p>
      ) : null}
      <Button
        className="w-full"
        disabled={connect.busy || connect.apiKey.trim().length < 8}
        onClick={() => void connect.connect()}
      >
        {connect.busy ? <Loader2 className="animate-spin" /> : <KeyRound />}
        Add provider
      </Button>
    </div>
  );
}

function ProviderSearchStep({
  providers,
  onSelect,
}: {
  readonly providers: readonly ProviderOption[];
  readonly onSelect: (provider: ProviderOption) => void;
}) {
  const [query, setQuery] = useState("");
  return (
    <div className="space-y-3">
      <div className="relative">
        <Search
          className={
            "pointer-events-none absolute top-1/2 left-2.5 size-4 " +
            "-translate-y-1/2 text-muted-foreground"
          }
        />
        <Input
          autoFocus
          className="h-9 pl-9"
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search providers, Gemini, OpenCode, OpenRouter, Z.AI…"
          value={query}
        />
      </div>
      <div className="max-h-80 overflow-y-auto pr-1">
        <ProviderPickerRows onSelect={onSelect} providers={providers} query={query} />
      </div>
    </div>
  );
}

function AddProviderDialog({
  open,
  providers,
  initialProviderId,
  returnTo,
  onChanged,
  onClose,
}: {
  readonly open: boolean;
  readonly providers: readonly ProviderOption[];
  readonly initialProviderId: string | null;
  readonly returnTo: string | null;
  readonly onChanged: () => Promise<void>;
  readonly onClose: (connected: boolean) => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setSelectedId(initialProviderId);
    }
  }, [open, initialProviderId]);
  const selected = providers.find((provider) => provider.id === selectedId) ?? null;
  const goBack = (): void => {
    if (initialProviderId !== null) {
      onClose(false);
      return;
    }
    setSelectedId(null);
  };
  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose(false);
        }
      }}
      open={open}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{selected === null ? "Add provider" : `Add ${selected.name}`}</DialogTitle>
          <DialogDescription>
            {selected === null
              ? "Search supported providers and add an API key to make their models available."
              : "The key is stored locally in Replay settings and never returned by the API."}
          </DialogDescription>
        </DialogHeader>
        {selected === null ? (
          <ProviderSearchStep
            onSelect={(provider) => setSelectedId(provider.id)}
            providers={providers}
          />
        ) : (
          <ProviderKeyStep
            onBack={goBack}
            onChanged={onChanged}
            onConnected={() => onClose(true)}
            provider={selected}
            returnTo={returnTo}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ConfiguredProviders({
  providers,
  onChanged,
}: {
  readonly providers: readonly ProviderOption[];
  readonly onChanged: () => Promise<void>;
}) {
  const added = providers.filter((provider) => provider.configured);
  if (added.length === 0) {
    return (
      <Card className="px-5 py-8 text-center text-sm text-muted-foreground ring-border">
        No providers added yet. Use Add provider to add an API key and enable models.
      </Card>
    );
  }
  return (
    <div className="space-y-3">
      {added.map((provider) => (
        <ConfiguredProviderCard key={provider.id} onChanged={onChanged} provider={provider} />
      ))}
    </div>
  );
}

function useAddProviderFlow(
  providers: readonly ProviderOption[],
  navigate: (path: string) => void,
  search: string,
) {
  const params = new URLSearchParams(search);
  const addParam = params.get("add");
  const returnParam = params.get("return");
  const initialProviderId =
    addParam !== null && providers.some((provider) => provider.id === addParam) ? addParam : null;
  const returnTo =
    returnParam !== null && returnParam.startsWith("/") && !returnParam.startsWith("//")
      ? returnParam
      : null;
  const [addOpen, setAddOpen] = useState(initialProviderId !== null);
  useEffect(() => {
    if (initialProviderId !== null) {
      setAddOpen(true);
    }
  }, [initialProviderId]);
  const closeAdd = (connected: boolean): void => {
    setAddOpen(false);
    if (returnTo !== null && (connected || initialProviderId !== null)) {
      navigate(returnTo);
      return;
    }
    if (initialProviderId !== null) {
      navigate("/settings/providers");
    }
  };
  const addProvider = (providerId: string): void => {
    const back = encodeURIComponent(window.location.pathname + window.location.search);
    navigate(`/settings/providers?add=${encodeURIComponent(providerId)}&return=${back}`);
  };
  return { addOpen, setAddOpen, initialProviderId, returnTo, closeAdd, addProvider };
}

function SettingsProviders({
  navigate,
  search,
}: {
  readonly navigate: (path: string) => void;
  readonly search: string;
}) {
  const catalog = useCatalog();
  const providers = catalog.settings?.providers ?? [];
  const flow = useAddProviderFlow(providers, navigate, search);
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 p-4 md:p-8">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Model providers</h2>
        <p className="text-sm text-muted-foreground">
          Add provider keys in Replay and choose models for web runs.
        </p>
      </div>
      <DefaultModelCard
        loading={catalog.loading}
        models={catalog.models}
        onAddProvider={flow.addProvider}
        onSettings={catalog.applySettings}
        providers={providers}
        settings={catalog.settings}
      />
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Added providers</h2>
          <Button onClick={() => flow.setAddOpen(true)} size="sm">
            <Plus />
            Add provider
          </Button>
        </div>
        <ConfiguredProviders onChanged={catalog.reload} providers={providers} />
      </div>
      <AddProviderDialog
        initialProviderId={flow.initialProviderId}
        onChanged={catalog.reload}
        onClose={flow.closeAdd}
        open={flow.addOpen}
        providers={providers}
        returnTo={flow.returnTo}
      />
    </div>
  );
}

function SettingsGeneral({ navigate }: { readonly navigate: (path: string) => void }) {
  const lines = [
    "replay run --url http://127.0.0.1:55861 \\",
    '  --instruction "Test the main flow and stubs" \\',
    "  --directions 3 --wait --json",
    "replay list --json",
    "replay show <session-id> --json",
  ];
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 p-4 md:p-8">
      <div>
        <h2 className="text-lg font-semibold text-foreground">General</h2>
        <p className="text-sm text-muted-foreground">
          Local workspace details and access for coding agents.
        </p>
      </div>
      <Card className="gap-4 px-5 py-5 ring-border">
        <h3 className="text-sm font-semibold text-foreground">Local workspace</h3>
        <p className="text-sm text-muted-foreground">
          Targets live in <span className="font-mono">data/web-targets.json</span>, agent runs
          in{" "}
          <span className="font-mono">data/web-sessions</span>, and provider keys in{" "}
          <span className="font-mono">data/web-settings.json</span> with mode 0600. Web runs use
          the Vercel AI SDK directly inside Replay. Docker is only used for the deployment
          under test.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => navigate("/targets")} size="sm" variant="outline">
            Manage targets
          </Button>
          <Button onClick={() => navigate("/")} size="sm" variant="outline">
            Open runs
          </Button>
        </div>
      </Card>
      <Card className="gap-4 px-5 py-5 ring-border">
        <div className="flex items-center gap-2">
          <Terminal className="size-4" />
          <h3 className="text-sm font-semibold text-foreground">
            Drive Replay from a coding agent
          </h3>
        </div>
        <p className="text-sm text-muted-foreground">
          Coding agents such as Claude Code, Codex, Cursor and OpenCode can start and inspect
          runs through the Replay CLI and the same HTTP API.
        </p>
        <pre
          className={
            "overflow-x-auto rounded-lg border border-border bg-muted/30 p-3 font-mono " +
            "text-xs leading-relaxed text-muted-foreground"
          }
        >
          {lines.join("\n")}
        </pre>
      </Card>
    </div>
  );
}

export function SettingsPage({
  section,
  navigate,
  search,
}: {
  readonly section: "providers" | "general";
  readonly navigate: (path: string) => void;
  readonly search: string;
}) {
  if (section === "general") {
    return <SettingsGeneral navigate={navigate} />;
  }
  return <SettingsProviders navigate={navigate} search={search} />;
}
