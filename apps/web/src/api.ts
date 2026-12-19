import { useCallback, useEffect, useState } from 'react';
import type { MetricRole, Report } from '@liftgate/engine';

export interface Experiment {
  key: string;
  name: string;
  hypothesis: string;
  layer: string;
  status: 'draft' | 'running' | 'stopped';
  rampPercent: number;
  slotSize: number;
  alpha: number;
  minEffect: number;
  startedAt: string | null;
  stoppedAt: string | null;
  stopReason: string | null;
  variants: { key: string; name: string; weight: number; isControl: boolean }[];
  metrics: { key: string; name: string; role: MetricRole }[];
}

export interface Results extends Report {
  crossovers: number;
  backlog: number;
}

export interface Layer {
  key: string;
  name: string;
  slots: { experiment: string; start: number; end: number; rampPercent: number }[];
}

export interface AuditEntry {
  action: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

const STORAGE_KEY = 'liftgate.adminKey';
export const session = {
  // Session storage, so the key is gone when the tab closes.
  get: () => sessionStorage.getItem(STORAGE_KEY),
  set: (key: string) => sessionStorage.setItem(STORAGE_KEY, key),
  clear: () => sessionStorage.removeItem(STORAGE_KEY),
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${session.get() ?? ''}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = (payload as { error?: { message?: string } } | null)?.error?.message;
    throw new ApiError(response.status, message ?? `Request failed (${response.status})`);
  }
  return payload as T;
}

interface Loaded<T> {
  path: string;
  data: T | null;
  error: ApiError | null;
}

/** Fetches `path`, refetches on an interval, and ignores responses that arrive after it changed. */
export function useApi<T>(path: string | null, intervalMs = 0) {
  const [state, setState] = useState<Loaded<T> | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (path === null) return;
    let cancelled = false;
    const load = async () => {
      try {
        const data = await request<T>(path);
        if (!cancelled) setState({ path, data, error: null });
      } catch (cause) {
        if (cancelled) return;
        const error = cause instanceof ApiError ? cause : new ApiError(0, 'Cannot reach the API');
        // Keep showing the last good data next to the error.
        setState((old) => ({ path, data: old?.path === path ? old.data : null, error }));
      }
    };
    void load();
    const timer = intervalMs > 0 ? setInterval(() => void load(), intervalMs) : undefined;
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [path, intervalMs, revision]);

  const reload = useCallback(() => setRevision((r) => r + 1), []);
  const current = state?.path === path ? state : null;
  return { data: current?.data ?? null, error: current?.error ?? null, reload };
}
