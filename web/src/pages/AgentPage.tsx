import { Folder, Loader2, Play } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  apiPost,
  fetchHealth,
  fetchModels,
  fetchSessions,
  fetchSettings,
} from "@/api";
import { useCachedQuery } from "@/cache";
import { useTargetsQuery } from "@/targets";
import { ArmBadge } from "@/components/arm-badge";
import { CompareGrid } from "@/components/CompareGrid";
import { ModelPicker } from "@/components/ModelPicker";
import { ResourceSwitcher } from "@/components/resource-switcher";
import { SessionView } from "@/components/SessionView";
import { Disclosure } from "@/components/session/disclosure";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate, formatDuration, statusLabel, truncate } from "@/format";
import type {
  Target,
  Health,
  ModelsResponse,
  PublicSettings,
  SessionRecord,
} from "@/types";
import {
  MINUTE_MS,
  PARALLEL_DEFAULT,
  PARALLEL_MAX,
  PARALLEL_MIN,
  TIME_BUDGET_DEFAULT_MS,
  TIME_BUDGET_MAX_MS,
  TIME_BUDGET_MIN_MS,
} from "../../../src/session-limits.ts";

interface NumberRange {
  readonly min: number;
  readonly max: number;
}

const MINUTES_RANGE: NumberRange = {
  min: Math.ceil(TIME_BUDGET_MIN_MS / MINUTE_MS),
  max: Math.floor(TIME_BUDGET_MAX_MS / MINUTE_MS),
};
const PARALLEL_RANGE: NumberRange = { min: PARALLEL_MIN, max: PARALLEL_MAX };
const TEXTAREA_CLASS =
  "min-h-24 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm " +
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

interface RunForm {
  readonly instruction: string;
  readonly kind: "explore" | "bootstrap" | "commit" | "pr";
  readonly arms: "auto" | "black-box" | "white-box" | "both";
  readonly minutes: string;
  readonly parallel: string;
  readonly fast: boolean;
  readonly targetRoot: string;
  readonly targetInstance: string;
  readonly engine: string;
  readonly shell: string;
  readonly mode: string;
  readonly revision: string;
  readonly base: string;
  readonly faultPlan: string;
}

type TextField = {
  [Key in keyof RunForm]: RunForm[Key] extends string ? Key : never;
}[keyof RunForm];

interface FormProps {
  readonly form: RunForm;
  readonly setField: (key: keyof RunForm, value: string | boolean) => void;
}

const DEFAULT_FORM: RunForm = {
  instruction: "Test this app and report real defects.",
  kind: "explore",
  arms: "auto",
  minutes: String(TIME_BUDGET_DEFAULT_MS / MINUTE_MS),
  parallel: String(PARALLEL_DEFAULT),
  fast: false,
  targetRoot: "",
  targetInstance: "",
  engine: "chromium",
  shell: "default",
  mode: "",
  revision: "",
  base: "",
  faultPlan: "",
};
const KIND_OPTIONS = {
  explore: "Use the running app",
  bootstrap: "Build a fresh app",
  commit: "Build and test a commit",
  pr: "Build and test a pull request",
};
const ARM_OPTIONS = {
  auto: "Automatic",
  "black-box": "Black-box",
  "white-box": "White-box",
  both: "Both",
};
const ENGINE_OPTIONS = { chromium: "Chromium", firefox: "Firefox", webkit: "WebKit" };
const SHELL_OPTIONS = {
  default: "From verify.json",
  "target-exec": "In the target",
  "remote-http": "Remote over HTTP",
  off: "Off",
};

function SelectField({
  form,
  setField,
  name,
  label,
  options,
}: FormProps & {
  readonly name: TextField;
  readonly label: string;
  readonly options: Readonly<Record<string, string>>;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={`run-${name}`}>{label}</Label>
      <select
        className="h-8 w-full rounded-lg border border-input bg-background px-2 text-sm"
        id={`run-${name}`}
        onChange={(event) => setField(name, event.target.value)}
        value={form[name]}
      >
        {Object.entries(options).map(([value, text]) => (
          <option key={value} value={value}>{text}</option>
        ))}
      </select>
    </div>
  );
}

