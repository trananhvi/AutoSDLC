import { useEffect, useRef, useState } from 'react';
import type { AutoEvent } from '../types.ts';
import { NARRATIVE_EVENTS, clock, summarize } from '../format.ts';

/**
 * The live activity feed.
 *
 * Defaults to the narrative events — what the agents decided — with tool calls
 * hidden behind a toggle. A raw stream of every Read and Edit is where the
 * interesting moments go to hide.
 */
export function Feed({
  events,
  connected,
  live,
}: {
  events: AutoEvent[];
  connected: boolean;
  live: boolean;
}) {
  const [showTools, setShowTools] = useState(false);
  const [follow, setFollow] = useState(true);
  const bottom = useRef<HTMLDivElement>(null);

  const visible = showTools
    ? events
    : events.filter((event) => NARRATIVE_EVENTS.has(event.type) || event.type === 'agent.text');

  useEffect(() => {
    if (follow) bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [visible.length, follow]);

  return (
    <section className="feed">
      <div className="feed-head">
        <h3>
          Activity
          {live && <span className={`pulse ${connected ? 'on' : 'off'}`} />}
        </h3>
        <div className="feed-controls">
          <label>
            <input type="checkbox" checked={showTools} onChange={(e) => setShowTools(e.target.checked)} />
            tool calls
          </label>
          <label>
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
            follow
          </label>
          <span className="muted">{events.length} events</span>
        </div>
      </div>

      <ol className="events">
        {visible.map((event) => (
          <EventRow key={event.id} event={event} />
        ))}
      </ol>
      <div ref={bottom} />
    </section>
  );
}

function EventRow({ event }: { event: AutoEvent }) {
  const [open, setOpen] = useState(false);
  const summary = summarize(event.type, event.payload);
  const expandable = event.type.startsWith('tool.') || summary.length > 160;

  return (
    <li className={`event ${event.type.replace('.', '-')}`}>
      <span className="ts">{clock(event.ts)}</span>
      <span className="type">{event.type}</span>
      <span className="summary" onClick={() => expandable && setOpen(!open)}>
        {open ? <pre>{JSON.stringify(event.payload, null, 2)}</pre> : summary}
        {expandable && !open && <span className="more"> ⋯</span>}
      </span>
    </li>
  );
}
