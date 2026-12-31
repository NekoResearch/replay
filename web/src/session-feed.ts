import { useEffect, useMemo, useState } from "react";

import { apiGet, fetchSessionDetail } from "./api";
import { getCached, setCached } from "./cache";
import { applyEvent, isActive } from "./session";
import type { Notebook, SessionDetail, SessionEvent } from "./types";

const NOTEBOOK_DELAY_MS = 300;
const RECONNECT_DELAY_MS = 3_000;
const RECONNECTS_MAX = 100;

interface FeedHandlers {
  readonly onDetail: (detail: SessionDetail) => void;
  readonly onError: (message: string) => void;
  readonly onEvent: (event: SessionEvent) => void;
}

function parseEvent(raw: string): SessionEvent | null {
  try {
    const event = JSON.parse(raw) as SessionEvent;
    return typeof event.seq === "number" ? event : null;
  } catch {
    return null;
  }
}

function startFeed(sessionId: string, handlers: FeedHandlers): () => void {
  let cancelled = false;
  let source: EventSource | null = null;
  let timer: number | undefined;
  let reconnects = 0;
  let lastSeq = 0;
  const refresh = async (): Promise<SessionDetail | null> => {
    try {
      const next = await fetchSessionDetail(sessionId);
      if (cancelled) return null;
      lastSeq = Math.max(lastSeq, next.events.at(-1)?.seq ?? 0);
      handlers.onDetail(next);
      return next;
    } catch (caught) {
      if (!cancelled) handlers.onError(caught instanceof Error ? caught.message : String(caught));
      return null;
    }
  };
  const open = (): void => {
    const path = `/api/sessions/${encodeURIComponent(sessionId)}/events?after=${lastSeq}`;
    source = new EventSource(path);
    source.onmessage = (message) => {
      const event = parseEvent(message.data as string);
      if (cancelled || event === null || event.seq <= lastSeq) return;
      lastSeq = event.seq;
      reconnects = 0;
      handlers.onEvent(event);
      if (event.type !== "session.done") return;
      source?.close();
      void refresh();
    };
    source.onerror = () => {
      if (cancelled || source?.readyState !== EventSource.CLOSED) return;
      reconnect();
    };
  };
  const reconnect = (): void => {
    if (reconnects >= RECONNECTS_MAX) return;
    reconnects += 1;
    timer = window.setTimeout(connect, RECONNECT_DELAY_MS);
  };
  const connect = (): void => {
    void refresh().then((detail) => {
      if (cancelled) return;
      if (detail === null) reconnect();
      else if (isActive(detail.session)) open();
    });
  };
  connect();
  return () => {
    cancelled = true;
    window.clearTimeout(timer);
    source?.close();
  };
}

export function useSessionDetail(sessionId: string): {
  readonly detail: SessionDetail | null;
  readonly error: string | null;
} {
  const cacheKey = `session:${sessionId}`;
  const [detail, setDetail] = useState(() => getCached<SessionDetail>(cacheKey) ?? null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDetail(getCached<SessionDetail>(cacheKey) ?? null);
    setError(null);
    return startFeed(sessionId, {
      onDetail: (next) => {
        setDetail(next);
        setCached(cacheKey, next);
        setError(null);
      },
      onError: setError,
      onEvent: (event) => setDetail((previous) => previous === null ? null : {
        session: applyEvent(previous.session, event), events: [...previous.events, event],
      }),
    });
  }, [sessionId, cacheKey]);
  return { detail, error };
}

export function useNotebook(sessionId: string, events: readonly SessionEvent[]): Notebook | null {
  const [notebook, setNotebook] = useState<Notebook | null>(null);
  const revision = useMemo(
    () => events.filter((event) => event.type === "notebook").length,
    [events],
  );
  useEffect(() => setNotebook(null), [sessionId]);
  useEffect(() => {
    let cancelled = false;
    const path = `/api/sessions/${encodeURIComponent(sessionId)}/notebook`;
    const timer = window.setTimeout(() => {
      void apiGet<{ notebook: Notebook | null }>(path)
        .then((body) => {
          if (!cancelled) setNotebook(body.notebook);
        })
        .catch(() => undefined);
    }, NOTEBOOK_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, revision]);
  return notebook;
}