function InputField({
  form,
  setField,
  name,
  label,
  placeholder = "",
  range,
  hint,
}: FormProps & {
  readonly name: TextField;
  readonly label: string;
  readonly placeholder?: string;
  readonly range?: NumberRange;
  readonly hint?: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={`run-${name}`}>{label}</Label>
      <Input
        id={`run-${name}`}
        max={range?.max}
        min={range?.min}
        onChange={(event) => setField(name, event.target.value)}
        placeholder={placeholder}
        required={range !== undefined}
        type={range === undefined ? "text" : "number"}
        value={form[name]}
      />
      {hint !== undefined ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function AdvancedFields(props: FormProps) {
  const { form } = props;
  return (
    <Disclosure summary={<span>More options</span>}>
      <div className="space-y-3">
        <SelectField {...props} label="Browser" name="engine" options={ENGINE_OPTIONS} />
        <SelectField {...props} label="Shell access" name="shell" options={SHELL_OPTIONS} />
        <InputField {...props} label="Target mode" name="mode" placeholder="full" />
        <InputField {...props} label="Fault plan" name="faultPlan" placeholder="degraded" />
        {form.kind === "explore" ? (
          <InputField
            {...props}
            label="Target instance"
            name="targetInstance"
            placeholder="default"
          />
        ) : (
          <>
            <InputField {...props} label="Revision" name="revision" placeholder="HEAD" />
            <InputField {...props} label="Compare with" name="base" placeholder="main" />
          </>
        )}
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            checked={form.fast}
            className="size-4 accent-foreground"
            onChange={(event) => props.setField("fast", event.target.checked)}
            type="checkbox"
          />
          Skip video and trace recording
        </label>
      </div>
    </Disclosure>
  );
}

function driverConfig(form: RunForm): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (form.engine !== DEFAULT_FORM.engine) {
    config["browser"] = { driver: "playwright", engine: form.engine };
  }
  if (form.shell === "off") {
    config["shell"] = { driver: "target-exec", enabled: false };
  } else if (form.shell !== DEFAULT_FORM.shell) {
    config["shell"] = { driver: form.shell, enabled: true };
  }
  if (form.faultPlan.trim().length > 0) {
    config["faults"] = { plan: form.faultPlan.trim() };
  }
  return config;
}

function runRequest(form: RunForm, targetId: string, model: string): Record<string, unknown> {
  const driver = driverConfig(form);
  const arms = form.arms === "both" ? ["black-box", "white-box"] : [form.arms];
  const verification = {
    kind: form.kind,
    freshTargets: form.kind !== "explore",
    mode: form.mode.trim() || null,
    revision: form.revision.trim() || null,
    base: form.base.trim() || null,
    ...(form.arms === "auto" ? {} : { discoveryArms: arms }),
    ...(Object.keys(driver).length === 0 ? {} : { driverConfig: driver }),
  };
  return {
    targetId,
    model,
    instruction: form.instruction.trim(),
    timeBudgetMs: Math.round(Number(form.minutes) * MINUTE_MS),
    parallel: Number(form.parallel),
    recording: form.fast ? "fast" : "full",
    targetRoot: form.targetRoot.trim() || null,
    targetInstance: form.kind === "explore" ? form.targetInstance.trim() || null : null,
    verification,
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
      <Label htmlFor="instruction">What to test</Label>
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

function chooseModel(
  models: ModelsResponse["models"],
  providers: ModelsResponse["providers"],
  id: string,
  navigate: (path: string) => void,
  onSelect: (id: string) => void,
): void {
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
  onSelect(id);
}

function HealthNotice({ health }: { readonly health: Health | null }) {
  if (health !== null && !health.modelConfigured) {
    return (
      <p className="text-sm text-destructive">
        {health.error ?? "Connect a model provider in Settings before you start a run."}
      </p>
    );
  }
  if (health?.chromium?.installed === false) {
    return (
      <p className="text-sm text-destructive">
        Chromium is not installed. Run{" "}
        <span className="font-mono">{health.chromium.installCommand}</span>.
      </p>
    );
  }
  return null;
}

function useRunForm(
  selectedTargetId: string | null,
  defaultModel: string | null,
  onStarted: (sessions: SessionRecord[]) => void,
) {
  const [override, setOverride] = useState<string | null>(null);
  const [form, setForm] = useState(DEFAULT_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = override ?? defaultModel ?? "";
  const props: FormProps = {
    form, setField: (key, value) => setForm((previous) => ({ ...previous, [key]: value })),
  };
  const submit = async (): Promise<void> => {
    if (selectedTargetId === null || model.length === 0) {
      setError(selectedTargetId === null ? "Select a target." : "Select a model.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const request = runRequest(form, selectedTargetId, model);
      const result = await apiPost<{ sessions: SessionRecord[] }>("/api/sessions", request);
      onStarted(result.sessions);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return { form, props, model, setOverride, busy, error, submit };
}

interface NewRunFormProps {
  readonly health: Health | null;
  readonly selectedTargetId: string | null;
  readonly onSelectTargetId: (id: string) => void;
  readonly navigate: (path: string) => void;
  readonly onStarted: (sessions: SessionRecord[]) => void;
}

function NewRunForm({
  health,
  selectedTargetId,
  onSelectTargetId,
  navigate,
  onStarted,
}: NewRunFormProps) {
  const targets = useTargetsQuery().data?.targets ?? [];
  const catalog = useModelCatalog();
  const { form, props, model, setOverride, busy, error, submit } = useRunForm(
    selectedTargetId, catalog.defaultModel, onStarted,
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">New run</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <TargetField
            navigate={navigate}
            onSelectTargetId={onSelectTargetId}
            selectedTargetId={selectedTargetId}
            targets={targets}
          />
          <ModelField
            error={catalog.error}
            loading={catalog.loading}
            model={model}
            models={catalog.models}
            providers={catalog.providers}
            setModel={(id) =>
              chooseModel(catalog.models, catalog.providers, id, navigate, setOverride)}
          />
          <InstructionField
            onChange={(value) => props.setField("instruction", value)}
            value={form.instruction}
          />
          <div className="grid grid-cols-2 gap-3">
            <InputField
              {...props}
              label="Time limit (minutes)"
              name="minutes"
              range={MINUTES_RANGE}
            />
            <InputField
              {...props}
              label="Testers at once"
              name="parallel"
              range={PARALLEL_RANGE}
            />
          </div>
          <SelectField {...props} label="App" name="kind" options={KIND_OPTIONS} />
          <SelectField {...props} label="Approach" name="arms" options={ARM_OPTIONS} />
          <InputField
            {...props}
            hint="White-box testers read this code. Black-box testers never see it."
            label="Repository path"
            name="targetRoot"
            placeholder="From the target"
          />
          <AdvancedFields {...props} />
          {error !== null ? <p className="text-sm text-destructive">{error}</p> : null}
          <Button className="w-full" disabled={busy} size="lg" type="submit">
            {busy ? <Loader2 className="animate-spin" /> : <Play />}
            {busy ? "Starting" : "Start run"}
          </Button>
          <HealthNotice health={health} />
        </form>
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
                  <span className="flex items-center gap-1">
                    {session.arm ? <ArmBadge arm={session.arm} /> : null}
                    <Badge variant="outline">{statusLabel(session.status)}</Badge>
                  </span>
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
    <Card>
      <CardContent className="grid min-h-64 place-items-center text-center">
        <p className="max-w-sm text-sm text-muted-foreground">
          Start a run to watch the testers here. They plan what to test, try it in parallel
          browsers, and reproduce every suspected defect before reporting it.
        </p>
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
        const status = statusLabel(record?.status ?? "queued");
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
            <span className="text-[11px] opacity-70">{status}</span>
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
  const [activeRuns, setActiveRuns] = useState<ActiveRun[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<"single" | "compare">("single");
  const onStarted = (records: SessionRecord[]): void => {
    const runs = records.map((record) => ({
      id: record.id,
      label: record.arm ?? "Run",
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
            health={health}
            navigate={navigate}
            onSelectTargetId={onSelectTargetId}
            onStarted={onStarted}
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
