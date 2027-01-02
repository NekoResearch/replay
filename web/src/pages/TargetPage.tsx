import { ArrowLeft, Check, CircleAlert, Loader2, Save, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { createTarget, deleteTarget, updateTarget } from "@/api";
import { reloadTargets, useTargetsQuery } from "@/targets";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate } from "@/format";
import type { TargetInput } from "@/types";

const DESCRIPTION_CLASS =
  "min-h-24 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm " +
  "outline-none transition-colors placeholder:text-muted-foreground " +
  "focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";

interface TargetFormState {
  readonly name: string;
  readonly setName: (value: string) => void;
  readonly url: string;
  readonly setUrl: (value: string) => void;
  readonly description: string;
  readonly setDescription: (value: string) => void;
  readonly repoRoot: string;
  readonly setRepoRoot: (value: string) => void;
  readonly saving: boolean;
  readonly deleting: boolean;
  readonly error: string | null;
  readonly saved: boolean;
  readonly createdAt: number | null;
  readonly updatedAt: number | null;
  readonly save: () => Promise<void>;
  readonly remove: () => Promise<void>;
}

async function deleteTargetConfirmed(targetId: string, name: string): Promise<boolean> {
  if (!window.confirm(`Delete target "${name.trim() || "Unnamed"}"?`)) {
    return false;
  }
  await deleteTarget(targetId);
  await reloadTargets();
  return true;
}

function targetPayload(
  name: string,
  url: string,
  description: string,
  repoRoot: string,
): TargetInput {
  return {
    name: name.trim(),
    url: url.trim(),
    description: description.trim() || null,
    repoRoot: repoRoot.trim() || null,
  };
}

