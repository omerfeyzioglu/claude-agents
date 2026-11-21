import fs from 'node:fs';
import path from 'node:path';

export type AgentState =
  | 'CREATED' | 'AUTHENTICATING' | 'INITIALIZING' | 'RUNNING' | 'IDLE'
  | 'PAUSED' | 'TERMINATING' | 'TERMINATED' | 'FAILED';

export interface AgentRecord {
  id: string;            // unique, used for workspace + URLs
  name: string;          // display name ("Researcher")
  key: string;           // lowercase name, unique per group among live agents
  groupJid: string;
  ownerId: string;       // WhatsApp JID of the person who started it
  ownerName: string;
  state: AgentState;
  sessionId?: string;    // Claude Code session to resume
  workspace: string;
  createdAt: number;
  usage: { costUsd: number; turns: number; tokens?: number };
  lastContextAt?: number; // group messages after this are given to the agent as context
}

interface StateFile {
  agents: AgentRecord[];
  /** WhatsApp message id -> agent id, so replies route to the right agent. */
  messageIndex: Record<string, string>;
}

/** Tiny JSON-file store. Good enough for a group of friends; swap for SQLite later. */
export class Store {
  private file: string;
  private data: StateFile;
  private saveTimer?: NodeJS.Timeout;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'state.json');
    this.data = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { agents: [], messageIndex: {} };
  }

  agents() { return this.data.agents; }
  live(groupJid: string) {
    return this.data.agents.filter(a => a.groupJid === groupJid && a.state !== 'TERMINATED');
  }
  findLive(groupJid: string, key: string) {
    return this.live(groupJid).find(a => a.key === key);
  }
  byId(id: string) { return this.data.agents.find(a => a.id === id); }
  add(a: AgentRecord) { this.data.agents.push(a); this.save(); }

  indexMessage(msgId: string, agentId: string) {
    this.data.messageIndex[msgId] = agentId;
    const keys = Object.keys(this.data.messageIndex);
    if (keys.length > 5000) for (const k of keys.slice(0, 1000)) delete this.data.messageIndex[k];
    this.save();
  }
  agentForMessage(msgId: string) {
    const id = this.data.messageIndex[msgId];
    return id ? this.byId(id) : undefined;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 200);
  }
  flush() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
