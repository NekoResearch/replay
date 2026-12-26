import { Bot, CircleAlert, Clock, Folder, Globe, Loader2, Play } from "lucide-react";
import { useState } from "react";

import { apiPost, fetchHealth, fetchModels, fetchSessions, fetchSettings } from "@/api";
import { useCachedQuery } from "@/cache";
import { useTargetsQuery } from "@/targets";
import { CompareGrid } from "@/components/CompareGrid";
import { ModelPicker } from "@/components/ModelPicker";
import { ResourceSwitcher } from "@/components/resource-switcher";
import { SessionView } from "@/components/SessionView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate, formatDuration, truncate } from "@/format";
import type { Target, Health, ModelsResponse, PublicSettings, SessionRecord } from "@/types";

const DEFAULT_INSTRUCTION = "Verify the invariants for the feature branch.";
const AUTOMATIC_DIRECTIONS = 4;
const TEXTAREA_CLASS =
  "min-h-32 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm " +
  "outline-none transition-colors placeholder:text-muted-foreground " +
  "focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";
const TARGET_SWITCHER_CLASS =
  "border border-input bg-background px-2 hover:bg-muted aria-expanded:bg-muted";

interface CatalogState {
  readonly models: ModelsResponse["models"];
  readonly providers: ModelsResponse["providers"];
  readonly defaultModel: string | null;
  readonly loading: boolean;
  readonly error: string | null;
}

function useModelCatalog(): CatalogState {
  const modelsQuery = useCachedQuery<ModelsResponse>("models", fetchModels, {
    refreshMs: 30_000,
  });
  const settingsQuery = useCachedQuery<{ settings: PublicSettings }>("settings", fetchSettings, {
    refreshMs: 30_000,
  });
  const models = modelsQuery.data?.models ?? [];
  const settings = settingsQuery.data?.settings ?? null;
  const providers = settings?.providers ?? modelsQuery.data?.providers ?? [];
  const configured = providers.some((provider) => provider.configured);
  const rawError =
    modelsQuery.data?.error ?? settings?.error ?? modelsQuery.error ?? null;
  const error = configured && models.length > 0 ? null : rawError;
  const defaultModel =
    settings?.configured === true
      ? settings.model
      : modelsQuery.data?.defaultModel ?? null;
  return {
    models,
    providers,
    defaultModel,
    loading: modelsQuery.loading,
    error,
  };
}

function useAgentHealth(): Health | null {
  const query = useCachedQuery<Health>("health", fetchHealth, { fetchOnMount: false });
  return query.data;
}

function useRecentSessions(): [SessionRecord[], () => Promise<void>] {
  const query = useCachedQuery<{ sessions: SessionRecord[] }>("sessions", fetchSessions, {
    fetchOnMount: false,
  });
  return [query.data?.sessions ?? [], query.refresh];
}

function VerificationModeField({
  kind,
  setKind,
}: {
  readonly kind: RunFormState["verificationKind"];
  readonly setKind: (value: RunFormState["verificationKind"]) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor="verification-kind">Verification mode</Label>
      <select
        className="h-8 w-full rounded-lg border border-input bg-background px-2 text-sm"
        id="verification-kind"
        onChange={(event) => setKind(event.target.value as RunFormState["verificationKind"])}
        value={kind}
      >
        <option value="explore">Explore shared target URL</option>
        <option value="bootstrap">Bootstrap fresh isolated targets</option>
        <option value="commit">Verify commit on fresh isolated targets</option>
      </select>
      {kind !== "explore" ? (
        <p className="text-xs text-muted-foreground">
          Builds the target from the selected repository revision and allocates one fresh target
          per direction. The target must have a repoRoot or a target root path below.
        </p>
      ) : null}
    </div>
  );
}

