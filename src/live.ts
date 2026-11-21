import { EventEmitter } from 'node:events';

/** Events streamed to the "canlı izle" page of an agent. */
export type LiveEvent =
  | { type: 'activity'; state: 'working' | 'done' | 'failed' | 'stopped'; text: string }
  | { type: 'draft'; path: string; content: string }   // file being written right now (partial)
  | { type: 'file'; path: string };                    // a page was saved to disk

/** In-process pub/sub between the orchestrator (producer) and the web server (consumer). */
class LiveBus extends EventEmitter {
  private last = new Map<string, { activity?: LiveEvent; draft?: LiveEvent; file?: LiveEvent }>();

  publish(agentId: string, e: LiveEvent) {
    const s = this.last.get(agentId) ?? {};
    if (e.type === 'activity') { s.activity = e; if (e.state !== 'working') s.draft = undefined; }
    if (e.type === 'draft') s.draft = e;
    if (e.type === 'file') { s.file = e; s.draft = undefined; }
    this.last.set(agentId, s);
    this.emit(agentId, e);
  }

  /** What a late joiner needs to catch up. */
  snapshot(agentId: string): LiveEvent[] {
    const s = this.last.get(agentId) ?? {};
    return [s.activity, s.file, s.draft].filter(Boolean) as LiveEvent[];
  }
}

export const liveBus = new LiveBus();
liveBus.setMaxListeners(200);
