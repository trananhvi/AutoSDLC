import { useEffect, useRef, useState } from 'react';
import type { AutoEvent, Health, Run, RunDetail } from './types.ts';

async function get<T>(path: string): Promise<T> {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path} -> ${response.status}`);
  return (await response.json()) as T;
}

/** Polls a JSON endpoint. Used for state that changes slowly; events use SSE. */
export function usePoll<T>(path: string, intervalMs = 4000): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const next = await get<T>(path);
        if (!cancelled) {
          setData(next);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void tick();
    const timer = setInterval(tick, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [path, intervalMs]);

  return { data, error };
}

export const useHealth = () => usePoll<Health>('/api/health', 3000);
export const useRuns = () => usePoll<{ runs: Run[] }>('/api/runs', 3000);
export const useRunDetail = (runId: string | null) =>
  usePoll<RunDetail>(runId ? `/api/runs/${runId}` : '/api/health', 3000);

/**
 * Subscribes to a run's event stream.
 *
 * The server replays everything recorded before following live, so opening this
 * mid-run shows the whole run. `Last-Event-ID` is handled by EventSource on
 * reconnect, so a dropped connection resumes rather than duplicating.
 */
export function useEventStream(runId: string | null): { events: AutoEvent[]; connected: boolean } {
  const [events, setEvents] = useState<AutoEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const seen = useRef(new Set<number>());

  useEffect(() => {
    setEvents([]);
    seen.current = new Set();
    if (!runId) return;

    const source = new EventSource(`/api/runs/${runId}/stream`);
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as AutoEvent;
      if (seen.current.has(event.id)) return;
      seen.current.add(event.id);
      setEvents((prev) => [...prev, event]);
    };

    return () => source.close();
  }, [runId]);

  return { events, connected };
}

export async function abortRun(runId: string): Promise<{ aborted: boolean; error?: string }> {
  const response = await fetch(`/api/runs/${runId}/abort`, { method: 'POST' });
  return (await response.json()) as { aborted: boolean; error?: string };
}
