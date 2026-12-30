import type {
  Target,
  TargetInput,
  Health,
  ModelsResponse,
  PublicSettings,
  PlanPreviewResponse,
  SessionDetail,
  SessionRecord,
} from "./types";

export async function fetchHealth(): Promise<Health> {
  return apiGet<Health>("/api/health");
}

export async function fetchSessions(): Promise<{ sessions: SessionRecord[] }> {
  return apiGet<{ sessions: SessionRecord[] }>("/api/sessions");
}

export async function fetchSessionDetail(id: string): Promise<SessionDetail> {
  return apiGet<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);
}

export async function fetchTargets(): Promise<{ targets: Target[] }> {
  return apiGet<{ targets: Target[] }>("/api/targets");
}

export async function createTarget(input: TargetInput): Promise<{ target: Target }> {
  return apiPost<{ target: Target }>("/api/targets", input);
}

export async function updateTarget(
  id: string,
  input: Partial<TargetInput>,
): Promise<{ target: Target }> {
  return apiRequest<{ target: Target }>("PATCH", `/api/targets/${encodeURIComponent(id)}`, input);
}

export async function deleteTarget(id: string): Promise<{ deleted: boolean }> {
  return apiRequest<{ deleted: boolean }>("DELETE", `/api/targets/${encodeURIComponent(id)}`);
}

export async function fetchModels(): Promise<ModelsResponse> {
  return apiGet<ModelsResponse>("/api/models");
}

export async function fetchSettings(): Promise<{ settings: PublicSettings }> {
  return apiGet<{ settings: PublicSettings }>("/api/settings");
}

export async function saveSettingsModel(model: string): Promise<{ settings: PublicSettings }> {
  return apiPost<{ settings: PublicSettings }>("/api/settings", { model });
}

export async function connectProvider(
  providerId: string,
  apiKey: string,
): Promise<{ settings: PublicSettings }> {
  return apiPost<{ settings: PublicSettings }>("/api/providers/connect", { providerId, apiKey });
}

export async function disconnectProvider(
  providerId: string,
): Promise<{ settings: PublicSettings }> {
  return apiPost<{ settings: PublicSettings }>("/api/providers/disconnect", { providerId });
}

export async function apiGet<T>(path: string): Promise<T> {
  return apiRequest<T>("GET", path);
}

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  return apiRequest<T>("POST", path, body);
}

export async function previewPlan(body: unknown): Promise<PlanPreviewResponse> {
  return apiPostWithTimeout<PlanPreviewResponse>("/api/plans", body, 75_000);
}

async function apiPostWithTimeout<T>(
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<T> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
    throw new Error("API timeout must be an integer in [1000, 120000] ms");
  }
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return readResponse<T>(response);
}

export async function apiRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  return readResponse<T>(response);
}

async function readResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    const message =
      typeof parsed === "object" && parsed !== null && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : `Request failed (${response.status})`;
    throw new Error(message);
  }
  return parsed as T;
}

export function artifactUrl(sessionId: string, relative: string | null): string | null {
  if (relative === null || relative.length === 0) {
    return null;
  }
  const encodedPath = relative
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodedPath}`;
}