function useTargetForm(targetId: string | null, navigate: (path: string) => void): TargetFormState {
  const query = useTargetsQuery();
  const existing = targetId === null
    ? null
    : query.data?.targets.find((target) => target.id === targetId) ?? null;
  const [name, setName] = useState(existing?.name ?? "");
  const [url, setUrl] = useState(existing?.url ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [repoRoot, setRepoRoot] = useState(existing?.repoRoot ?? "");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [createdAt, setCreatedAt] = useState<number | null>(existing?.createdAt ?? null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(existing?.updatedAt ?? null);
  useEffect(() => {
    if (existing === null) {
      return;
    }
    setName(existing.name);
    setUrl(existing.url);
    setDescription(existing.description ?? "");
    setRepoRoot(existing.repoRoot ?? "");
    setCreatedAt(existing.createdAt);
    setUpdatedAt(existing.updatedAt);
  }, [existing?.id, existing?.updatedAt]);
  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const payload = targetPayload(name, url, description, repoRoot);
      const result =
        targetId === null ? await createTarget(payload) : await updateTarget(targetId, payload);
      await reloadTargets();
      setCreatedAt(result.target.createdAt);
      setUpdatedAt(result.target.updatedAt);
      setSaved(true);
      if (targetId === null) {
        navigate(`/targets/${encodeURIComponent(result.target.id)}`);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };
  const remove = async (): Promise<void> => {
    if (targetId === null) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      if (await deleteTargetConfirmed(targetId, name)) {
        navigate("/targets");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setDeleting(false);
    }
  };
  return {
    name, setName, url, setUrl, description, setDescription,
    repoRoot, setRepoRoot, saving, deleting,
    error, saved, createdAt, updatedAt, save, remove,
  };
}

function TargetFields({ form }: { readonly form: TargetFormState }) {
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="target-name">Name</Label>
        <Input
          id="target-name"
          maxLength={80}
          onChange={(event) => form.setName(event.target.value)}
          placeholder="Linkding local"
          required
          value={form.name}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="target-url">URL (empty for a command line app)</Label>
        <Input
          autoComplete="off"
          id="target-url"
          maxLength={2000}
          onChange={(event) => form.setUrl(event.target.value)}
          placeholder="http://127.0.0.1:50700/"
          required={form.repoRoot.trim().length === 0}
          value={form.url}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="target-repo-root">Repository root (optional)</Label>
        <Input
          autoComplete="off"
          id="target-repo-root"
          maxLength={500}
          onChange={(event) => form.setRepoRoot(event.target.value)}
          placeholder="/absolute/path/to/repository"
          value={form.repoRoot}
        />
        <p className="text-xs text-muted-foreground">
          Absolute path to the Git checkout. White-box runs read the current branch and its
          changes.
        </p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="target-description">Description (optional)</Label>
        <textarea
          className={DESCRIPTION_CLASS}
          id="target-description"
          maxLength={1000}
          onChange={(event) => form.setDescription(event.target.value)}
          placeholder="What this target contains and how to test it."
          value={form.description}
        />
      </div>
    </div>
  );
}

function TargetActions({
  form,
  targetId,
  navigate,
}: {
  readonly form: TargetFormState;
  readonly targetId: string | null;
  readonly navigate: (path: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
      <Button
        disabled={form.saving || form.deleting}
        onClick={() => void form.save()}
        type="submit"
      >
        {form.saving ? <Loader2 className="animate-spin" /> : <Save />}
        {targetId === null ? "Create target" : "Save target"}
      </Button>
      <Button onClick={() => navigate("/targets")} size="default" type="button" variant="ghost">
        Cancel
      </Button>
      {targetId !== null ? (
        <Button
          className="ml-auto"
          disabled={form.saving || form.deleting}
          onClick={() => void form.remove()}
          type="button"
          variant="outline"
        >
          {form.deleting ? <Loader2 className="animate-spin" /> : <Trash2 />}
          Delete target
        </Button>
      ) : null}
    </div>
  );
}

function TargetFormCard({
  targetId,
  form,
  navigate,
}: {
  readonly targetId: string | null;
  readonly form: TargetFormState;
  readonly navigate: (path: string) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          {targetId === null ? "Add target" : "Edit target"}
        </CardTitle>
        <p className="text-sm text-muted-foreground">
          {targetId === null
            ? "Save a named deployment so runs can select it by name."
            : "Update the target name, URL, repository root or description."}
        </p>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            void form.save();
          }}
        >
          <TargetFields form={form} />
          {form.error !== null ? (
            <p className="flex items-center gap-1.5 text-xs text-destructive">
              <CircleAlert className="size-3.5" />
              {form.error}
            </p>
          ) : null}
          {form.saved && targetId !== null ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Check className="size-3.5" />
              Saved.
            </p>
          ) : null}
          {form.createdAt !== null && form.updatedAt !== null ? (
            <p className="text-xs text-muted-foreground">
              Created {formatDate(form.createdAt)} · Updated {formatDate(form.updatedAt)}
            </p>
          ) : null}
          <TargetActions targetId={targetId} form={form} navigate={navigate} />
        </form>
      </CardContent>
    </Card>
  );
}

function TargetLoadState({ state }: { readonly state: "missing" | "loading" }) {
  return (
    <Card>
      <CardContent className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        {state === "loading" ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            Loading target…
          </>
        ) : (
          "Target not found. It may have been deleted."
        )}
      </CardContent>
    </Card>
  );
}

export function TargetPage({
  targetId,
  navigate,
}: {
  readonly targetId: string | null;
  readonly navigate: (path: string) => void;
}) {
  const query = useTargetsQuery();
  const form = useTargetForm(targetId, navigate);
  const missing =
    targetId !== null &&
    query.data !== null &&
    !query.data.targets.some((target) => target.id === targetId);
  const loading = targetId !== null && query.data === null && query.loading;
  return (
    <div className="mx-auto w-full max-w-2xl space-y-4 p-4 md:p-6">
      <Button onClick={() => navigate("/targets")} size="sm" variant="ghost">
        <ArrowLeft />
        Targets
      </Button>
      {missing || loading ? (
        <TargetLoadState state={missing ? "missing" : "loading"} />
      ) : (
        <TargetFormCard targetId={targetId} form={form} navigate={navigate} />
      )}
    </div>
  );
}
