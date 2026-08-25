import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AutoEvent, EventType } from './types.ts';
import type { Store } from './store.ts';

export interface EmitInput {
  runId: string;
  stepId?: string | null;
  type: EventType;
  payload?: Record<string, unknown>;
}

export type EventListener = (event: AutoEvent) => void;

/** Keeps a single tool result from turning the feed into a wall of text. */
export function truncate(value: unknown, max = 2000): unknown {
  if (typeof value === 'string') {
    return value.length > max ? `${value.slice(0, max)}… [${value.length - max} more chars]` : value;
  }
  if (value && typeof value === 'object') {
    const json = JSON.stringify(value);
    if (json.length <= max) return value;
    return { _truncated: true, preview: `${json.slice(0, max)}…`, originalLength: json.length };
  }
  return value;
}

/**
 * The single write path for everything observable.
 *
 * Every event lands in three places at once — SQLite (queryable index), a
 * per-epic JSONL file (the replay source of truth), and in-process subscribers
 * (the SSE feed). One method, so those three can never disagree about what
 * happened.
 */
export class EventBus {
  readonly #store: Store;
  readonly #eventsDir: string;
  readonly #listeners = new Set<EventListener>();
  readonly #rootCache = new Map<string, string>();

  constructor(store: Store, eventsDir: string) {
    this.#store = store;
    this.#eventsDir = eventsDir;
    mkdirSync(eventsDir, { recursive: true });
  }

  emit(input: EmitInput): AutoEvent {
    const rootRunId = this.#rootFor(input.runId);
    const event = this.#store.insertEvent(
      input.runId,
      rootRunId,
      input.stepId ?? null,
      input.type,
      input.payload ?? {},
    );

    // Synchronous append: ordering in the file must match ordering in the DB,
    // and a POC that loses the tail of a run on crash is not worth debugging.
    appendFileSync(this.jsonlPath(rootRunId), JSON.stringify(event) + '\n', 'utf8');

    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A broken SSE client must never take down the run producing the events.
      }
    }
    return event;
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  jsonlPath(rootRunId: string): string {
    return join(this.#eventsDir, `${rootRunId}.jsonl`);
  }

  /** Reads a run back from JSONL alone — the `replay` script's whole basis. */
  replay(rootRunId: string): AutoEvent[] {
    const path = this.jsonlPath(rootRunId);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as AutoEvent);
  }

  #rootFor(runId: string): string {
    const cached = this.#rootCache.get(runId);
    if (cached) return cached;
    const root = this.#store.rootRunId(runId);
    this.#rootCache.set(runId, root);
    return root;
  }
}