function TelemetryFields({
  targetRoot,
  setTargetRoot,
  targetInstance,
  setTargetInstance,
}: {
  readonly targetRoot: string;
  readonly setTargetRoot: (value: string) => void;
  readonly targetInstance: string;
  readonly setTargetInstance: (value: string) => void;
}) {
  return (
    <details className="rounded-lg border border-border px-3 py-2 text-sm">
      <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
        Attach target telemetry (optional)
      </summary>
      <div className="mt-3 space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="target-root">Target root directory</Label>
          <Input
            id="target-root"
            onChange={(event) => setTargetRoot(event.target.value)}
            placeholder="/path/to/repo"
            value={targetRoot}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="target-instance">Target instance name</Label>
          <Input
            id="target-instance"
            onChange={(event) => setTargetInstance(event.target.value)}
            placeholder="default"
            value={targetInstance}
          />
        </div>
      </div>
    </details>
  );
}

interface RunFormState {
  readonly instruction: string;
  readonly setInstruction: (value: string) => void;
  readonly fast: boolean;
  readonly setFast: (value: boolean) => void;
  readonly targetRoot: string;
  readonly setTargetRoot: (value: string) => void;
  readonly targetInstance: string;
  readonly setTargetInstance: (value: string) => void;
  readonly verificationKind: "explore" | "bootstrap" | "commit";
  readonly setVerificationKind: (value: "explore" | "bootstrap" | "commit") => void;
  readonly busy: boolean;
  readonly error: string | null;
  readonly submit: () => Promise<void>;
}

