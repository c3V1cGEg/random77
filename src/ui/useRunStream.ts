import { useEffect, useRef, useState } from "react";
import type { RunSummary, SseMessage } from "../shared/api.js";
import type { RunEvent } from "../shared/events.js";

export interface RunStream {
  events: RunEvent[];
  summary: RunSummary | null;
  connected: boolean;
}

/**
 * Live run timeline over SSE. The browser reconnects automatically with Last-Event-ID, and the
 * server replays exactly the missed events; duplicates are dropped by sequence number. Updates are
 * batched so a long replay does not re-render per event.
 */
export function useRunStream(runId: string): RunStream {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [connected, setConnected] = useState(false);
  const lastSeq = useRef(0);

  useEffect(() => {
    lastSeq.current = 0;
    setEvents([]);
    setSummary(null);
    let buffer: RunEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const batch = buffer;
      buffer = [];
      if (batch.length) setEvents((prev) => prev.concat(batch));
    };
    const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (m: MessageEvent<string>) => {
      let msg: SseMessage;
      try {
        msg = JSON.parse(m.data) as SseMessage;
      } catch {
        return;
      }
      if (msg.kind === "run") setSummary(msg.run);
      else if (msg.kind === "event" && msg.event.seq > lastSeq.current) {
        lastSeq.current = msg.event.seq;
        buffer.push(msg.event);
        timer ??= setTimeout(flush, 50);
      }
    };
    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [runId]);

  return { events, summary, connected };
}