function useRunForm(
  selectedTargetId: string | null,
  model: string,
  onStarted: (sessions: SessionRecord[]) => void,
): RunFormState {
  const [instruction, setInstruction] = useState(DEFAULT_INSTRUCTION);
  const [fast, setFast] = useState(false);
  const [targetRoot, setTargetRoot] = useState("");
  const [targetInstance, setTargetInstance] = useState("");
  const [verificationKind, setVerificationKind] = useState<"explore" | "bootstrap" | "commit">(
    "explore",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (): Promise<void> => {
    setError(null);
    if (selectedTargetId === null) {
      setError("Select a target before starting a run.");
      return;
    }
    if (model.length === 0) {
      setError("Select a model before starting a run.");
      return;
    }
    setBusy(true);
    try {
      const verification = verificationKind === "explore"
        ? undefined
        : { kind: verificationKind, freshTargets: true, mode: null };
      const result = await apiPost<{ sessions: SessionRecord[] }>("/api/sessions", {
        instruction: instruction.trim(),
        targetId: selectedTargetId,
        model,
        directions: AUTOMATIC_DIRECTIONS,
        recording: fast ? "fast" : "full",
        targetRoot: targetRoot.trim() || null,
        targetInstance: verification === undefined ? targetInstance.trim() || null : null,
        verification,
      });
      onStarted(result.sessions);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return {
    instruction, setInstruction, fast, setFast, targetRoot, setTargetRoot,
    targetInstance, setTargetInstance, verificationKind, setVerificationKind,
    busy, error, submit,
  };
}

function TargetField({
  targets,
  selectedTargetId,
  onSelectTargetId,
  navigate,
}: {
  readonly targets: readonly Target[];
  readonly selectedTargetId: string | null;
  readonly onSelectTargetId: (id: string) => void;
  readonly navigate: (path: string) => void;
}) {
  const selectedTarget = targets.find((target) => target.id === selectedTargetId) ?? null;
  const items = targets.map((target) => ({ id: target.id, name: target.name }));
  return (
    <div className="space-y-1.5">
      <Label>Target</Label>
      <ResourceSwitcher
        avatar={<Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
        className={TARGET_SWITCHER_CLASS}
        createLabel="Add target"
        items={items}
        onCreate={() => navigate("/targets/new")}
        onSelect={(item) => onSelectTargetId(item.id)}
        placeholder="Select a target"
        searchPlaceholder="Search targets by name…"
        selectedId={selectedTargetId ?? ""}
      />
      {selectedTarget !== null ? (
        <p className="truncate font-mono text-xs text-muted-foreground">{selectedTarget.url}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Choose a saved target, or add one to target a new deployment.
        </p>
      )}
    </div>
  );
}

function ModelField({
  models,
  providers,
  model,
  setModel,
  loading,
  error,
}: {
  readonly models: ModelsResponse["models"];
  readonly providers: ModelsResponse["providers"];
  readonly model: string;
  readonly setModel: (id: string) => void;
  readonly loading: boolean;
  readonly error: string | null;
}) {
  return (
    <div className="space-y-1.5">
      <Label>Model</Label>
      <ModelPicker
        loading={loading}
        models={models}
        onChange={setModel}
        placeholder="Select a model"
        providers={providers}
        value={model.length > 0 ? model : null}
      />
      {error !== null ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

function InstructionField({
  value,
  onChange,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor="instruction">Instruction</Label>
      <textarea
        className={TEXTAREA_CLASS}
        id="instruction"
        onChange={(event) => onChange(event.target.value)}
        required
        value={value}
      />
    </div>
  );
}

function FastModeField({
  fast,
  setFast,
}: {
  readonly fast: boolean;
  readonly setFast: (value: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
      <input
        checked={fast}
        className="size-3.5 accent-foreground"
        onChange={(event) => setFast(event.target.checked)}
        type="checkbox"
      />
      Fast mode (screenshots and steps, no video or trace)
    </label>
  );
}

function SubmitRow({
  form,
  health,
}: {
  readonly form: RunFormState;
  readonly health: Health | null;
}) {
  return (
    <>
      {form.error !== null ? <p className="text-xs text-destructive">{form.error}</p> : null}
      <Button className="w-full" disabled={form.busy} size="lg" type="submit">
        {form.busy ? <Loader2 className="animate-spin" /> : <Play />}
        {form.busy ? "Starting session" : "Start agent"}
      </Button>
      {health !== null && !health.modelConfigured ? (
        <p className="text-xs text-destructive">
          {health.error ?? "Set up a model provider in Settings to enable the agent."}
        </p>
      ) : null}
      {health?.chromium?.installed === false ? (
        <p className="text-xs text-destructive">
          Chromium is not installed. Run{" "}
          <span className="font-mono">{health.chromium.installCommand}</span>.
        </p>
      ) : null}
    </>
  );
}

function RunFormFields({
  form,
  targets,
  selectedTargetId,
  onSelectTargetId,
  navigate,
  models,
  providers,
  model,
  setModel,
  modelLoading,
  modelError,
  health,
}: {
  readonly form: RunFormState;
  readonly targets: readonly Target[];
  readonly selectedTargetId: string | null;
  readonly onSelectTargetId: (id: string) => void;
  readonly navigate: (path: string) => void;
  readonly models: ModelsResponse["models"];
  readonly providers: ModelsResponse["providers"];
  readonly model: string;
  readonly setModel: (id: string) => void;
  readonly modelLoading: boolean;
  readonly modelError: string | null;
  readonly health: Health | null;
}) {
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <TargetField
        targets={targets}
        navigate={navigate}
        onSelectTargetId={onSelectTargetId}
        selectedTargetId={selectedTargetId}
      />
      <ModelField
        error={modelError}
        loading={modelLoading}
        models={models}
        model={model}
        providers={providers}
        setModel={setModel}
      />
      <InstructionField onChange={form.setInstruction} value={form.instruction} />
      <VerificationModeField kind={form.verificationKind} setKind={form.setVerificationKind} />
      <FastModeField fast={form.fast} setFast={form.setFast} />
      <TelemetryFields
        targetInstance={form.targetInstance}
        targetRoot={form.targetRoot}
        setTargetInstance={form.setTargetInstance}
        setTargetRoot={form.setTargetRoot}
      />
      <SubmitRow form={form} health={health} />
    </form>
  );
}

function NewRunForm({
  health,
  targets,
  selectedTargetId,
  onSelectTargetId,
  models,
  providers,
  defaultModel,
  modelLoading,
  modelError,
  navigate,
  onStarted,
}: {
  readonly health: Health | null;
  readonly targets: readonly Target[];
  readonly selectedTargetId: string | null;
  readonly onSelectTargetId: (id: string) => void;
  readonly models: ModelsResponse["models"];
  readonly providers: ModelsResponse["providers"];
  readonly defaultModel: string | null;
  readonly modelLoading: boolean;
  readonly modelError: string | null;
  readonly navigate: (path: string) => void;
  readonly onStarted: (sessions: SessionRecord[]) => void;
}) {
  const [modelOverride, setModelOverride] = useState<string | null>(null);
  const model = modelOverride ?? defaultModel ?? "";
  const form = useRunForm(selectedTargetId, model, onStarted);
  const selectModel = (id: string): void => {
    const selected = models.find((item) => item.id === id);
    if (selected === undefined) {
      return;
    }
    const provider = providers.find((item) => item.id === selected.providerId);
    if (provider?.configured !== true) {
      const back = encodeURIComponent(window.location.pathname + window.location.search);
      navigate(`/settings/providers?add=${encodeURIComponent(selected.providerId)}&return=${back}`);
      return;
    }
    setModelOverride(id);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Bot className="size-4" />
          New run
        </CardTitle>
        <CardDescription>Point an agent at a running target to verify a branch.</CardDescription>
      </CardHeader>
      <CardContent>
        <RunFormFields
          targets={targets}
          form={form}
          health={health}
          model={model}
          modelError={modelError}
          modelLoading={modelLoading}
          models={models}
          navigate={navigate}
          onSelectTargetId={onSelectTargetId}
          providers={providers}
          selectedTargetId={selectedTargetId}
          setModel={selectModel}
        />
      </CardContent>
    </Card>
  );
}

function RecentSessionsCard({
  sessions,
  navigate,
}: {
  readonly sessions: readonly SessionRecord[];
  readonly navigate: (path: string) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Recent sessions</CardTitle>
      </CardHeader>
      <CardContent>
        {sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No sessions yet.</p>
        ) : (
          <div className="space-y-2">
            {sessions.slice(0, 5).map((session) => (
              <button
                className={
                  "w-full rounded-lg border border-border p-2.5 text-left transition-colors " +
                  "hover:bg-muted/40"
                }
                key={session.id}
                onClick={() => navigate(`/sessions/${session.id}`)}
                type="button"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium text-foreground">
                    {truncate(session.instruction, 70)}
                  </span>
                  <Badge variant="outline">{session.status}</Badge>
                </div>
                <div className="mt-1 flex items-center gap-3 text-[11px] text-muted-foreground">
                  <span>{formatDate(session.startedAt)}</span>
                  <span>{formatDuration(session.durationMs)}</span>
                  <span>{session.stepCount} steps</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function EmptySessionCard() {
  return (
    <Card className="h-full min-h-[420px]">
      <CardContent
        className="flex h-full min-h-[420px] flex-col items-center justify-center gap-3 text-center"
      >
        <div
          className={
            "grid size-12 place-items-center rounded-xl border border-border bg-muted/30"
          }
        >
          <Globe className="size-5 text-muted-foreground" />
        </div>
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">Ready to test a target</h2>
          <p className="text-sm text-muted-foreground">
            Select a target and model, then enter an instruction to start a recorded run.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Clock className="size-3.5" />
          Video, trace, steps and logs are stored per session.
        </div>
      </CardContent>
    </Card>
  );
}

interface ActiveRun {
  readonly id: string;
  readonly label: string;
}

function RunTabs({
  runs,
  selectedId,
  sessions,
  onSelect,
}: {
  readonly runs: readonly ActiveRun[];
  readonly selectedId: string | null;
  readonly sessions: readonly SessionRecord[];
  readonly onSelect: (id: string) => void;
}) {
  if (runs.length <= 1) {
    return null;
  }
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      {runs.map((run) => {
        const record = sessions.find((item) => item.id === run.id);
        const status = record?.status ?? "queued";
        return (
          <button
            className={
              "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs " +
              "font-medium transition-colors " +
              (run.id === selectedId
                ? "border-foreground/40 bg-accent text-foreground"
                : "border-border text-muted-foreground hover:text-foreground")
            }
            key={run.id}
            onClick={() => onSelect(run.id)}
            type="button"
          >
            {run.label}
            <span className="text-[10px] uppercase tracking-wide opacity-70">{status}</span>
          </button>
        );
      })}
    </div>
  );
}

function RunViewToggle({
  view,
  setView,
}: {
  readonly view: "single" | "compare";
  readonly setView: (value: "single" | "compare") => void;
}) {
  return (
    <div className="mb-3 flex items-center justify-end gap-1">
      {(["single", "compare"] as const).map((mode) => (
        <button
          className={
            "rounded-md px-2.5 py-1 text-xs font-medium transition-colors " +
            (view === mode
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground")
          }
          key={mode}
          onClick={() => setView(mode)}
          type="button"
        >
          {mode === "single" ? "Single" : "Compare"}
        </button>
      ))}
    </div>
  );
}

function RunResultPanel({
  selectedId,
  activeRuns,
  sessions,
  setSelectedId,
  view,
  setView,
}: {
  readonly selectedId: string | null;
  readonly activeRuns: readonly ActiveRun[];
  readonly sessions: readonly SessionRecord[];
  readonly setSelectedId: (id: string | null) => void;
  readonly view: "single" | "compare";
  readonly setView: (value: "single" | "compare") => void;
}) {
  if (selectedId === null) {
    return <EmptySessionCard />;
  }
  if (view === "compare" && activeRuns.length > 1) {
    return (
      <CompareGrid
        onOpen={(id) => {
          setSelectedId(id);
          setView("single");
        }}
        sessionIds={activeRuns.map((run) => run.id)}
      />
    );
  }
  return (
    <>
      <RunTabs
        onSelect={setSelectedId}
        runs={activeRuns}
        selectedId={selectedId}
        sessions={sessions}
      />
      <SessionView sessionId={selectedId} />
    </>
  );
}

export function AgentPage({
  navigate,
  selectedTargetId,
  onSelectTargetId,
}: {
  readonly navigate: (path: string) => void;
  readonly selectedTargetId: string | null;
  readonly onSelectTargetId: (id: string) => void;
}) {
  const health = useAgentHealth();
  const [sessions, refreshSessions] = useRecentSessions();
  const targetsQuery = useTargetsQuery();
  const catalog = useModelCatalog();
  const [activeRuns, setActiveRuns] = useState<ActiveRun[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<"single" | "compare">("single");
  const targets = targetsQuery.data?.targets ?? [];
  const onStarted = (records: SessionRecord[]): void => {
    const runs = records.map((record) => ({
      id: record.id,
      label: record.direction ?? "Run",
    }));
    setActiveRuns(runs);
    setSelectedId(runs[0]?.id ?? null);
    setView(runs.length > 1 ? "compare" : "single");
    void refreshSessions();
  };
  return (
    <div className="mx-auto w-full max-w-[1400px] space-y-5 p-4 md:p-6">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 xl:grid-cols-[380px_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          <NewRunForm
            targets={targets}
            defaultModel={catalog.defaultModel}
            health={health}
            modelError={catalog.error}
            modelLoading={catalog.loading}
            models={catalog.models}
            navigate={navigate}
            onSelectTargetId={onSelectTargetId}
            onStarted={onStarted}
            providers={catalog.providers}
            selectedTargetId={selectedTargetId}
          />
          <RecentSessionsCard navigate={navigate} sessions={sessions} />
        </div>
        <div className="min-w-0 h-full">
          {activeRuns.length > 1 ? (
            <RunViewToggle setView={setView} view={view} />
          ) : null}
          <RunResultPanel
            activeRuns={activeRuns}
            selectedId={selectedId}
            sessions={sessions}
            setSelectedId={setSelectedId}
            setView={setView}
            view={view}
          />
        </div>
      </div>
    </div>
  );
}
